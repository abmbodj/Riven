// Notes and their audio files in Storage (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import type { Json, TablesUpdate } from '../types/database';
import { normalizeRichTextDoc } from '../utils/sharedResources.js';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';

type NoteId = string;

export const getNotes = async (classId?: string | null) => {
  // List projection: exclude the heavy `content` JSONB (the note body); the notes list only
  // renders title / class / source / date. getNote() fetches the full content.
  let query = supabase
    .from('notes')
    .select('id, user_id, title, class_id, audio_url, source_type, created_at, updated_at')
    .order('updated_at', { ascending: false });
  if (classId) query = query.eq('class_id', classId);
  const { data, error } = await query;
  if (error) throwPostgrestError(error);
  return data || [];
};

export const getNote = async (id: NoteId) => {
  const { data, error } = await supabase.from('notes').select('*').eq('id', id).single();
  if (error) throwPostgrestError(error);
  return data;
};

export const createNote = async (title?: string | null, content?: unknown, classId?: string | null) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('notes')
    .insert({
      user_id: userId,
      title: title || 'Untitled',
      content: normalizeRichTextDoc(content),
      class_id: classId || null,
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const updateNote = async (id: NoteId, updates: { title?: string; content?: Json; class_id?: string | null }) => {
  const payload: TablesUpdate<'notes'> = {};
  if (updates.title !== undefined) payload.title = updates.title;
  if (updates.content !== undefined) payload.content = updates.content;
  if (updates.class_id !== undefined) payload.class_id = updates.class_id;
  const { data, error } = await supabase
    .from('notes')
    .update(payload)
    .eq('id', id)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteNote = async (id: NoteId) => {
  const { error } = await supabase.from('notes').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Note deleted' };
};

const AUDIO_EXTENSIONS: Record<string, string> = {
  'audio/aac': 'aac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/ogg': 'ogg',
  'audio/ogg;codecs=opus': 'ogg',
};

export const uploadNoteAudio = async (noteId: NoteId, audioBlob: Blob) => {
  const userId = await getAppUserId();
  const ext = AUDIO_EXTENSIONS[audioBlob.type] || 'webm';
  const path = `${userId}/${noteId}.${ext}`;
  const contentType = audioBlob.type || 'audio/webm';

  const { error } = await supabase.storage
    .from('note-audio')
    .upload(path, audioBlob, { contentType, upsert: true });
  if (error) throwPostgrestError(error);
  return { path };
};

export const createNoteAudioSignedUrl = async (audioPath?: string | null, expiresIn = 3600) => {
  const normalizedPath = String(audioPath || '').trim();
  if (!normalizedPath) return null;
  const { data, error } = await supabase.storage.from('note-audio').createSignedUrl(normalizedPath, expiresIn);
  if (error) throwPostgrestError(error);
  return data?.signedUrl || null;
};

export const deleteNoteAudio = async (audioPath?: string | null) => {
  const normalizedPath = String(audioPath || '').trim();
  if (!normalizedPath) return { path: null };

  const { error } = await supabase.storage.from('note-audio').remove([normalizedPath]);
  if (error) throwPostgrestError(error);
  return { path: normalizedPath };
};
