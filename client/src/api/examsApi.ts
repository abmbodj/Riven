// Mock exams, exam blueprints and exam attempts (RIV-025: split out of authApi.js,
// re-exported from it). Mock exams are written by edge functions only (migration
// 20261130130000); exam XP is awarded by exam-complete from the stored answers.
import { supabase } from '../lib/supabaseClient';
import type { Json, TablesInsert } from '../types/database';
import { getAppUserId } from './core/appUser';
import { throwPostgrestError } from './core/postgrestError';
import { edgeFunctionFetch } from './core/session';

// ---------- mock exams ----------
export const getMockExams = async (classId?: string | null) => {
  // List projection: exclude the heavy `questions` JSONB; question_count and short_answer_count
  // are DB-generated columns the list badges read. getMockExam() fetches the full questions.
  let query = supabase
    .from('mock_exams')
    .select('id, title, source_type, class_id, created_at, exam_mode, question_count, short_answer_count')
    .order('created_at', { ascending: false });
  if (classId) query = query.eq('class_id', classId);
  const { data, error } = await query;
  if (error) throwPostgrestError(error);
  return data || [];
};

export const getMockExam = async (id: string) => {
  const { data, error } = await supabase.from('mock_exams').select('*').eq('id', id).single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteMockExam = async (id: string) => {
  const { error } = await supabase.from('mock_exams').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Mock exam deleted' };
};

// ---------- exam blueprints: reusable "style profiles" extracted from a past exam ----------
export const extractExamBlueprint = ({ notes, file, name, classId, sourceExamTitle }: {
  notes?: unknown;
  file?: unknown;
  name?: string;
  classId?: string | null;
  sourceExamTitle?: string | null;
} = {}) => edgeFunctionFetch('extract-exam-blueprint', { body: { notes, file, name, classId, sourceExamTitle } });

export const getExamBlueprints = async (classId?: string | null) => {
  let query = supabase.from('exam_blueprints').select('*').order('created_at', { ascending: false });
  if (classId) query = query.eq('class_id', classId);
  const { data, error } = await query;
  if (error) throwPostgrestError(error);
  return data || [];
};

export const deleteExamBlueprint = async (id: string) => {
  const { error } = await supabase.from('exam_blueprints').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Blueprint deleted' };
};

// ---------- exam attempts ----------
export type ExamAttemptOptions = {
  durationSeconds?: number | null;
  topicBreakdown?: Json | null;
  examTitle?: string | null;
  classId?: string | null;
  examMode?: string;
  attemptId?: string | null;
};

export const createExamAttempt = async (
  examId: string,
  score: number,
  total: number,
  answers: Json[] | null | undefined,
  {
    durationSeconds,
    topicBreakdown,
    examTitle = null,
    classId = null,
    examMode = 'standard',
    attemptId = null,
  }: ExamAttemptOptions = {},
) => {
  const userId = await getAppUserId();
  const insertData: TablesInsert<'exam_attempts'> = {
    // A client-chosen id makes a retried save idempotent: if the first insert committed but
    // its response was lost, the retry finds that row instead of inserting a second attempt
    // (which would also earn XP twice).
    ...(attemptId ? { id: attemptId } : {}),
    user_id: userId,
    exam_id: examId,
    exam_source_id: examId,
    score,
    total,
    answers: answers || [],
    exam_title: examTitle,
    class_id: classId,
    exam_mode: examMode || 'standard',
  };
  if (durationSeconds != null) insertData.duration_seconds = durationSeconds;
  if (topicBreakdown) insertData.topic_breakdown = topicBreakdown;
  const { data, error } = await supabase.from('exam_attempts').insert(insertData).select().single();
  if (error?.code === '23505' && attemptId) {
    const { data: existing, error: readError } = await supabase.from('exam_attempts').select().eq('id', attemptId).single();
    if (readError) throwPostgrestError(readError);
    return existing;
  }
  if (error) throwPostgrestError(error);
  return data;
};

export const getExamAttempts = async (examId: string) => {
  const { data, error } = await supabase
    .from('exam_attempts')
    .select('*')
    .eq('exam_id', examId)
    .order('completed_at', { ascending: false });
  if (error) throwPostgrestError(error);
  return data || [];
};
