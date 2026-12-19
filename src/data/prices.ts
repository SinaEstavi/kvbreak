import { PROVIDER_SPECS, type Provider } from './provider-specs.js';
import { isObject } from '../json.js';

export interface Price {
  provider: Provider;
  model: string;
  inputPerMillion: number;
  cachedPerMillion: number;
  asOf: string;
  sourceUrl: string;
}

const asOf = '2026-12-19';
const claude = 'https://platform.claude.com/docs/en/about-claude/pricing';
const google = 'https://ai.google.dev/gemini-api/docs/pricing';

export const PRICE_TABLE: readonly Price[] = [
  {
    provider: 'openai',
    model: 'gpt-4.1',
    inputPerMillion: 2,
    cachedPerMillion: 0.5,
    asOf,
    sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-4.1',
  },
  {
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputPerMillion: 0.15,
    cachedPerMillion: 0.075,
    asOf,
    sourceUrl: 'https://openai.com/index/api-prompt-caching/',
  },
  {
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    inputPerMillion: 3,
    cachedPerMillion: 0.3,
    asOf,
    sourceUrl: claude,
  },
  {
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    inputPerMillion: 3,
    cachedPerMillion: 0.3,
    asOf,
    sourceUrl: claude,
  },
  {
    provider: 'gemini',
    model: 'gemini-4-neon',
    inputPerMillion: 3,
    cachedPerMillion: 0.15,
    asOf,
    sourceUrl: google,
  },
  {
    provider: 'gemini',
    model: 'gemini-4-carbon',
    inputPerMillion: 4,
    cachedPerMillion: 0.2,
    asOf,
    sourceUrl: google,
  },
];

const domains = {
  openai: ['developers.openai.com', 'openai.com'],
  gemini: ['ai.google.dev', 'aistudio.google.com'],
  anthropic: ['platform.claude.com'],
};

function validDate(date: string): boolean {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().startsWith(date)
  );
}

export function validatePrices(rows: unknown): asserts rows is Price[] {
  if (!Array.isArray(rows) || !rows.length) throw Error('Invalid prices');
  const seen = new Set<string>();
  for (const row of rows) {
    if (
      !isObject(row) ||
      typeof row.provider !== 'string' ||
      !Object.hasOwn(domains, row.provider) ||
      typeof row.model !== 'string' ||
      !row.model.trim() ||
      typeof row.asOf !== 'string' ||
      !validDate(row.asOf) ||
      typeof row.sourceUrl !== 'string' ||
      URL.parse(row.sourceUrl)?.protocol !== 'https:' ||
      typeof row.inputPerMillion !== 'number' ||
      typeof row.cachedPerMillion !== 'number' ||
      !Number.isFinite(row.inputPerMillion) ||
      !Number.isFinite(row.cachedPerMillion) ||
      row.cachedPerMillion < 0 ||
      row.inputPerMillion < row.cachedPerMillion
    ) {
      throw Error('Invalid prices');
    }
    const id = row.provider + '/' + row.model;
    if (seen.has(id)) throw Error('Duplicate price');
    seen.add(id);
  }
}

export function checkData(days = 60, now = new Date(), prices = PRICE_TABLE): boolean {
  validatePrices(prices);
  const today = Date.parse(now.toISOString().slice(0, 10));
  const fresh = (provider: Provider, date: string, source: string) => {
    const age = (today - Date.parse(date)) / 86_400_000;
    const url = URL.parse(source);
    return (
      validDate(date) &&
      age >= 0 &&
      age <= days &&
      url?.protocol === 'https:' &&
      domains[provider].includes(url.hostname) &&
      url.pathname !== '/'
    );
  };
  return (
    prices.every(row => fresh(row.provider, row.asOf, row.sourceUrl)) &&
    Object.entries(PROVIDER_SPECS).every(([key, row]) =>
      fresh(key as Provider, row.asOf, row.sourceUrl),
    ) &&
    fresh('openai', PROVIDER_SPECS.openai.asOf, PROVIDER_SPECS.openai.incrementSourceUrl)
  );
}
