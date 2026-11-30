// Shared shapes for user rows: the self-profile projection, role flags, and the mappers the
// auth, profile, social and messaging modules use (RIV-025: moved from authApi.js).
import { Capacitor } from '@capacitor/core';
import { supabase } from '../../lib/supabaseClient';
import { getAppUserId } from './appUser';
import { throwPostgrestError } from './postgrestError';
import type { ApiError } from './session';

export const DEFAULT_PET_CUSTOMIZATION = {
  gardenTheme: 'cottage',
  decorations: [],
  specialPlants: [],
};

// A literal (not a join) so the typed client can infer the selected row.
export const SELF_PROFILE_SELECT = 'id, username, display_name, email, share_code, avatar, banner, bio, streak_data, pet_customization, role, is_admin, created_at, two_fa_enabled, subscription_tier, subscription_expires_at, stripe_customer_id, stripe_subscription_id, simulate_free_tier, email_verified, onboarding_completed_at, onboarding_step';

export const isValidProfileUsername = (username: string) => (
  username.length >= 2
  && username.length <= 30
  && /^[a-zA-Z0-9_]+$/.test(username)
);

/** A JSON column that may arrive as an object or as a JSON string. */
export const parseJsonish = (value: unknown): unknown => {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
};

/** Columns the mappers read; rows come from `users` selects and from social RPCs. */
export type UserRowLike = {
  id?: number | null;
  username?: string | null;
  display_name?: string | null;
  email?: string | null;
  share_code?: string | null;
  avatar?: string | null;
  banner?: string | null;
  bio?: string | null;
  streak_data?: unknown;
  pet_customization?: unknown;
  role?: string | null;
  is_admin?: boolean | number | null;
  is_owner?: boolean | number | null;
  created_at?: string | null;
  two_fa_enabled?: boolean | number | null;
  subscription_tier?: string | null;
  subscription_expires_at?: string | null;
  stripe_customer_id?: string | null;
  stripe_subscription_id?: string | null;
  simulate_free_tier?: boolean | number | null;
  email_verified?: boolean | number | null;
  onboarding_completed_at?: string | null;
  onboarding_step?: number | string | null;
  deck_count?: number | string | null;
  friendship_status?: string | null;
  friendship_direction?: string | null;
  status?: string | null;
  is_outgoing?: boolean | null;
};

const normalizeRoleFlags = (row: UserRowLike) => {
  const role = row.role || (row.is_owner ? 'owner' : row.is_admin ? 'admin' : 'user');
  const isOwner = Boolean(row.is_owner || role === 'owner');
  const isAdmin = Boolean(row.is_admin || isOwner || role === 'admin');
  return { role, isAdmin, isOwner };
};

export const mapSocialUserRow = (row: UserRowLike) => {
  const { role, isAdmin, isOwner } = normalizeRoleFlags(row);
  return {
    id: row.id,
    username: row.username,
    avatar: row.avatar || null,
    banner: row.banner || null,
    bio: row.bio || '',
    shareCode: row.share_code || null,
    role,
    isAdmin,
    isOwner,
  };
};

export const mapPublicProfileRow = (row: UserRowLike) => {
  const { role, isAdmin, isOwner } = normalizeRoleFlags(row);
  return {
    id: row.id,
    username: row.username,
    avatar: row.avatar || null,
    banner: row.banner || null,
    bio: row.bio || '',
    shareCode: row.share_code || null,
    createdAt: row.created_at || null,
    role,
    isAdmin,
    isOwner,
    deckCount: Number(row.deck_count || 0),
    friendshipStatus: row.friendship_status || null,
    friendshipDirection: row.friendship_direction || null,
  };
};

export const mapFriendRow = (row: UserRowLike) => {
  const { role, isAdmin, isOwner } = normalizeRoleFlags(row);
  return {
    id: row.id,
    username: row.username,
    avatar: row.avatar || null,
    bio: row.bio || '',
    status: row.status,
    role,
    isAdmin,
    isOwner,
    isOutgoing: Boolean(row.is_outgoing),
    createdAt: row.created_at || null,
  };
};

