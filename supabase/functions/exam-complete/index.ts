import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

import { resolveSupabaseUser } from '../_shared/auth.ts';
import { getCorsHeaders, jsonResponse, normalizeRequestError } from '../_shared/http.ts';
import { checkRateLimit } from '../_shared/rateLimit.ts';
import { getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';
import { levelFromXp } from '../_shared/leveling.mjs';
import { scoreAttempt } from '../_shared/examScoringCore.mjs';
import { raiseStudyLevel } from '../_shared/studyLevel.ts';

// XP for an exam is recomputed server-side: the attempt's answers are re-scored against the
// caller's own stored exam (examScoringCore), and the client's score/total are overwritten.
// An attempt without such an exam earns nothing. Bounded per attempt, and credited through
// award_xp (xp_ledger source 'exam_attempt'), which adds to xp_total in the same statement, so
// replays, concurrent calls and a crash mid-way neither double-grant nor lose XP.
// The ledger key is the exam and the attempt's UTC day, not the attempt: attempts are client rows, so
// keying by attempt let a student retake one exam endlessly for XP. The first attempt of an
// exam each day that earns XP is credited; later ones that day record xp_awarded = 0.
// exam_attempts.xp_awarded is still written, for history and the UI.
const MAX_EXAM_XP = 200;

const toNumber = (value: unknown, fallback = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * One award per exam per UTC day of the attempt. completed_at is set by the database on
 * insert (20261130140000), so a replay of one attempt always maps to the same key, even
 * across midnight, and a client cannot pick the day.
 */
const examXpSourceId = (examId: unknown, attemptId: string, completedAt: unknown) => {
  const completed = new Date(typeof completedAt === 'string' ? completedAt : Number.NaN);
  const day = Number.isNaN(completed.getTime()) ? null : completed.toISOString().slice(0, 10);
  return examId && day ? `exam:${String(examId)}:${day}` : attemptId;
};

const MAX_ATTEMPT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const isRecentAttempt = (completedAt: unknown, now: Date) => {
  const completedMs = new Date(typeof completedAt === 'string' ? completedAt : Number.NaN).getTime();
  if (Number.isNaN(completedMs)) return false;
  const ageMs = now.getTime() - completedMs;
  return ageMs <= MAX_ATTEMPT_AGE_MS && ageMs >= -MAX_CLOCK_SKEW_MS;
};

const computeExamXp = (score: number, total: number) => {
  if (total <= 0) return 0;
  const ratio = Math.max(0, Math.min(1, score / total));
  const base = Math.round(ratio * 100);
  const bonus = ratio >= 0.7 ? 20 : 0;
  return Math.min(MAX_EXAM_XP, base + bonus);
};

serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 }, request);
  }

  try {
    const body = await request.json().catch(() => ({} as Record<string, unknown>));
    const attemptId = typeof body.attemptId === 'string' ? body.attemptId.trim() : '';
    if (!attemptId) {
      return jsonResponse({ error: 'attemptId is required' }, { status: 400 }, request);
    }

    const [rl, authUser] = await Promise.all([
      checkRateLimit(request, 'default'),
      resolveSupabaseUser(request),
    ]);
    if (rl) return rl;

    const admin = getSupabaseAdmin();
    const { data: attempt, error: attemptError } = await admin
      .from('exam_attempts')
      .select('id, user_id, exam_id, answers, xp_awarded, completed_at')
      .eq('id', attemptId)
      .eq('user_id', authUser.id)
      .maybeSingle();
    if (attemptError) throw attemptError;
    if (!attempt) {
      return jsonResponse({ error: 'Exam attempt not found' }, { status: 404 }, request);
    }

    // Credited before the ledger existed (the migration also backfills these): no-op.
    if (attempt.xp_awarded != null) {
      const { data: stats, error: statsError } = await admin
        .from('study_user_stats')
        .select('xp_total')
        .eq('user_id', authUser.id)
        .maybeSingle();
      if (statsError) throw statsError;
      const xpTotal = toNumber(stats?.xp_total, 0);
      const level = levelFromXp(xpTotal);
      return jsonResponse({
        xpEarned: 0,
        alreadyAwarded: true,
        stats: { xpTotal, level, previousLevel: level, leveledUp: false },
      }, { status: 200 }, request);
    }

    const { data: exam, error: examError } = attempt.exam_id
      ? await admin
        .from('mock_exams')
        .select('questions')
        .eq('id', attempt.exam_id)
        .eq('user_id', authUser.id)
        .maybeSingle()
      : { data: null, error: null };
    if (examError) throw examError;

    const { score, total } = scoreAttempt(exam?.questions ?? [], attempt.answers ?? []);
    // Completing is immediate (ExamView calls this right after saving the attempt, retrying
    // for seconds), so an attempt finished outside the last day earns nothing. This closes
    // attempts backdated before completed_at was pinned (20261130140000), which would each
    // map to their own day's award.
    const xpEarned = isRecentAttempt(attempt.completed_at, new Date()) ? computeExamXp(score, total) : 0;

    const { data: award, error: awardError } = await admin.rpc('award_xp', {
      p_user_id: authUser.id,
      p_source_type: 'exam_attempt',
      // A 0-XP attempt (blank, or no exam) keys on itself so it cannot use up the day's award.
      p_source_id: xpEarned > 0 ? examXpSourceId(attempt.exam_id, attemptId, attempt.completed_at) : attemptId,
      p_xp: xpEarned,
    });
    if (awardError) throw awardError;
    const awardRow = Array.isArray(award) ? award[0] : award;
    const awarded = toNumber(awardRow?.awarded, 0);
    const xpTotal = toNumber(awardRow?.xp_total, 0);
    const alreadyAwarded = awarded === 0 && xpEarned > 0;

    // History for the UI: the server's score, and the XP this attempt earned. The call that
    // credited the ledger is the only one with awarded > 0 and writes unconditionally, so a
    // concurrent duplicate that lost the award (and writes 0 only while still unset) can never
    // leave a credited attempt showing 0. (A request killed between award and this write is
    // replayed as 0 here: the XP is right, only this history field undercounts.)
    let mark = admin
      .from('exam_attempts')
      .update({ xp_awarded: awarded, score, total })
      .eq('id', attemptId)
      .eq('user_id', authUser.id);
    if (awarded === 0) mark = mark.is('xp_awarded', null);
    const { error: markError } = await mark;
    if (markError) throw markError;

    const level = levelFromXp(xpTotal);
    const previousLevel = levelFromXp(xpTotal - awarded);
    if (awarded > 0) {
      const { error: studiedError } = await admin
        .from('study_user_stats')
        .update({ last_study_at: new Date().toISOString() })
        .eq('user_id', authUser.id);
      if (studiedError) throw studiedError;
      await raiseStudyLevel(admin, authUser.id, level);
    }

    return jsonResponse({
      xpEarned: awarded,
      ...(alreadyAwarded ? { alreadyAwarded: true } : {}),
      stats: { xpTotal, level, previousLevel, leveledUp: level > previousLevel },
    }, { status: 200 }, request);
  } catch (error: unknown) {
    const requestError = normalizeRequestError(error);
    console.error('[exam-complete edge function] error', requestError);
    const status = typeof requestError.status === 'number' ? requestError.status : 500;
    return jsonResponse({ error: requestError.message || 'Failed to award exam XP' }, { status }, request);
  }
});
