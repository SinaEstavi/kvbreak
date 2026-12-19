import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { scanJsonl } from 'kvbreak';
import { cli, fixture, stream, tmp, ids } from './helpers.mjs';

test('2,500 records with backpressure and a 16 MiB unterminated line under a 32 MiB heap cap', () => {
  const script = [
    'import { scanJsonl } from "kvbreak"',
    'let ack = 0',
    'async function* feed() {',
    '  for (let i = 0; i < 2500; i++) {',
    '    if (i !== ack) throw Error("read ahead")',
    '    yield JSON.stringify({input:String(i) + "a".repeat(16000)}) + "\\n"',
    '  }',
    '  yield "malformed\\n"',
    '  for (let i = 0; i < 256; i++) yield "z".repeat(65536)',
    '}',
    'const result = await scanJsonl(feed(), {onRecord:async () => {await Promise.resolve(); ack++}})',
    'console.log(JSON.stringify(result))',
  ].join('\n');
  const child = spawnSync(
    process.execPath,
    ['--max-old-space-size=32', '--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 20000 },
  );
  assert.equal(child.status, 0, child.stderr);
  const summary = JSON.parse(child.stdout);
  assert.equal(summary.processed, 2500);
  assert.equal(summary.comparisons, 2499);
  assert.equal(summary.malformed, 1);
  assert.equal(summary.oversized, 1);
  assert.ok(child.stdout.length < 1024);
});

test('line boundaries, CRLF, blank lines, split Unicode, malformed records and cap equality', async () => {
  const line = JSON.stringify({ input: '文'.repeat(42) });
  const bytes = Buffer.from(
    [line, 'x'.repeat(Buffer.byteLength(line) + 1), '{}', '[]', '', '{}\r', line, line].join('\n'),
  );
  async function* chunks() {
    for (const b of bytes) yield Uint8Array.of(b);
  }
  const seen = [];
  const s = await scanJsonl(chunks(), {
    maxLineBytes: Buffer.byteLength(line),
    onRecord: r => seen.push(r.line),
  });
  assert.deepEqual(seen, [1, 7, 8]);
  assert.equal(s.oversized, 1);
  assert.equal(s.comparisons, 1);
  assert.equal(s.malformed, 4);
  assert.equal(s.lines, 8);
  const windows = await scanJsonl(stream([line + '\r']));
  assert.equal(windows.malformed, 1);
  await assert.rejects(scanJsonl(stream([]), { maxLineBytes: 0 }));
  await assert.rejects(scanJsonl(stream([]), { onRecord: () => {}, maxLineBytes: 10485761 }));
});

test('scan emits JSON incrementally and reports skipped records without bridging gaps', t => {
  const write = tmp(t);
  const row = '{"input":"a"}';
  const log = write('log', [row, row, 'broken', row, 'X'.repeat(33), row].join('\r\n'));
  const { stdout, status } = cli('scan', log, '--format', 'json', '--max-line-bytes', '32');
  assert.equal(status, 0);
  const { summary, records } = JSON.parse(stdout);
  assert.deepEqual(
    records.map(r => r.line),
    [1, 2, 4, 6],
  );
  assert.equal(summary.malformed, 1);
  assert.equal(summary.oversized, 1);
  assert.equal(summary.comparisons, 1);
  assert.equal(cli('scan', log, '--fail-on', 'warn').status, 1);
  const empty = JSON.parse(cli('scan', write('empty', ''), '--format', 'json').stdout);
  assert.deepEqual(empty.records, []);
  assert.equal(empty.summary.processed, 0);
});

test('usage adapters keep measured cache counters separate from projected losses', async () => {
  const rows = [
    [
      { model: 'claude-sonnet-4-6', messages: [] },
      { usage: { input_tokens: 250, cache_creation_input_tokens: 150, cache_read_input_tokens: 600 } },
    ],
    [
      { model: 'gpt-4.1', messages: [] },
      { usage: { prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 600 } } },
    ],
    [
      { model: 'gpt-4.1', input: 'x' },
      { usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 600 } } },
    ],
    [
      { model: 'gemini-4-neon', input: 'x' },
      { usage: { total_cached_tokens: 600, total_input_tokens: 1000 } },
    ],
    [
      { model: 'gemini-2.5-pro', contents: [] },
      { usageMetadata: { cachedContentTokenCount: 600, promptTokenCount: 1000 } },
    ],
  ].map(([request, response]) => ({ request, response }));
  const records = [];
  const summary = await scanJsonl(stream(rows), { onRecord: r => records.push(r) });
  assert.equal(records.length, 5);
  for (const r of records) {
    assert.equal(r.observed.cachedTokens, 600);
    assert.equal(r.observed.totalInputTokens, 1000);
    assert.equal(r.observed.hitRatio, 0.6);
    assert.equal(r.observed.basis, 'observed');
    assert.equal(r.estimated.basis, 'estimated');
    assert.ok(!('lostReadUsd' in r.observed));
  }
  assert.equal(records[0].observed.creationTokens, 150);
  assert.equal(records[0].observed.uncachedTokens, 250);
  assert.equal(summary.observed.hitRatio, 0.6);
  assert.equal(summary.observed.cachedTokens, 3000);
  assert.equal(summary.observed.samples, 5);
});

test('observed drop needs comparable prefix and counters, ratio weights by token volume', async () => {
  const [before, after] = fixture('rules.json')['KV-OBSERVED-DROP'];
  const absent = { request: before.request, response: { usage: { input_tokens: 3000 } } };
  const partial = {
    request: before.request,
    response: { usage: { input_tokens_details: { cached_tokens: 123 } } },
  };
  const edit = { ...after, request: { ...after.request, input: 'z' } };
  after.response.usage.input_tokens = 1000;
  const records = [];
  const s = await scanJsonl(stream([before, after, before, edit, absent, partial, before.request]), {
    onRecord: r => records.push(r),
  });
  assert.deepEqual(
    records.filter(r => ids(r).includes('KV-OBSERVED-DROP')).map(r => r.line),
    [2],
  );
  assert.equal(records[4].observed.cachedTokens, null);
  assert.equal(records[5].observed.cachedTokens, 123);
  assert.equal(records[5].observed.hitRatio, null);
  assert.equal(records[6].observed, undefined);
  assert.equal(s.observed.hitRatio, 4096 / 8000);
});

test('I/O and consumer errors propagate, never counted as bad JSON', async () => {
  await assert.rejects(scanJsonl('not-a-real-file.jsonl'));
  await assert.rejects(
    scanJsonl(stream([{ input: 'x' }]), {
      onRecord() {
        throw Error('consumer failed');
      },
    }),
    /consumer failed/,
  );
});

test('raw input has no observed totals, changing provider starts a new baseline', async () => {
  const s = await scanJsonl(stream([{ messages: [] }, { contents: [] }, { input: 'x' }]));
  assert.equal(s.processed, 3);
  assert.equal(s.comparisons, 0);
  assert.equal(s.observed, null);
  assert.equal(s.estimated.lostReadUsd, null);
});
