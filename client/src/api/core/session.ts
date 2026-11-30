// Session and transport core for the client API (RIV-025: moved verbatim from authApi.js,
// with types). Owns the stored app token, CSRF priming, the legacy Express fetch wrapper,
// the Supabase session bridge and edge-function calls. authApi.js and the domain modules
// import from here; authApi.js re-exports the public pieces.
import { Capacitor } from '@capacitor/core';
import type { Session } from '@supabase/supabase-js';
import { supabase } from '../../lib/supabaseClient';
import { forEachAuthStorage, getRivenTokenStorage, setAuthPersistenceMode } from '../../lib/authPersistence';
import { isJwtExpired, isSupabaseAccessToken } from '../authApiHelpers.js';
import { readString } from './json';

type JsonObject = Record<string, unknown>;

export type ApiError = Error & { status?: number; code?: unknown; body?: unknown };

const httpError = (message: string, fields: { status?: number; code?: unknown; body?: unknown }): ApiError =>
  Object.assign(new Error(message), fields);

const statusOf = (error: unknown): number =>
  Number(error !== null && typeof error === 'object' ? Reflect.get(error, 'status') : undefined);

const messageOf = (error: unknown): unknown =>
  error !== null && typeof error === 'object' ? Reflect.get(error, 'message') : undefined;

// Authentication API - communicates with server for cross-device sync
// Set VITE_API_URL for the legacy Express server (used only for login/register/2FA bridges)
const normalizeApiBase = (apiBase: unknown): string => {
  const normalized = String(apiBase || '').trim();
  if (!normalized) return normalized;

  if (/^https?:\/\//i.test(normalized)) {
    try {
      const url = new URL(normalized);
      const pathname = url.pathname.replace(/\/+$/, '');
      url.pathname = pathname || '/api';
      return `${url.origin}${url.pathname}${url.search}${url.hash}`;
    } catch {
      return normalized.replace(/\/+$/, '');
    }
  }

  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
};

const resolveApiBase = (): string => {
  let apiBase = import.meta.env.VITE_API_URL;

  if (!apiBase) {
    if (Capacitor.isNativePlatform()) {
      // On iOS Simulator, localhost correctly resolves to the Mac's host IP for servers.
      // For physical devices, VITE_API_URL must be explicitly set to the Mac's local network IP.
      apiBase = 'http://localhost:3000/api';
    } else {
      apiBase = '/api';
    }
  }

  return normalizeApiBase(apiBase);
};

export const getApiBase = (): string => resolveApiBase();

// SECURITY NOTE: Storing JWTs client-side is an XSS risk. We prefer httpOnly
// cookies (set by the server), but Capacitor/iOS PWA environments have broken
// cookie jars so we fall back to in-memory + Web Storage. The mobile
// keep-signed-in option chooses durable vs session-only storage explicitly.
const TOKEN_KEY = 'riven_auth_token';
const GOOGLE_OAUTH_BRIDGE_TOKEN_KEY = 'riven_google_oauth_bridge_token';
export const AUTH_SESSION_EXPIRED_CODE = 'AUTH_SESSION_EXPIRED';
export const AUTH_SESSION_EXPIRED_EVENT = 'riven-auth-session-expired';
const csrfTokenCache = new Map<string, string>();
export const EDGE_FUNCTION_AUTH_HEADER = 'x-supabase-auth';

export const getToken = (): string | null => getRivenTokenStorage().getItem(TOKEN_KEY);
let cachedAppUserId: number | null = null;
let cachedAuthToken: string | null = null;

/** The app user id cached for this exact token, or null. */
export const readCachedAppUserId = (token: string | null): number | null =>
  (cachedAppUserId && cachedAuthToken === token ? cachedAppUserId : null);

export const rememberAppUserId = (token: string | null, appUserId: number): void => {
  cachedAppUserId = appUserId;
  cachedAuthToken = token;
};

export const applyAuthPersistenceOption = (options: { keepSignedIn?: unknown } | null | undefined = {}): void => {
  if (typeof options?.keepSignedIn === 'boolean') {
    setAuthPersistenceMode(options.keepSignedIn);
  }
};

