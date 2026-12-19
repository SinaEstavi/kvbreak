import { createReadStream } from 'node:fs';
import { compare, prepare, validateOptions, type Options, type Prepared, type Report } from './diff.js';
import { isObject, MAX_BYTES, parseJson } from './json.js';
import { SCHEMA_VERSION } from './metrics.js';
import type { RuleId } from './rules.js';

type Source = string | AsyncIterable<Uint8Array | string>;
export type ScanRecord = Report & { line: number };

export interface ScanOptions extends Options {
  maxLineBytes?: number;
  onRecord?: (record: ScanRecord) => void | Promise<void>;
}

// readline buffers a whole physical line before emitting it. Discard oversize
// records as bytes arrive instead, including when no final LF ever arrives.
async function* lines(source: Source, cap: number) {
  const stream = typeof source === 'string' ? createReadStream(source) : source;
  const buffer = Buffer.allocUnsafe(cap);
  let size = 0;
  let overflow = false;
  for await (const chunk of stream) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < data.length) {
      const end = data.indexOf(10, start);
      const length = (end === -1 ? data.length : end) - start;
      if (size + length > cap) overflow = true;
      if (!overflow) {
        data.copy(buffer, size, start, start + length);
        size += length;
      }
      if (end < 0) break;
      yield overflow ? null : buffer.subarray(0, size);
      start = end + 1;
      size = 0;
      overflow = false;
    }
  }
  if (overflow || size) yield overflow ? null : buffer.subarray(0, size);
}

function record(bytes: Buffer, options: Options): Prepared {
  const value = parseJson(bytes);
  return isObject(value) && 'request' in value
    ? prepare(value.request, options, value.response)
    : prepare(value, options);
}

export async function scanJsonl(source: Source, options: ScanOptions = {}) {
  // Freeze the privacy choice for the entire scan, including during async callbacks.
  options = { ...options };
  validateOptions(options);
  const cap = options.maxLineBytes ?? MAX_BYTES;
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > MAX_BYTES) throw Error('Invalid line cap');
  const summary = {
    schemaVersion: SCHEMA_VERSION,
    lines: 0,
    processed: 0,
    comparisons: 0,
    malformed: 0,
    oversized: 0,
    rules: {} as Partial<Record<RuleId, number>>,
    estimated: { basis: 'estimated' as const, pricedComparisons: 0, lostReadUsd: null as number | null },
    observed: {
      basis: 'observed' as const,
      samples: 0,
      cachedTokens: 0,
      totalInputTokens: 0,
      hitRatio: null as number | null,
    },
  };
  let prev: Prepared | undefined;
  for await (const bytes of lines(source, cap)) {
    summary.lines++;
    if (!bytes) {
      summary.oversized++;
      prev = undefined;
      continue;
    }
    let next: Prepared;
    try {
      next = record(bytes, options);
    } catch {
      summary.malformed++;
      prev = undefined;
      continue;
    }
    if (prev && prev.req.provider !== next.req.provider) prev = undefined;
    const result = compare(prev, next, options);
    summary.processed++;
    if (prev) summary.comparisons++;
    for (const { id } of result.findings) summary.rules[id] = (summary.rules[id] ?? 0) + 1;
    const { estimated, observed } = summary;
    const usd = result.estimated.lostReadUsd;
    if (usd !== null) {
      estimated.pricedComparisons++;
      estimated.lostReadUsd = Number(((estimated.lostReadUsd ?? 0) + usd).toFixed(9));
    }
    const sample = result.observed;
    if (sample && sample.hitRatio !== null) {
      observed.samples++;
      observed.cachedTokens += sample.cachedTokens!;
      observed.totalInputTokens += sample.totalInputTokens!;
      observed.hitRatio = observed.cachedTokens / observed.totalInputTokens;
    }
    await options.onRecord?.({ line: summary.lines, ...result });
    prev = next;
  }
  return { ...summary, observed: summary.observed.samples ? summary.observed : null };
}
