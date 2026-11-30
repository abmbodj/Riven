// Direct messages: conversations, messages with images and shared resources, delivery/read
// receipts, realtime updates and typing presence (RIV-025: split out of authApi.js,
// re-exported from it).
import type { PostgrestError, RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import type { TablesInsert } from '../types/database';
import { isSharedMessageType, normalizeSharedPayload, serializeSharedPayload } from '../utils/sharedResources.js';
import { asRecord, isRecord, type JsonRecord } from './core/json';
import { throwPostgrestError } from './core/postgrestError';
import type { ApiError } from './core/session';
import { parseJsonish } from './core/userRows';
import { getUserProfile } from './profileApi';
import { resolveCurrentUser, type AuthUser } from './signInApi';

const MESSAGE_IMAGE_BUCKET = 'message-images';
const MESSAGE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const MESSAGE_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
const MESSAGE_IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

type Opt<T> = T | null | undefined;
type UserId = number | string;

const errorWithStatus = (message: string, status = 400): ApiError => {
  const error: ApiError = new Error(message);
  error.status = status;
  return error;
};

const getMessageImageExtension = (file: { type?: string; name?: string }) => {
  const fromType = MESSAGE_IMAGE_EXTENSIONS[file?.type || ''];
  if (fromType) return fromType;
  const nameExt = String(file?.name || '').split('.').pop()?.toLowerCase() || '';
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif'].includes(nameExt)) {
    return nameExt === 'jpeg' ? 'jpg' : nameExt;
  }
  return 'jpg';
};

const createMessageImageId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function validateMessageImageFile(file: Opt<Blob>): asserts file is Blob {
  if (!file) throw errorWithStatus('Choose an image to send.');
  if (!MESSAGE_IMAGE_TYPES.has(file.type)) throw errorWithStatus('Images must be JPG, PNG, GIF, WebP, or AVIF.');
  if (file.size > MESSAGE_IMAGE_MAX_BYTES) throw errorWithStatus('Images must be 5 MB or smaller.');
}

const createMessageImageSignedUrl = async (imagePath: unknown) => {
  const normalizedPath = String(imagePath || '').trim();
  if (!normalizedPath) return null;
  const { data, error } = await supabase.storage.from(MESSAGE_IMAGE_BUCKET).createSignedUrl(normalizedPath, 60 * 60);
  if (error) throwPostgrestError(error);
  return data?.signedUrl || null;
};

export const refreshMessageImageUrl = async (imagePath: string) => createMessageImageSignedUrl(imagePath);

/** A messages row from a query or a realtime payload (fields read by the mapper). */
type MessageRowLike = JsonRecord;

const deriveMessageDeliveryStatus = (row: MessageRowLike, currentUser: AuthUser, isRead: boolean) => {
  if (row.sender_id !== currentUser.id) return 'received';
  if (isRead) return 'read';
  if (row.delivered_at) return 'delivered';
  return 'sent';
};

const mapMessageRowBase = (value: unknown, currentUser: AuthUser) => {
  const row = asRecord(value);
  const messageType = row.message_type || 'text';
  const sharedResource = normalizeSharedPayload(parseJsonish(row.deck_data), messageType);
  const isRead = Boolean(row.is_read) || Boolean(row.read_at);
  const isMine = row.sender_id === currentUser.id;

  return {
    id: row.id,
    clientMessageId: row.client_message_id || null,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    senderUsername: isMine ? currentUser.username || null : null,
    senderAvatar: isMine ? currentUser.avatar || null : null,
    content: row.content,
    messageType,
    sharedResource,
    deckData: sharedResource,
    imageUrl: row.image_url || null,
    imagePath: row.image_path || null,
    imageLoadError: false,
    isEdited: Boolean(row.is_edited),
    isRead,
    deliveredAt: row.delivered_at || null,
    readAt: row.read_at || null,
    deliveryStatus: deriveMessageDeliveryStatus(row, currentUser, isRead),
    replyToId: row.reply_to_id || null,
    replyTo: null,
    createdAt: row.created_at,
    isMine,
  };
};

