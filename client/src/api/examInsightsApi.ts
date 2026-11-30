// Topic mastery and the mock-exam insights hub data (RIV-025: split out of authApi.js,
// re-exported from it). The hub itself is computed by lib/examInsightsHub.ts.
import { supabase } from '../lib/supabaseClient';
import { buildExamInsights, getAttemptClassId } from '../lib/examInsightsHub';
import { getClasses } from './classesApi';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';

// ---------- topic mastery ----------
export const getTopicMastery = async (classId?: string | null) => {
  let query = supabase.from('topic_mastery').select('*').order('mastery_score', { ascending: true });
  if (classId) query = query.eq('class_id', classId);
  const { data, error } = await query;
  if (error) throwPostgrestError(error);
  return data || [];
};

/** topicBreakdown: { "Topic Name": { correct: 2, total: 3 }, ... }; mastery is an EMA (0.7 old, 0.3 session). */
export const upsertTopicMastery = async (classId: string | null | undefined, topicBreakdown: Record<string, { correct: number; total: number }>) => {
  const userId = await getAppUserId();
  const results = [];

  for (const [topic, stats] of Object.entries(topicBreakdown)) {
    let query = supabase
      .from('topic_mastery')
      .select('id, mastery_score, total_seen, total_correct')
      .eq('user_id', userId)
      .eq('topic', topic);
    query = classId ? query.eq('class_id', classId) : query.is('class_id', null);

    const { data: existing } = await query.maybeSingle();

    const oldMastery = existing?.mastery_score ?? 0.5;
    const sessionAccuracy = stats.total > 0 ? stats.correct / stats.total : 0;
    const newMastery = 0.7 * oldMastery + 0.3 * sessionAccuracy;

    const record = {
      total_seen: (existing?.total_seen || 0) + stats.total,
      total_correct: (existing?.total_correct || 0) + stats.correct,
      mastery_score: Math.round(newMastery * 1000) / 1000,
      last_tested: new Date().toISOString(),
    };

    if (existing?.id) {
      const { data, error } = await supabase.from('topic_mastery').update(record).eq('id', existing.id).select().single();
      if (error) throwPostgrestError(error);
      if (data) results.push(data);
    } else {
      const { data, error } = await supabase
        .from('topic_mastery')
        .insert({ ...record, user_id: userId, class_id: classId || null, topic })
        .select()
        .single();
      if (error) throwPostgrestError(error);
      if (data) results.push(data);
    }
  }

  return results;
};

// ---------- exam insights ----------
export const getAllExamAttempts = async (classId?: string | null) => {
  // Explicit columns, excluding the heavy `answers` JSONB: the insights aggregate from
  // score/total/duration/topic_breakdown only. Detail and grading reads (getExamAttempts /
  // getMockExam) still fetch what they need.
  const { data, error } = await supabase
    .from('exam_attempts')
    .select('id, exam_id, exam_source_id, score, total, completed_at, exam_title, class_id, exam_mode, duration_seconds, topic_breakdown, mock_exams(id, class_id, title, exam_mode)')
    .order('completed_at', { ascending: false });
  if (error) throwPostgrestError(error);
  const attempts = data || [];
  if (!classId) return attempts;
  return attempts.filter((attempt) => getAttemptClassId(attempt) === classId);
};

export const getExamInsights = async ({ classId = null }: { classId?: string | null } = {}) => {
  const [attempts, classes] = await Promise.all([getAllExamAttempts(), getClasses()]);
  return buildExamInsights({ attempts, classes, classId });
};
