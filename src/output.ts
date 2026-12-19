import type { Report } from './diff.js';
import { SCHEMA_VERSION } from './metrics.js';

export const help = {
  schemaVersion: SCHEMA_VERSION,
  name: 'kvbreak',
  version: '0.1.0',
  purpose: 'Find prompt-cache breaks offline. Excerpts are off by default.',
  commands: [
    'kvbreak diff <prev.json> <next.json> [options]',
    'kvbreak scan <log.jsonl> [options] [--max-line-bytes N]',
    'kvbreak explain <RULE-ID>',
    'kvbreak check-data [--max-age-days 60]',
    'kvbreak demo [--format text|json]',
    'kvbreak --help [--json]',
    'kvbreak --version',
  ],
  options: [
    '--provider auto|anthropic|openai|gemini',
    '--format text|json',
    '--prices <table.json>',
    '--show-context N    Reveal 1–80 characters per side. May expose private data.',
    '--fail-on break|warn    Default break',
  ],
  exits: {
    0: 'below threshold',
    1: 'threshold reached or stale data',
    2: 'invalid arguments, input or I/O',
  },
};

export function helpText(): string {
  return [
    help.purpose,
    '',
    ...help.commands,
    '',
    'Diff and scan options',
    ...help.options,
    '',
    ...Object.entries(help.exits).map(([n, note]) => n + '  ' + note),
  ].join('\n');
}

function signed(n: number) {
  return (n > 0 ? '+' : '') + n;
}

export function formatReport(r: Report): string {
  const { prefix, estimated: e, observed: o } = r;
  const lines = r.findings.map(f =>
    [f.severity, f.id, f.path, f.invalidated.length ? f.invalidated.join(' → ') : f.tier].join('  '),
  );
  if (!lines.length) lines.push('clean');
  const pos = prefix.byteOffset === null ? 'no byte divergence' : 'byte ' + prefix.byteOffset;
  lines.push(
    r.provider +
      '  ' +
      pos +
      '  ' +
      signed(prefix.byteDelta) +
      ' B  ' +
      (prefix.before ? prefix.before + ' → ' : '') +
      prefix.after,
  );
  const usd = e.lostReadUsd === null ? 'unpriced' : '$' + e.lostReadUsd.toFixed(9);
  const lost = e.lostReadTokens === null ? 'read loss unknown' : e.lostReadTokens + ' lost read tokens';
  const floor = e.minimumTokens === null ? '' : '  floor ' + e.minimumTokens;
  lines.push(
    'estimated  ' +
      e.sharedTokens +
      ' shared tokens' +
      floor +
      '  delta ' +
      signed(e.tokenDelta) +
      ' tokens  ' +
      lost +
      '  ' +
      usd,
  );
  if (o) {
    const ratio = o.hitRatio === null ? 'unknown' : (100 * o.hitRatio).toFixed(2) + '%';
    lines.push(
      'observed  ' +
        (o.cachedTokens ?? '?') +
        '/' +
        (o.totalInputTokens ?? '?') +
        ' input tokens cached  ' +
        ratio,
    );
  }
  if (r.context) lines.push('before  ' + r.context.before, 'after   ' + r.context.after);
  return lines.join('\n');
}