export type DirectMessage = ReturnType<typeof mapMessageRowBase>;

const mapMessageRow = async (row: unknown, currentUser: AuthUser): Promise<DirectMessage> => {
  const message = mapMessageRowBase(row, currentUser);
  if (!message.imageUrl && message.imagePath) {
    try {
      message.imageUrl = await createMessageImageSignedUrl(message.imagePath);
    } catch {
      message.imageLoadError = true;
    }
  }
  return message;
};

export const uploadMessageImage = async (receiverId: Opt<UserId>, file: Opt<Blob & { name?: string }>, currentUserOverride: AuthUser | null = null) => {
  if (!receiverId) throw errorWithStatus('Receiver ID is required.');
  validateMessageImageFile(file);

  const currentUser = asRecord(await resolveCurrentUser(currentUserOverride));
  const path = `${currentUser.id}/${Number(receiverId)}/${createMessageImageId()}.${getMessageImageExtension(file)}`;

  const { error } = await supabase.storage.from(MESSAGE_IMAGE_BUCKET).upload(path, file, { contentType: file.type, upsert: false });
  if (error) throwPostgrestError(error);
  return { path };
};

const mapConversationRow = (value: unknown) => {
  const row = asRecord(value);
  return {
    userId: row.user_id ?? row.userId,
    username: row.username || 'Unknown',
    avatar: row.avatar || null,
    lastMessage: row.last_message ?? row.lastMessage ?? '',
    lastMessageType: row.last_message_type ?? row.lastMessageType ?? 'text',
    lastMessageAt: row.last_message_at ?? row.lastMessageAt,
    isOwnMessage: Boolean(row.is_own_message ?? row.isOwnMessage),
    unreadCount: Number(row.unread_count ?? row.unreadCount ?? 0),
  };
};

type ConversationDraft = {
  userId: number;
  lastMessage: string;
  lastMessageType: string;
  lastMessageAt: string | null;
  isOwnMessage: boolean;
  unreadCount: number;
};

const timeOf = (value: unknown) => new Date(typeof value === 'string' || typeof value === 'number' ? value : NaN).getTime();

export const getConversations = async (currentUserOverride: AuthUser | null = null) => {
  const currentUser = asRecord(await resolveCurrentUser(currentUserOverride));

  let rpcResult: { data: unknown; error: PostgrestError | null } | null = null;
  try {
    rpcResult = await supabase.rpc('list_dm_conversations');
  } catch {
    rpcResult = null;
  }
  if (rpcResult && !rpcResult.error && Array.isArray(rpcResult.data)) {
    return rpcResult.data.map(mapConversationRow);
  }

  // Fallback when the RPC is unavailable: group the user's messages client-side.
  const { data, error } = await supabase
    .from('messages')
    .select('*')
    .or(`sender_id.eq.${currentUser.id},receiver_id.eq.${currentUser.id}`)
    .order('created_at', { ascending: false });
  if (error) throwPostgrestError(error);

  const grouped = new Map<number, ConversationDraft>();
  for (const message of data || []) {
    const otherUserId = message.sender_id === currentUser.id ? message.receiver_id : message.sender_id;
    const existing = grouped.get(otherUserId);

    if (!existing) {
      grouped.set(otherUserId, {
        userId: otherUserId,
        lastMessage: message.content,
        lastMessageType: message.message_type || 'text',
        lastMessageAt: message.created_at,
        isOwnMessage: message.sender_id === currentUser.id,
        unreadCount: message.receiver_id === currentUser.id && !message.is_read ? 1 : 0,
      });
      continue;
    }

    if (message.receiver_id === currentUser.id && !message.is_read) {
      existing.unreadCount += 1;
    }
  }

  const profiles = await Promise.all([...grouped.keys()].map(async (userId) => [userId, await getUserProfile(userId)] as const));
  const profileMap = new Map(profiles);

  return [...grouped.values()]
    .map((conversation) => ({
      ...conversation,
      username: profileMap.get(conversation.userId)?.username || 'Unknown',
      avatar: profileMap.get(conversation.userId)?.avatar || null,
    }))
    .sort((left, right) => timeOf(right.lastMessageAt) - timeOf(left.lastMessageAt));
};

