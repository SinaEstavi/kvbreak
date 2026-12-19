export type Provider = 'anthropic' | 'openai' | 'gemini';
export type Tier =
  | 'tools'
  | 'system'
  | 'messages'
  | 'instructions'
  | 'input'
  | 'system_instruction'
  | 'systemInstruction'
  | 'contents';

const asOf = '2026-12-19';
export const PROVIDER_SPECS = {
  anthropic: {
    asOf,
    sourceUrl: 'https://platform.claude.com/docs/en/build-with-claude/prompt-caching',
    tiers: ['tools', 'system', 'messages'],
    parameters: ['tool_choice', 'thinking'],
    routing: [],
    references: [],
    maxBreakpoints: 4,
    lookback: 20,
    // First matching family wins. Older snapshots retain their historical floor.
    floors: [
      { pattern: /^claude-(?:fable-5|mythos-5|opus-5|sonnet-5-5|haiku-5-5)\b/, tokens: 512 },
      { pattern: /^claude-(?:opus-4-7|mythos-preview|3-5-haiku|3-haiku)\b/, tokens: 2048 },
      { pattern: /^claude-(?:opus-4-[56]|haiku-4-5)\b/, tokens: 4096 },
      { pattern: /^claude-(?:sonnet-4|sonnet-5|opus-4|3-(?:[57]-)?(?:sonnet|opus))\b/, tokens: 1024 },
    ],
  },
  openai: {
    asOf,
    sourceUrl: 'https://developers.openai.com/api/docs/guides/prompt-caching',
    incrementSourceUrl: 'https://openai.com/index/api-prompt-caching/',
    chat: ['tools', 'system', 'messages'],
    responses: ['tools', 'instructions', 'input'],
    parameters: ['tool_choice'],
    routing: ['prompt_cache_key', 'prompt_cache_retention'],
    references: ['previous_response_id', 'conversation'],
    floor: 1024,
    increment: 128,
  },
  gemini: {
    asOf,
    sourceUrl: 'https://ai.google.dev/gemini-api/docs/caching',
    interactions: ['tools', 'system_instruction', 'input'],
    generateContent: ['tools', 'systemInstruction', 'contents'],
    parameters: [],
    routing: [],
    references: ['cachedContent', 'previous_interaction_id'],
    floors: { current: 4096, legacy: 2048 },
    tail: 2050,
  },
} as const;

export function gemini4(model: string): boolean {
  return /^(?:models\/)?gemini-4-(?:carbon|argon|neon|hydrogen)$/i.test(model);
}

export function minimum(provider: Provider, model: string): number | null {
  const { anthropic, openai, gemini } = PROVIDER_SPECS;
  if (provider === 'openai') return openai.floor;
  if (provider === 'anthropic') {
    const id = model.toLowerCase().replaceAll('.', '-');
    return anthropic.floors.find(row => row.pattern.test(id))?.tokens ?? null;
  }
  if (/^(?:models\/)?gemini-2\.5-(?:flash|pro)$/i.test(model)) return gemini.floors.legacy;
  return gemini4(model) || /^(?:models\/)?gemini-3\.(?:[86](?:-flash)?|1(?:-pro-preview)?)$/i.test(model)
    ? gemini.floors.current
    : null;
}
