// Forgot / reset password and email verification (RIV-025: split out of authApi.js,
// re-exported from it). Edge functions are primary; a 404 (older deployment) falls back to
// the Express routes.
import type { VerifyTokenHashParams } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { isRecord } from './core/json';
import {
  authFetch,
  buildAuthRedirectUrl,
  edgeFunctionFetch,
  isLegacyTokenHash,
  setToken,
  type ApiError,
} from './core/session';

const isNotFound = (error: unknown) => isRecord(error) && error.status === 404;

export const forgotPassword = async (email: string) => {
  try {
    return await edgeFunctionFetch('forgot-password', { method: 'POST', body: { email }, skipForceReauth: true });
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return authFetch('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
  }
};

export const verifyEmail = async (token: string) => {
  try {
    return await edgeFunctionFetch('verify-email', { method: 'POST', body: { token }, skipForceReauth: true });
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return authFetch('/auth/verify-email', { method: 'POST', body: JSON.stringify({ token }) });
  }
};

const errorWithStatus = (message: string, status: number): ApiError => {
  const error: ApiError = new Error(message);
  error.status = status;
  return error;
};

export const resetPassword = async (token: string, password: string) => {
  if (!token || !password) throw errorWithStatus('Token and new password are required', 400);
  if (password.length < 8) throw errorWithStatus('Password must be at least 8 characters', 400);

  // Supabase recovery links carry a token hash; legacy reset links carry a 64-hex token.
  if (!isLegacyTokenHash(token)) {
    let recoverySession: { access_token?: string } | null | undefined;
    let recovered = false;
    try {
      const redirectTo = buildAuthRedirectUrl('/reset-password');
      const params: VerifyTokenHashParams & { options?: { redirectTo: string } } = {
        token_hash: token,
        type: 'recovery',
        ...(redirectTo ? { options: { redirectTo } } : {}),
      };
      const { data, error } = await supabase.auth.verifyOtp(params);
      if (!error) {
        recovered = true;
        recoverySession = data.session;
      }
    } catch {
      recovered = false;
    }

    if (recovered) {
      if (recoverySession?.access_token) {
        setToken(recoverySession.access_token);
      }

      const { error } = await supabase.auth.updateUser({ password });
      if (error) throw error;

      return { message: 'Password has been reset successfully. You can now log in.' };
    }
  }

  return edgeFunctionFetch('reset-password', {
    method: 'POST',
    body: { token, password },
    skipForceReauth: true,
  });
};
