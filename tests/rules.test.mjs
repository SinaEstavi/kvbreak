import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffRequests, RULES, PROVIDER_SPECS, scanJsonl, classifyBreak } from 'kvbreak';
import { canonicalizeRequest, detectKeyOrderOnlyDiff, stableStringify } from 'kvbreak/canonical';
import { fixture, stream, ids } from './helpers.mjs';

const cases = fixture('rules.json');

test('each published rule has a dedicated pair and public explanation', () => {
  assert.ok(Object.keys(RULES).length >= 17);
  assert.deepEqual(Object.keys(cases).sort(), Object.keys(RULES).sort());
});

for (const [id, pair] of Object.entries(cases)) {
  test(id, async () => {
    const records = [];
    await scanJsonl(stream(pair), { onRecord: r => records.push(r) });
    assert.equal(records.length, 2);
    const hit = records[1].findings.find(f => f.id === id);
    assert.ok(hit, JSON.stringify(records[1]));
    assert.equal(hit.basis, id === 'KV-OBSERVED-DROP' ? 'observed' : 'estimated');
    assert.equal(hit.severity, RULES[id].severity);
    assert.equal(hit.sourceUrl, PROVIDER_SPECS[records[1].provider].sourceUrl);
    assert.ok(RULES[id].explain.length > 30);
    assert.ok(hit.path.startsWith('$.'));
  });
}

test('order-only equality preserves arrays, unknown keys and prototype-like keys', () => {
  const a = JSON.parse('{"__proto__":3,"a":{"d":2,"b":1}}');
  const b = JSON.parse('{"a":{"b":1,"d":2},"__proto__":3}');
  assert.equal(stableStringify(a), stableStringify(b));
  assert.equal(stableStringify(a), '{"__proto__":3,"a":{"b":1,"d":2}}');
  assert.ok(detectKeyOrderOnlyDiff(a, b));
  assert.ok(!detectKeyOrderOnlyDiff([1, 2], [2, 1]));
  assert.ok(!detectKeyOrderOnlyDiff(a, a));
  assert.equal(classifyBreak({ input: 'a' }, { input: 'a' }), null);
  assert.ok(!detectKeyOrderOnlyDiff(a, { a: b.a }));
  assert.equal(classifyBreak(...cases['KV-KEY-ORDER']), 'KV-KEY-ORDER');
});

test('canonical tier order and paths per API', () => {
  for (const [provider, second, third] of [
    ['anthropic', 'system', 'messages'],
    ['openai', 'instructions', 'input'],
    ['openai', 'system', 'messages'],
    ['gemini', 'system_instruction', 'input'],
    ['gemini', 'systemInstruction', 'contents'],
  ]) {
    const r = { [third]: [], tools: [{ name: 'a' }] };
    if (second !== 'system' || provider === 'anthropic') r[second] = 'x';
    const canonical = canonicalizeRequest(r, provider);
    assert.deepEqual(canonical.tiers, ['tools', second, third]);
    const [hit] = diffRequests(r, { ...r, tools: [] }, { provider }).findings;
    assert.equal(hit.id, 'KV-TOOL-MUTATION');
    assert.equal(hit.sourceUrl, PROVIDER_SPECS[provider].sourceUrl);
    assert.deepEqual(hit.invalidated, canonical.tiers);
    assert.equal(hit.path, '$.tools[0]');
  }
});

test('leading system/developer chat messages keep their original indexes', () => {
  const system = [
    { role: 'system', content: 'A' },
    { role: 'developer', content: 'B' },
  ];
  const chat = s => ({ messages: [...system, { role: 'user', content: s }] });
  const [edit] = diffRequests(chat('A'), chat('C')).findings;
  assert.equal(edit.path, '$.messages[2].content');
  assert.deepEqual(edit.invalidated, ['messages']);
  const [sys] = diffRequests(...cases['KV-SYSTEM-EDIT']).findings;
  assert.equal(sys.path, '$.messages[0].content');
  assert.deepEqual(sys.invalidated, ['system', 'messages']);
});

