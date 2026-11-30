// Flashcard decks and cards, spaced-repetition reviews, study sessions, the weekly study
// summary and per-deck stats (RIV-025: split out of authApi.js, re-exported from it).
import { getSafeStorage } from '../lib/authPersistence';
import { supabase } from '../lib/supabaseClient';
import type { Tables, TablesUpdate } from '../types/database';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';
import type { ApiError } from './core/session';
import { buildWeeklyBreakdownTemplate, getTimeZoneDateKey, normalizeWeeklySummaryTimeZone, type WeeklyBreakdownDay } from './core/timeZone';

type DeckId = number | string;
type Opt<T> = T | null | undefined;

const errorWithStatus = (message: string, status = 400): ApiError => {
  const error: ApiError = new Error(message);
  error.status = status;
  return error;
};

// ---------- weekly summary cache (sessionStorage, 15 min) ----------
// Keyed by app user id and time zone: keyed by zone alone, the next account signed in in the
// same tab was served the previous account's summary for up to 15 minutes.
const WEEKLY_SUMMARY_STORAGE_PREFIX = 'riven:weekly-summary';
const WEEKLY_SUMMARY_TTL_MS = 15 * 60 * 1000;
const getWeeklySummaryStorageKey = (userId: number, timeZone: string) => `${WEEKLY_SUMMARY_STORAGE_PREFIX}:${userId}:${timeZone}`;

export type WeeklySummary = {
  cards_studied: number;
  accuracy: number | null;
  total_minutes: number;
  daily_breakdown: WeeklyBreakdownDay[];
};

const clearWeeklySummaryCache = () => {
  const storage = getSafeStorage('sessionStorage');
  if (!storage) return;
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index);
    if (key?.startsWith(WEEKLY_SUMMARY_STORAGE_PREFIX)) {
      storage.removeItem(key);
    }
  }
};

const readWeeklySummaryCache = (userId: number, timeZone: string): WeeklySummary | null => {
  const storage = getSafeStorage('sessionStorage');
  if (!storage) return null;
  try {
    const raw = storage.getItem(getWeeklySummaryStorageKey(userId, timeZone));
    if (!raw) return null;
    const parsed: { expiresAt?: number; value?: WeeklySummary } | null = JSON.parse(raw);
    if (!parsed?.expiresAt || Date.now() > parsed.expiresAt) {
      storage.removeItem(getWeeklySummaryStorageKey(userId, timeZone));
      return null;
    }
    return parsed.value ?? null;
  } catch {
    storage.removeItem(getWeeklySummaryStorageKey(userId, timeZone));
    return null;
  }
};

const writeWeeklySummaryCache = (userId: number, timeZone: string, value: WeeklySummary) => {
  const storage = getSafeStorage('sessionStorage');
  if (!storage) return;
  storage.setItem(getWeeklySummaryStorageKey(userId, timeZone), JSON.stringify({
    expiresAt: Date.now() + WEEKLY_SUMMARY_TTL_MS,
    value,
  }));
};

// ---------- decks ----------
const getDeckTags = async (deckIds: number[]) => {
  if (!deckIds.length) return [];
  const { data, error } = await supabase.from('deck_tags').select('deck_id, tag_id').in('deck_id', deckIds);
  if (error) throwPostgrestError(error);
  return data || [];
};

const getTagsByIds = async (tagIds: number[]) => {
  if (!tagIds.length) return [];
  const { data, error } = await supabase.from('tags').select('*').in('id', tagIds);
  if (error) throwPostgrestError(error);
  return data || [];
};

const validateDeck = (title: Opt<string>, description: Opt<string>) => {
  if (!title) throw errorWithStatus('Title is required');
  if (title.length > 200) throw errorWithStatus('Title must be under 200 characters');
  if (description && description.length > 2000) throw errorWithStatus('Description must be under 2000 characters');
};

const validateCardContent = (front: Opt<string>, back: Opt<string>, front_image: Opt<string>, back_image: Opt<string>) => {
  if ((!front && !front_image) || (!back && !back_image)) throw errorWithStatus('Front and back content (text or image) are required');
  if (front && front.length > 5000) throw errorWithStatus('Front content must be under 5000 characters');
  if (back && back.length > 5000) throw errorWithStatus('Back content must be under 5000 characters');
};