export const setToken = (token: string | null | undefined): void => {
  const normalizedToken = token || null;

  if (normalizedToken) {
    getRivenTokenStorage().setItem(TOKEN_KEY, normalizedToken);
  } else {
    forEachAuthStorage((storage) => {
      storage.removeItem(TOKEN_KEY);
      storage.removeItem(GOOGLE_OAUTH_BRIDGE_TOKEN_KEY);
    });
  }

  if (normalizedToken !== cachedAuthToken) {
    cachedAppUserId = null;
    cachedAuthToken = normalizedToken;
  }
};

const cacheGoogleOAuthBridgeToken = (token: unknown): string | null => {
  const normalizedToken = typeof token === 'string' ? token.trim() : '';
  if (!normalizedToken) return null;
  getRivenTokenStorage().setItem(GOOGLE_OAUTH_BRIDGE_TOKEN_KEY, normalizedToken);
  return normalizedToken;
};

export const clearGoogleOAuthBridgeToken = (): void => {
  forEachAuthStorage((storage) => {
    storage.removeItem(GOOGLE_OAUTH_BRIDGE_TOKEN_KEY);
  });
};

export const shouldForceReauthFromEdgeError = (status: number, message: unknown): boolean => {
  if (status !== 401) return false;
  const normalized = String(message || '').toLowerCase();
  return normalized.includes('invalid jwt')
    || normalized.includes('invalid token')
    || normalized.includes('unauthorized')
    || normalized.includes('missing bearer');
};

export const shouldPreserveSessionOnBridgeFailure = (error: unknown): boolean => {
  const status = statusOf(error);
  if (status && status !== 401 && status !== 403) {
    return true;
  }

  const normalized = String(messageOf(error) || '').toLowerCase();
  return normalized.includes('invalid response')
    || normalized.includes('failed to fetch')
    || normalized.includes('load failed')
    || normalized.includes('networkerror');
};

const emitAuthSessionExpired = (): void => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(AUTH_SESSION_EXPIRED_EVENT));
  }
};

export const forceReauth = async (): Promise<void> => {
  if (typeof supabase?.auth?.signOut === 'function') {
    await supabase.auth.signOut().catch(() => {});
  }
  setToken(null);
  emitAuthSessionExpired();
};

function getCsrfToken(): string {
  const match = document.cookie.match(/(?:^|;\s*)riven_csrf=([^;]+)/);
  return match ? match[1] : '';
}

const getApiOrigin = (): string | null => {
  if (typeof window === 'undefined') return null;

  try {
    return new URL(getApiBase(), window.location.origin).origin;
  } catch {
    return null;
  }
};

const getCsrfCacheKey = (): string => getApiOrigin() || getApiBase();

const isCrossOriginApiBase = (): boolean => (
  typeof window !== 'undefined'
  && Boolean(getApiOrigin())
  && getApiOrigin() !== window.location.origin
);

const clearCachedCsrfToken = (): void => {
  const cacheKey = getCsrfCacheKey();
  if (cacheKey) {
    csrfTokenCache.delete(cacheKey);
  }
};

const cacheCsrfToken = (token: unknown): string => {
  const normalizedToken = typeof token === 'string' ? token.trim() : '';
  if (!normalizedToken) return '';

  const cacheKey = getCsrfCacheKey();
  if (cacheKey) {
    csrfTokenCache.set(cacheKey, normalizedToken);
  }

  return normalizedToken;
};

const getCachedCsrfToken = (): string => {
  const cacheKey = getCsrfCacheKey();
  if (!cacheKey) return '';
  return csrfTokenCache.get(cacheKey) || '';
};

const extractCsrfToken = async (response: Response): Promise<string> => {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return '';
  }

  const text = await response.text().catch(() => '');
  if (!text) {
    return '';
  }

  try {
    const data: unknown = JSON.parse(text);
    const csrfToken = data !== null && typeof data === 'object' ? Reflect.get(data, 'csrfToken') : undefined;
    return typeof csrfToken === 'string' ? csrfToken : '';
  } catch {
    return '';
  }
};

