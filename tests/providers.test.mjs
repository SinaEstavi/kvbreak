import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyBreak, diffRequests, estimateTokens, PROVIDER_SPECS } from 'kvbreak';
import { fixture, ids } from './helpers.mjs';

test('model families select independent minimums and avoid unknown Gemini/Claude guesses', () => {
  for (const [model, expected] of [
    ['claude-sonnet-4-6', 1024],
    ['claude-3-5-sonnet-20241022', 1024],
    ['claude-3-5-haiku-20241022', 2048],
    ['claude-opus-4-7', 2048],
    ['claude-opus-4-6', 4096],
    ['claude-haiku-4-5', 4096],
    ['claude-opus-4-8', 1024],
    ['claude-opus-5-5', 512],
    ['claude-unknown', null],
    ['gpt-4.1', 1024],
    ['gemini-2.5-flash', 2048],
    ['models/gemini-2.5-pro', 2048],
    ['gemini-3.1-pro-preview', 4096],
    ['gemini-3.6-flash', 4096],
    ['gemini-3.8-flash', 4096],
    ['gemini-4-carbon', 4096],
    ['gemini-4-argon', 4096],
    ['models/gemini-4-hydrogen', 4096],
    ['gemini-4-neon', 4096],
    ['gemini-helium', null],
    ['gemini-4-unknown', null],
    ['gemini-3.9-flash', null],
    ['gemini-3.8-unknown', null],
    ['gemini-2.5-flash-lite', null],
    ['gemini-unknown', null],
  ]) {
    const req = model.includes('gemini') ? { model, contents: [] } : { model, messages: [] };
    const r = diffRequests(req, req);
    assert.equal(r.estimated.minimumTokens, expected, model);
    assert.equal(ids(r).includes('KV-MIN-PREFIX-FLOOR'), expected !== null, model);
  }
});

test('UTF-8 token heuristic and block rounding across the OpenAI floor', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('東京'), 2);
  assert.equal(estimateTokens('abcd東'), 2);
  for (const [tokens, reusable] of [
    [1023, 0],
    [1024, 1024],
    [1151, 1024],
    [1152, 1152],
  ]) {
    const req = { input: 'a'.repeat(tokens * 4 - Buffer.byteLength('[]\nnull\n""')) };
    const r = diffRequests(req, req);
    assert.equal(r.estimated.inputTokens, tokens);
    assert.equal(r.estimated.reusableTokens, reusable);
    assert.equal(ids(r).includes('KV-MIN-PREFIX-FLOOR'), tokens < 1024);
  }
});

test('only real Anthropic controls count and the short mark is checked even with a long suffix', () => {
  const ctrl = { type: 'ephemeral' };
  const req = {
    model: 'claude-sonnet-4-6',
    tools: [{ name: 'x', input_schema: { properties: { cache_control: ctrl } }, cache_control: ctrl }],
    system: Array.from({ length: 2 }, () => ({ text: 'test', cache_control: ctrl })),
    messages: [{ role: 'user', content: 'x'.repeat(5000) }],
    cache_control: ctrl,
  };
  const r = diffRequests(req, req);
  assert.deepEqual(ids(r), ['KV-MIN-PREFIX-FLOOR']);
  assert.equal(r.findings[0].path, '$.tools[0].cache_control');
  assert.ok(r.estimated.inputTokens > 1024);
  const five = { ...req, system: [...req.system, req.system[0]] };
  assert.ok(ids(diffRequests(five, five)).includes('KV-ANTH-MAX-BREAKPOINTS'));
});

test('Anthropic ordered lifetimes and block gap boundary', () => {
  const [a, b] = fixture('rules.json')['KV-ANTH-LOOKBACK'];
  b.messages[0].content.shift();
  b.system[0].cache_control.ttl = '1h';
  const r = diffRequests(a, b);
  assert.ok(!ids(r).includes('KV-ANTH-LOOKBACK'));
  assert.ok(!ids(r).includes('KV-ANTH-TTL-ORDER'));
  b.messages[0].content.unshift({ type: 'text', text: 'extra' });
  assert.ok(ids(diffRequests(a, b)).includes('KV-ANTH-LOOKBACK'));
});

test('tool choice and thinking changes invalidate only the message tier', () => {
  const req = {
    model: 'claude-sonnet-4-6',
    system: 'A'.repeat(4800),
    messages: [],
    cache_control: { type: 'ephemeral' },
  };
  for (const key of ['tool_choice', 'thinking']) {
    const r = diffRequests(req, { ...req, [key]: { type: 'auto' } });
    assert.equal(r.findings[0].id, 'KV-PARAM-INVALIDATE');
    assert.equal(r.findings[0].severity, 'break');
    assert.equal(r.findings[0].path, '$.' + key);
    assert.deepEqual(r.findings[0].invalidated, ['messages']);
    assert.ok(r.estimated.sharedTokens >= 1200);
    assert.equal(r.prefix.byteOffset, null);
  }
});

test('OpenAI tool_choice is advisory and does not invalidate history', () => {
  for (const req of [{ input: 'a'.repeat(6000) }, { messages: [{ content: 'a'.repeat(6000) }] }]) {
    const next = { ...req, tool_choice: 'none' };
    const result = diffRequests(req, next);
    const [hit] = result.findings;
    assert.equal(hit.id, 'KV-PARAM-INVALIDATE');
    assert.equal(hit.sourceUrl, PROVIDER_SPECS.openai.sourceUrl);
    assert.equal(hit.severity, 'warn');
    assert.deepEqual(hit.invalidated, []);
    assert.equal(classifyBreak(req, next), null);
    assert.equal(result.estimated.lostReadTokens, 0);
  }
});

