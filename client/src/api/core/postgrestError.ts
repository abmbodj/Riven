/** Shape of an error returned by supabase-js for PostgREST queries and RPCs. */
export type PostgrestErrorLike = {
  message?: string;
  code?: string;
  details?: string;
  hint?: string;
};

export type PostgrestRequestError = Error & {
  code?: string;
  details?: string;
  hint?: string;
  status: number;
};

const STATUS_BY_CODE: Record<string, number> = {
  PGRST301: 401, // JWT expired / invalid
  '42501': 403, // RLS or privilege denied
  '23505': 400, // unique violation
  '23514': 400, // check violation
  '22P02': 400, // invalid text representation
};

/**
 * Throws a PostgREST error as an Error carrying the PostgREST fields and an HTTP-like
 * status the UI already understands (401/403 trigger re-auth handling).
 */
export function throwPostgrestError(error: PostgrestErrorLike): never {
  const code = error.code;
  throw Object.assign(new Error(error.message || 'Supabase query failed'), {
    code,
    details: error.details,
    hint: error.hint,
    status: (code && STATUS_BY_CODE[code]) || 500,
  }) satisfies PostgrestRequestError;
}
