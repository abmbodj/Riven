import { describe, expect, it } from 'vitest';

import {
    planTutorAwards,
    resolveTutorCardForGrading,
    TUTOR_CARD_MASTERED_XP,
    TUTOR_CRAM_BONUS_XP,
    TUTOR_DAILY_BONUS_XP,
} from '../../supabase/functions/_shared/tutorXpCore.mjs';

const NOW = Date.parse('2026-11-29T15:00:00.000Z');

describe('planTutorAwards', () => {
    it('awards each card with a recorded correct outcome once, plus the daily bonus', () => {
        const units = planTutorAwards({
            guideId: 'g1',
            now: NOW,
            outcomes: [
                { card_id: 'c2', outcome: 'partial', graded_at: '2026-11-29T14:00:00Z' },
                { card_id: 'c2', outcome: 'correct', graded_at: '2026-11-29T14:01:00Z' },
                { card_id: 'c1', outcome: 'correct', graded_at: '2026-11-20T10:00:00Z' },
                { card_id: 'c1', outcome: 'correct', graded_at: '2026-11-29T14:02:00Z' },
                { card_id: 'c3', outcome: 'incorrect', graded_at: '2026-11-29T14:03:00Z' },
            ],
        });
        expect(units).toEqual([
            { sourceType: 'tutor_card_mastered', sourceId: 'g1:c1', xp: TUTOR_CARD_MASTERED_XP },
            { sourceType: 'tutor_card_mastered', sourceId: 'g1:c2', xp: TUTOR_CARD_MASTERED_XP },
            { sourceType: 'tutor_session_bonus', sourceId: 'g1:2026-11-29', xp: TUTOR_DAILY_BONUS_XP },
        ]);
    });

    it('gives no bonus without an outcome recorded today, and nothing without outcomes', () => {
        expect(planTutorAwards({ guideId: 'g1', now: NOW, outcomes: [{ card_id: 'c1', outcome: 'incorrect', graded_at: '2026-11-28T23:59:59Z' }] })).toEqual([]);
        expect(planTutorAwards({ guideId: 'g1', now: NOW, outcomes: [] })).toEqual([]);
    });

    it('adds the cram bonus to the single daily bonus', () => {
        const [bonus] = planTutorAwards({ guideId: 'g1', now: NOW, mode: 'cram', outcomes: [{ card_id: 'c1', outcome: 'partial', graded_at: '2026-11-29T01:00:00Z' }] });
        expect(bonus).toEqual({ sourceType: 'tutor_session_bonus', sourceId: 'g1:2026-11-29', xp: TUTOR_DAILY_BONUS_XP + TUTOR_CRAM_BONUS_XP });
    });
});

describe('resolveTutorCardForGrading', () => {
    const guideData = {
        title: 'Cell respiration',
        session_meta: { title: 'Cell respiration' },
        river: { opening: 'Hi' },
        knowledge_map: { concepts: [{ id: 'k1', title: 'Glycolysis' }] },
        cards: [{
            id: 'c1', concept_id: 'k1', type: 'recall', prompt: 'Where does glycolysis happen?',
            target_answer: 'In the cytoplasm', required_idea_tags: ['cytoplasm'], misconception_tags: ['m1'],
        }],
        evaluation_rules: { misconception_rules: [{ id: 'm1', concept_id: 'k1', patterns: ['mitochondria'], correction: 'It is not in the mitochondria.' }] },
    };

    it('reads the grading context from the stored card', () => {
        const ctx = resolveTutorCardForGrading(guideData, 'c1');
        expect(ctx).toMatchObject({ cardId: 'c1', prompt: 'Where does glycolysis happen?', targetAnswer: 'In the cytoplasm' });
        expect(ctx.requiredIdeas).toContain('cytoplasm');
        expect(ctx.misconceptions.map((m) => m.id)).toContain('m1');
    });

    it('returns null for an unknown card or missing guide', () => {
        expect(resolveTutorCardForGrading(guideData, 'nope')).toBeNull();
        expect(resolveTutorCardForGrading(null, 'c1')).toBeNull();
    });
});