test('retention, explicit reference and routing changes are independently visible', () => {
  for (const [key, req] of [
    ['prompt_cache_key', { input: 'x' }],
    ['prompt_cache_retention', { messages: [] }],
    ['cachedContent', { contents: [] }],
    ['conversation', { input: 'x' }],
  ]) {
    const [hit] = diffRequests({ ...req, [key]: 'old' }, { ...req, [key]: 'new' }).findings;
    assert.equal(hit.id, 'KV-CACHE-KEY-DRIFT');
    assert.equal(hit.path, '$.' + key);
  }
});

test('conversation strings and objects compare by ID, with no loss estimate on rotation', () => {
  const req = { input: 'a', conversation: 'conv_1', model: 'gpt-4.1' };
  const next = { ...req, input: 'b', conversation: { id: 'conv_1' } };
  const stable = diffRequests(req, next);
  assert.deepEqual(stable.findings, []);
  assert.equal(stable.estimated.lostReadTokens, null);
  assert.equal(stable.estimated.lostReadUsd, null);
  const changed = diffRequests(next, { ...req, conversation: 'conv_2' });
  assert.deepEqual(ids(changed), ['KV-CACHE-KEY-DRIFT']);
  assert.equal(changed.estimated.lostReadTokens, null);
  assert.equal(changed.estimated.lostReadUsd, null);
  const routing = diffRequests(req, { ...next, prompt_cache_key: 'other' });
  assert.deepEqual(ids(routing), ['KV-CACHE-KEY-DRIFT']);
  assert.equal(routing.estimated.lostReadTokens, null);
});

test('dropping a server reference warns and restores stateless comparisons', () => {
  for (const [key, req] of [
    ['previous_response_id', { input: 'a' }],
    ['conversation', { input: 'a' }],
    ['previous_interaction_id', { model: 'gemini-4-neon', input: 'a' }],
    ['cachedContent', { model: 'gemini-2.5-pro', contents: [{ parts: [{ text: 'a' }] }] }],
  ]) {
    const [hit] = diffRequests({ ...req, [key]: 'original' }, req).findings;
    assert.equal(hit.id, 'KV-CACHE-KEY-DRIFT');
    assert.equal(hit.path, '$.' + key);
  }
  for (const id of [null, '', '   ']) {
    const a = { input: 'a', previous_response_id: 'resp_1' };
    const b = { input: 'b', previous_response_id: id };
    assert.equal(classifyBreak(a, b), 'KV-PREFIX-INSERTION');
    assert.ok(ids(diffRequests(a, b)).includes('KV-CACHE-KEY-DRIFT'));
  }
});

test('server-held turns still detect and price visible tool and instruction breaks', () => {
  const req = { model: 'gpt-4.1', instructions: 'a'.repeat(6000), input: 'one'.repeat(3000) };
  const followup = { ...req, previous_response_id: 'resp_1', input: 'two'.repeat(3000) };
  for (const [id, edit] of [
    ['KV-SYSTEM-EDIT', { instructions: 'b'.repeat(6000) }],
    ['KV-TOOL-MUTATION', { tools: [{ type: 'function', name: 'count' }] }],
  ]) {
    const r = diffRequests(req, { ...followup, ...edit });
    assert.equal(classifyBreak(req, { ...followup, ...edit }), id);
    assert.ok(!ids(r).includes('KV-PREFIX-INSERTION'));
    assert.equal(r.estimated.lostReadTokens, 1408);
    assert.equal(r.estimated.lostReadUsd, 0.002112);
  }
});

test('Gemini 4 tail is conditional on an actual extension shorter than 2,050 tokens', () => {
  for (const model of [
    'gemini-4-neon',
    'models/gemini-4-carbon',
    'gemini-3.8-flash',
    'gemini-2.5-pro',
  ]) {
    const req = { model, input: 'q'.repeat(40000) };
    const id = 'KV-GEM-TAIL-REPROCESS';
    for (const n of [0, 1, 2049, 2050, 2100]) {
      const r = diffRequests(req, { ...req, input: req.input + 'z'.repeat(n * 4) });
      const tail = model.includes('gemini-4') && n > 0 && n < 2050;
      assert.equal(ids(r).includes(id), tail);
      assert.equal(r.estimated.tokenDelta, n);
      assert.equal(r.estimated.lostReadTokens, tail ? 2050 : 0);
    }
    assert.ok(!ids(diffRequests(req, { ...req, input: 'other' })).includes(id));
  }
});

test('routing drift changes projected reuse without shortening an identical static prefix', () => {
  const a = { model: 'gpt-4.1', input: 'z'.repeat(6000), prompt_cache_key: 'a' };
  const r = diffRequests(a, { ...a, prompt_cache_key: 'b' });
  assert.equal(r.estimated.sharedTokens, r.estimated.inputTokens);
  assert.equal(r.estimated.reusableTokens, 0);
  assert.deepEqual(ids(r), ['KV-CACHE-KEY-DRIFT']);
});
