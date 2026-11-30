// Read helpers: return a default for network/server errors, but re-throw auth errors
// (401/403) so session expiry is still handled by the caller.

const statusOf = (err: unknown): unknown =>
  err !== null && typeof err === 'object' ? Reflect.get(err, 'status') : undefined;

const messageOf = (err: unknown): unknown =>
  (err !== null && typeof err === 'object' ? Reflect.get(err, 'message') : undefined) || err;

const isAuthError = (err: unknown) => statusOf(err) === 401 || statusOf(err) === 403;

export async function safeFetchArray<T>(promise: Promise<T[] | unknown>): Promise<T[]> {
  try {
    const data = await promise;
    return Array.isArray(data) ? data : [];
  } catch (err) {
    if (isAuthError(err)) throw err;
    console.error('[authApi] Fetch failed (returning []):', messageOf(err));
    return [];
  }
}

type EmptyObject = Record<string, never>;

export function safeFetchObject<T>(promise: Promise<T | null | undefined>): Promise<T | EmptyObject>;
export function safeFetchObject<T, D>(promise: Promise<T | null | undefined>, defaultVal: D): Promise<T | D>;
export async function safeFetchObject(promise: Promise<unknown>, defaultVal: unknown = {}): Promise<unknown> {
  try {
    const data = await promise;
    return data || defaultVal;
  } catch (err) {
    if (isAuthError(err)) throw err;
    console.error('[authApi] Fetch failed (returning default):', messageOf(err));
    return defaultVal;
  }
}
