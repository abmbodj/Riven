// Study groups: membership, shared decks/folders/files, the scheduling hub and cram sessions
// (RIV-025: split out of authApi.js, re-exported from it). Reads go through SQL RPCs that
// check membership; writes go through the group-actions / group-sessions edge functions.
import type { PostgrestError, RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { getAppUserId } from './core/appUser';
import { asArray, isRecord, type JsonRecord } from './core/json';
import { throwPostgrestError } from './core/postgrestError';
import { safeFetchArray } from './core/safeFetch';
import { edgeFunctionFetch, type ApiError } from './core/session';

type Id = string;
type ChangePayload = RealtimePostgresChangesPayload<JsonRecord>;

/** data of an RPC/PostgREST result, throwing its error in the app's error shape. */
const unwrap = <T>({ data, error }: { data: T; error: PostgrestError | null }): T => {
  if (error) throwPostgrestError(error);
  return data;
};

const callGroupActionEndpoint = ({ method, action, payload }: { method: string; action: string; payload?: JsonRecord }) =>
  edgeFunctionFetch('group-actions', { method, body: { action, ...(payload || {}) } });

const callGroupSessionEndpoint = ({ action, payload }: { action: string; payload?: JsonRecord }) =>
  edgeFunctionFetch('group-sessions', { method: 'POST', body: { action, ...(payload || {}) } });

type DateInput = string | number | Date | null | undefined;

const normalizeDateValue = (value: DateInput): string | null => {
  if (!value) return null;
  if (typeof value === 'string') return value;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
};

const normalizeTimestampValue = (value: DateInput): string | null => {
  if (!value) return null;
  if (typeof value === 'string') return value;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
};

// ---------- groups ----------
export const getGroups = async () => safeFetchArray((async () => asArray(unwrap(await supabase.rpc('list_user_groups'))))());
export const createGroup = (name: string, class_id?: string | null) => callGroupActionEndpoint({
  method: 'POST',
  action: 'group-create',
  payload: { name, class_id },
});
export const getGroup = async (id: Id) => {
  const data: unknown = unwrap(await supabase.rpc('get_group_details', { target_group_id: id }));
  const group = Array.isArray(data) ? data[0] : data;

  if (!group) {
    const error: ApiError = new Error('Group not found');
    error.status = 404;
    throw error;
  }

  return group;
};
export const updateGroup = (id: Id, updates: JsonRecord) => callGroupActionEndpoint({
  method: 'PUT',
  action: 'group-update',
  payload: { groupId: id, ...updates },
});
export const deleteGroup = (id: Id) => callGroupActionEndpoint({ method: 'DELETE', action: 'group-delete', payload: { groupId: id } });
export const joinGroup = (join_code: string) => callGroupActionEndpoint({ method: 'POST', action: 'group-join', payload: { join_code } });
export const leaveGroup = (id: Id) => callGroupActionEndpoint({ method: 'DELETE', action: 'group-leave', payload: { groupId: id } });
export const getGroupMembers = async (id: Id) => safeFetchArray((async () => (
  asArray(unwrap(await supabase.rpc('list_group_members', { target_group_id: id })))
))());
export const removeGroupMember = (id: Id, userId: number | string) => callGroupActionEndpoint({
  method: 'DELETE',
  action: 'group-member-remove',
  payload: { groupId: id, userId },
});

// ---------- shared decks, folders, files ----------
export const getGroupDecks = async (id: Id) => safeFetchArray((async () => (
  asArray(unwrap(await supabase.rpc('list_group_decks', { target_group_id: id })))
))());
export const shareDeckToGroup = (id: Id, deck_id: number | string) => callGroupActionEndpoint({
  method: 'POST',
  action: 'group-deck-share',
  payload: { groupId: id, deck_id },
});
export const removeDeckFromGroup = (id: Id, deckId: number | string) => callGroupActionEndpoint({
  method: 'DELETE',
  action: 'group-deck-remove',
  payload: { groupId: id, deckId },
});

export const getGroupFolders = async (id: Id) => safeFetchArray((async () => (
  asArray(unwrap(await supabase.rpc('list_group_folders', { target_group_id: id })))
))());
export const createGroupFolder = (id: Id, name: string) => callGroupActionEndpoint({
  method: 'POST',
  action: 'group-folder-create',
  payload: { groupId: id, name },
});
export const renameGroupFolder = (id: Id, folderId: Id, name: string) => callGroupActionEndpoint({
  method: 'PUT',
  action: 'group-folder-update',
  payload: { groupId: id, folderId, name },
});
export const deleteGroupFolder = (id: Id, folderId: Id) => callGroupActionEndpoint({
  method: 'DELETE',
  action: 'group-folder-delete',
  payload: { groupId: id, folderId },
});

export const getGroupFiles = async (id: Id, folderId: Id | null = null) => safeFetchArray((async () => (
  asArray(unwrap(await supabase.rpc('list_group_files', { target_group_id: id, target_folder_id: folderId || undefined })))
))());
export const uploadGroupFile = (id: Id, data: JsonRecord) => callGroupActionEndpoint({
  method: 'POST',
  action: 'group-file-upload',
  payload: { groupId: id, ...data },
});
export const deleteGroupFile = (id: Id, fileId: Id) => callGroupActionEndpoint({
  method: 'DELETE',
  action: 'group-file-delete',
  payload: { groupId: id, fileId },
});

// ---------- scheduling hub ----------
export const getGroupScheduleCalendar = async (groupId: Id, rangeStart: DateInput, rangeEnd: DateInput) => {
  const data = unwrap(await supabase.rpc('get_group_schedule_calendar', {
    target_group_id: groupId,
    range_start: normalizeDateValue(rangeStart) ?? undefined,
    range_end: normalizeDateValue(rangeEnd) ?? undefined,
  }));

  return data || {
    members: [],
    schedule_slots: [],
    availability: [],
    my_availability: [],
    my_schedule_slots: [],
    meetups: [],
  };
};

// Replace-set the caller's painted "free" cells for a group. `cells` is an array
// of { day_of_week (0-6), hour (0-23) } in the member's local week.
export const setGroupAvailability = async (groupId: Id, cells: unknown = []) => unwrap(await supabase.rpc('set_group_availability', {
  target_group_id: groupId,
  cells: Array.isArray(cells)
    ? cells.map((cell: unknown) => ({
      day_of_week: Number(isRecord(cell) ? cell.day_of_week : undefined),
      hour: Number(isRecord(cell) ? cell.hour : undefined),
    }))
    : [],
}));

export const getGroupScheduleShare = async (groupId: Id) => {
  const userId = await getAppUserId();
  const data = unwrap(await supabase
    .from('group_schedule_shares')
    .select('*')
    .eq('group_id', groupId)
    .eq('user_id', userId)
    .maybeSingle());
  return data || null;
};

export const setGroupScheduleShare = async (groupId: Id, visibilityMode: string) => {
  const userId = await getAppUserId();
  return unwrap(await supabase
    .from('group_schedule_shares')
    .upsert({ group_id: groupId, user_id: userId, visibility_mode: visibilityMode })
    .select()
    .single());
};

export type MeetupInput = {
  topic?: string;
  start_at?: DateInput;
  end_at?: DateInput;
  timezone?: string;
  location_label?: string | null;
  location_url?: string | null;
};

export const createGroupMeetup = async (groupId: Id, meetup?: MeetupInput | null) => unwrap(await supabase.rpc('create_group_meetup', {
  target_group_id: groupId,
  target_topic: meetup?.topic ?? '',
  target_start_at: normalizeTimestampValue(meetup?.start_at) ?? '',
  target_end_at: normalizeTimestampValue(meetup?.end_at) ?? '',
  target_timezone: meetup?.timezone ?? undefined,
  target_location_label: meetup?.location_label ?? undefined,
  target_location_url: meetup?.location_url ?? undefined,
}));

export const updateGroupMeetup = async (meetupId: Id, updates?: JsonRecord | null) => {
  const normalizedUpdates: JsonRecord = { ...updates };

  if (updates && Object.prototype.hasOwnProperty.call(updates, 'start_at')) {
    normalizedUpdates.start_at = updates.start_at === null ? null : normalizeTimestampValue(asDateInput(updates.start_at));
  }
  if (updates && Object.prototype.hasOwnProperty.call(updates, 'end_at')) {
    normalizedUpdates.end_at = updates.end_at === null ? null : normalizeTimestampValue(asDateInput(updates.end_at));
  }

  return unwrap(await supabase
    .from('group_meetups')
    .update(normalizedUpdates)
    .eq('id', meetupId)
    .select()
    .single());
};

const asDateInput = (value: unknown): DateInput => (
  typeof value === 'string' || typeof value === 'number' || value instanceof Date ? value : null
);

export const cancelGroupMeetup = async (meetupId: Id) => unwrap(await supabase.rpc('cancel_group_meetup', { target_meetup_id: meetupId }));
export const joinGroupMeetup = async (meetupId: Id) => unwrap(await supabase.rpc('join_group_meetup', { target_meetup_id: meetupId }));
export const leaveGroupMeetup = async (meetupId: Id) => unwrap(await supabase.rpc('leave_group_meetup', { target_meetup_id: meetupId }));

export const listJoinedGroupMeetups = async (rangeStart: DateInput = null, rangeEnd: DateInput = null) => safeFetchArray((async () => (
  asArray(unwrap(await supabase.rpc('list_joined_group_meetups', {
    range_start: normalizeTimestampValue(rangeStart) ?? undefined,
    range_end: normalizeTimestampValue(rangeEnd) ?? undefined,
  })))
))());

type MeetupHandlers = {
  onMeetupCreated?: (row: unknown, payload: ChangePayload) => void;
  onMeetupUpdated?: (row: unknown, old: unknown, payload: ChangePayload) => void;
  onMeetupDeleted?: (old: unknown, payload: ChangePayload) => void;
  onAttendanceChanged?: (payload: ChangePayload) => void;
  onAvailabilityChanged?: (payload: ChangePayload) => void;
  onChanged?: (payload: ChangePayload) => void;
};

export const subscribeToGroupMeetupEvents = (groupId: Id, handlers: MeetupHandlers = {}) => {
  const channel = supabase
    .channel(`group_meetups_${groupId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'group_meetups', filter: `group_id=eq.${groupId}` }, (payload: ChangePayload) => {
      if (payload?.eventType === 'INSERT') handlers.onMeetupCreated?.(payload.new, payload);
      if (payload?.eventType === 'UPDATE') handlers.onMeetupUpdated?.(payload.new, payload.old, payload);
      if (payload?.eventType === 'DELETE') handlers.onMeetupDeleted?.(payload.old, payload);
      handlers.onChanged?.(payload);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'group_meetup_attendees', filter: `group_id=eq.${groupId}` }, (payload: ChangePayload) => {
      handlers.onAttendanceChanged?.(payload);
      handlers.onChanged?.(payload);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'group_member_availability', filter: `group_id=eq.${groupId}` }, (payload: ChangePayload) => {
      handlers.onAvailabilityChanged?.(payload);
      handlers.onChanged?.(payload);
    });

  channel.subscribe();
  return () => supabase.removeChannel(channel);
};

// ---------- cram sessions ----------
export const getGroupSessions = async (id: Id) => safeFetchArray((async () => (
  asArray(unwrap(await supabase.rpc('list_group_sessions', { target_group_id: id })))
))());
export const startGroupSession = (id: Id, deckId: number | string) => callGroupSessionEndpoint({
  action: 'session-start',
  payload: { groupId: id, deckId },
});
export const joinGroupSession = (sessionId: Id) => callGroupSessionEndpoint({ action: 'session-join', payload: { sessionId } });
export const respondToSessionCard = (sessionId: Id, cardId: number | string, knewIt: boolean) => callGroupSessionEndpoint({
  action: 'session-respond',
  payload: { sessionId, cardId, knewIt },
});
export const getSessionResults = async (sessionId: Id) => (
  unwrap(await supabase.rpc('get_group_session_results', { target_session_id: sessionId })) || { weakSpots: [], personalStats: {} }
);
export const endGroupSession = (sessionId: Id) => callGroupSessionEndpoint({ action: 'session-end', payload: { sessionId } });

const statusOfRow = (row: unknown): unknown => (isRecord(row) ? row.status : undefined);

export const subscribeToGroupSessionEvents = (
  groupId: Id,
  handlers: { onStarted?: (row: unknown) => void; onEnded?: (row: unknown) => void } = {},
) => {
  const channel = supabase
    .channel(`group_sessions_${groupId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'cram_sessions', filter: `group_id=eq.${groupId}` }, (payload: ChangePayload) => {
      if (statusOfRow(payload?.new) === 'active') handlers.onStarted?.(payload.new);
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'cram_sessions', filter: `group_id=eq.${groupId}` }, (payload: ChangePayload) => {
      if (statusOfRow(payload?.new) === 'ended' && statusOfRow(payload?.old) !== 'ended') {
        handlers.onEnded?.(payload.new);
        return;
      }
      if (statusOfRow(payload?.new) === 'active' && statusOfRow(payload?.old) !== 'active') {
        handlers.onStarted?.(payload.new);
      }
    });

  channel.subscribe();
  return () => supabase.removeChannel(channel);
};

export const subscribeToCramSession = (
  sessionId: Id,
  handlers: { onProgress?: (progress: { userId: unknown }) => void; onEnded?: (row: unknown) => void } = {},
) => {
  const userIdOf = (payload: ChangePayload) => (isRecord(payload?.new) ? payload.new.user_id : undefined);
  const channel = supabase
    .channel(`cram_session_${sessionId}`)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'cram_responses', filter: `session_id=eq.${sessionId}` }, (payload: ChangePayload) => {
      handlers.onProgress?.({ userId: userIdOf(payload) });
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'cram_responses', filter: `session_id=eq.${sessionId}` }, (payload: ChangePayload) => {
      handlers.onProgress?.({ userId: userIdOf(payload) });
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'cram_sessions', filter: `id=eq.${sessionId}` }, (payload: ChangePayload) => {
      if (statusOfRow(payload?.new) === 'ended' && statusOfRow(payload?.old) !== 'ended') {
        handlers.onEnded?.(payload.new);
      }
    });

  channel.subscribe();
  return () => supabase.removeChannel(channel);
};
