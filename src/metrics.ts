import { createHash } from 'node:crypto';
import { PROVIDER_SPECS, type Provider } from './data/provider-specs.js';
import type { Canonical } from './canonical.js';
import type { Price } from './data/prices.js';

export const SCHEMA_VERSION = '1.0.0';

// One token per four ASCII bytes, or roughly one per three non-ASCII bytes.
export function estimateTokens(text: string): number {
  return tokenCount(Buffer.from(text));
}

export function tokenCount(bytes: Buffer): number {
  let units = bytes.length * 3;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i]! >= 128) units++;
  }
  return Math.ceil(units / 12);
}

export function encode(req: Canonical) {
  const parts = req.values.map(v => JSON.stringify(v));
  const text = parts.join('\n');
  const bytes = Buffer.from(text);
  const hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  return { bytes, parts, hash, tokens: tokenCount(bytes) };
}

export function sharedBytes(a: Buffer, b: Buffer): number {
  const end = Math.min(a.length, b.length);
  let i = 0;
  while (i < end && a[i] === b[i]) i++;
  return i;
}

// Keep the byte offset exact even when a UTF-8 character differs partway through.
export function boundary(bytes: Buffer, offset: number): number {
  while (offset > 0 && offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset--;
  return offset;
}

export function excerpt(bytes: Buffer, offset: number, limit: number): string {
  const at = boundary(bytes, offset);
  const left = Array.from(bytes.toString('utf8', boundary(bytes, Math.max(0, at - limit * 4)), at));
  const right = Array.from(
    bytes.toString('utf8', at, boundary(bytes, Math.min(bytes.length, at + limit * 4))),
  );
  const start = Math.max(
    0,
    Math.min(left.length - Math.floor(limit / 2), left.length + right.length - limit),
  );
  return left
    .concat(right)
    .slice(start, start + limit)
    .join('')
    .replace(
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      ch => '\\u' + ch.codePointAt(0)!.toString(16).padStart(4, '0'),
    );
}

export function eligible(provider: Provider, tokens: number, floor: number | null): number {
  if (floor === null || tokens < floor) return 0;
  const step = provider === 'openai' ? PROVIDER_SPECS.openai.increment : 1;
  return Math.floor(tokens / step) * step;
}

export function cost(req: Canonical, lost: number | null, prices: readonly Price[]) {
  const model = req.model.replace(/^models\//, '');
  const row = prices.find(p => p.provider === req.provider && p.model === model);
  if (!row || lost === null) return null;
  const usd = (lost * (row.inputPerMillion - row.cachedPerMillion)) / 1e6;
  return Number.isFinite(usd) ? Number(usd.toFixed(9)) : null;
}
