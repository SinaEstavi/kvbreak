import type { Provider } from './data/provider-specs.js';
import { isObject } from './json.js';

function count(v: unknown): number | null {
  return typeof v === 'number' && v >= 0 && Number.isSafeInteger(v) ? v : null;
}

export interface Observed {
  basis: 'observed';
  cachedTokens: number | null;
  totalInputTokens: number | null;
  hitRatio: number | null;
  creationTokens?: number | null;
  uncachedTokens?: number | null;
}

export function usage(provider: Provider, response: unknown): Observed | undefined {
  if (!isObject(response)) return;
  const metadata = provider === 'gemini' && isObject(response.usageMetadata);
  const u = metadata ? response.usageMetadata : response.usage;
  if (!isObject(u)) return;
  let cached: number | null;
  let total: number | null;
  let extras = {};
  if (provider === 'anthropic') {
    cached = count(u.cache_read_input_tokens);
    const created = count(u.cache_creation_input_tokens);
    const input = count(u.input_tokens);
    extras = { creationTokens: created, uncachedTokens: input };
    total =
      cached === null || input === null || created === null ? null : count(cached + input + created);
  } else if (provider === 'openai') {
    const chat = 'prompt_tokens' in u || 'prompt_tokens_details' in u;
    const details = chat ? u.prompt_tokens_details : u.input_tokens_details;
    cached = isObject(details) ? count(details.cached_tokens) : null;
    total = count(chat ? u.prompt_tokens : u.input_tokens);
  } else {
    cached = count(metadata ? u.cachedContentTokenCount : u.total_cached_tokens);
    total = count(metadata ? u.promptTokenCount : u.total_input_tokens);
  }
  const hitRatio = total && cached !== null && cached <= total ? cached / total : null;
  return { basis: 'observed', cachedTokens: cached, totalInputTokens: total, hitRatio, ...extras };
}
