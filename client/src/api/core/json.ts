// Narrowing helpers for JSON from the API (authFetch / edgeFunctionFetch return `unknown`:
// endpoints answer with objects, arrays or nothing).
export type JsonRecord = Record<string, unknown>;

export const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const asRecord = (value: unknown): JsonRecord => (isRecord(value) ? value : {});

export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** A non-empty string field, or null. */
export const readString = (value: unknown, key: string): string | null => {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === 'string' && field ? field : null;
};
