export type Obj = Record<string, unknown>;
export const MAX_BYTES = 10 * 1024 * 1024;

export function isObject(value: unknown): value is Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateJson(value: unknown, depth = 0): void {
  if (value !== null && typeof value === 'object') {
    if (depth >= 64) throw Error('Depth limit exceeded');
    if (Array.isArray(value)) {
      for (const item of value) validateJson(item, depth + 1);
    } else {
      for (const key in value) {
        if (Object.hasOwn(value, key)) validateJson((value as Obj)[key], depth + 1);
      }
    }
  } else if (
    value !== null &&
    typeof value !== 'string' &&
    typeof value !== 'boolean' &&
    !Number.isFinite(value)
  )
    throw Error('Invalid JSON value');
}

export function parseJson(bytes: Uint8Array): unknown {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    validateJson(value);
    return value;
  } catch {
    // Native parse errors can contain the original input.
    throw Error('Invalid JSON or depth limit exceeded');
  }
}
