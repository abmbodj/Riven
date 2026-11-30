// Copy a guest's local data (folders, tags, decks, cards, study sessions) into their new
// account on sign-up (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import type { TablesInsert } from '../types/database';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';

type LocalId = string | number;
type Opt<T> = T | null | undefined;

export type GuestData = {
  folders?: Array<{ id: LocalId; name: string; color?: Opt<string>; icon?: Opt<string>; created_at?: Opt<string> }>;
  tags?: Array<{ id: LocalId; name: string; color: string; is_preset?: unknown; created_at?: Opt<string> }>;
  decks?: Array<{ id: LocalId; title: string; description?: Opt<string>; folder_id?: Opt<LocalId>; created_at?: Opt<string>; last_studied?: Opt<string> }>;
  cards?: Array<{
    deck_id: LocalId; front: string; back: string; position?: number; difficulty?: number;
    times_reviewed?: number; times_correct?: number; last_reviewed?: Opt<string>; next_review?: Opt<string>; created_at?: Opt<string>;
  }>;
  deckTags?: Array<{ deck_id: LocalId; tag_id: LocalId }>;
  studySessions?: Array<{
    deck_id: LocalId; cards_studied?: number; cards_correct?: number; duration_seconds?: number; session_type?: Opt<string>; created_at?: Opt<string>;
  }>;
};

const listOf = <T>(value: T[] | undefined | null): T[] => (Array.isArray(value) ? value : []);
const isPresent = <T>(value: T | null): value is T => value !== null;

export const migrateGuestData = async (guestData?: GuestData | null) => {
  const userId = await getAppUserId();
  const folders = listOf(guestData?.folders);
  const tags = listOf(guestData?.tags);
  const decks = listOf(guestData?.decks);
  const cards = listOf(guestData?.cards);
  const deckTags = listOf(guestData?.deckTags);
  const studySessions = listOf(guestData?.studySessions);

  // Keyed by String(id): local ids may be numbers or strings (the old object maps coerced too).
  const folderIdMap = new Map<string, number>();
  const tagIdMap = new Map<string, number>();
  const deckIdMap = new Map<string, number>();
  let importedTagCount = 0;

  for (const folder of folders) {
    const { data, error } = await supabase
      .from('folders')
      .insert({
        user_id: userId,
        name: folder.name,
        color: folder.color || '#6366f1',
        icon: folder.icon || 'folder',
        created_at: folder.created_at || new Date().toISOString(),
      })
      .select()
      .single();
    if (error) throwPostgrestError(error);
    folderIdMap.set(String(folder.id), data.id);
  }

  if (tags.length > 0) {
    const { data: existingTags, error: existingTagsError } = await supabase
      .from('tags')
      .select('id, name')
      .eq('user_id', userId);
    if (existingTagsError) throwPostgrestError(existingTagsError);

    const existingTagIdsByName = new Map((existingTags || []).map((tag) => [tag.name.toLowerCase(), tag.id]));

    for (const tag of tags.filter((entry) => !entry.is_preset)) {
      const normalizedName = tag.name.toLowerCase();
      const existingTagId = existingTagIdsByName.get(normalizedName);
      if (existingTagId) {
        tagIdMap.set(String(tag.id), existingTagId);
        continue;
      }

      const { data, error } = await supabase
        .from('tags')
        .insert({
          user_id: userId,
          name: tag.name,
          color: tag.color,
          is_preset: 0, // integer column
          created_at: tag.created_at || new Date().toISOString(),
        })
        .select()
        .single();
      if (error) throwPostgrestError(error);

      tagIdMap.set(String(tag.id), data.id);
      existingTagIdsByName.set(normalizedName, data.id);
      importedTagCount += 1;
    }
  }

  for (const deck of decks) {
    const { data, error } = await supabase
      .from('decks')
      .insert({
        user_id: userId,
        title: deck.title,
        description: deck.description || '',
        folder_id: deck.folder_id ? folderIdMap.get(String(deck.folder_id)) || null : null,
        created_at: deck.created_at || new Date().toISOString(),
        last_studied: deck.last_studied || null,
      })
      .select()
      .single();
    if (error) throwPostgrestError(error);
    deckIdMap.set(String(deck.id), data.id);
  }

  const cardPayloads = cards
    .map((card): TablesInsert<'cards'> | null => {
      const newDeckId = deckIdMap.get(String(card.deck_id));
      if (!newDeckId) return null;
      return {
        deck_id: newDeckId,
        front: card.front,
        back: card.back,
        position: card.position || 0,
        difficulty: card.difficulty || 0,
        times_reviewed: card.times_reviewed || 0,
        times_correct: card.times_correct || 0,
        last_reviewed: card.last_reviewed || null,
        next_review: card.next_review || null,
        created_at: card.created_at || new Date().toISOString(),
      };
    })
    .filter(isPresent);

  if (cardPayloads.length > 0) {
    const { error } = await supabase.from('cards').insert(cardPayloads);
    if (error) throwPostgrestError(error);
  }

  const deckTagPayloads = deckTags
    .map((entry) => {
      const newDeckId = deckIdMap.get(String(entry.deck_id));
      const newTagId = tagIdMap.get(String(entry.tag_id));
      if (!newDeckId || !newTagId) return null;
      return { deck_id: newDeckId, tag_id: newTagId };
    })
    .filter(isPresent);

  if (deckTagPayloads.length > 0) {
    const { error } = await supabase.from('deck_tags').insert(deckTagPayloads);
    if (error) throwPostgrestError(error);
  }

  const sessionPayloads = studySessions
    .map((session): TablesInsert<'study_sessions'> | null => {
      const newDeckId = deckIdMap.get(String(session.deck_id));
      if (!newDeckId) return null;
      return {
        deck_id: newDeckId,
        cards_studied: session.cards_studied || 0,
        cards_correct: session.cards_correct || 0,
        duration_seconds: session.duration_seconds || 0,
        session_type: session.session_type || 'study',
        created_at: session.created_at || new Date().toISOString(),
      };
    })
    .filter(isPresent);

  if (sessionPayloads.length > 0) {
    const { error } = await supabase.from('study_sessions').insert(sessionPayloads);
    if (error) throwPostgrestError(error);
  }

  return {
    message: 'Guest data migrated successfully',
    imported: {
      folders: folderIdMap.size,
      tags: importedTagCount,
      decks: deckIdMap.size,
    },
  };
};
