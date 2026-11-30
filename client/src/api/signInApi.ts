// Sign-in, registration, OAuth (Google, Apple), session restore, the current-user profile and
// account actions (RIV-025: split out of authApi.js, re-exported from it).
//
// Supabase Auth is primary. The legacy Express bridge is still used for accounts whose 2FA
// factor has not moved to Supabase MFA, and as a fallback where it is configured.
import { Capacitor } from '@capacitor/core';
import { supabase } from '../lib/supabaseClient';
import { isJwtExpired, isSupabaseAccessToken } from './authApiHelpers.js';
import { registerCurrentUserLoader } from './core/appUser';
import { asRecord, isRecord, type JsonRecord } from './core/json';
import {
  applyAuthPersistenceOption,
  authFetch,
  buildAuthRedirectUrl,
  cacheGoogleOAuthBridgeTokenFromSession,
  clearGoogleOAuthBridgeToken,
  edgeFunctionFetch,
  getActiveSupabaseSession,
  hydrateSupabaseSessionFromBridge,
  isGoogleOAuthSession,
  isLegacyAuthBridgeEnabled,
  rememberAppUserId,
  setToken,
  type ApiError,
  type SessionLike,
} from './core/session';
import { getSupabaseSelfUserRow, mapOwnUserRow } from './core/userRows';

/** A user object as the app passes it around (own-profile row or an auth payload's user). */
export type AuthUser = JsonRecord;
type AuthOptions = { keepSignedIn?: unknown } | null | undefined;

const asUser = (value: unknown): AuthUser | null => (isRecord(value) ? value : null);

// Create the app user row after a Supabase Auth signup/OAuth login. The Supabase access token
// must already be stored via setToken().
const completeRegistration = async (username?: string) => asRecord(await edgeFunctionFetch('complete-registration', {
  method: 'POST',
  body: username ? { username } : {},
  skipForceReauth: true,
}));

const getLocalMe = async (): Promise<AuthUser | null> => {
  const session = await getActiveSupabaseSession().catch(() => null);
  if (session) {
    return mapOwnUserRow(await getSupabaseSelfUserRow());
  }
  return asUser(await authFetch('/auth/me'));
};

export type MfaState = {
  hasSession: boolean;
  enabled: boolean;
  factorId: string | null;
  currentLevel: string | null;
  nextLevel: string | null;
};

const NO_MFA_SESSION: MfaState = { hasSession: true, enabled: false, factorId: null, currentLevel: null, nextLevel: null };

/** Supabase MFA state of the current session (exported for the 2FA module). */
export const getSupabaseMfaState = async (): Promise<MfaState> => {
  const { data: { session } } = await supabase.auth.getSession();

  if (!session?.access_token) {
    return { hasSession: false, enabled: false, factorId: null, currentLevel: null, nextLevel: null };
  }

  const [{ data: aalData, error: aalError }, { data: factorData, error: factorError }] = await Promise.all([
    supabase.auth.mfa.getAuthenticatorAssuranceLevel(),
    supabase.auth.mfa.listFactors(),
  ]);

  if (aalError) throw aalError;
  if (factorError) throw factorError;

  const verifiedTotpFactors = Array.isArray(factorData?.totp)
    ? factorData.totp
    : (factorData?.all || []).filter((factor) => factor.factor_type === 'totp' && factor.status === 'verified');

  return {
    hasSession: true,
    enabled: verifiedTotpFactors.length > 0,
    factorId: verifiedTotpFactors[0]?.id || null,
    currentLevel: aalData?.currentLevel || null,
    nextLevel: aalData?.nextLevel || null,
  };
};

const mergeUserWithMfaState = (user: AuthUser | null, mfaState: MfaState | null): AuthUser | null => {
  if (!user) return user;
  return { ...user, twoFAEnabled: Boolean(user.twoFAEnabled || mfaState?.enabled) };
};

const requiresSupabaseMfaChallenge = (mfaState: MfaState | null) => Boolean(
  mfaState?.enabled
  && mfaState?.factorId
  && mfaState?.nextLevel === 'aal2'
  && mfaState?.currentLevel !== 'aal2',
);

const supabaseMfaChallenge = (mfaState: MfaState) => ({ require2FA: true, provider: 'supabase', factorId: mfaState.factorId });

