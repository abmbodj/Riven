// Feedback, announcements, in-app notifications and push settings (RIV-025: split out of
// authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import { normalizePushPreferences } from './authApiHelpers.js';
import { getAppUserId } from './core/appUser';
import { isRecord } from './core/json';
import { throwPostgrestError } from './core/postgrestError';
import { safeFetchArray } from './core/safeFetch';

type UserOverride = { id?: number | null } | null;

export type FeedbackSubmission = {
  id: number;
  userId: number;
  content: string;
  isFavorited: boolean;
  consideringNotifiedAt: string | null;
  consideringNotifiedBy: number | null;
  createdAt: string | null;
};

export const submitFeedback = async (content: string): Promise<FeedbackSubmission> => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('feedback_submissions')
    .insert({ user_id: userId, content })
    .select('id, user_id, content, is_favorited, considering_notified_at, considering_notified_by, created_at')
    .single();

  if (error) throwPostgrestError(error);

  return {
    id: Number(data.id),
    userId: Number(data.user_id),
    content: String(data.content ?? ''),
    isFavorited: Boolean(data.is_favorited),
    consideringNotifiedAt: data.considering_notified_at ?? null,
    consideringNotifiedBy: data.considering_notified_by ?? null,
    createdAt: data.created_at ?? null,
  };
};

export type ActiveMessage = { id: number; title: string; content: string; type: string | null; createdAt: string | null };

export const getActiveMessages = async () => safeFetchArray<ActiveMessage>((async () => {
  const userId = await getAppUserId();
  const now = new Date().toISOString();

  const [
    { data: messages, error: messagesError },
    { data: dismissed, error: dismissedError },
  ] = await Promise.all([
    supabase
      .from('global_messages')
      .select('id, title, content, type, created_at, expires_at')
      .eq('is_active', 1)
      .order('created_at', { ascending: false }),
    supabase
      .from('user_dismissed_messages')
      .select('message_id')
      .eq('user_id', userId),
  ]);

  if (messagesError) throwPostgrestError(messagesError);
  if (dismissedError) throwPostgrestError(dismissedError);

  const dismissedIds = new Set((dismissed || []).map((row) => row.message_id));

  return (messages || [])
    .filter((message) => !message.expires_at || message.expires_at > now)
    .filter((message) => !dismissedIds.has(message.id))
    .map((message): ActiveMessage => ({
      id: message.id,
      title: message.title,
      content: message.content,
      type: message.type,
      createdAt: message.created_at,
    }));
})());

export const dismissMessage = async (id: number | string) => {
  const userId = await getAppUserId();
  const { error } = await supabase
    .from('user_dismissed_messages')
    .insert({ user_id: userId, message_id: Number(id) });

  if (error && error.code !== '23505') throwPostgrestError(error);
  return { message: 'Message dismissed' };
};

export type UserNotification = {
  id: number;
  userId: number;
  kind: string;
  title: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: string | null;
  dismissedAt: string | null;
};

export const getUserNotifications = async (currentUserOverride: UserOverride = null) => safeFetchArray<UserNotification>((async () => {
  const userId = currentUserOverride?.id || await getAppUserId();
  const { data, error } = await supabase
    .from('user_notifications')
    .select('id, user_id, kind, title, content, metadata, created_at, dismissed_at')
    .eq('user_id', userId)
    .is('dismissed_at', null)
    .order('created_at', { ascending: false });

  if (error) throwPostgrestError(error);

  return (data || []).map((notification): UserNotification => ({
    id: Number(notification.id),
    userId: Number(notification.user_id),
    kind: String(notification.kind ?? 'info'),
    title: String(notification.title ?? ''),
    content: String(notification.content ?? ''),
    metadata: isRecord(notification.metadata) ? notification.metadata : {},
    createdAt: notification.created_at ?? null,
    dismissedAt: notification.dismissed_at ?? null,
  }));
})());

export const dismissUserNotification = async (id: number | string, currentUserOverride: UserOverride = null) => {
  const userId = currentUserOverride?.id || await getAppUserId();
  const { error } = await supabase
    .from('user_notifications')
    .update({ dismissed_at: new Date().toISOString() })
    .eq('id', Number(id))
    .eq('user_id', userId)
    .is('dismissed_at', null);

  if (error) throwPostgrestError(error);
  return { message: 'Notification dismissed' };
};

export const getPushPreferences = async () => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('user_push_preferences')
    .select('messages_enabled, streak_enabled, reengagement_enabled')
    .eq('user_id', userId)
    .maybeSingle();

  if (error && error.code !== 'PGRST116') throwPostgrestError(error);
  return normalizePushPreferences(data);
};

export const updatePushPreferences = async (preferences: unknown) => {
  const userId = await getAppUserId();
  const normalized = normalizePushPreferences(preferences);
  const { data, error } = await supabase
    .from('user_push_preferences')
    .upsert({
      user_id: userId,
      messages_enabled: normalized.messagesEnabled,
      streak_enabled: normalized.streakEnabled,
      reengagement_enabled: normalized.reengagementEnabled,
    }, { onConflict: 'user_id' })
    .select('messages_enabled, streak_enabled, reengagement_enabled')
    .single();

  if (error) throwPostgrestError(error);
  return normalizePushPreferences(data);
};

export const upsertPushDevice = async ({
  installationId,
  platform = 'ios',
  pushToken,
}: { installationId?: string | null; platform?: string | null; pushToken?: string | null }) => {
  const normalizedInstallationId = String(installationId || '').trim();
  const normalizedPlatform = String(platform || '').trim().toLowerCase() || 'ios';
  const normalizedPushToken = String(pushToken || '').trim();

  if (!normalizedInstallationId) {
    throw new Error('installationId is required');
  }
  if (!normalizedPushToken) {
    throw new Error('pushToken is required');
  }

  const { error } = await supabase.rpc('upsert_user_push_device', {
    p_installation_id: normalizedInstallationId,
    p_platform: normalizedPlatform,
    p_push_token: normalizedPushToken,
  });

  if (error) throwPostgrestError(error);
  return { message: 'Push device registered' };
};

export const deactivatePushDevice = async (installationId?: string | null) => {
  const normalizedInstallationId = String(installationId || '').trim();
  if (!normalizedInstallationId) {
    return { message: 'No push installation to deactivate' };
  }

  const { error } = await supabase.rpc('deactivate_user_push_device', {
    p_installation_id: normalizedInstallationId,
  });

  if (error) throwPostgrestError(error);
  return { message: 'Push device deactivated' };
};
