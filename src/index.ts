import { RULES } from './rules.js';
import { PROVIDER_SPECS } from './data/provider-specs.js';
import { PRICE_TABLE } from './data/prices.js';

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}

deepFreeze(RULES);
deepFreeze(PROVIDER_SPECS);
deepFreeze(PRICE_TABLE);

export { diffRequests, classifyBreak, type Options, type Report } from './diff.js';
export { scanJsonl, type ScanOptions, type ScanRecord } from './scan.js';
export { RULES, PROVIDER_SPECS, PRICE_TABLE };
export type { Finding, RuleId, Severity } from './rules.js';
export { estimateTokens, SCHEMA_VERSION } from './metrics.js';
export type { Observed } from './usage.js';
export type { Provider, Tier } from './data/provider-specs.js';
export type { Price } from './data/prices.js';
