import { isDeepStrictEqual } from 'node:util';
import { PROVIDER_SPECS, type Provider, type Tier } from './data/provider-specs.js';
import { isObject, validateJson, type Obj } from './json.js';

export type Selection = Provider | 'auto';
export interface Canonical {
  provider: Provider;
  model: string;
  tiers: readonly Tier[];
  values: readonly unknown[];
  messageOffset: number;
  raw: Obj;
}

export function stableStringify(value: unknown): string {
  validateJson(value);
  return JSON.stringify(value, (_, v: unknown) =>
    isObject(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map(key => [key, v[key]]),
        )
      : v,
  );
}

export function detectKeyOrderOnlyDiff(a: unknown, b: unknown): boolean {
  validateJson(a);
  validateJson(b);
  return isDeepStrictEqual(a, b) && JSON.stringify(a) !== JSON.stringify(b);
}

function infer(r: Obj, model: string): Provider {
  if (
    /^(?:models\/)?gemini-/i.test(model) ||
    'contents' in r ||
    'system_instruction' in r ||
    'previous_interaction_id' in r ||
    'systemInstruction' in r ||
    'cachedContent' in r
  )
    return 'gemini';
  if (/^claude-/i.test(model) || 'system' in r || 'cache_control' in r || 'thinking' in r)
    return 'anthropic';
  if ('input' in r || 'messages' in r || 'instructions' in r || /^gpt-/i.test(model)) return 'openai';
  const tool = Array.isArray(r.tools) && r.tools[0];
  if (isObject(tool)) {
    if ('input_schema' in tool) return 'anthropic';
    if ('functionDeclarations' in tool) return 'gemini';
    if (tool.type === 'function') return 'openai';
  }
  throw Error('Unknown provider');
}

function layout(r: Obj, provider: Provider): readonly [Tier, Tier, Tier] {
  const { anthropic, openai, gemini } = PROVIDER_SPECS;
  if (provider === 'anthropic') return anthropic.tiers;
  if (provider === 'gemini') {
    return 'input' in r || 'system_instruction' in r || 'previous_interaction_id' in r
      ? gemini.interactions
      : gemini.generateContent;
  }
  return 'input' in r || 'instructions' in r ? openai.responses : openai.chat;
}

function validateShape(r: Obj, tiers: readonly Tier[]): void {
  const histories = ['contents', 'messages', 'input'];
  const prompts = ['instructions', 'system_instruction', 'systemInstruction', 'system'];
  if (!tiers.some(key => key in r) && !('cachedContent' in r)) throw Error('Missing prompt');
  if (
    histories.some(key => key in r && key !== tiers[2]) ||
    prompts.some(key => key in r && key !== tiers[1]) ||
    ('system' in r && tiers === PROVIDER_SPECS.openai.chat)
  )
    throw Error('Incompatible API');
  if (['tools', 'contents', 'messages'].some(key => key in r && !Array.isArray(r[key]))) {
    throw Error('Expected array');
  }
  if ('input' in r && typeof r.input !== 'string' && !Array.isArray(r.input) && !isObject(r.input)) {
    throw Error('Invalid input');
  }
  if ('model' in r && typeof r.model !== 'string') throw Error('Invalid model');
}

// These low-level values contain private data. Only projected diagnostics leave the engine.
export function canonicalizeRequest(request: unknown, selection: Selection = 'auto'): Canonical {
  validateJson(request);
  if (!isObject(request)) throw Error('Expected request object');
  const r = request;
  const model = typeof r.model === 'string' ? r.model : '';
  const provider = selection === 'auto' ? infer(r, model) : selection;
  if (!Object.hasOwn(PROVIDER_SPECS, provider)) throw Error('Invalid provider');
  const tiers = layout(r, provider);
  validateShape(r, tiers);

  let system = r[tiers[1]] ?? null;
  let history = r[tiers[2]] ?? [];
  let messageOffset = 0;
  if (provider === 'openai' && tiers[1] === 'system' && Array.isArray(history)) {
    for (const msg of history) {
      if (!isObject(msg) || (msg.role !== 'system' && msg.role !== 'developer')) break;
      messageOffset++;
    }
    system = history.slice(0, messageOffset);
    history = history.slice(messageOffset);
  }
  return { provider, model, tiers, values: [r.tools ?? [], system, history], raw: r, messageOffset };
}

const publicKeys = new Set([
  'tools',
  'function',
  'name',
  'description',
  'parameters',
  'input_schema',
  'properties',
  'required',
  'type',
  'role',
  'content',
  'parts',
  'text',
  'source',
  'data',
  'tool_calls',
  'arguments',
  'input',
  'image_url',
  'url',
  'inlineData',
  'fileData',
  'functionDeclarations',
  'cache_control',
  'ttl',
  'strict',
  'additionalProperties',
  'items',
  'enum',
]);

export interface Difference {
  path: string;
  before: unknown;
  after: unknown;
  keyOrder: boolean;
  media: boolean;
  field: string;
}

function mediaNode(v: unknown): boolean {
  if (typeof v === 'string') return /^data:[^,]{0,256};base64,/i.test(v);
  if (!isObject(v)) return false;
  return (
    (typeof v.type === 'string' &&
      /^(?:input_)?(?:image|audio|file|video|document|image_url|base64)$/.test(v.type)) ||
    [
      'inlineData',
      'fileData',
      'inline_data',
      'file_data',
      'image_url',
      'input_audio',
      'file_id',
      'file_url',
      'base64',
    ].some(k => k in v)
  );
}

// Walk only the first unequal branch. User-defined keys never become output paths.
function locate(
  a: unknown,
  b: unknown,
  path: string,
  offset = 0,
  media = false,
  field = '',
): Difference | undefined {
  if (a === b) return;
  media ||= mediaNode(a) || mediaNode(b);
  const change = { path, before: a, after: b, keyOrder: false, media, field };
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const found = locate(a[i], b[i], path + '[' + (i + offset) + ']', 0, media, field);
      if (found) return found;
    }
    return;
  }
  if (isObject(a) && isObject(b)) {
    const left = Object.keys(a);
    const right = Object.keys(b);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      const key = left[i];
      if (key === undefined || key !== right[i]) return { ...change, keyOrder: isDeepStrictEqual(a, b) };
      const child = path + (publicKeys.has(key) ? '.' + key : '[*]');
      const found = locate(a[key], b[key], child, 0, media, key);
      if (found) return found;
    }
    return;
  }
  return change;
}

export function firstChange(prev: Canonical, next: Canonical, i: number): Difference | undefined {
  const tier = next.tiers[i]!;
  const systemMessages = next.provider === 'openai' && tier === 'system';
  return locate(
    prev.values[i],
    next.values[i],
    '$.' + (systemMessages ? 'messages' : tier),
    tier === 'messages' ? next.messageOffset : 0,
  );
}

export function appended(before: unknown, after: unknown): boolean {
  if (typeof before === 'string' && typeof after === 'string') {
    return after.length > before.length && after.startsWith(before);
  }
  return (
    Array.isArray(before) &&
    Array.isArray(after) &&
    before.length < after.length &&
    before.every((v, i) => JSON.stringify(v) === JSON.stringify(after[i]))
  );
}
