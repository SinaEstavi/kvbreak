#!/usr/bin/env node
import { once } from 'node:events';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import type { Selection } from './canonical.js';
import { checkData, validatePrices } from './data/prices.js';
import { MAX_BYTES, parseJson } from './json.js';
import { formatReport, help, helpText } from './output.js';
import { severityFor } from './rules.js';
import {
  diffRequests,
  scanJsonl,
  RULES,
  PROVIDER_SPECS,
  SCHEMA_VERSION,
  type Options,
  type Provider,
  type Report,
  type RuleId,
} from './index.js';

async function openRegular(path: string | URL) {
  if (!(await stat(path)).isFile()) throw Error();
  // A FIFO substituted between stat and open must not block the process either.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw Error();
    return { file, size: info.size };
  } catch (err) {
    await file.close();
    throw err;
  }
}

async function readJson(path: string | URL) {
  const { file, size } = await openRegular(path);
  try {
    if (!size || size > MAX_BYTES) throw Error();
    const bytes = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(bytes, offset, size - offset);
      if (!bytesRead) throw Error();
      offset += bytesRead;
    }
    if ((await file.read(Buffer.alloc(1))).bytesRead) throw Error();
    return parseJson(bytes);
  } finally {
    await file.close();
  }
}

function numberFlag(s: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min || n > max) throw Error();
  return n;
}

async function write(text: string) {
  if (!process.stdout.write(text)) await once(process.stdout, 'drain');
}

async function main(args: string[]): Promise<number> {
  if (args.length === 1 && args[0] === '--version') {
    console.log(help.version);
    return 0;
  }
  if (args[0] === '--help' && (args.length === 1 || (args.length === 2 && args[1] === '--json'))) {
    console.log(args.length === 1 ? helpText() : JSON.stringify(help));
    return 0;
  }
  const cmd = args.shift();
  const opt = { type: 'string' } as const;
  const {
    values: flags,
    positionals: files,
    tokens,
  } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      provider: opt,
      format: opt,
      prices: opt,
      'show-context': opt,
      'fail-on': opt,
      'max-line-bytes': opt,
      'max-age-days': opt,
    },
  });
  const keys = Object.keys(flags);
  if (tokens.filter(t => t.kind === 'option').length !== keys.length) throw Error();
  const format = flags.format ?? 'text';
  const json = format === 'json';
  if (!json && format !== 'text') throw Error();

  if (cmd === 'explain') {
    const id = files[0] as RuleId;
    if (files.length !== 1 || keys.length || !Object.hasOwn(RULES, id)) throw Error();
    const rule = RULES[id];
    const sources = Object.entries(rule.sources).map(([provider, url]) =>
      [provider, severityFor(id, provider as Provider), url].join('  '),
    );
    console.log([id, rule.explain, ...sources].join('\n'));
    return 0;
  }
  if (cmd === 'check-data') {
    if (files.length || keys.some(k => k !== 'max-age-days')) throw Error();
    const valid = checkData(numberFlag(flags['max-age-days'] ?? '60', 0));
    console.log(
      valid ? 'Provider specs and prices pass source and date checks.' : 'Stale or invalid data.',
    );
    return valid ? 0 : 1;
  }
  if (cmd === 'demo') {
    if (files.length || keys.some(k => k !== 'format')) throw Error();
    const fixture = (side: string) =>
      readJson(new URL('../fixtures/demo-' + side + '.json', import.meta.url));
    const result = diffRequests(await fixture('before'), await fixture('after'));
    console.log(json ? JSON.stringify(result) : formatReport(result));
    return 0;
  }
  if (
    (cmd !== 'diff' && cmd !== 'scan') ||
    files.length !== (cmd === 'diff' ? 2 : 1) ||
    flags['max-age-days'] !== undefined ||
    (cmd === 'diff' && flags['max-line-bytes'] !== undefined)
  )
    throw Error();
  const provider = flags.provider ?? 'auto';
  const threshold = flags['fail-on'] ?? 'break';
  if (provider !== 'auto' && !Object.hasOwn(PROVIDER_SPECS, provider)) throw Error();
  if (threshold !== 'break' && threshold !== 'warn') throw Error();
  const options: Options = { provider: provider as Selection };
  if (flags['show-context'] !== undefined)
    options.showContext = numberFlag(flags['show-context'], 1, 80);
  if (flags.prices !== undefined) {
    const prices = await readJson(flags.prices);
    validatePrices(prices);
    options.prices = prices;
  }
  const fails = (r: Report) =>
    r.findings.some(f => f.severity === 'break' || (threshold === 'warn' && f.severity === 'warn'));
  if (cmd === 'diff') {
    const result = diffRequests(await readJson(files[0]!), await readJson(files[1]!), options);
    console.log(json ? JSON.stringify(result) : formatReport(result));
    return Number(fails(result));
  }
  const cap = numberFlag(flags['max-line-bytes'] ?? String(MAX_BYTES), 1, MAX_BYTES);
  let failed = false;
  let first = true;
  const { file } = await openRegular(files[0]!);
  const summary = await scanJsonl(file.createReadStream(), {
    ...options,
    maxLineBytes: cap,
    async onRecord(r) {
      failed ||= fails(r);
      if (json) {
        await write(
          (first ? '{"schemaVersion":"' + SCHEMA_VERSION + '","records":[' : ',') + JSON.stringify(r),
        );
      } else await write('line ' + r.line + '  ' + formatReport(r) + '\n');
      first = false;
    },
  });
  if (json) {
    if (first) console.log(JSON.stringify({ schemaVersion: SCHEMA_VERSION, records: [], summary }));
    else await write('],"summary":' + JSON.stringify(summary) + '}\n');
  } else {
    console.log(
      summary.processed +
        ' processed  ' +
        summary.comparisons +
        ' compared  ' +
        summary.malformed +
        ' malformed  ' +
        summary.oversized +
        ' oversized',
    );
  }
  return Number(failed);
}

process.stdout.on('error', () => process.exit(2));
main(process.argv.slice(2))
  .then(code => {
    process.exitCode = code;
  })
  .catch(() => {
    console.error('kvbreak: invalid arguments, input or I/O. See kvbreak --help.');
    process.exitCode = 2;
  });
