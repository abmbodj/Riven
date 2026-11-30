// The signed-in user's profile, onboarding progress, streak and garden, plus public profiles
// and friends (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import type { TablesUpdate } from '../types/database';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';
import { safeFetchObject } from './core/safeFetch';
import { edgeFunctionFetch, type ApiError } from './core/session';
import {
  DEFAULT_PET_CUSTOMIZATION,
  isValidProfileUsername,
  loadCurrentUserRow,
  mapFriendRow,
  mapOwnUserRow,
  mapPublicProfileRow,
  mapSocialUserRow,
  parseJsonish,
  SELF_PROFILE_SELECT,
} from './core/userRows';

type UserId = number | string;

const errorWithStatus = (message: string, status: number): ApiError => {
  const error: ApiError = new Error(message);
  error.status = status;
  return error;
};

// ---------- own profile ----------
export const updateOnboardingProgress = async ({ nextStep, markComplete }: { nextStep?: number; markComplete?: boolean } = {}) => {
  const userId = await getAppUserId();
  const patch: TablesUpdate<'users'> = {};
  if (typeof nextStep === 'number') patch.onboarding_step = nextStep;
  if (markComplete) patch.onboarding_completed_at = new Date().toISOString();
  if (!Object.keys(patch).length) {
    return mapOwnUserRow(await loadCurrentUserRow());
  }

  const { data, error } = await supabase
    .from('users')
    .update(patch)
    .eq('id', userId)
    .select(SELF_PROFILE_SELECT)
    .single();
  if (error) throwPostgrestError(error);
  return mapOwnUserRow(data);
};

export const syncRevenueCat = (overrides: Record<string, unknown> = {}) => edgeFunctionFetch('sync-revenuecat', { method: 'POST', body: overrides });

export type ProfileUpdates = {
  username?: string;
  displayName?: string;
  bio?: string | null;
  avatar?: string | null;
  banner?: string | null;
};

export const updateProfile = async (updates: ProfileUpdates = {}) => {
  const nextUpdates: TablesUpdate<'users'> = {};

  if (updates.username !== undefined) {
    const username = updates.username.trim();
    if (!isValidProfileUsername(username)) {
      throw errorWithStatus('Username must be 2-30 characters, alphanumeric and underscores only', 400);
    }
    nextUpdates.username = username;
  }

  if (updates.displayName !== undefined) nextUpdates.display_name = updates.displayName.trim();
  if (updates.bio !== undefined) nextUpdates.bio = updates.bio;
  if (updates.avatar !== undefined) nextUpdates.avatar = updates.avatar;
  if (updates.banner !== undefined) nextUpdates.banner = updates.banner;

  try {
    if (!Object.keys(nextUpdates).length) {
      return mapOwnUserRow(await loadCurrentUserRow());
    }

    const userId = await getAppUserId();
    const { data, error } = await supabase
      .from('users')
      .update(nextUpdates)
      .eq('id', userId)
      .select(SELF_PROFILE_SELECT)
      .single();
    if (error) throwPostgrestError(error);
    return mapOwnUserRow(data);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, 'code') === '23505') {
      throw errorWithStatus('Username already taken', 400);
    }
    throw error;
  }
};

// ---------- streak and garden ----------
export const getStreak = async () => safeFetchObject((async () => {
  const userId = await getAppUserId();
  const { data, error } = await supabase.from('users').select('streak_data').eq('id', userId).single();
  if (error) throwPostgrestError(error);
  return parseJsonish(data?.streak_data) || {};
})(), {});

export const updateStreak = async (streakData: unknown) => {
  const userId = await getAppUserId();
  const { error } = await supabase
    .from('users')
    .update({ streak_data: JSON.stringify(streakData || {}) })
    .eq('id', userId);
  if (error) throwPostgrestError(error);
  return { message: 'Streak data saved' };
};

export const getPetCustomization = async () => safeFetchObject((async () => {
  const userId = await getAppUserId();
  const { data, error } = await supabase.from('users').select('pet_customization').eq('id', userId).single();
  if (error) throwPostgrestError(error);
  return parseJsonish(data?.pet_customization) || DEFAULT_PET_CUSTOMIZATION;
})(), DEFAULT_PET_CUSTOMIZATION);

export const updatePetCustomization = async (customization: unknown) => {
  const userId = await getAppUserId();
  const { error } = await supabase
    .from('users')
    .update({ pet_customization: JSON.stringify(customization || DEFAULT_PET_CUSTOMIZATION) })
    .eq('id', userId);
  if (error) throwPostgrestError(error);
  return {
    message: 'Garden customization saved',
    customization: customization || DEFAULT_PET_CUSTOMIZATION,
  };
};

// ---------- public profiles and friends ----------
export const searchUsers = async (query?: string | null) => {
  const trimmedQuery = (query || '').trim();
  if (trimmedQuery.length < 2) return [];

  const { data, error } = await supabase.rpc('search_public_users', { search_query: trimmedQuery });
  if (error) throwPostgrestError(error);
  return (data || []).map(mapSocialUserRow);
};

export const getUserProfile = async (userId: UserId) => {
  const { data, error } = await supabase.rpc('get_public_user_profile', { target_user_id: Number(userId) });
  if (error) throwPostgrestError(error);

  const profileRow = Array.isArray(data) ? data[0] : data;
  if (!profileRow) throw errorWithStatus('User not found', 404);
  return mapPublicProfileRow(profileRow);
};

export const getFriends = async () => {
  const { data, error } = await supabase.rpc('list_friends');
  if (error) throwPostgrestError(error);
  return (data || []).map(mapFriendRow);
};

export const sendFriendRequest = async (userId: UserId) => {
  const { data, error } = await supabase.rpc('send_friend_request', { target_user_id: Number(userId) });
  if (error) throwPostgrestError(error);
  return data || { message: 'Friend request sent' };
};

export const acceptFriendRequest = async (userId: UserId) => {
  const { data, error } = await supabase.rpc('accept_friend_request', { requester_user_id: Number(userId) });
  if (error) throwPostgrestError(error);
  return data || { message: 'Friend request accepted' };
};

export const removeFriend = async (userId: UserId) => {
  const { data, error } = await supabase.rpc('remove_friendship', { target_user_id: Number(userId) });
  if (error) throwPostgrestError(error);
  return data || { message: 'Friend removed' };
};
