// Deck folders and tags (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import type { TablesUpdate } from '../types/database';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';
import type { ApiError } from './core/session';

type Id = number;

// ---------- folders ----------
export const getFolders = async () => {
  const { data, error } = await supabase
    .from('folders')
    .select('*, decks(count)')
    .order('created_at', { ascending: false });
  if (error) throwPostgrestError(error);
  return (data || []).map((folder) => ({ ...folder, deckCount: folder.decks?.[0]?.count ?? 0 }));
};

export const createFolder = async (name: string, color?: string | null, icon?: string | null) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('folders')
    .insert({ user_id: userId, name, color: color || '#6366f1', icon: icon || 'folder' })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const updateFolder = async (id: Id, name?: string, color?: string, icon?: string) => {
  const updates: TablesUpdate<'folders'> = {};
  if (name !== undefined) updates.name = name;
  if (color !== undefined) updates.color = color;
  if (icon !== undefined) updates.icon = icon;
  const { data, error } = await supabase
    .from('folders')
    .update(updates)
    .eq('id', id)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteFolder = async (id: Id) => {
  // Unlink decks before deleting the folder.
  await supabase.from('decks').update({ folder_id: null }).eq('folder_id', id);
  const { error } = await supabase.from('folders').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Folder deleted' };
};

// ---------- tags ----------
export const getTags = async () => {
  const { data, error } = await supabase
    .from('tags')
    .select('*')
    .order('is_preset', { ascending: false })
    .order('name');
  if (error) throwPostgrestError(error);
  const seen = new Set<string>();
  return (data || []).filter((tag) => {
    const key = tag.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export const createTag = async (name: string, color: string) => {
  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('tags')
    .insert({ user_id: userId, name, color, is_preset: 0 }) // integer column
    .select()
    .single();
  if (error) {
    if (error.code === '23505') { // unique_violation
      const err: ApiError = new Error('Tag already exists');
      err.status = 400;
      throw err;
    }
    throwPostgrestError(error);
  }
  return data;
};

export const deleteTag = async (id: Id) => {
  const { error } = await supabase.from('tags').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Tag deleted' };
};
