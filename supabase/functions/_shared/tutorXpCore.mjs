// Server-authoritative tutor XP (docs/design/study-session-xp.md). Runtime-agnostic: used by
// grade-tutor-answer and study-session-complete (Deno) and unit-tested from Node.
//
// XP is derived only from tutor_card_outcomes rows that grade-tutor-answer recorded after
// grading against the stored card. Each award is a unit for xp_ledger/award_xp(), which
// credits it at most once per (user, source_type, source_id).
import { normalizeGuideData } from './studyGuideCore.mjs';

export const TUTOR_CARD_MASTERED_XP = 20;
export const TUTOR_DAILY_BONUS_XP = 10;
export const TUTOR_CRAM_BONUS_XP = 12;

/** UTC calendar day (yyyy-mm-dd) of a timestamp. */
export const utcDay = (value) => new Date(value).toISOString().slice(0, 10);

/**
 * The stored card and the grading context the grader needs, or null when the guide has no
 * such card. Mirrors what the client used to send (studyGuides.js gradeTutorCardResponseAsync),
 * but read from the caller's own stored guide.
 */
export function resolveTutorCardForGrading(guideData, cardId) {
  const guide = normalizeGuideData(guideData);
  if (!guide || !cardId) return null;
  const card = (guide.cards || []).find((item) => item.id === cardId);
  if (!card) return null;
  const misconceptions = (guide.evaluation_rules?.misconception_rules || [])
    .filter((rule) => (card.misconception_tags || []).includes(rule.id) || rule.concept_id === card.concept_id)
    .map((rule) => ({ id: rule.id, description: rule.correction || '' }));
  return {
    cardId: card.id,
    prompt: card.prompt || '',
    targetAnswer: card.target_answer || '',
    requiredIdeas: card.required_idea_tags || [],
    optionalIdeas: card.optional_idea_tags || [],
    misconceptions,
  };
}

/**
 * Award units for one guide from its recorded outcomes. award_xp() makes repeats free, so
 * this may list units that were already credited.
 *
 * - tutor_card_mastered: every card with at least one recorded 'correct' outcome.
 * - tutor_session_bonus: once per guide per UTC day, when an outcome was recorded that day
 *   (the cram bonus is folded into that day's single bonus).
 *
 * @param {{ guideId: string, outcomes: Array<{ card_id: string, outcome: string, graded_at: string }>, mode?: string, now?: number }} input
 * @returns {Array<{ sourceType: 'tutor_card_mastered' | 'tutor_session_bonus', sourceId: string, xp: number }>}
 */
export function planTutorAwards({ guideId, outcomes, mode = 'guided', now = Date.now() }) {
  const units = [];
  const mastered = new Set();
  let recordedToday = false;
  const today = utcDay(now);
  for (const row of outcomes || []) {
    if (!row?.card_id) continue;
    if (row.outcome === 'correct') mastered.add(String(row.card_id));
    if (row.graded_at && utcDay(row.graded_at) === today) recordedToday = true;
  }
  for (const cardId of [...mastered].sort()) {
    units.push({ sourceType: 'tutor_card_mastered', sourceId: `${guideId}:${cardId}`, xp: TUTOR_CARD_MASTERED_XP });
  }
  if (recordedToday) {
    units.push({
      sourceType: 'tutor_session_bonus',
      sourceId: `${guideId}:${today}`,
      xp: TUTOR_DAILY_BONUS_XP + (mode === 'cram' ? TUTOR_CRAM_BONUS_XP : 0),
    });
  }
  return units;
}
