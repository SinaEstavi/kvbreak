import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffRequests, scanJsonl } from 'kvbreak';
import { cli, tmp, stream } from './helpers.mjs';

const sentinel = 'SECRET_PROMPT_SENTINEL_9988776655';

function privateRequest(end) {
  const value = sentinel + end;
  return {
    model: value,
    tools: [
      { function: { name: sentinel, parameters: { properties: { [sentinel]: { type: value } } } } },
    ],
    messages: [
      { role: 'system', content: value },
      { role: 'user', content: value },
      { role: 'assistant', tool_calls: [{ function: { arguments: value } }] },
    ],
    prompt_cache_key: value,
  };
}

// Any leak longer than 16 bytes contains at least one 17-byte window.
function privateOutput(output) {
  for (let i = 0; i + 17 <= sentinel.length; i++) {
    assert.equal(output.includes(sentinel.slice(i, i + 17)), false, 'sentinel fragment in diagnostics');
  }
}

for (const format of ['text', 'json']) {
  test('default ' + format + ' diff and scan suppress values, paths, filenames and parser errors', t => {
    const write = tmp(t);
    const a = privateRequest('a');
    const b = privateRequest('b');
    const before = write(sentinel + '-a', a);
    const after = write(sentinel + '-b', b);
    const bad = write(sentinel + '-broken', '{"bad":' + sentinel);
    const log = write(
      'log',
      [
        JSON.stringify(a),
        JSON.stringify({
          request: b,
          response: {
            usage: { prompt_tokens: sentinel, prompt_tokens_details: { cached_tokens: sentinel } },
          },
        }),
        '{' + sentinel,
      ].join('\n'),
    );
    for (const [code, ...args] of [
      [1, 'diff', before, after],
      [1, 'scan', log],
      [2, 'diff', bad, before],
      [2, 'diff', before, sentinel],
      [2, 'scan', log, '--prices', bad],
      [2, 'scan', log, '--' + sentinel],
      [2, 'diff', before, after, '--provider', sentinel],
    ]) {
      const { stdout, stderr, status } = cli(...args, '--format', format);
      privateOutput(stdout);
      privateOutput(stderr);
      assert.equal(status, code);
      if (code === 1) {
        assert.match(stdout, /KV-TOOL-MUTATION/);
        assert.match(stdout, /properties\[\*\]/);
        if (format === 'json') assert.equal(JSON.parse(stdout).schemaVersion, '1.0.0');
      } else assert.equal(stdout, '');
    }
  });
}

test('library projections are safe including malformed usage and arbitrary keys', async () => {
  const a = privateRequest('a');
  const b = privateRequest('b');
  privateOutput(JSON.stringify(diffRequests(a, b)));
  const rows = [];
  const summary = await scanJsonl(stream([a, b]), { onRecord: r => rows.push(r) });
  privateOutput(JSON.stringify({ rows, summary }));
  assert.equal('context' in rows[1], false);
  const args = suffix => ({
    messages: [{ tool_calls: [{ function: { arguments: sentinel + suffix } }] }],
  });
  const change = diffRequests(args('1'), args('2'));
  assert.match(change.findings[0].path, /arguments$/);
  privateOutput(JSON.stringify(change));
});

test('opt-in excerpts escape terminal sequences, bidi, C1 and line controls', t => {
  const write = tmp(t);
  const req = x => ({ input: '\x1b[32m\u202e\u2066\u009b\u2028' + sentinel + x });
  const a = write('a', req('a'));
  const b = write('b', req('b'));
  const log = write('log', [req('a'), req('b')].map(x => JSON.stringify(x)).join('\n'));
  for (const args of [
    ['diff', a, b],
    ['scan', log],
  ]) {
    for (const format of ['text', 'json']) {
      const { stdout, stderr, status } = cli(...args, '--format', format, '--show-context', '80');
      assert.equal(status, 1);
      assert.equal(stderr, '');
      const parsed = format === 'json' && JSON.parse(stdout);
      const excerpt = parsed ? (parsed.records?.[1] ?? parsed).context.after : stdout;
      assert.ok(excerpt.includes(sentinel));
      assert.doesNotMatch(excerpt, /[\x1b\u202e\u2066\u009b\u2028]/);
      for (const hex of ['001b', '202e', '2066', '009b', '2028'])
        assert.ok(excerpt.includes('\\u' + hex));
    }
  }
  for (const size of ['-1', '0', '1.5', '81', '1e1', 'Infinity']) {
    const result = cli('diff', a, b, '--show-context', size);
    assert.equal(result.status, 2);
    privateOutput(result.stdout + result.stderr);
  }
  assert.throws(() => diffRequests(req(1), req(2), { showContext: 81 }));
});

test('byte position and character cap survive a shared UTF-8 lead byte', () => {
  const a = '界'.repeat(100) + 'é' + '😀'.repeat(100);
  const b = a.replace('é', 'ê');
  const report = diffRequests({ input: a }, { input: b }, { showContext: 9 });
  assert.equal(report.prefix.byteOffset, Buffer.byteLength('[]\nnull\n"' + '界'.repeat(100)) + 1);
  assert.equal(Array.from(report.context.after).length, 9);
  assert.ok(report.context.after.includes('ê'));
  assert.ok(!report.context.after.includes('�'));
});

test('depth fails closed at 65 and invalid UTF-8 never reaches output', async t => {
  const write = tmp(t);
  const nest = n => '{"input":' + '['.repeat(n) + '0' + ']'.repeat(n) + '}';
  const safe = write('safe', nest(63));
  const bad = write('bad', nest(64));
  assert.equal(cli('diff', safe, safe).status, 0);
  assert.equal(cli('diff', safe, bad).status, 2);
  const cyclic = { input: {} };
  cyclic.input = cyclic;
  assert.throws(() => diffRequests(cyclic, cyclic));
  const log = write('bad-log', [nest(64), nest(63), nest(15000)].join('\n'));
  const res = await scanJsonl(log);
  assert.equal(res.malformed, 2);
  assert.equal(res.processed, 1);
  async function* invalid() {
    yield Buffer.concat([Buffer.from('{"input":"'), Buffer.from([255]), Buffer.from('"}')]);
  }
  assert.equal((await scanJsonl(invalid())).malformed, 1);
});

test('an async callback cannot enable excerpts by changing the caller options', async () => {
  const rows = [];
  const options = {
    onRecord(r) {
      rows.push(r);
      options.showContext = 10000;
    },
  };
  await scanJsonl(stream([privateRequest('a'), privateRequest('b')]), options);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].context, undefined);
  privateOutput(JSON.stringify(rows));
});
