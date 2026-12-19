import { PROVIDER_SPECS } from './data/provider-specs.js';
import { isObject } from './json.js';
import { estimateTokens } from './metrics.js';
import { finding, type Finding, type RuleId } from './rules.js';
import type { Canonical } from './canonical.js';

// Count provider blocks, never nested schema properties named "cache_control".
export function breakpoints(req: Canonical, floor: number | null, total: number) {
  const { tiers, raw } = req;
  const { maxBreakpoints, lookback } = PROVIDER_SPECS.anthropic;
  const findings: Finding[] = [];
  const seen = new Set<RuleId>();
  let blocks = 0;
  let previous = 0;
  let controls = 0;
  let short = false;
  let prefixTokens = 0;
  let last = 0;

  function mark(control: unknown, tier: number, path: string, tokens: number) {
    if (!isObject(control)) return;
    const emit = (id: RuleId) => {
      if (seen.has(id)) return;
      seen.add(id);
      findings.push(finding(id, tiers, tier, path));
    };
    if (++controls > maxBreakpoints) emit('KV-ANTH-MAX-BREAKPOINTS');
    if (control.ttl === '1h' && short) emit('KV-ANTH-TTL-ORDER');
    if (control.ttl !== '1h') short = true;
    if (blocks - previous > lookback) emit('KV-ANTH-LOOKBACK');
    if (floor !== null && tokens < floor) emit('KV-MIN-PREFIX-FLOOR');
    previous = blocks;
    last = tokens;
  }

  function block(value: unknown, tier: number, path: string) {
    blocks++;
    prefixTokens += estimateTokens(JSON.stringify(value) + ',');
    if (isObject(value) && isObject(value.cache_control)) {
      mark(value.cache_control, tier, path + '.cache_control', Math.min(total, prefixTokens));
    }
  }

  function visit(value: unknown, tier: number, path: string) {
    if (Array.isArray(value)) {
      value.forEach((v, i) => block(v, tier, path + '[' + i + ']'));
    } else if (value !== undefined && value !== null) block(value, tier, path);
  }
  visit(raw.tools, 0, '$.tools');
  visit(raw.system, 1, '$.system');
  if (Array.isArray(raw.messages)) {
    raw.messages.forEach((m, i) => {
      if (isObject(m)) visit(m.content, 2, '$.messages[' + i + '].content');
    });
  }
  mark(raw.cache_control, 2, '$.cache_control', total);
  return { findings, limit: controls ? last : 0 };
}
