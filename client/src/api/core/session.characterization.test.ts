/* @vitest-environment jsdom */
// Characterization of the session/transport paths that had no tests (token refresh,
// expired-session re-auth, CSRF retry), through the public authApi surface. Written before
// moving them from authApi.js to core/session.ts (RIV-025) and run against both versions.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('../../lib/supabaseClient', () => ({
  supabase: {
    from: vi.fn(),
    rpc: vi.fn(),
    channel: vi.fn(),
    removeChannel: vi.fn(),
    auth: {
      getSession: vi.fn(),
      refreshSession: vi.fn(),
      getUser: vi.fn(),
      signOut: vi.fn().mockResolvedValue({ error: null }),
      setSession: vi.fn(),
    },
  },
}));

import { supabase } from '../../lib/supabaseClient';
import * as authApi from '../authApi';

const b64 = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const jwt = (expInSeconds: number, sub = 'auth-user') =>
  `${b64({ alg: 'HS256' })}.${b64({ aud: 'authenticated', sub, exp: Math.floor(Date.now() / 1000) + expInSeconds })}.sig`;

const auth = supabase.auth as unknown as Record<string, Mock>;
let fetchMock: Mock;

const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

beforeEach(() => {
  for (const fn of Object.values(auth)) fn.mockReset();
  auth.signOut.mockResolvedValue({ error: null });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  authApi.setToken(null);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('edge function token resolution', () => {
  it('uses a valid stored Supabase token without touching the Supabase session', async () => {
    const token = jwt(3600);
    authApi.setToken(token);
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));

    await expect(authApi.getHeartsStatus()).resolves.toBeTruthy();
    expect(auth.getSession).not.toHaveBeenCalled();
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers.Authorization).toBe(`Bearer ${token}`);
    expect(init.headers['x-supabase-auth']).toBe(token);
  });

  it('refreshes an expired session token and stores the refreshed one', async () => {
    const expired = jwt(-60);
    const fresh = jwt(3600, 'auth-user');
    authApi.setToken(expired);
    auth.getSession.mockResolvedValue({ data: { session: { access_token: expired, user: { app_metadata: {} } } }, error: null });
    auth.refreshSession.mockResolvedValue({ data: { session: { access_token: fresh, user: { app_metadata: {} } } } });
    fetchMock.mockResolvedValue(jsonResponse(200, { ok: true }));

    await authApi.primeEdgeFunctionAuth().then((t) => expect(t).toBe(fresh));
    expect(authApi.getToken()).toBe(fresh);
  });

  it('signs out, clears the token and reports AUTH_SESSION_EXPIRED when refresh fails', async () => {
    const expired = jwt(-60);
    authApi.setToken(expired);
    auth.getSession.mockResolvedValue({ data: { session: { access_token: expired, user: { app_metadata: {} } } }, error: null });
    auth.refreshSession.mockResolvedValue({ data: { session: null } });
    const expiredEvent = vi.fn();
    window.addEventListener(authApi.AUTH_SESSION_EXPIRED_EVENT, expiredEvent);

    await expect(authApi.primeEdgeFunctionAuth()).rejects.toMatchObject({
      message: 'Session expired. Please sign in again.',
      code: authApi.AUTH_SESSION_EXPIRED_CODE,
      status: 401,
    });
    expect(auth.signOut).toHaveBeenCalled();
    expect(authApi.getToken()).toBeNull();
    expect(expiredEvent).toHaveBeenCalled();
    window.removeEventListener(authApi.AUTH_SESSION_EXPIRED_EVENT, expiredEvent);
  });

  it('turns an "Invalid JWT" 401 from an edge function into a session-expired re-auth', async () => {
    authApi.setToken(jwt(3600));
    fetchMock.mockResolvedValue(jsonResponse(401, { message: 'Invalid JWT' }));

    await expect(authApi.getHeartsStatus()).rejects.toMatchObject({
      status: 401,
      code: authApi.AUTH_SESSION_EXPIRED_CODE,
      message: 'Session expired. Please sign in again.',
    });
    expect(auth.signOut).toHaveBeenCalled();
    expect(authApi.getToken()).toBeNull();
  });

  it('passes other edge errors through with status, code and body', async () => {
    authApi.setToken(jwt(3600));
    fetchMock.mockResolvedValue(jsonResponse(429, { error: 'Quota exceeded', code: 'QUOTA' }));
    await expect(authApi.getHeartsStatus()).rejects.toMatchObject({ status: 429, code: 'QUOTA', message: 'Quota exceeded', body: { error: 'Quota exceeded', code: 'QUOTA' } });
    expect(auth.signOut).not.toHaveBeenCalled();
  });
});

describe('legacy API fetch (authFetch)', () => {
  it('re-primes the CSRF token and retries once on "CSRF token mismatch"', async () => {
    authApi.setToken('legacy-token');
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: 'csrf-1' })) // GET /api/csrf
      .mockResolvedValueOnce(jsonResponse(403, { error: 'CSRF token mismatch' }))
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: 'csrf-2' })) // re-prime
      .mockResolvedValueOnce(jsonResponse(200, { answer: 'ok' }));

    await expect(authApi.assistStudyCoach({ question: 'why?' })).resolves.toEqual({ answer: 'ok' });

    const calls = fetchMock.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET', init?.headers?.['x-csrf-token'], init?.headers?.Authorization]);
    expect(calls).toEqual([
      ['/api/csrf', 'GET', undefined, undefined],
      ['/api/study/assist', 'POST', 'csrf-1', 'Bearer legacy-token'],
      ['/api/csrf', 'GET', undefined, undefined],
      ['/api/study/assist', 'POST', 'csrf-2', 'Bearer legacy-token'],
    ]);
  });

  it('gives up after one CSRF retry and surfaces status, code and body', async () => {
    authApi.setToken('legacy-token');
    fetchMock
      .mockResolvedValueOnce(jsonResponse(403, { error: 'CSRF token mismatch' }))
      .mockResolvedValueOnce(jsonResponse(200, { csrfToken: 'csrf-3' }))
      .mockResolvedValueOnce(jsonResponse(403, { error: 'CSRF token mismatch', code: 'CSRF' }));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(authApi.assistStudyCoach({ question: 'why?' })).rejects.toMatchObject({ status: 403, code: 'CSRF', message: 'CSRF token mismatch' });
    quiet.mockRestore();
  });
});
