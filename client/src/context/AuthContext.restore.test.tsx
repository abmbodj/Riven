/* @vitest-environment jsdom */
// Session restore on a slow network (findings "suspicious" #9): the 10 s timer only stops the
// spinner; a late valid result still signs the user in, and a late result never overrides a
// session the user changed by hand in the meantime.
import { act, render } from '@testing-library/react';
import { useContext } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  restoreSessionUser: vi.fn(),
  logout: vi.fn(async () => {}),
  hydrateUserIfOnboardingMissing: vi.fn(async (user: unknown) => user),
  token: { value: 'token-at-start' as string | null },
}));

vi.mock('../lib/supabaseClient', () => ({
  supabase: { auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }) } },
}));
vi.mock('../testing/e2eFixtures.js', () => ({ getDevE2EFixtures: () => null }));
vi.mock('../api/authApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/authApi')>()),
  restoreSessionUser: mocks.restoreSessionUser,
  hydrateUserIfOnboardingMissing: mocks.hydrateUserIfOnboardingMissing,
  getToken: () => mocks.token.value,
  setToken: (value: string | null) => { mocks.token.value = value; },
  logout: mocks.logout,
}));

import { AuthProvider } from './AuthContext';
import { AuthActionsContext, AuthContext } from './authContextDef';

type AuthState = { user: { id: number } | null; loading: boolean } | null;
type AuthActions = { signOut: () => Promise<void> } | null;
let seen: AuthState = null;
let actions: AuthActions = null;
const record = (state: AuthState, nextActions: AuthActions) => { seen = state; actions = nextActions; };
function Probe({ onState }: { onState: (state: AuthState, nextActions: AuthActions) => void }) {
  onState(useContext(AuthContext) as AuthState, useContext(AuthActionsContext) as AuthActions);
  return null;
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

beforeEach(() => {
  vi.useFakeTimers();
  seen = null;
  mocks.token.value = 'token-at-start';
  mocks.restoreSessionUser.mockReset();
});
afterEach(() => vi.useRealTimers());

describe('AuthProvider session restore', () => {
  it('stops the spinner after 10 s and signs in when the slow restore arrives (with a refreshed token)', async () => {
    const restore = deferred<{ id: number }>();
    mocks.restoreSessionUser.mockReturnValue(restore.promise);
    render(<AuthProvider><Probe onState={record} /></AuthProvider>);
    expect(seen?.loading).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(seen?.loading).toBe(false);
    expect(seen?.user).toBeNull();

    // The restore refreshed the expired token before answering: still the same session.
    mocks.token.value = 'refreshed-token';
    await act(async () => { restore.resolve({ id: 7 }); });
    expect(seen?.user).toMatchObject({ id: 7 });
  });

  it('ignores a late restore when the student signed out meanwhile', async () => {
    const restore = deferred<{ id: number }>();
    mocks.restoreSessionUser.mockReturnValue(restore.promise);
    render(<AuthProvider><Probe onState={record} /></AuthProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    await act(async () => { await actions?.signOut(); });
    await act(async () => { restore.resolve({ id: 7 }); });
    expect(seen?.user).toBeNull();
  });

  it('ignores a late 401 when the student signed out meanwhile', async () => {
    const restore = deferred<never>();
    mocks.restoreSessionUser.mockReturnValue(restore.promise);
    render(<AuthProvider><Probe onState={record} /></AuthProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });

    await act(async () => { await actions?.signOut(); });
    mocks.token.value = 'fresh-manual-login';
    await act(async () => { restore.reject(Object.assign(new Error('Unauthorized'), { status: 401 })); });
    expect(mocks.token.value).toBe('fresh-manual-login');
  });

  it('still signs out on a 401 that arrives in time', async () => {
    mocks.restoreSessionUser.mockRejectedValue(Object.assign(new Error('Unauthorized'), { status: 401 }));
    render(<AuthProvider><Probe onState={record} /></AuthProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.token.value).toBeNull();
    expect(seen?.loading).toBe(false);
  });
});
