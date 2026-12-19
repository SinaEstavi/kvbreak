import {
  appended, canonicalizeRequest, firstChange, type Canonical, type Selection,
} from './projection.js';
import { isObject } from './json.js';
import { gemini4, minimum, PROVIDER_SPECS } from './data/provider-specs.js';
import { PRICE_TABLE, validatePrices, type Price } from './data/prices.js';
import {
  SCHEMA_VERSION,
  boundary,
  cost,
  eligible,
  encode,
  excerpt,
  sharedBytes,
  tokenCount,
} from './metrics.js';
import { usage } from './usage.js';
import { breakpoints } from './anthropic.js';
import { classifyChange, finding, type Finding, type RuleId } from './rules.js';

export interface Options {
  provider?: Selection;
  showContext?: number;
  prices?: readonly Price[];
}

export function validateOptions(options: Options): void {
  const provider = options.provider ?? 'auto';
  if (provider !== 'auto' && !Object.hasOwn(PROVIDER_SPECS, provider)) throw Error('Unknown provider');
  const n = options.showContext ?? 0;
  if (!Number.isInteger(n) || n < 0 || n > 80) throw Error('Invalid context length');
  if (options.prices !== undefined) validatePrices(options.prices);
}

function serverPrefix({ provider, raw, tiers }: Canonical) {
  for (const key of PROVIDER_SPECS[provider].references) {
    if (tiers[2] !== (key === 'cachedContent' ? 'contents' : 'input')) continue;
    const value = raw[key];
    const id = key === 'conversation' && isObject(value) ? value.id : value;
    if (typeof id === 'string' && id.trim()) return { key, id };
  }
  return undefined;
}

export function prepare(value: unknown, options: Options, response?: unknown) {
  const req = canonicalizeRequest(value, options.provider);
  const encoded = encode(req);
  const floor = minimum(req.provider, req.model);
  const marks =
    req.provider === 'anthropic'
      ? breakpoints(req, floor, encoded.tokens)
      : { findings: [], limit: encoded.tokens };
  const ref = serverPrefix(req);
  return { req, ...encoded, floor, ...marks, ref, observed: usage(req.provider, response) };
}

export type Prepared = ReturnType<typeof prepare>;

function staticBytes({ parts }: Prepared) {
  return Buffer.byteLength(parts[0]!) + 1 + Buffer.byteLength(parts[1]!);
}

function changes(prev: Prepared, next: Prepared) {
  const { tiers, provider, raw, model } = next.req;
  const findings: Finding[] = [];
  let cutoff = next.bytes.length;
  const switched = prev.req.model !== model || prev.req.provider !== provider;
  if (switched) {
    findings.push(finding('KV-MODEL-SWITCH', next.req, 0, '$.model'));
    cutoff = 0;
  }
  const { parameters, routing } = PROVIDER_SPECS[provider];
  for (const key of parameters) {
    if (JSON.stringify(prev.req.raw[key]) === JSON.stringify(raw[key])) continue;
    const hit = finding('KV-PARAM-INVALIDATE', next.req, 2, '$.' + key);
    findings.push(hit);
    if (hit.severity === 'break') cutoff = Math.min(cutoff, staticBytes(next));
  }
  function drift(key: string) {
    findings.push(finding('KV-CACHE-KEY-DRIFT', next.req, 2, '$.' + key));
    cutoff = 0;
  }
  for (const key of routing) {
    if (JSON.stringify(prev.req.raw[key]) !== JSON.stringify(raw[key])) drift(key);
  }
  // Chain IDs normally rotate. Only durable resource IDs identify the same prefix across turns.
  const before = prev.ref;
  const after = next.ref;
  if (before && !after && prev.req.provider === provider) drift(before.key);
  if (
    after &&
    before?.key === after.key &&
    before.id !== after.id &&
    (after.key === 'conversation' || after.key === 'cachedContent')
  ) {
    drift(after.key);
  }

  let extension = false;
  for (const [i, tier] of tiers.entries()) {
    if (i === 2 && next.ref) continue;
    if (prev.parts[i] === next.parts[i] && prev.req.tiers[i] === tier) continue;
    if (i === 2 && prev.req.tiers[i] === tier && appended(prev.req.values[i], next.req.values[i])) {
      extension = true;
      continue;
    }
    const change = firstChange(prev.req, next.req, i);
    if (!change) {
      findings.push(finding(i === 1 ? 'KV-SYSTEM-EDIT' : 'KV-PREFIX-INSERTION', next.req, i, '$.' + tier));
      cutoff = 0;
      continue;
    }
    const id = classifyChange(tier, change, [prev.req.values[0], next.req.values[0]]);
    findings.push(finding(id, next.req, i, change.path));
  }
  return { findings, extension, switched, cutoff };
}

