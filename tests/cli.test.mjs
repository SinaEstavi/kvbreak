import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { diffRequests, RULES, PROVIDER_SPECS, PRICE_TABLE, SCHEMA_VERSION } from 'kvbreak';
import { checkData } from '../dist/data/prices.js';
import { cli, tmp, fixture } from './helpers.mjs';

const a = 'fixtures/demo-before.json';
const b = 'fixtures/demo-after.json';

test('public API version, help and offline explain', () => {
  const pkg = JSON.parse(readFileSync('package.json'));
  assert.equal(SCHEMA_VERSION, '1.0.0');
  assert.deepEqual(pkg.dependencies ?? {}, {});
  assert.equal(cli('--version').stdout.trim(), pkg.version);
  assert.match(cli('--help').stdout, /--show-context/);
  const help = JSON.parse(cli('--help', '--json').stdout);
  assert.equal(help.version, pkg.version);
  assert.equal(help.schemaVersion, SCHEMA_VERSION);
  for (const id of Object.keys(RULES)) {
    const result = cli('explain', id);
    assert.equal(result.status, 0);
    for (const [provider, url] of Object.entries(RULES[id].sources)) {
      assert.equal(url, PROVIDER_SPECS[provider].sourceUrl);
      assert.ok(result.stdout.includes(provider + '  '));
      assert.ok(result.stdout.includes(url));
    }
    assert.ok(result.stdout.includes(RULES[id].explain));
  }
});

test('explain distinguishes provider-specific rules and severities', () => {
  const keyOrder = cli('explain', 'KV-KEY-ORDER').stdout;
  assert.ok(keyOrder.includes(PROVIDER_SPECS.anthropic.sourceUrl));
  const param = cli('explain', 'KV-PARAM-INVALIDATE').stdout;
  assert.match(param, /anthropic  break  https:/);
  assert.match(param, /openai  warn  https:/);
  assert.ok(!param.includes(PROVIDER_SPECS.gemini.sourceUrl));
  assert.deepEqual(Object.keys(RULES['KV-CACHE-KEY-DRIFT'].sources).sort(), ['gemini', 'openai']);
});

for (const api of ['responses', 'interactions', 'generate-content']) {
  test(api + ' scans three server-held turns without charging for hidden history', () => {
    const result = cli('scan', 'fixtures/stateful-' + api + '.jsonl', '--format', 'json');
    assert.equal(result.status, 0);
    const { records, summary } = JSON.parse(result.stdout);
    assert.equal(records.length, 3);
    assert.equal(summary.comparisons, 2);
    assert.equal(summary.estimated.pricedComparisons, 0);
    assert.equal(summary.estimated.lostReadUsd, null);
    for (const record of records) {
      assert.equal(record.estimated.lostReadTokens, null);
      assert.equal(record.estimated.lostReadUsd, null);
      if (record.line > 1) assert.deepEqual(record.findings, []);
    }
  });
}

test('diff exits and deterministic JSON, demo is advisory and under two seconds', () => {
  const start = performance.now();
  const demo = cli('demo', '--format', 'json');
  assert.ok(performance.now() - start < 2000);
  assert.equal(demo.status, 0);
  const diff = cli('diff', a, b, '--format', 'json');
  assert.equal(diff.status, 1);
  assert.equal(diff.stdout, demo.stdout);
  const r = JSON.parse(diff.stdout);
  assert.equal(r.prefix.byteOffset, 82);
  assert.equal(r.findings[0].path, '$.tools[0].parameters.properties');
  assert.deepEqual(r.findings[0].invalidated, ['tools', 'instructions', 'input']);
  assert.equal(r.estimated.basis, 'estimated');
  assert.equal(r.estimated.lostReadTokens, 1408);
  assert.equal(r.estimated.lostReadUsd, 0.002112);
  assert.equal(cli('diff', a, a, '--fail-on', 'warn').status, 0);
  assert.equal(cli('diff', a, b, '--fail-on', 'break').status, 1);
});

test('argument validation and IO failures use exit 2', () => {
  for (const argv of [
    [],
    ['explain', 'toString'],
    ['check-data', '--max-age-days', '-1'],
    ['--help', '--version'],
    ['scan', a, '--provider', 'auto', '--provider', 'openai'],
    ['scan', a, '--max-line-bytes', '0'],
    ['diff', a],
    ['diff', a, b, '--fail-on', 'info'],
    ['diff', a, b, '--format', 'xml'],
    ['diff', a, b, '--max-line-bytes', '12'],
    ['scan', 'absent.jsonl'],
    ['demo', '--prices', a],
  ])
    assert.equal(cli(...argv).status, 2, argv.join(' '));
});