const primeCsrfToken = async (): Promise<string> => {
  const cachedToken = getCachedCsrfToken();
  if (cachedToken) {
    return cachedToken;
  }

  if (!isCrossOriginApiBase()) {
    const sameOriginCookieToken = getCsrfToken();
    if (sameOriginCookieToken) {
      return cacheCsrfToken(sameOriginCookieToken);
    }
  }

  const response = await fetch(`${getApiBase()}/csrf`, {
    credentials: 'include',
  }).catch(() => null);

  if (!response) {
    return '';
  }

  const responseToken = await extractCsrfToken(response);
  if (responseToken) {
    return cacheCsrfToken(responseToken);
  }

  if (!isCrossOriginApiBase()) {
    const refreshedCookieToken = getCsrfToken();
    if (refreshedCookieToken) {
      return cacheCsrfToken(refreshedCookieToken);
    }
  }

  return '';
};

export type AuthFetchOptions = Omit<RequestInit, 'headers'> & { headers?: Record<string, string> };

// Fetch wrapper with dual auth (Cookie + Header)
export const authFetch = async (endpoint: string, options: AuthFetchOptions = {}): Promise<unknown> => {
  const method = (options.method || 'GET').toUpperCase();
  const requiresCsrf = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

  const executeRequest = async ({ allowCsrfRetry = true } = {}): Promise<JsonObject> => {
    const token = getToken();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...options.headers,
    };

    if (token && token !== 'logged_in') {
      headers.Authorization = `Bearer ${token}`;
    }

    if (requiresCsrf) {
      const csrfToken = await primeCsrfToken();
      if (csrfToken) {
        headers['x-csrf-token'] = csrfToken;
      }
    }

    try {
      const response = await fetch(`${getApiBase()}${endpoint}`, {
        ...options,
        headers,
        credentials: 'include',
        signal: options.signal || AbortSignal.timeout(10000),
      });

      // Handle empty or non-JSON responses
      const contentType = response.headers.get('content-type');
      let data: JsonObject = {};

      if (contentType && contentType.includes('application/json')) {
        const text = await response.text();
        data = text ? JSON.parse(text) : {};
      }

      if (!response.ok) {
        if (allowCsrfRetry && requiresCsrf && response.status === 403 && data?.error === 'CSRF token mismatch') {
          clearCachedCsrfToken();
          await primeCsrfToken().catch(() => '');
          return executeRequest({ allowCsrfRetry: false });
        }

        console.error(`[authApi] Error ${endpoint}:`, data);
        throw httpError(String(data.error || data.message || `Request failed (${response.status})`), {
          status: response.status,
          code: data.code,
          body: data,
        });
      }

      return data;
    } catch (error) {
      if (error instanceof Error && error.name === 'SyntaxError') {
        console.error('[authApi] JSON Parse Error:', error);
        throw new Error('Server returned an invalid response');
      }
      throw error;
    }
  };

  return executeRequest();
};

export const getSupabaseUrl = (): string => (import.meta.env.VITE_SUPABASE_URL || '').replace(/\/$/, '');
export const getSupabaseAnonKey = (): string => import.meta.env.VITE_SUPABASE_ANON_KEY || '';
export const isLegacyAuthBridgeEnabled = (): boolean => (
  import.meta.env.VITE_ENABLE_LEGACY_AUTH_BRIDGE === 'true'
  || Boolean(import.meta.env.VITE_API_URL)
);
const hasLegacyAuthCookie = (): boolean => (
  typeof document !== 'undefined'
  && /(?:^|;\s*)token=/.test(document.cookie || '')
);
export const canAttemptSupabaseSessionBridge = (): boolean => (
  isLegacyAuthBridgeEnabled()
  && (Boolean(getToken()) || hasLegacyAuthCookie())
);

export type BridgedSession = { access_token: string; refresh_token: string | null };
/** A full Supabase session, or the minimal one the legacy bridge returns. */
export type SessionLike = Pick<Session, 'access_token'> & {
  user?: Pick<Session['user'], 'app_metadata' | 'identities'>;
  provider_token?: string | null;
};