/** A legacy login answer: a 2FA challenge, or a token/user to store. */
const handleLegacyLoginAnswer = (legacyData: JsonRecord) => {
  if (legacyData.require2FA) return { ...legacyData, provider: 'legacy' };
  return null;
};

const bootstrapSupabaseSession = async (email: string, password: string) => {
  const { data, error } = await supabase.auth.signUp({ email, password });
  if (error || !data.session?.access_token) {
    return null;
  }

  setToken(data.session.access_token);

  try {
    const result = await completeRegistration();
    return { user: result.user };
  } catch (err) {
    console.warn('[login] Supabase bootstrap failed after legacy login:', err instanceof Error ? err.message : err);
    await supabase.auth.signOut().catch(() => {});
    setToken(null);
    return null;
  }
};

/** Legacy email/password login, upgraded to a Supabase session when possible. */
const legacyPasswordLogin = async (email: string, password: string) => {
  const legacyData = asRecord(await authFetch('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  }));
  const challenge = handleLegacyLoginAnswer(legacyData);
  if (challenge) return challenge;

  if (typeof legacyData.token === 'string' && legacyData.token) {
    const bootstrappedSession = await bootstrapSupabaseSession(email, password);
    if (bootstrappedSession?.user) {
      return bootstrappedSession;
    }
    setToken(legacyData.token);
  } else if (legacyData.user) {
    setToken('logged_in');
  }
  return legacyData;
};

export const register = async (username: string, email: string, password: string, captchaToken: string | null = null) => {
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: { username },
      ...(captchaToken ? { captchaToken } : {}),
    },
  });

  if (!error && data.session) {
    // Supabase confirmed immediately (email confirmation disabled in the dashboard).
    setToken(data.session.access_token);
    const result = await completeRegistration(username);
    return result.user;
  }

  if (error) throw error;
  return { requiresEmailConfirmation: true };
};

export const login = async (email: string, password: string, options: AuthOptions = {}) => {
  applyAuthPersistenceOption(options);

  // Try Supabase Auth first (new users and migrated users).
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });

  if (!error && data.session) {
    setToken(data.session.access_token);
    const userPromise = completeRegistration()
      .then((result) => asUser(result.user))
      .catch(() => getLocalMe());
    const mfaStatePromise = getSupabaseMfaState().catch(() => NO_MFA_SESSION);
    const [user, mfaState] = await Promise.all([userPromise, mfaStatePromise]);

    // Existing legacy 2FA users still need the temp-token flow until they explicitly move
    // their factor into Supabase MFA.
    if (user?.twoFAEnabled && !mfaState.enabled) {
      await supabase.auth.signOut().catch(() => {});
      setToken(null);
      return legacyPasswordLogin(email, password);
    }

    if (requiresSupabaseMfaChallenge(mfaState)) {
      return supabaseMfaChallenge(mfaState);
    }

    return { user: mergeUserWithMfaState(user, mfaState) };
  }

  if (!isLegacyAuthBridgeEnabled()) {
    throw error || new Error('Unable to sign in. Please try again.');
  }

  // The legacy bridge is available only on installations that explicitly configure it.
  return legacyPasswordLogin(email, password);
};

/** After a Supabase OAuth sign-in: legacy 2FA accounts go through the Express route instead. */
const finishOAuthSignIn = async (legacySignIn: () => Promise<unknown>) => {
  const result = await completeRegistration();
  const mfaState = await getSupabaseMfaState().catch(() => NO_MFA_SESSION);
  const user = asUser(result.user);

  if (user?.twoFAEnabled && !mfaState.enabled) {
    await supabase.auth.signOut().catch(() => {});
    setToken(null);

    const legacyData = asRecord(await legacySignIn());
    const challenge = handleLegacyLoginAnswer(legacyData);
    if (challenge) return challenge;

    if (typeof legacyData.token === 'string' && legacyData.token) setToken(legacyData.token);
    return legacyData;
  }

  if (requiresSupabaseMfaChallenge(mfaState)) {
    return supabaseMfaChallenge(mfaState);
  }

  return { user: mergeUserWithMfaState(user, mfaState) };
};