export const getDecks = async () => {
  const { data: decks, error } = await supabase.from('decks').select('*').order('created_at', { ascending: false });
  if (error) throwPostgrestError(error);

  const deckRows = decks || [];
  if (deckRows.length === 0) return [];

  const deckIds = deckRows.map((deck) => deck.id);
  const [deckTags, cards] = await Promise.all([
    getDeckTags(deckIds),
    supabase.from('cards').select('deck_id').in('deck_id', deckIds).then(({ data, error: cardsError }) => {
      if (cardsError) throwPostgrestError(cardsError);
      return data || [];
    }),
  ]);

  const tags = await getTagsByIds([...new Set(deckTags.map((row) => row.tag_id))]);
  const tagsById = new Map(tags.map((tag) => [tag.id, tag]));
  const tagIdsByDeck = new Map<number, number[]>();
  const cardCountByDeck = new Map<number, number>();

  for (const row of deckTags) {
    const existing = tagIdsByDeck.get(row.deck_id) || [];
    existing.push(row.tag_id);
    tagIdsByDeck.set(row.deck_id, existing);
  }
  for (const card of cards) {
    cardCountByDeck.set(card.deck_id, (cardCountByDeck.get(card.deck_id) || 0) + 1);
  }

  return deckRows.map((deck) => ({
    ...deck,
    cardCount: cardCountByDeck.get(deck.id) || 0,
    tags: (tagIdsByDeck.get(deck.id) || [])
      .map((tagId) => tagsById.get(tagId))
      .filter((tag): tag is Tables<'tags'> => Boolean(tag)),
  }));
};

export const getDeck = async (id: DeckId) => {
  const deckId = Number(id);
  const { data: deck, error } = await supabase.from('decks').select('*').eq('id', deckId).single();
  if (error) throwPostgrestError(error);

  const [cardsResult, deckTags] = await Promise.all([
    supabase.from('cards').select('*').eq('deck_id', deckId).order('position').then(({ data, error: cardsError }) => {
      if (cardsError) throwPostgrestError(cardsError);
      return data || [];
    }),
    getDeckTags([deckId]),
  ]);

  const tags = await getTagsByIds(deckTags.map((row) => row.tag_id));
  return { ...deck, cards: cardsResult, tags };
};