export const hydrateSupabaseSessionFromBridge = async (): Promise<BridgedSession | null> => {
  if (!canAttemptSupabaseSessionBridge()) {
    return null;
  }

  const bridgeData = await authFetch('/auth/supabase-token', { method: 'POST' });
  // The bridge returns strings or nothing; non-strings are treated as missing.
  const accessToken = readString(bridgeData, 'access_token');
  const refreshToken = readString(bridgeData, 'refresh_token');

  if (!accessToken) {
    return null;
  }

  if (typeof supabase?.auth?.setSession === 'function' && refreshToken) {
    const { data, error } = await supabase.auth.setSession({
      access_token: accessToken,
      refresh_token: refreshToken,
    });
    if (error) throw error;

    const session = data?.session || null;
    if (session?.access_token) {
      setToken(session.access_token);
      return session;
    }
  }

  setToken(accessToken);
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
  };
};

export const getActiveSupabaseSession = async (): Promise<Session | null> => {
  const { data: { session }, error } = await supabase.auth.getSession();
  if (error) throw error;
  return session?.access_token ? session : null;
};

const getSessionProvider = (session: SessionLike | null | undefined): string | null => (
  session?.user?.app_metadata?.provider
  || session?.user?.identities?.[0]?.provider
  || null
);

export const isGoogleOAuthSession = (session: SessionLike | null | undefined): boolean => getSessionProvider(session) === 'google';

export const cacheGoogleOAuthBridgeTokenFromSession = (session: SessionLike | null | undefined): string | null => {
  if (!isGoogleOAuthSession(session)) {
    return null;
  }

  return cacheGoogleOAuthBridgeToken(session?.provider_token);
};

export const buildAuthRedirectUrl = (path = ''): string | undefined => {
  const origin = globalThis?.location?.origin;
  if (!origin || origin === 'null') return undefined;
  return `${origin.replace(/\/$/, '')}${path}`;
};

export const isLegacyTokenHash = (token: unknown): boolean => typeof token === 'string' && /^[a-f0-9]{64}$/i.test(token);

export const refreshSupabaseToken = async (): Promise<string | null> => {
  const { data: { session } } = await supabase.auth.getSession();
  const accessToken = session?.access_token;
  if (!accessToken) {
    clearGoogleOAuthBridgeToken();
    const bridgedSession = await hydrateSupabaseSessionFromBridge().catch(() => null);
    return bridgedSession?.access_token || null;
  }

  cacheGoogleOAuthBridgeTokenFromSession(session);

  // If the cached access_token is expired or malformed, try refreshing
  // using the refresh_token instead of destroying the entire session.
  if (!isSupabaseAccessToken(accessToken) || isJwtExpired(accessToken)) {
    const { data: refreshed } = await supabase.auth.refreshSession()
      .catch(() => ({ data: { session: null } }));

    if (refreshed?.session?.access_token
      && isSupabaseAccessToken(refreshed.session.access_token)
      && !isJwtExpired(refreshed.session.access_token)) {
      cacheGoogleOAuthBridgeTokenFromSession(refreshed.session);
      setToken(refreshed.session.access_token);
      return refreshed.session.access_token;
    }

    const bridgedSession = await hydrateSupabaseSessionFromBridge().catch(() => null);
    if (bridgedSession?.access_token) {
      return bridgedSession.access_token;
    }

    // Refresh truly failed — session is unrecoverable client-side
    await supabase.auth.signOut().catch(() => {});
    setToken(null);
    return null;
  }

  // Token is still valid — validate with server
  if (typeof supabase?.auth?.getUser === 'function') {
    const { data, error } = await supabase.auth.getUser(accessToken).catch(() => ({ data: { user: null }, error: new Error('Failed to validate session') }));
    if (error || !data?.user?.id) {
      const bridgedSession = await hydrateSupabaseSessionFromBridge().catch(() => null);
      if (bridgedSession?.access_token) {
        return bridgedSession.access_token;
      }

      await supabase.auth.signOut().catch(() => {});
      setToken(null);
      return null;
    }
  }

  setToken(accessToken);
  return accessToken;
};