export const loginWithGoogle = async (credential: string, options: AuthOptions = {}) => {
  applyAuthPersistenceOption(options);

  const { data, error } = await supabase.auth.signInWithIdToken({ provider: 'google', token: credential });
  if (error) throw new Error(error.message);
  setToken(data.session.access_token);
  return finishOAuthSignIn(() => authFetch('/auth/oauth/google', {
    method: 'POST',
    body: JSON.stringify({ credential }),
  }));
};

export const startGoogleOAuth = async (options: AuthOptions = {}) => {
  applyAuthPersistenceOption(options);

  if (Capacitor.isNativePlatform()) {
    throw new Error('Google sign-in is currently available only on web and PWA clients.');
  }

  clearGoogleOAuthBridgeToken();
  const redirectTo = buildAuthRedirectUrl('/account');
  const { error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: redirectTo ? { redirectTo } : undefined,
  });

  if (error) {
    throw new Error(error.message);
  }
};

export type AppleUserInput = {
  name?: { firstName?: unknown; lastName?: unknown } | null;
  givenName?: unknown;
  familyName?: unknown;
  fullName?: unknown;
} | null | undefined;

const trimmed = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

const normalizeLegacyAppleUserPayload = (appleUser: AppleUserInput) => {
  const firstName = typeof appleUser?.name?.firstName === 'string' ? appleUser.name.firstName.trim() : trimmed(appleUser?.givenName);
  const lastName = typeof appleUser?.name?.lastName === 'string' ? appleUser.name.lastName.trim() : trimmed(appleUser?.familyName);

  if (!firstName && !lastName) {
    return null;
  }

  return {
    name: {
      ...(firstName ? { firstName } : {}),
      ...(lastName ? { lastName } : {}),
    },
  };
};

const persistAppleIdentityMetadata = async (appleUser: AppleUserInput) => {
  const givenName = trimmed(appleUser?.givenName);
  const familyName = trimmed(appleUser?.familyName);
  const fullName = typeof appleUser?.fullName === 'string'
    ? appleUser.fullName.trim()
    : [givenName, familyName].filter(Boolean).join(' ');

  if (!givenName && !familyName && !fullName) {
    return;
  }

  const { error } = await supabase.auth.updateUser({
    data: {
      ...(fullName ? { full_name: fullName } : {}),
      ...(givenName ? { given_name: givenName } : {}),
      ...(familyName ? { family_name: familyName } : {}),
    },
  });

  if (error) {
    throw error;
  }
};

export const loginWithApple = async (identityToken: string, rawNonce: string | null | undefined, appleUser: AppleUserInput, options: AuthOptions = {}) => {
  applyAuthPersistenceOption(options);

  const { data, error } = await supabase.auth.signInWithIdToken({
    provider: 'apple',
    token: identityToken,
    ...(rawNonce ? { nonce: rawNonce } : {}),
  });
  if (error) throw new Error(error.message);
  setToken(data.session.access_token);

  await persistAppleIdentityMetadata(appleUser).catch((metadataError) => {
    console.warn('[authApi] Apple metadata update failed:', metadataError);
  });

  return finishOAuthSignIn(() => authFetch('/auth/oauth/apple', {
    method: 'POST',
    body: JSON.stringify({ identityToken, user: normalizeLegacyAppleUserPayload(appleUser) }),
  }));
};

export const logout = async () => {
  try {
    await supabase.auth.signOut();
  } finally {
    setToken(null);
  }
};

export const getMe = async (): Promise<AuthUser | null> => {
  const [user, mfaState] = await Promise.all([
    getLocalMe(),
    getSupabaseMfaState().catch(() => null),
  ]);
  return mergeUserWithMfaState(user, mfaState);
};

// core/appUser resolves uncached app user ids through the full profile fetch.
registerCurrentUserLoader(async () => {
  const user = await getMe();
  return { id: typeof user?.id === 'number' ? user.id : Number(user?.id) || null };
});

/** When auth payloads omit onboarding fields (e.g. older edge responses), refetch the profile so the gate stays accurate. */
export const hydrateUserIfOnboardingMissing = async <T extends { id?: unknown; onboardingCompletedAt?: unknown } | null | undefined>(user: T) => {
  if (!user?.id || user.onboardingCompletedAt !== undefined) return user;
  try {
    const fresh = await getMe();
    return fresh?.id === user.id ? fresh : user;
  } catch {
    return user;
  }
};