export const createDeck = async (title: string, description?: Opt<string>, folderId?: Opt<number>, tagIds: number[] = [], classId: Opt<string> = null) => {
  validateDeck(title, description);

  const userId = await getAppUserId();
  const { data, error } = await supabase
    .from('decks')
    .insert({
      user_id: userId,
      title,
      description: description || '',
      folder_id: folderId || null,
      class_id: classId || null,
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);

  if (tagIds.length > 0) {
    const { error: deckTagsError } = await supabase
      .from('deck_tags')
      .insert(tagIds.map((tagId) => ({ deck_id: data.id, tag_id: tagId })));
    if (deckTagsError) throwPostgrestError(deckTagsError);
  }

  return data;
};

export const updateDeck = async (id: DeckId, title: string, description?: Opt<string>, folderId?: Opt<number>, tagIds: number[] = [], classId: Opt<string> = null) => {
  validateDeck(title, description);

  const deckId = Number(id);
  const { data, error } = await supabase
    .from('decks')
    .update({
      title,
      description: description || '',
      folder_id: folderId || null,
      class_id: classId || null,
    })
    .eq('id', deckId)
    .select()
    .single();
  if (error) throwPostgrestError(error);

  const { error: deleteTagsError } = await supabase.from('deck_tags').delete().eq('deck_id', deckId);
  if (deleteTagsError) throwPostgrestError(deleteTagsError);

  if (tagIds.length > 0) {
    const { error: insertTagsError } = await supabase
      .from('deck_tags')
      .insert(tagIds.map((tagId) => ({ deck_id: deckId, tag_id: tagId })));
    if (insertTagsError) throwPostgrestError(insertTagsError);
  }

  return data;
};

export const deleteDeck = async (id: DeckId) => {
  const { error } = await supabase.from('decks').delete().eq('id', Number(id));
  if (error) throwPostgrestError(error);
  return { message: 'Deck deleted' };
};

export const duplicateDeck = async (id: DeckId) => {
  const [sourceDeck, userId] = await Promise.all([getDeck(id), getAppUserId()]);

  if (sourceDeck.user_id !== userId) throw errorWithStatus('Not authorized', 403);

  const { data: newDeck, error } = await supabase
    .from('decks')
    .insert({
      user_id: userId,
      title: `${sourceDeck.title} (Copy)`,
      description: sourceDeck.description || '',
      folder_id: sourceDeck.folder_id || null,
      class_id: sourceDeck.class_id || null,
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);

  if (sourceDeck.cards?.length > 0) {
    const { error: cardsError } = await supabase
      .from('cards')
      .insert(sourceDeck.cards.map((card) => ({
        deck_id: newDeck.id,
        front: card.front || '',
        back: card.back || '',
        front_image: card.front_image || null,
        back_image: card.back_image || null,
        position: card.position || 0,
      })));
    if (cardsError) throwPostgrestError(cardsError);
  }

  if (sourceDeck.tags?.length > 0) {
    const { error: tagsError } = await supabase
      .from('deck_tags')
      .insert(sourceDeck.tags.map((tag) => ({ deck_id: newDeck.id, tag_id: tag.id })));
    if (tagsError) throwPostgrestError(tagsError);
  }

  return newDeck;
};

// ---------- cards ----------
export const addCard = async (deckId: DeckId, front: Opt<string>, back: Opt<string>, front_image: Opt<string> = null, back_image: Opt<string> = null) => {
  validateCardContent(front, back, front_image, back_image);

  const numericDeckId = Number(deckId);
  const { data: cards, error: cardsError } = await supabase.from('cards').select('position').eq('deck_id', numericDeckId);
  if (cardsError) throwPostgrestError(cardsError);

  const maxPosition = (cards || []).reduce((max, card) => Math.max(max, card.position || 0), -1);
  const { data, error } = await supabase
    .from('cards')
    .insert({
      deck_id: numericDeckId,
      front: front || '',
      back: back || '',
      front_image: front_image || null,
      back_image: back_image || null,
      position: maxPosition + 1,
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const updateCard = async (id: DeckId, front: Opt<string>, back: Opt<string>, front_image?: Opt<string>, back_image?: Opt<string>) => {
  validateCardContent(front, back, front_image, back_image);

  const updates: TablesUpdate<'cards'> = { front: front || '', back: back || '' };
  if (front_image !== undefined) updates.front_image = front_image;
  if (back_image !== undefined) updates.back_image = back_image;

  const { data, error } = await supabase.from('cards').update(updates).eq('id', Number(id)).select().single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteCard = async (id: DeckId) => {
  const { error } = await supabase.from('cards').delete().eq('id', Number(id));
  if (error) throwPostgrestError(error);
  return { message: 'Card deleted' };
};

export const reviewCard = async (id: DeckId, rating: number) => {
  const cardId = Number(id);
  const { data: card, error: cardError } = await supabase.from('cards').select('*').eq('id', cardId).single();
  if (cardError) throwPostgrestError(cardError);

  const { scheduleCard } = await import('../utils/fsrs.js');
  const fsrsUpdates: TablesUpdate<'cards'> = scheduleCard(card, rating);

  const { data, error } = await supabase.from('cards').update(fsrsUpdates).eq('id', cardId).select().single();
  if (error) throwPostgrestError(error);
  return data;
};

export const reorderCards = async (deckId: DeckId, cardIds: unknown) => {
  if (!Array.isArray(cardIds)) throw errorWithStatus('cardIds array is required');

  await Promise.all(cardIds.map(async (cardId, position) => {
    const { error } = await supabase.from('cards').update({ position }).eq('id', Number(cardId));
    if (error) throwPostgrestError(error);
  }));

  return { message: 'Cards reordered' };
};

// ---------- study sessions and stats ----------
export const saveStudySession = async (deckId: DeckId, cardsStudied?: number, cardsCorrect?: number, durationSeconds?: number, sessionType?: Opt<string>) => {
  const numericDeckId = Number(deckId);
  const { data, error } = await supabase
    .from('study_sessions')
    .insert({
      deck_id: numericDeckId,
      cards_studied: cardsStudied || 0,
      cards_correct: cardsCorrect || 0,
      duration_seconds: durationSeconds || 0,
      session_type: sessionType || 'study',
      xp_earned: 0,
    })
    .select()
    .single();
  if (error) throwPostgrestError(error);

  const { error: deckError } = await supabase.from('decks').update({ last_studied: new Date().toISOString() }).eq('id', numericDeckId);
  if (deckError) throwPostgrestError(deckError);

  clearWeeklySummaryCache();
  return data;
};

/** Updates a sitting's row with its running totals (StudyMode saves on every tab hide). */
export const updateStudySession = async (sessionId: number, deckId: DeckId, cardsStudied: number, cardsCorrect: number, durationSeconds: number) => {
  const numericDeckId = Number(deckId);
  const { data, error } = await supabase
    .from('study_sessions')
    .update({ cards_studied: cardsStudied, cards_correct: cardsCorrect, duration_seconds: durationSeconds })
    .eq('id', sessionId)
    .eq('deck_id', numericDeckId)
    .select()
    .single();
  if (error) throwPostgrestError(error);

  const { error: deckError } = await supabase.from('decks').update({ last_studied: new Date().toISOString() }).eq('id', numericDeckId);
  if (deckError) throwPostgrestError(deckError);

  clearWeeklySummaryCache();
  return data;
};

export const getWeeklySummary = async (timeZone?: unknown): Promise<WeeklySummary> => {
  const normalizedTimeZone = normalizeWeeklySummaryTimeZone(timeZone);
  const appUserId = await getAppUserId();
  const cached = readWeeklySummaryCache(appUserId, normalizedTimeZone);
  if (cached) return cached;

  const template = buildWeeklyBreakdownTemplate(normalizedTimeZone);

  const { data: deckRows, error: deckError } = await supabase.from('decks').select('id').eq('user_id', appUserId);
  if (deckError) throwPostgrestError(deckError);

  const ownedDeckIds = (deckRows || []).map((deck) => deck.id).filter(Boolean);
  if (ownedDeckIds.length === 0) {
    const emptySummary: WeeklySummary = { cards_studied: 0, accuracy: null, total_minutes: 0, daily_breakdown: template };
    writeWeeklySummaryCache(appUserId, normalizedTimeZone, emptySummary);
    return emptySummary;
  }

  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - 8);

  const { data: sessionRows, error: sessionError } = await supabase
    .from('study_sessions')
    .select('cards_studied, cards_correct, duration_seconds, created_at')
    .in('deck_id', ownedDeckIds)
    .gte('created_at', cutoff.toISOString())
    .order('created_at', { ascending: true });
  if (sessionError) throwPostgrestError(sessionError);

  const breakdown = template.map((day) => ({ ...day }));
  const breakdownByDate = new Map(breakdown.map((day) => [day.date, day]));

  let totalCards = 0;
  let totalCorrect = 0;
  let totalDurationSeconds = 0;

  for (const session of sessionRows || []) {
    const cardsStudiedCount = Number(session.cards_studied || 0);
    const cardsCorrectCount = Number(session.cards_correct || 0);
    const durationSecondsCount = Number(session.duration_seconds || 0);
    const createdAt = new Date(session.created_at ?? NaN);
    if (Number.isNaN(createdAt.getTime())) continue;

    const dayBucket = breakdownByDate.get(getTimeZoneDateKey(createdAt, normalizedTimeZone));
    if (!dayBucket) continue;

    dayBucket.cards += cardsStudiedCount;
    dayBucket.minutes += Math.round(durationSecondsCount / 60);
    dayBucket.studied = dayBucket.studied || cardsStudiedCount > 0 || durationSecondsCount > 0;

    totalCards += cardsStudiedCount;
    totalCorrect += cardsCorrectCount;
    totalDurationSeconds += durationSecondsCount;
  }

  const summary: WeeklySummary = {
    cards_studied: totalCards,
    accuracy: totalCards > 0 ? totalCorrect / totalCards : null,
    total_minutes: Math.round(totalDurationSeconds / 60),
    daily_breakdown: breakdown,
  };

  writeWeeklySummaryCache(appUserId, normalizedTimeZone, summary);
  return summary;
};

export const getDeckStats = async (deckId: DeckId) => {
  const numericDeckId = Number(deckId);
  const [{ data: sessions, error: sessionsError }, { data: cards, error: cardsError }] = await Promise.all([
    supabase.from('study_sessions').select('*').eq('deck_id', numericDeckId).order('created_at', { ascending: false }),
    supabase.from('cards').select('*').eq('deck_id', numericDeckId),
  ]);
  if (sessionsError) throwPostgrestError(sessionsError);
  if (cardsError) throwPostgrestError(cardsError);

  const sessionRows = sessions || [];
  const cardRows = cards || [];
  const totalStudied = sessionRows.reduce((sum, session) => sum + (session.cards_studied || 0), 0);
  const totalCorrect = sessionRows.reduce((sum, session) => sum + (session.cards_correct || 0), 0);
  const totalTime = sessionRows.reduce((sum, session) => sum + (session.duration_seconds || 0), 0);

  const cardsByDifficulty = {
    new: cardRows.filter((card) => !card.card_state || card.card_state === 'new').length,
    learning: cardRows.filter((card) => card.card_state === 'learning' || card.card_state === 'relearning').length,
    familiar: cardRows.filter((card) => card.card_state === 'review' && (card.stability || 0) < 21).length,
    mastered: cardRows.filter((card) => card.card_state === 'review' && (card.stability || 0) >= 21).length,
  };

  return {
    totalSessions: sessionRows.length,
    totalCardsStudied: totalStudied,
    totalStudied,
    totalCorrect,
    accuracy: totalStudied > 0 ? Math.round((totalCorrect / totalStudied) * 100) : 0,
    totalTimeSeconds: totalTime,
    totalTime,
    cardCount: cardRows.length,
    masteredCount: cardsByDifficulty.mastered,
    cardsByDifficulty,
    recentSessions: sessionRows.slice(0, 10),
  };
};
