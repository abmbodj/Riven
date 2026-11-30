// Study-group chat: messages, realtime updates and typing presence (RIV-025: split out of
// authApi.js, re-exported from it).
import type { RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { getAppUserId } from './core/appUser';
import { asArray, asRecord, isRecord, type JsonRecord } from './core/json';
import { throwPostgrestError } from './core/postgrestError';

type Id = string;

export type GroupMessage = {
  id: unknown;
  groupId: unknown;
  senderId: unknown;
  senderUsername: unknown;
  senderAvatar: unknown;
  content: unknown;
  isEdited: boolean;
  createdAt: unknown;
  isMine: boolean;
};

const mapGroupMessageRow = (value: unknown, currentUserId: unknown): GroupMessage => {
  const row = asRecord(value);
  return {
    id: row.id,
    groupId: row.group_id,
    senderId: row.sender_id,
    senderUsername: row.sender_username || null,
    senderAvatar: row.sender_avatar || null,
    content: row.content,
    isEdited: Boolean(row.is_edited),
    createdAt: row.created_at,
    isMine: Number(row.sender_id) === Number(currentUserId),
  };
};

const timeOf = (value: unknown): number => new Date(typeof value === 'string' || typeof value === 'number' ? value : NaN).getTime();

const sortGroupMessagesChronologically = (messages: GroupMessage[] = []) => (
  [...messages].sort((left, right) => {
    const leftTime = timeOf(left.createdAt);
    const rightTime = timeOf(right.createdAt);
    if (leftTime !== rightTime) return leftTime - rightTime;
    return String(left.id).localeCompare(String(right.id));
  })
);

export const getGroupMessages = async (groupId: Id, { before, limit = 50 }: { before?: string | null; limit?: number } = {}) => {
  const currentUserId = await getAppUserId();
  const { data, error } = await supabase.rpc('list_group_messages', {
    target_group_id: groupId,
    before_id: before || undefined,
    page_limit: Math.min(limit, 100),
  });
  if (error) throwPostgrestError(error);
  return sortGroupMessagesChronologically(asArray(data).map((row) => mapGroupMessageRow(row, currentUserId)));
};

export const sendGroupMessage = async (groupId: Id, content: string) => {
  const currentUserId = await getAppUserId();
  const { data, error } = await supabase
    .from('group_messages')
    .insert({ group_id: groupId, sender_id: currentUserId, content: content.trim() })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return mapGroupMessageRow({ ...data, sender_username: null, sender_avatar: null }, currentUserId);
};

export const editGroupMessage = async (groupId: Id, messageId: Id, content: string) => {
  const currentUserId = await getAppUserId();
  const { data, error } = await supabase
    .from('group_messages')
    .update({ content: content.trim(), is_edited: true, updated_at: new Date().toISOString() })
    .eq('id', messageId)
    .eq('group_id', groupId)
    .eq('sender_id', currentUserId)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return mapGroupMessageRow({ ...data, sender_username: null, sender_avatar: null }, currentUserId);
};

export const deleteGroupMessage = async (groupId: Id, messageId: Id) => {
  const currentUserId = await getAppUserId();
  const { error } = await supabase
    .from('group_messages')
    .delete()
    .eq('id', messageId)
    .eq('group_id', groupId)
    .eq('sender_id', currentUserId);
  if (error) throwPostgrestError(error);
};

type MessageHandlers = {
  onInsert?: (message: GroupMessage) => void;
  onUpdate?: (message: GroupMessage) => void;
  onDelete?: (id: unknown) => void;
  onSubscribed?: () => void;
};

export const subscribeToGroupMessages = (groupId: Id, currentUserId: unknown, handlers: MessageHandlers = {}) => {
  const channel = supabase
    .channel(`group_messages_${groupId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'group_messages', filter: `group_id=eq.${groupId}` }, (payload: RealtimePostgresChangesPayload<JsonRecord>) => {
      handlers.onInsert?.(mapGroupMessageRow({ ...asRecord(payload.new), sender_username: null, sender_avatar: null }, currentUserId));
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'group_messages', filter: `group_id=eq.${groupId}` }, (payload: RealtimePostgresChangesPayload<JsonRecord>) => {
      handlers.onUpdate?.(mapGroupMessageRow({ ...asRecord(payload.new), sender_username: null, sender_avatar: null }, currentUserId));
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'group_messages', filter: `group_id=eq.${groupId}` }, (payload: RealtimePostgresChangesPayload<JsonRecord>) => {
      handlers.onDelete?.(asRecord(payload.old).id);
    });

  channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') handlers.onSubscribed?.();
  });
  return () => supabase.removeChannel(channel);
};

export const subscribeToGroupTypingPresence = (
  groupId: Id,
  currentUserId: unknown,
  handlers: { onTypingUsersChange?: (userIds: number[]) => void } = {},
) => {
  const normalizedCurrentUserId = Number(currentUserId);

  if (!groupId || !Number.isInteger(normalizedCurrentUserId)) {
    return {
      startTyping: () => Promise.resolve(),
      stopTyping: () => Promise.resolve(),
      unsubscribe: () => {},
    };
  }

  const channel = supabase.channel(`group_typing_${groupId}`, {
    config: { presence: { key: `user-${normalizedCurrentUserId}` } },
  });

  const syncTypingState = () => {
    const state = channel.presenceState?.() || {};
    const typingUserIds = [...new Set(
      Object.values(state)
        .flat()
        .filter((presence: unknown) => (
          isRecord(presence)
          && Number(presence.userId) !== normalizedCurrentUserId
          && presence.isTyping === true
        ))
        .map((presence: unknown) => Number(asRecord(presence).userId))
        .filter(Number.isInteger),
    )];

    handlers.onTypingUsersChange?.(typingUserIds);
  };

  channel.on('presence', { event: 'sync' }, syncTypingState);
  channel.subscribe(async (status) => {
    if (status === 'SUBSCRIBED') {
      await channel.track({ userId: normalizedCurrentUserId, isTyping: false });
    }
  });

  return {
    startTyping: () => channel.track({ userId: normalizedCurrentUserId, isTyping: true }),
    stopTyping: () => channel.track({ userId: normalizedCurrentUserId, isTyping: false }),
    unsubscribe: () => {
      channel.untrack?.();
      supabase.removeChannel(channel);
    },
  };
};