test('stable history extension, irrelevant parameters and root key order do not break', () => {
  const a = { messages: [{ content: 'a' }], temperature: 0, model: 'gpt-4.1' };
  const b = { model: a.model, temperature: 1, messages: [...a.messages, { content: 'b' }] };
  const result = diffRequests(a, b);
  assert.deepEqual(ids(result), ['KV-MIN-PREFIX-FLOOR']);
  assert.ok(result.estimated.tokenDelta > 0);
  assert.equal(diffRequests(a, { ...a, temperature: 2 }).prefix.byteOffset, null);
});

test('volatile values include RFC dates, epochs, v4/v7, trace IDs and hex', () => {
  const stamp = 'KV-VOLATILE-TIMESTAMP';
  const id = 'KV-VOLATILE-ID';
  for (const [expected, a, b] of [
    [stamp, 'Thu, 17 Dec 2026 17:10:00 +0000', 'Thu, 17 Dec 2026 17:11:00 +0000'],
    [stamp, '1761234567', '1761234568'],
    [stamp, '1761234567000', '1761234568000'],
    [id, 'request_id=abc123', 'request_id=abc234'],
    [id, '1a5690fd068df287', '1a5690fd068df289'],
    ...['4', '7'].map(v => [
      id,
      'bbba283e-d8b3-' + v + '47f-9b33-090842745685',
      'bbba283e-d8b3-' + v + '47f-9b33-090842745684',
    ]),
  ])
    assert.equal(ids(diffRequests({ input: a }, { input: b }))[0], expected);
});

test('multiset comparison preserves duplicate tools and treats mutations separately', () => {
  const tools = names => ({ tools: names.map(name => ({ name })), messages: [] });
  assert.equal(ids(diffRequests(tools('aba'.split('')), tools(['a', 'a', 'b'])))[0], 'KV-TOOL-REORDER');
  assert.equal(ids(diffRequests(tools(['a', 'b']), tools(['b', 'b'])))[0], 'KV-TOOL-MUTATION');
});

test('attachments include OpenAI image URLs, audio and Anthropic files', () => {
  for (const type of ['image_url', 'input_audio', 'document', 'input_file']) {
    const req = data => ({ messages: [{ content: [{ type, source: { data } }] }] });
    assert.equal(ids(diffRequests(req('a'), req('b')))[0], 'KV-MEDIA-CHANGE');
  }
});

test('a later volatile value still triggers when the first one stays fixed', () => {
  const time = '2026-12-19T12:00:00Z ';
  assert.equal(
    classifyBreak({ input: time + time }, { input: time + '2026-12-19T12:00:01Z' }),
    'KV-VOLATILE-TIMESTAMP',
  );
  assert.equal(
    classifyBreak({ input: 'trace_id:aaa request_id:abc' }, { input: 'trace_id:aaa request_id:xyz' }),
    'KV-VOLATILE-ID',
  );
  assert.equal(
    classifyBreak({ input: 'a'.repeat(40) }, { input: 'b'.repeat(40) }),
    'KV-PREFIX-INSERTION',
  );
});

test('invalid shape and incompatible provider selection fail closed', () => {
  for (const bad of [
    {},
    { input: null },
    { messages: 'x' },
    { contents: [], messages: [] },
    { input: [], messages: [] },
  ]) {
    assert.throws(() => canonicalizeRequest(bad));
  }
  assert.throws(() => canonicalizeRequest({ contents: [] }, 'openai'));
  assert.throws(() => canonicalizeRequest({ input: 'x' }, 'anthropic'));
  assert.equal(canonicalizeRequest({ tools: [{ input_schema: {} }] }).provider, 'anthropic');
  assert.equal(canonicalizeRequest({ tools: [{ functionDeclarations: [] }] }).provider, 'gemini');
});