/** The signed-in user's own profile, including the premium access the client shows. */
export const mapOwnUserRow = (row: UserRowLike) => {
  const { role, isAdmin, isOwner } = normalizeRoleFlags(row);
  const baseTier = row.subscription_tier || 'free';
  const hasStripeBilling = Boolean(row.stripe_customer_id || row.stripe_subscription_id);
  let premiumAccessSource = 'free';

  if (role === 'owner' && !row.simulate_free_tier) {
    premiumAccessSource = 'owner_included';
  } else if (role === 'admin' && !row.simulate_free_tier) {
    premiumAccessSource = 'admin_included';
  } else if (role === 'friends') {
    premiumAccessSource = 'friends_included';
  } else if (baseTier === 'lifetime') {
    premiumAccessSource = 'lifetime';
  } else if (baseTier === 'supporter') {
    // supporter access requires subscription_expires_at > now.
    // null means not-yet-backfilled: treat as active to avoid a false client lockout.
    const expiresAt = row.subscription_expires_at;
    const supporterActive = !expiresAt || new Date(expiresAt).getTime() > Date.now();
    premiumAccessSource = supporterActive ? 'subscription' : 'free';
  }

  const effectiveTier = premiumAccessSource === 'subscription'
    ? 'supporter'
    : premiumAccessSource === 'free'
      ? 'free'
      : 'lifetime';
  const hasManageableSubscription = premiumAccessSource === 'subscription'
    && (Capacitor.isNativePlatform() || hasStripeBilling);

  const base = {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    email: row.email,
    shareCode: row.share_code || null,
    avatar: row.avatar || null,
    banner: row.banner || null,
    bio: row.bio || '',
    streakData: parseJsonish(row.streak_data) || {},
    petCustomization: parseJsonish(row.pet_customization) || DEFAULT_PET_CUSTOMIZATION,
    role,
    isAdmin,
    isOwner,
    createdAt: row.created_at || null,
    twoFAEnabled: Boolean(row.two_fa_enabled),
    base_subscription_tier: baseTier,
    subscription_tier: effectiveTier,
    subscription_expires_at: row.subscription_expires_at || null,
    stripe_customer_id: row.stripe_customer_id || null,
    stripe_subscription_id: row.stripe_subscription_id || null,
    premium_access_source: premiumAccessSource,
    has_manageable_subscription: hasManageableSubscription,
    simulate_free_tier: Boolean(row.simulate_free_tier),
    email_verified: Boolean(row.email_verified),
  };

  return {
    ...base,
    onboardingCompletedAt: row.onboarding_completed_at != null && row.onboarding_completed_at !== ''
      ? row.onboarding_completed_at
      : null,
    onboardingStep: Number(row.onboarding_step) || 0,
  };
};

export type OwnUser = ReturnType<typeof mapOwnUserRow>;

const accountSetupRequired = (): ApiError => {
  const err: ApiError = new Error('Account setup required');
  err.code = 'ACCOUNT_SETUP_REQUIRED';
  err.status = 401;
  return err;
};

/** The users row of the signed-in Supabase auth user (throws ACCOUNT_SETUP_REQUIRED if none). */
export const getSupabaseSelfUserRow = async (verifiedAuthUserId: string | null = null) => {
  let authUserId = verifiedAuthUserId;
  if (!authUserId) {
    const { data: { user: authUser } } = await supabase.auth.getUser();
    authUserId = authUser?.id || null;
  }
  if (!authUserId) throw accountSetupRequired();

  const { data, error } = await supabase
    .from('users')
    .select(SELF_PROFILE_SELECT)
    .eq('supabase_auth_id', authUserId)
    .single();

  if (error) {
    if (error.code === 'PGRST116') throw accountSetupRequired();
    throwPostgrestError(error);
  }
  return data;
};

/** The users row of the current app user (by app user id). */
export const loadCurrentUserRow = async () => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('users')
    .select(SELF_PROFILE_SELECT)
    .eq('id', userId)
    .single();
  if (error) throwPostgrestError(error);
  return data;
};
