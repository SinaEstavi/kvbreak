import { test } from 'node:test';
import assert from 'node:assert/strict';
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
    assert.ok(result.stdout.includes(RULES[id].sourceUrl));
    assert.ok(result.stdout.includes(RULES[id].explain));
  }
});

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

test('every bundled row has a primary source, UTC freshness is inclusive', () => {
  for (const row of [...Object.values(PROVIDER_SPECS), ...PRICE_TABLE]) {
    assert.equal(row.asOf, '2026-12-19');
    assert.match(
      row.sourceUrl,
      /^https:\/\/(platform\.claude\.com|developers\.openai\.com|openai\.com|ai\.google\.dev)\//,
    );
  }
  const at = new Date('2026-12-19T23:59:59Z');
  assert.ok(checkData(0, at));
  assert.ok(checkData(60, new Date('2027-02-17')));
  assert.ok(!checkData(60, new Date('2027-02-18')));
  assert.ok(!checkData(60, new Date('2026-12-18')));
  const url = PRICE_TABLE[0].sourceUrl;
  try {
    PRICE_TABLE[0].sourceUrl = 'https://openai.com.invalid/pricing';
    assert.ok(!checkData(60, at));
  } finally {
    PRICE_TABLE[0].sourceUrl = url;
  }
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