export const markMessagesDelivered = async (otherUserId: UserId) => {
  const { error } = await supabase.rpc('mark_messages_delivered', { other_user_id: Number(otherUserId) });
  if (error) throwPostgrestError(error);
  return { success: true };
};

export const markMessagesRead = async (otherUserId: UserId) => {
  const { error } = await supabase.rpc('mark_messages_read', { other_user_id: Number(otherUserId) });
  if (error) throwPostgrestError(error);
  return { success: true };
};

export const getMessages = async (userId: UserId, limit = 50, before?: Opt<string>, currentUserOverride: AuthUser | null = null) => {
  const currentUser = asRecord(await resolveCurrentUser(currentUserOverride));
  let query = supabase
    .from('messages')
    .select('*')
    .or(`and(sender_id.eq.${currentUser.id},receiver_id.eq.${Number(userId)}),and(sender_id.eq.${Number(userId)},receiver_id.eq.${currentUser.id})`);
  if (before) {
    query = query.lt('created_at', before);
  }

  const { data, error } = await query.order('created_at', { ascending: false }).limit(limit || 50);
  if (error) throwPostgrestError(error);

  if (!before) {
    try {
      await markMessagesDelivered(userId);
    } catch { /* non-critical compatibility path */ }

    const { error: readError } = await supabase.rpc('mark_messages_read', { other_user_id: Number(userId) });
    if (readError) {
      console.warn('[authApi] Failed to mark messages as read:', readError.message || readError);
    }
  }

  const sortedRows = (data || []).slice().sort((left, right) => timeOf(left.created_at) - timeOf(right.created_at));
  return Promise.all(sortedRows.map((row) => mapMessageRow(row, currentUser)));
};

/** PostgREST could not find client_message_id (database older than that column). */
const isMissingClientMessageIdSchemaError = (error: Opt<PostgrestError>) => {
  if (!error) return false;
  const normalized = [error.code, error.message, error.details, error.hint].filter(Boolean).join(' ').toLowerCase();
  return normalized.includes('client_message_id')
    && (error.code === 'PGRST204' || normalized.includes('schema cache') || normalized.includes('could not find'));
};

export const sendMessage = async (
  receiverId: Opt<UserId>,
  content: Opt<string>,
  messageType: Opt<string> = 'text',
  sharedData: Opt<JsonRecord> = null,
  imageUrl: Opt<string> = null,
  currentUserOverride: AuthUser | null = null,
  replyToId: Opt<UserId> = null,
  imagePath: Opt<string> = null,
  options: { clientMessageId?: string | null } | string | null = {},
) => {
  if (!receiverId) throw errorWithStatus('Receiver ID is required');
  if (!content && !imageUrl && !imagePath && !sharedData) throw errorWithStatus('Message content, image or shared resource is required');
  if (content && content.trim().length === 0 && !imageUrl && !imagePath && !sharedData) throw errorWithStatus('Message content cannot be empty');
  if (content && content.length > 5000) throw errorWithStatus('Message content must be under 5000 characters');

  const normalizedSharedData = sharedData && isSharedMessageType(messageType)
    ? serializeSharedPayload({
      kind: messageType,
      ...sharedData,
      sourceId: sharedData.sourceId ?? sharedData.id,
    })
    : null;

  if (isSharedMessageType(messageType) && !normalizedSharedData) {
    throw errorWithStatus('Shared resource data is required');
  }

  const currentUser = asRecord(await resolveCurrentUser(currentUserOverride));
  const clientMessageId = typeof options === 'string' ? options : (options?.clientMessageId || null);
  const insertPayload: TablesInsert<'messages'> = {
    sender_id: Number(currentUser.id),
    receiver_id: Number(receiverId),
    content: content || '',
    message_type: messageType || 'text',
    deck_data: normalizedSharedData ? JSON.stringify(normalizedSharedData) : null,
    image_url: imageUrl || null,
    reply_to_id: replyToId ? Number(replyToId) : null,
  };
  if (clientMessageId) insertPayload.client_message_id = clientMessageId;
  if (imagePath) insertPayload.image_path = imagePath;

  const insertMessageRow = (payload: TablesInsert<'messages'>) => supabase.from('messages').insert(payload).select('*').single();

  let { data, error } = await insertMessageRow(insertPayload);
  if (error && clientMessageId && isMissingClientMessageIdSchemaError(error)) {
    const { client_message_id: _omitted, ...fallbackPayload } = insertPayload;
    ({ data, error } = await insertMessageRow(fallbackPayload));
  }

  if (error) throwPostgrestError(error);
  return mapMessageRow(data, currentUser);
};

