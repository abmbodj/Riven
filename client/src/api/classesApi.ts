// Classes, assignments, the weekly schedule, calendar sources and the Canvas LMS integration
// (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import type { TablesUpdate } from '../types/database';
import { getAppUserId } from './core/appUser';
import type { JsonRecord } from './core/json';
import { throwPostgrestError } from './core/postgrestError';
import { edgeFunctionFetch } from './core/session';

type Id = string;
type Optional = string | null | undefined;

// ---------- classes ----------
export const getClasses = async () => {
  const { data, error } = await supabase
    .from('classes')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throwPostgrestError(error);
  return data || [];
};

export const createClass = async (name: string, color?: Optional, professor?: Optional, room?: Optional, zoom_link?: Optional, subject?: Optional) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('classes')
    .insert({
      user_id: userId,
      name,
      color: color || null,
      professor: professor || null,
      room: room || null,
      zoom_link: zoom_link || null,
      subject: subject || null,
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const updateClass = async (id: Id, name?: string, color?: Optional, professor?: Optional, room?: Optional, zoom_link?: Optional, subject?: Optional) => {
  const updates: TablesUpdate<'classes'> = {};
  if (name !== undefined) updates.name = name;
  if (color !== undefined) updates.color = color;
  if (professor !== undefined) updates.professor = professor;
  if (room !== undefined) updates.room = room;
  if (zoom_link !== undefined) updates.zoom_link = zoom_link;
  if (subject !== undefined) updates.subject = subject;
  const { data, error } = await supabase
    .from('classes')
    .update(updates)
    .eq('id', id)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteClass = async (id: Id) => {
  const { error } = await supabase.from('classes').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Class deleted' };
};

// ---------- assignments ----------
export const getAssignments = async (classId?: Id | null) => {
  let query = supabase.from('assignments').select('*').order('created_at', { ascending: false });
  if (classId) query = query.eq('class_id', classId);
  const { data, error } = await query;
  if (error) throwPostgrestError(error);
  return data || [];
};

export const createAssignment = async (class_id: string, title: string, description?: Optional, due_date?: Optional, type?: Optional) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('assignments')
    .insert({
      user_id: userId,
      class_id,
      title,
      description: description || null,
      status: 'Todo',
      due_date: due_date || null,
      type: type || 'homework',
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const updateAssignment = async (id: Id, updates: TablesUpdate<'assignments'>) => {
  const { data, error } = await supabase
    .from('assignments')
    .update(updates)
    .eq('id', id)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteAssignment = async (id: Id) => {
  const { error } = await supabase.from('assignments').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Assignment deleted' };
};

// ---------- weekly schedule ----------
export const getSchedule = async () => {
  const { data, error } = await supabase.from('schedule_slots').select('*');
  if (error) throwPostgrestError(error);
  return data || [];
};

export const createScheduleSlot = async (class_id: string, day_of_week: number, start_time: string, end_time: string) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('schedule_slots')
    .insert({ user_id: userId, class_id, day_of_week, start_time, end_time })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteScheduleSlot = async (id: Id) => {
  const { error } = await supabase.from('schedule_slots').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Schedule slot deleted' };
};

// ---------- calendar sources ----------
export const getCalendarSources = async () => {
  const { data, error } = await supabase
    .from('calendar_sources')
    .select('*')
    .order('created_at', { ascending: true });
  if (error) throwPostgrestError(error);
  return data || [];
};

export const addCalendarSource = async ({ label, url, color, type = 'ical' }: { label: string; url: string; color?: Optional; type?: string }) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('calendar_sources')
    .insert({ user_id: userId, label, url, color, type, import_mode: 'url', file_name: null })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteCalendarSource = async (id: Id) => {
  const { error } = await supabase.from('calendar_sources').delete().eq('id', id);
  if (error) throwPostgrestError(error);
};

export const syncCalendarSource = (sourceId: Id) => edgeFunctionFetch('calendar-source-sync', { method: 'POST', body: { sourceId } });

type IcsFileInput = { label?: string; sourceId?: Id; color?: Optional; fileName?: string; icsText: string };

export const importCalendarSourceFile = ({ label, color, fileName, icsText }: IcsFileInput) => edgeFunctionFetch('calendar-source-file-import', {
  method: 'POST',
  body: { label, color, fileName, icsText },
});

export const replaceCalendarSourceFile = ({ sourceId, color, fileName, icsText }: IcsFileInput) => edgeFunctionFetch('calendar-source-file-import', {
  method: 'POST',
  body: { sourceId, color, fileName, icsText, replaceExisting: true },
});

// ---------- Canvas LMS ----------
const callCanvasLmsEndpoint = ({ action, payload }: { action: string; payload?: JsonRecord }) => edgeFunctionFetch('canvas-lms', {
  method: 'POST',
  body: { action, ...(payload || {}) },
});

export const connectCanvas = (icalUrl: string) => callCanvasLmsEndpoint({ action: 'connect', payload: { icalUrl } });
export const disconnectCanvas = () => callCanvasLmsEndpoint({ action: 'disconnect' });
export const setCanvasAutoSync = (enabled: boolean) => callCanvasLmsEndpoint({ action: 'set-auto-sync', payload: { enabled } });
export const getCanvasSettings = async () => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('users')
    .select('canvas_ical_url, canvas_auto_sync_enabled, last_canvas_sync_at, last_canvas_auto_sync_error')
    .eq('id', userId)
    .single();
  if (error) throwPostgrestError(error);

  return {
    isConnected: Boolean(data?.canvas_ical_url),
    canvasUrl: data?.canvas_ical_url || '',
    autoSyncEnabled: Boolean(data?.canvas_auto_sync_enabled),
    lastSyncAt: data?.last_canvas_sync_at || null,
    lastAutoSyncError: data?.last_canvas_auto_sync_error || '',
  };
};
export const syncCanvas = (adGranted = false) => callCanvasLmsEndpoint({ action: 'sync', payload: { adGranted } });
export const previewCanvasSemesterCleanup = () => callCanvasLmsEndpoint({ action: 'preview-semester-cleanup' });
export const archiveCanvasSemesterClasses = (classIds: string[]) => callCanvasLmsEndpoint({ action: 'archive-semester-classes', payload: { classIds } });
export const restoreArchivedClass = (classId: string) => callCanvasLmsEndpoint({ action: 'restore-class', payload: { classId } });
export const searchCanvasSchools = (q: string) => callCanvasLmsEndpoint({ action: 'school-search', payload: { q } });
export const requestSchoolSupport = ({ school, domain }: { school: string; domain?: string }) => callCanvasLmsEndpoint({
  action: 'request-school',
  payload: { school, domain },
});
