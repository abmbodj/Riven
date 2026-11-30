const ALLOWED_ORIGINS = [
  Deno.env.get('FRONTEND_URL'),
  Deno.env.get('CLIENT_URL'),
  ...(Deno.env.get('ALLOWED_ORIGINS') || '').split(','),
  'https://riven.rocks',
  'https://www.riven.rocks',
  'https://rivenos.com',
  'https://www.rivenos.com',
  'capacitor://localhost',
  'ionic://localhost',
  'http://localhost:5173',
  'http://localhost:3000',
].filter(Boolean).map((o) => (o as string).trim().replace(/\/+$/, '')) as string[];

const DEFAULT_ALLOWED_HEADERS = [
  'authorization',
  'x-client-info',
  'x-supabase-auth',
  'apikey',
  'content-type',
  'x-warmup',
];

const isLocalOrigin = (origin: string) => (
  /^https?:\/\/localhost(?::\d+)?$/i.test(origin)
  || /^https?:\/\/127\.0\.0\.1(?::\d+)?$/i.test(origin)
);

const buildAllowedHeaders = (req?: Request) => {
  const requestedHeaders = (req?.headers?.get('access-control-request-headers') ?? '')
    .split(',')
    .map((header) => header.trim().toLowerCase())
    .filter(Boolean);

  return Array.from(new Set([
    ...DEFAULT_ALLOWED_HEADERS,
    ...requestedHeaders,
  ])).join(', ');
};

export function getCorsHeaders(req?: Request): Record<string, string> {
  const origin = (req?.headers?.get('origin') ?? '').replace(/\/+$/, '');
  // RIV-031: no wildcard on a shared hosting domain (any attacker subdomain would match).
  // Preview deploys can be allowed explicitly via the ALLOWED_ORIGINS env var.
  const isAllowed =
    ALLOWED_ORIGINS.some((o) => origin === o) ||
    origin.endsWith('.riven.rocks') ||
    isLocalOrigin(origin) ||
    origin === 'capacitor://localhost' ||
    origin === 'ionic://localhost';

  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': buildAllowedHeaders(req),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Expose-Headers': 'Content-Type',
    'Vary': 'Origin',
  };

  if (!origin) {
    // No Origin header (server-to-server / same-origin): CORS is not enforced by the
    // browser. Echo * for backward compatibility with non-browser callers.
    headers['Access-Control-Allow-Origin'] = '*';
  } else if (isAllowed) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  // RIV-031: a disallowed browser origin gets NO Access-Control-Allow-Origin header,
  // so the browser blocks the response rather than receiving a permissive '*'.

  return headers;
}

/** @deprecated Use getCorsHeaders(req) for origin-aware CORS. Kept for backward compat. */
export const corsHeaders = getCorsHeaders();

export type RequestError = Error & {
  status?: number;
  statusCode?: number;
  canWatchAd?: boolean;
  code?: string;
};

/**
 * Reads a field from a thrown value without assuming its shape: `error?.[key]` for
 * objects, undefined otherwise. Catch variables are `unknown` in TypeScript.
 */
export const errorField = (error: unknown, key: 'message' | 'status' | 'statusCode'): unknown =>
  error !== null && typeof error === 'object' ? Reflect.get(error, key) : undefined;

export const normalizeRequestError = (error: unknown): RequestError => {
  if (error instanceof Error) {
    return error as RequestError;
  }

  const normalized = new Error('Unknown server error') as RequestError;

  if (typeof error === 'string' && error.trim()) {
    normalized.message = error;
    return normalized;
  }

  if (error && typeof error === 'object') {
    const maybeError = error as {
      message?: unknown;
      status?: unknown;
      statusCode?: unknown;
      canWatchAd?: unknown;
      code?: unknown;
    };

    if (typeof maybeError.message === 'string' && maybeError.message.trim()) {
      normalized.message = maybeError.message;
    }

    if (typeof maybeError.status === 'number') {
      normalized.status = maybeError.status;
    }

    if (typeof maybeError.statusCode === 'number') {
      normalized.statusCode = maybeError.statusCode;
    }

    if (typeof maybeError.canWatchAd === 'boolean') {
      normalized.canWatchAd = maybeError.canWatchAd;
    }

    if (typeof maybeError.code === 'string') {
      normalized.code = maybeError.code;
    }
  }

  return normalized;
};

export const jsonResponse = (body: unknown, init: ResponseInit = {}, req?: Request) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(req ? getCorsHeaders(req) : corsHeaders),
      ...(init.headers ?? {}),
    },
  });
