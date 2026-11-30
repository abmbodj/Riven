// Two-factor authentication: Supabase TOTP MFA, with the legacy Express 2FA for accounts not
// yet moved (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import { asRecord, isRecord } from './core/json';
import { applyAuthPersistenceOption, authFetch, setToken, type ApiError } from './core/session';
import { getMe, getSupabaseMfaState } from './signInApi';

const NO_SESSION = { hasSession: false, enabled: false, factorId: null };

const errorWithStatus = (message: string, status: number): ApiError => {
  const error: ApiError = new Error(message);
  error.status = status;
  return error;
};

export const getActiveTwoFactorProvider = async () => {
  const mfaState = await getSupabaseMfaState().catch(() => NO_SESSION);
  return mfaState.hasSession && mfaState.enabled ? 'supabase' : 'legacy';
};

export const setup2FA = async () => {
  const mfaState = await getSupabaseMfaState().catch(() => NO_SESSION);

  if (!mfaState.hasSession) {
    const legacyData = asRecord(await authFetch('/auth/2fa/setup', { method: 'POST' }));
    return { provider: 'legacy', ...legacyData };
  }

  const { data, error } = await supabase.auth.mfa.enroll({
    factorType: 'totp',
    issuer: 'Riven',
    friendlyName: 'Riven',
  });
  if (error) throw error;

  return {
    provider: 'supabase',
    factorId: data.id,
    secret: data.totp.secret,
    qrCode: data.totp.qr_code,
  };
};

type SetupData = { provider?: unknown; factorId?: unknown };

/** verify2FA(setupData, code) for Supabase enrollment, or verify2FA(code) for legacy. */
export const verify2FA = async (setupDataOrToken: SetupData | string | null | undefined, maybeToken?: string) => {
  const setupData = isRecord(setupDataOrToken) ? setupDataOrToken : null;
  const token = setupData ? maybeToken : setupDataOrToken;

  if (setupData?.provider === 'supabase' && typeof setupData.factorId === 'string' && setupData.factorId) {
    const { data, error } = await supabase.auth.mfa.challengeAndVerify({
      factorId: setupData.factorId,
      code: String(token ?? ''),
    });
    if (error) throw error;
    if (data?.access_token) setToken(data.access_token);
    return { message: '2FA enabled successfully' };
  }

  return authFetch('/auth/2fa/verify', {
    method: 'POST',
    body: JSON.stringify({ token }),
  });
};

type DisablePayload = { provider?: string; password?: string | null; code?: string };
type DisableInput = DisablePayload | string | null | undefined;

export const disable2FA = async (input: DisableInput) => {
  const payload: DisablePayload = isRecord(input) ? input : { password: input };

  if (payload.provider === 'legacy') {
    return authFetch('/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify({ password: payload.password }),
    });
  }

  const mfaState = await getSupabaseMfaState().catch(() => NO_SESSION);

  if (mfaState.hasSession && mfaState.enabled && mfaState.factorId) {
    if (!payload.code) throw errorWithStatus('Verification code is required', 400);

    const { data, error } = await supabase.auth.mfa.challengeAndVerify({
      factorId: mfaState.factorId,
      code: String(payload.code),
    });
    if (error) throw error;
    if (data?.access_token) setToken(data.access_token);

    const { error: unenrollError } = await supabase.auth.mfa.unenroll({ factorId: mfaState.factorId });
    if (unenrollError) throw unenrollError;

    return { message: '2FA disabled successfully' };
  }

  return authFetch('/auth/2fa/disable', {
    method: 'POST',
    body: JSON.stringify({ password: payload.password }),
  });
};

type Challenge = { provider?: unknown; factorId?: unknown; tempToken?: unknown } | string | null | undefined;

export const login2FA = async (challengeOrTempToken: Challenge, token: string, options: { keepSignedIn?: unknown } = {}) => {
  applyAuthPersistenceOption(options);
  const challenge = isRecord(challengeOrTempToken) ? challengeOrTempToken : null;

  if (challenge?.provider === 'supabase') {
    let factorId = typeof challenge.factorId === 'string' && challenge.factorId ? challenge.factorId : null;
    if (!factorId) {
      const { data: factorData, error: factorError } = await supabase.auth.mfa.listFactors();
      if (factorError) throw factorError;
      factorId = (factorData?.totp || factorData?.all || [])
        .find((factor) => factor.factor_type === 'totp' && factor.status === 'verified')?.id || null;
    }
    if (!factorId) throw errorWithStatus('No verified authenticator is available for this account', 400);

    const { data, error } = await supabase.auth.mfa.challengeAndVerify({ factorId, code: token });
    if (error) throw error;
    if (data?.access_token) setToken(data.access_token);
    return getMe();
  }

  const tempToken = typeof challengeOrTempToken === 'string' ? challengeOrTempToken : challenge?.tempToken;

  const data = asRecord(await authFetch('/auth/2fa/login', {
    method: 'POST',
    body: JSON.stringify({ tempToken, token }),
  }));
  if (typeof data.token === 'string' && data.token) {
    setToken(data.token);
  }
  return data.user;
};