export const editMessage = async (id: UserId, content: Opt<string>, currentUserOverride: AuthUser | null = null) => {
  if (!content) throw errorWithStatus('Message content is required');

  const currentUser = asRecord(await resolveCurrentUser(currentUserOverride));
  const { data, error } = await supabase
    .from('messages')
    .update({ content, is_edited: 1 })
    .eq('id', Number(id))
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return mapMessageRow(data, currentUser);
};

export const deleteMessage = async (id: UserId) => {
  const { error } = await supabase.from('messages').delete().eq('id', Number(id));
  if (error) throwPostgrestError(error);
  return { success: true };
};

export const getUnreadCount = async (currentUserOverride: AuthUser | null = null) => {
  const currentUser = asRecord(await resolveCurrentUser(currentUserOverride));
  const { count, error } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('receiver_id', Number(currentUser.id))
    .eq('is_read', 0);
  if (error) throwPostgrestError(error);
  return { count: count || 0 };
};

type MessagePayload = RealtimePostgresChangesPayload<JsonRecord>;

export const subscribeToMessages = (currentUserId: unknown, handlers: {
  onInsert?: (message: DirectMessage) => void;
  onUpdate?: (message: DirectMessage) => void;
  onDelete?: (message: DirectMessage) => void;
  onSubscribed?: () => void;
} = {}) => {
  const self: AuthUser = { id: currentUserId };
  const channel = supabase
    .channel(`messages_${currentUserId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, async (payload: MessagePayload) => {
      handlers.onInsert?.(await mapMessageRow(payload.new, self));
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'messages' }, async (payload: MessagePayload) => {
      handlers.onUpdate?.(await mapMessageRow(payload.new, self));
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages' }, async (payload: MessagePayload) => {
      handlers.onDelete?.(await mapMessageRow(payload.old, self));
    });

  channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') handlers.onSubscribed?.();
  });
  return () => supabase.removeChannel(channel);
};

export const subscribeToTypingPresence = (currentUserId: unknown, otherUserId: unknown, handlers: { onTypingChange?: (isTyping: boolean) => void } = {}) => {
  const normalizedCurrentUserId = Number(currentUserId);
  const normalizedOtherUserId = Number(otherUserId);

  if (!Number.isInteger(normalizedCurrentUserId) || !Number.isInteger(normalizedOtherUserId)) {
    return {
      startTyping: () => Promise.resolve(),
      stopTyping: () => Promise.resolve(),
      unsubscribe: () => {},
    };
  }

  const channelName = `dm_${Math.min(normalizedCurrentUserId, normalizedOtherUserId)}_${Math.max(normalizedCurrentUserId, normalizedOtherUserId)}`;
  const channel = supabase.channel(channelName, {
    config: { presence: { key: `user-${normalizedCurrentUserId}` } },
  });

  const syncTypingState = () => {
    const state = channel.presenceState?.() || {};
    const isOtherUserTyping = Object.values(state)
      .flat()
      .some((presence: unknown) => isRecord(presence) && Number(presence.userId) === normalizedOtherUserId && presence.isTyping === true);
    handlers.onTypingChange?.(isOtherUserTyping);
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