// A single request is the baseline of a scan. No fictitious first diff or usage.
export function compare(prev: Prepared | undefined, next: Prepared, options: Options) {
  const { req, floor, observed } = next;
  const { tiers, provider } = req;
  const offset = prev ? sharedBytes(prev.bytes, next.bytes) : next.bytes.length;
  const equal = !!prev && offset === prev.bytes.length && offset === next.bytes.length;
  const { findings, extension, switched, cutoff } = prev
    ? changes(prev, next)
    : { findings: [] as Finding[], extension: false, switched: false, cutoff: next.bytes.length };
  const stable = findings.length === 0;
  // A per-turn delta cannot establish the size or eligibility of the server-held history.
  const unknownPrefix = next.ref && (switched || !findings.some(f => f.severity === 'break'));
  const delta = next.tokens - (prev?.tokens ?? next.tokens);
  // Content can be identical even when a routing or model change puts reuse at risk.
  const shared =
    prev && stable && extension
      ? prev.tokens
      : tokenCount(next.bytes.subarray(0, boundary(next.bytes, offset)));
  let limit = Math.min(next.limit, prev?.limit ?? next.limit);
  if (next.ref && !unknownPrefix && prev) {
    // Even on a visible break, the per-turn input is not part of the static prefix.
    limit = Math.min(
      tokenCount(prev.bytes.subarray(0, staticBytes(prev))),
      tokenCount(next.bytes.subarray(0, staticBytes(next))),
    );
  }
  const allowed = cutoff < offset ? tokenCount(next.bytes.subarray(0, cutoff)) : shared;
  const candidate = Math.min(allowed, limit);
  const tail = PROVIDER_SPECS.gemini.tail;
  const shortTurn = provider === 'gemini' && gemini4(req.model) && extension && stable && delta < tail;
  const eligiblePrefix = eligible(provider, candidate, floor);
  const reusable = shortTurn ? Math.max(0, eligiblePrefix - tail) : eligiblePrefix;
  const lost =
    !prev || switched || unknownPrefix || floor === null || limit === 0
      ? null
      : Math.max(0, eligible(provider, limit, floor) - reusable);

  findings.push(...next.findings);
  if (
    !unknownPrefix &&
    floor !== null &&
    shared < floor &&
    !findings.some(f => f.id === 'KV-MIN-PREFIX-FLOOR')
  ) {
    const cause = findings[0];
    const tier = cause ? tiers.indexOf(cause.tier) : 2;
    findings.push(finding('KV-MIN-PREFIX-FLOOR', req, tier, cause?.path ?? '$.' + tiers[2]));
  }
  if (shortTurn) findings.push(finding('KV-GEM-TAIL-REPROCESS', req, 2, '$.' + tiers[2]));
  const prior = prev?.observed?.cachedTokens;
  const current = observed?.cachedTokens;
  if (stable && prior != null && prior > 0 && current != null && current <= prior / 2) {
    findings.push(
      finding(
        'KV-OBSERVED-DROP',
        req,
        2,
        '$.response.' + (provider === 'gemini' && tiers[2] === 'contents' ? 'usageMetadata' : 'usage'),
      ),
    );
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    provider,
    findings,
    prefix: {
      byteOffset: !prev || equal ? null : offset,
      byteDelta: next.bytes.length - (prev?.bytes.length ?? next.bytes.length),
      before: prev?.hash ?? null,
      after: next.hash,
    },
    estimated: {
      basis: 'estimated' as const,
      inputTokens: next.tokens,
      tokenDelta: delta,
      sharedTokens: shared,
      minimumTokens: floor,
      reusableTokens: unknownPrefix || floor === null ? null : reusable,
      lostReadTokens: lost,
      lostReadUsd: cost(req, lost, options.prices ?? PRICE_TABLE),
    },
    ...(observed ? { observed } : {}),
    ...(prev && !equal && options.showContext
      ? {
          context: {
            before: excerpt(prev.bytes, offset, options.showContext),
            after: excerpt(next.bytes, offset, options.showContext),
          },
        }
      : {}),
  };
}

export type Report = ReturnType<typeof compare>;

export function diffRequests(previous: unknown, next: unknown, options: Options = {}): Report {
  options = { ...options };
  validateOptions(options);
  return compare(prepare(previous, options), prepare(next, options), options);
}

export function classifyBreak(previous: unknown, next: unknown, options: Options = {}): RuleId | null {
  const report = diffRequests(previous, next, options);
  return report.findings.find(f => f.severity === 'break')?.id ?? null;
}