// Shared token resolution for edge function calls.
// Uses the Supabase client's own session — the same token that PostgREST uses successfully.
// No client-side JWT validation; the Supabase gateway validates server-side.
export const resolveEdgeFunctionToken = async (_supabaseUrl: string, { skipForceReauth = false } = {}): Promise<string | null> => {
  const cachedToken = getToken();
  if (isSupabaseAccessToken(cachedToken) && !isJwtExpired(cachedToken)) {
    return cachedToken;
  }

  if (cachedToken && !isSupabaseAccessToken(cachedToken) && canAttemptSupabaseSessionBridge()) {
    try {
      const bridgedSession = await hydrateSupabaseSessionFromBridge();
      if (bridgedSession?.access_token) {
        return bridgedSession.access_token;
      }

      throw httpError('The legacy auth bridge did not return a Supabase session.', { status: 503 });
    } catch (bridgeError) {
      if (statusOf(bridgeError) !== 401 && statusOf(bridgeError) !== 403) {
        throw bridgeError;
      }

      if (!skipForceReauth) {
        await forceReauth();
        throw httpError('Session expired. Please sign in again.', { code: AUTH_SESSION_EXPIRED_CODE, status: 401 });
      }

      return null;
    }
  }

  const accessToken = await refreshSupabaseToken().catch(() => null);
  if (accessToken) {
    return accessToken;
  }

  if (!skipForceReauth) {
    setToken(null);
    await forceReauth();
    throw httpError('Session expired. Please sign in again.', { code: AUTH_SESSION_EXPIRED_CODE, status: 401 });
  }

  return null;
};

export const primeEdgeFunctionAuth = async (): Promise<string | null> => {
  const supabaseUrl = getSupabaseUrl();
  return resolveEdgeFunctionToken(supabaseUrl);
};

export type EdgeFetchOptions = {
  method?: string;
  body?: unknown;
  query?: Record<string, unknown> | null;
  skipForceReauth?: boolean;
};

export const fetchEdgeFunctionWithQuery = async (
  functionName: string,
  { method = 'GET', body, query, skipForceReauth = false }: EdgeFetchOptions = {},
): Promise<unknown> => {
  const supabaseUrl = getSupabaseUrl();
  const anonKey = getSupabaseAnonKey();
  const accessToken = await resolveEdgeFunctionToken(supabaseUrl, { skipForceReauth });
  const url = new URL(`${supabaseUrl}/functions/v1/${functionName}`);

  Object.entries(query || {}).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });

  const headers: Record<string, string> = {
    apikey: anonKey,
  };

  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
    headers[EDGE_FUNCTION_AUTH_HEADER] = accessToken;
  }

  if (method !== 'GET' && method !== 'HEAD' && body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url.toString(), {
    method,
    headers,
    body: method !== 'GET' && method !== 'HEAD' && body !== undefined
      ? JSON.stringify(body)
      : undefined,
  });

  const contentType = response.headers.get('content-type') || '';
  let responseBody: JsonObject = {};

  if (contentType.includes('application/json')) {
    const text = await response.text().catch(() => '');
    responseBody = text ? JSON.parse(text) : {};
  } else {
    const text = await response.text().catch(() => '');
    responseBody = text ? { message: text } : {};
  }

  if (!response.ok) {
    const message = responseBody.error || responseBody.message || 'Edge function request failed';
    const err = httpError(String(message), { status: response.status, code: responseBody.code, body: responseBody });

    if (!skipForceReauth && shouldForceReauthFromEdgeError(response.status, message)) {
      let bridgeAttemptFailed = false;
      const bridgedSession = await hydrateSupabaseSessionFromBridge().catch((bridgeError: unknown) => {
        if (shouldPreserveSessionOnBridgeFailure(bridgeError)) {
          console.warn('[authApi] Supabase auth bridge unavailable; preserving current session state.', bridgeError);
          return null;
        }
        bridgeAttemptFailed = true;
        return null;
      });
      if (bridgedSession?.access_token) {
        return fetchEdgeFunctionWithQuery(functionName, {
          method,
          body,
          query,
          skipForceReauth: true,
        });
      }

      if (canAttemptSupabaseSessionBridge() && !bridgeAttemptFailed) {
        throw err;
      }

      await forceReauth();
      err.code = AUTH_SESSION_EXPIRED_CODE;
      err.message = 'Session expired. Please sign in again.';
    }

    throw err;
  }

  return responseBody;
};

export const edgeFunctionFetch = async (
  functionName: string,
  { method = 'POST', body, query, skipForceReauth = false }: EdgeFetchOptions = {},
): Promise<unknown> => {
  return fetchEdgeFunctionWithQuery(functionName, { method, body, query, skipForceReauth });
};