const readVerifiedStartupSession = async () => {
  const { data, error } = await supabase.auth.getSession();
  if (error) throw error;
  let session: SessionLike | null = data?.session || null;

  if (!session?.access_token) {
    const bridged = await hydrateSupabaseSessionFromBridge().catch(() => null);
    session = bridged || null;
  }
  if (!session?.access_token) return null;

  if (!isSupabaseAccessToken(session.access_token) || isJwtExpired(session.access_token)) {
    const refreshed = await supabase.auth.refreshSession().catch(() => ({ data: { session: null }, error: null }));
    if (refreshed?.error) throw refreshed.error;
    session = refreshed?.data?.session || null;
  }
  if (!session?.access_token) return null;

  const { data: claimsData, error: claimsError } = await supabase.auth.getClaims(session.access_token);
  if (claimsError || !claimsData?.claims?.sub) {
    throw claimsError || new Error('Unable to verify the active session');
  }

  const googleBridgeToken = cacheGoogleOAuthBridgeTokenFromSession(session);
  setToken(session.access_token);
  return { session, claims: claimsData.claims, googleBridgeToken };
};

export const restoreSessionUser = async () => {
  try {
    const verified = await readVerifiedStartupSession();
    if (!verified) {
      clearGoogleOAuthBridgeToken();
      setToken(null);
      return null;
    }

    let user: AuthUser | null;
    try {
      user = mapOwnUserRow(await getSupabaseSelfUserRow(verified.claims.sub));
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ACCOUNT_SETUP_REQUIRED') throw error;
      const result = await completeRegistration();
      user = asUser(result.user);
    }
    if (user?.id) {
      rememberAppUserId(verified.session.access_token, Number(user.id));
    }

    const currentAal = verified.claims.aal || 'aal1';
    if (user?.twoFAEnabled && currentAal !== 'aal2' && isGoogleOAuthSession(verified.session)) {
      await supabase.auth.signOut().catch(() => {});
      setToken(null);

      if (!verified.googleBridgeToken) {
        return null;
      }

      try {
        const legacyData = asRecord(await authFetch('/auth/oauth/google', {
          method: 'POST',
          body: JSON.stringify({ credential: verified.googleBridgeToken }),
        }));
        const challenge = handleLegacyLoginAnswer(legacyData);
        if (challenge) return challenge;

        if (typeof legacyData.token === 'string' && legacyData.token) {
          setToken(legacyData.token);
        } else if (legacyData.user) {
          setToken('logged_in');
        }

        return asUser(legacyData.user);
      } catch (bridgeError) {
        console.warn('[authApi] Google OAuth legacy 2FA bridge failed:', bridgeError);
        return null;
      }
    }

    if (user?.twoFAEnabled && currentAal !== 'aal2') {
      return { require2FA: true, provider: 'supabase', factorId: null };
    }

    return user;
  } finally {
    clearGoogleOAuthBridgeToken();
  }
};

/** The given user when it has an id, else the signed-in user (exported for messaging). */
export const resolveCurrentUser = async (currentUserOverride: AuthUser | null = null) => {
  if (currentUserOverride?.id) {
    return currentUserOverride;
  }
  return getMe();
};

const errorWithStatus = (message: string, status: number): ApiError => {
  const error: ApiError = new Error(message);
  error.status = status;
  return error;
};

export const changePassword = async (_currentPassword: unknown, newPassword: string) => {
  if (!newPassword) throw errorWithStatus('Current and new password are required', 400);
  if (newPassword.length < 8) throw errorWithStatus('Password must be at least 8 characters', 400);

  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) throw error;
  return { message: 'Password changed successfully' };
};

export const deleteAccount = async (password: string) => {
  try {
    await edgeFunctionFetch('account-actions', { method: 'DELETE' });
  } catch (error) {
    if (!isRecord(error) || error.status !== 404) throw error;
    await authFetch('/auth/account', {
      method: 'DELETE',
      body: JSON.stringify({ password }),
    });
  }
  await logout();
};
