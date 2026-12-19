import { PROVIDER_SPECS, type Provider, type Tier } from './data/provider-specs.js';
import { stableStringify, type Canonical, type Difference } from './projection.js';

export type Severity = 'break' | 'warn' | 'info';
const anthropic = PROVIDER_SPECS.anthropic.sourceUrl;
const openai = PROVIDER_SPECS.openai.sourceUrl;
const gemini = PROVIDER_SPECS.gemini.sourceUrl;

function rule(
  severity: Severity,
  explain: string,
  sources: Partial<Record<Provider, string>> = { anthropic, openai, gemini },
) {
  return { severity, explain, sources };
}

export const RULES = {
  'KV-KEY-ORDER': rule(
    'break',
    'Equivalent objects have different key order. Anthropic documents ordering for tool_use keys. Serialize consistently. Other providers may normalise keys.',
  ),
  'KV-VOLATILE-TIMESTAMP': rule(
    'break',
    'A changing timestamp precedes reusable content. Move the clock value to the final user turn.',
  ),
  'KV-VOLATILE-ID': rule(
    'break',
    'A request identifier or nonce changed. Keep tracing metadata outside the shared prompt.',
  ),
  'KV-TOOL-REORDER': rule(
    'break',
    'The same tools appear in a different order. Use a stable tool list.',
  ),
  'KV-TOOL-MUTATION': rule(
    'break',
    'A tool was added, removed or edited. Reuse one schema per workload.',
  ),
  'KV-SYSTEM-EDIT': rule(
    'break',
    'System instructions changed. Put per-turn details after the stable instructions.',
  ),
  'KV-MEDIA-CHANGE': rule(
    'break',
    'An attachment changed. Reuse identical media and detail settings for the stable prefix.',
  ),
  'KV-PREFIX-INSERTION': rule(
    'break',
    'History diverged. Preserve earlier blocks and append new turns at the end.',
  ),
  'KV-MODEL-SWITCH': rule(
    'break',
    'The model changed. Compare requests within one model and deployment.',
  ),
  'KV-PARAM-INVALIDATE': rule(
    'break',
    'A tool choice or thinking setting changed. Anthropic invalidates message blocks. An OpenAI tool_choice change is advisory.',
    { anthropic, openai },
  ),
  'KV-ANTH-MAX-BREAKPOINTS': rule(
    'break',
    'More than four cache controls including automatic caching. Consolidate breakpoints.',
    { anthropic },
  ),
  'KV-ANTH-TTL-ORDER': rule(
    'break',
    'A one-hour breakpoint follows a five-minute one. Put longer lifetimes first.',
    { anthropic },
  ),
  'KV-ANTH-LOOKBACK': rule(
    'warn',
    'The gap exceeds 20 blocks. Place a breakpoint at the reusable boundary.',
    { anthropic },
  ),
  'KV-MIN-PREFIX-FLOOR': rule(
    'warn',
    'Estimated reusable prefix below model floor. Check vendor token counts before relying on reads.',
  ),
  'KV-CACHE-KEY-DRIFT': rule(
    'warn',
    'Routing key, retention or cache reference changed. Verify session continuity and intended rotation.',
    { openai, gemini },
  ),
  'KV-GEM-TAIL-REPROCESS': rule(
    'warn',
    'Gemini 4 may reprocess the previous 2,050 tokens at standard input rates. Include output, thinking and tool results when checking the turn size.',
    { gemini },
  ),
  'KV-OBSERVED-DROP': rule(
    'warn',
    'Cache reads fell by at least half despite a stable prefix. Check expiry, eviction and routing. Usage does not identify the cause.',
  ),
} as const;
export type RuleId = keyof typeof RULES;

export interface Finding {
  id: RuleId;
  severity: Severity;
  sourceUrl: string;
  basis: 'estimated' | 'observed';
  tier: Tier;
  path: string;
  invalidated: readonly Tier[];
}

export function severityFor(id: RuleId, provider: Provider): Severity {
  return id === 'KV-PARAM-INVALIDATE' && provider === 'openai' ? 'warn' : RULES[id].severity;
}

export function finding(id: RuleId, req: Canonical, index: number, path: string): Finding {
  const { provider, tiers } = req;
  const severity = severityFor(id, provider);
  const sourceUrl = RULES[id].sources[provider];
  if (!sourceUrl) throw Error('Missing provider source');
  return {
    id,
    severity,
    sourceUrl,
    basis: id === 'KV-OBSERVED-DROP' ? 'observed' : 'estimated',
    tier: tiers[index]!,
    path,
    invalidated: severity === 'break' ? tiers.slice(index) : [],
  };
}

const timestamp =
  /\b(?:\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?|\d{1,2} [A-Z][a-z]{2} \d{4} \d\d:\d\d(?::\d\d)?(?: [+-]\d{4}| GMT| UTC)?|[12]\d{9}(?:\d{3})?)\b/gi;
const nonce =
  /\b(?:[a-f\d]{8}-[a-f\d]{4}-[47][a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}|(?:trace|req(?:uest)?)[-_ ]?(?:id)?[=:_ -]{1,4}[\w-]{3,}|[a-f\d]{16,})\b/gi;

// Compare every occurrence without allocating a match array for a long prompt.
function* values(text: string, pattern: RegExp) {
  for (const [value] of text.matchAll(pattern)) {
    if (pattern === nonce && /^[a-f0-9]+$/i.test(value)) {
      const alphabet = new Set<string>();
      for (const char of value) {
        alphabet.add(char.toLowerCase());
        if (alphabet.size >= 6) break;
      }
      if (alphabet.size < 6) continue;
    }
    yield value;
  }
}

function changedMatch(a: string, b: string, pattern: RegExp): boolean {
  const left = values(a, pattern);
  const right = values(b, pattern);
  for (const value of left) {
    if (right.next().value !== value) return true;
  }
  return !right.next().done;
}

function reordered(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  const keys = (tools: unknown[]) => tools.map(stableStringify).sort();
  const right = keys(b);
  return keys(a).every((v, i) => v === right[i]);
}

export function classifyChange(tier: Tier, change: Difference, tools?: readonly unknown[]): RuleId {
  if (change.keyOrder) return 'KV-KEY-ORDER';
  if (tier === 'tools' && tools && reordered(tools[0], tools[1])) return 'KV-TOOL-REORDER';
  if (change.media) return 'KV-MEDIA-CHANGE';
  const scalar = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
  const a = scalar(change.before);
  const b = scalar(change.after);
  if (changedMatch(a, b, timestamp)) return 'KV-VOLATILE-TIMESTAMP';
  if (changedMatch(a, b, nonce) || /^(?:trace|req(?:uest)?)[_-]?id$/i.test(change.field))
    return 'KV-VOLATILE-ID';
  if (tier === 'tools') return 'KV-TOOL-MUTATION';
  return ['system', 'instructions', 'system_instruction', 'systemInstruction'].includes(tier)
    ? 'KV-SYSTEM-EDIT'
    : 'KV-PREFIX-INSERTION';
}