test('CLI rejects named pipes without waiting for a writer', { skip: process.platform === 'win32' }, t => {
  const pipe = tmp(t)('placeholder', '') + '.fifo';
  execFileSync('mkfifo', [pipe]);
  assert.equal(cli('diff', pipe, a).status, 2);
  assert.equal(cli('diff', a, b, '--prices', pipe).status, 2);
  assert.equal(cli('scan', pipe).status, 2);
});

test('published tables are frozen down to rows, sources, tiers and patterns', () => {
  function check(value) {
    if (!value || typeof value !== 'object') return;
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(check);
  }
  [RULES, PRICE_TABLE, PROVIDER_SPECS].forEach(check);
});

test('every bundled row has a primary source, UTC freshness is inclusive', () => {
  const rows = [...Object.values(PROVIDER_SPECS), ...PRICE_TABLE];
  for (const row of rows) {
    assert.match(row.asOf, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(
      row.sourceUrl,
      /^https:\/\/(platform\.claude\.com|developers\.openai\.com|openai\.com|ai\.google\.dev)\//,
    );
  }
  const dates = rows.map(row => Date.parse(row.asOf));
  const oldest = Math.min(...dates);
  const days = Math.max(60, (Math.max(...dates) - oldest) / 86_400_000);
  const expiry = oldest + (days + 1) * 86_400_000;
  const lastDay = new Date(expiry - 1);
  assert.ok(checkData(days, lastDay));
  assert.ok(!checkData(days, new Date(expiry)));
  assert.ok(!checkData(days, new Date(oldest - 1)));
  const prices = structuredClone(PRICE_TABLE);
  prices[0].sourceUrl = 'https://openai.com.invalid/pricing';
  assert.ok(!checkData(days, lastDay, prices));
});

test('custom prices replace bundled rows in diff and scan, invalid prices fail closed', t => {
  const write = tmp(t);
  const row = { ...PRICE_TABLE[0], inputPerMillion: 5, cachedPerMillion: 1 };
  const prices = write('prices.json', [row]);
  const log = write('log', [readFileSync(a, 'utf8'), readFileSync(b, 'utf8')].join(''));
  const flags = ['--prices', prices, '--format', 'json'];
  const r = JSON.parse(cli('diff', a, b, ...flags).stdout);
  const s = JSON.parse(cli('scan', log, ...flags).stdout);
  assert.equal(r.estimated.lostReadUsd, (1408 * 4) / 1e6);
  assert.equal(r.estimated.lostReadUsd, s.summary.estimated.lostReadUsd);
  const missing = diffRequests(fixture('demo-before.json'), fixture('demo-after.json'), {
    prices: [{ ...row, model: 'other' }],
  });
  assert.equal(missing.estimated.lostReadUsd, null);
  for (const bad of [
    [],
    [row, row],
    [{ ...row, sourceUrl: '' }],
    [{ ...row, cachedPerMillion: -1 }],
    [{ ...row, asOf: '2026-02-30' }],
    [{ ...row, inputPerMillion: 0 }],
    [null],
  ]) {
    assert.equal(cli('diff', a, b, '--prices', write('bad', bad)).status, 2);
  }
});

test('README quotes the exact demo, agent metadata and CLI discovery agree', () => {
  const demo = cli('demo');
  assert.equal(demo.status, 0);
  assert.ok(readFileSync('README.md', 'utf8').includes('```text\n' + demo.stdout + '```'));
  const agent = JSON.parse(readFileSync('agents.json'));
  const help = JSON.parse(cli(...agent.commands.discover).stdout);
  assert.equal(agent.schemaVersion, help.schemaVersion);
  assert.equal(agent.version, help.version);
  assert.equal(agent.defaultContextCharacters, 0);
  assert.ok(agent.offline);
});

test('the public entry points expose only documented runtime exports', async () => {
  assert.deepEqual(Object.keys(await import('kvbreak')).sort(), [
    'PRICE_TABLE',
    'PROVIDER_SPECS',
    'RULES',
    'SCHEMA_VERSION',
    'classifyBreak',
    'diffRequests',
    'estimateTokens',
    'scanJsonl',
  ]);
  assert.deepEqual(Object.keys(await import('kvbreak/canonical')).sort(), [
    'canonicalizeRequest',
    'detectKeyOrderOnlyDiff',
    'stableStringify',
  ]);
});
