// AI generation (plain and streaming), grading, tutor chat, durable AI jobs and function
// warmup (RIV-025: split out of authApi.js, re-exported from it).
import type { RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { supabase } from '../lib/supabaseClient';
import { edgeFunctionStreamFetch } from './core/edgeStream';
import { isRecord, type JsonRecord } from './core/json';
import { throwPostgrestError } from './core/postgrestError';
import { edgeFunctionFetch, getSupabaseUrl } from './core/session';

type Opt<T> = T | null | undefined;
type ExamOptions = { examMode?: string; weakTopics?: unknown; subject?: Opt<string>; blueprintId?: Opt<string> };
type YoutubeOptions = { title?: Opt<string>; classId?: Opt<string>; deckName?: Opt<string>; className?: Opt<string>; subject?: Opt<string> };

// ---------- generation ----------
export const getAILimits = () => edgeFunctionFetch('ai-limits', { method: 'GET' });

export const generateAiDeck = (notes: unknown, file: unknown, deckName?: Opt<string>, classId?: Opt<string>, className?: Opt<string>, subject?: Opt<string>) =>
  edgeFunctionFetch('generate-deck', { body: { notes, file, deckName, classId, className, subject } });

export const generateAiClass = (notes: unknown, file: unknown) => edgeFunctionFetch('generate-class', { body: { notes, file } });

export const generateAiGuide = (
  notes: unknown, file: unknown, title?: Opt<string>, noteId?: Opt<string>, classId?: Opt<string>, className?: Opt<string>,
  replaceGuideId: Opt<string> = null, coachConfig: unknown = null, subject: Opt<string> = null,
) => edgeFunctionFetch('generate-guide', { body: { notes, file, title, noteId, classId, className, replaceGuideId, coachConfig, subject } });

export const generateAiExam = (
  notes: unknown, file: unknown, title?: Opt<string>, sourceType?: Opt<string>, sourceId?: Opt<string>, classId?: Opt<string>, className?: Opt<string>,
  { examMode, weakTopics, subject, blueprintId }: ExamOptions = {},
) => edgeFunctionFetch('generate-exam', { body: { notes, file, title, sourceType, sourceId, classId, className, examMode, weakTopics, subject, blueprintId } });

export const gradeShortAnswer = (question: unknown, studentAnswer: unknown, correctAnswer: unknown, gradingRubric: unknown) =>
  edgeFunctionFetch('grade-answer', { body: { question, studentAnswer, correctAnswer, gradingRubric } });

export const gradeTutorAnswer = (payload: unknown) => edgeFunctionFetch('grade-tutor-answer', { body: payload });

export const tutorChat = (payload: unknown) => edgeFunctionFetch('tutor-chat', { body: payload });

export const generateFromYoutube = (youtubeUrl: string, type: string, { title, classId, deckName, className, subject }: YoutubeOptions = {}) =>
  edgeFunctionFetch('generate-from-youtube', { body: { youtubeUrl, type, title, classId, deckName, className, subject } });

// ---------- generation (streaming) ----------
export const generateAiDeckStream = (
  notes: unknown, file: unknown, deckName?: Opt<string>, classId?: Opt<string>, className?: Opt<string>, subject?: Opt<string>, noteId: Opt<string> = null,
) => edgeFunctionStreamFetch('generate-deck', { body: { notes, file, deckName, classId, className, subject, noteId } });

export const generateAiGuideStream = (
  notes: unknown, file: unknown, title?: Opt<string>, noteId?: Opt<string>, classId?: Opt<string>, className?: Opt<string>,
  replaceGuideId: Opt<string> = null, coachConfig: unknown = null, subject: Opt<string> = null,
) => edgeFunctionStreamFetch('generate-guide', { body: { notes, file, title, noteId, classId, className, replaceGuideId, coachConfig, subject } });

export const generateAiExamStream = (
  notes: unknown, file: unknown, title?: Opt<string>, sourceType?: Opt<string>, sourceId?: Opt<string>, classId?: Opt<string>, className?: Opt<string>,
  { examMode, weakTopics, subject, blueprintId }: ExamOptions = {},
) => edgeFunctionStreamFetch('generate-exam', { body: { notes, file, title, sourceType, sourceId, classId, className, examMode, weakTopics, subject, blueprintId } });

export const generateFromYoutubeStream = (youtubeUrl: string, type: string, { title, classId, deckName, className, subject }: YoutubeOptions = {}) =>
  edgeFunctionStreamFetch('generate-from-youtube', { body: { youtubeUrl, type, title, classId, deckName, className, subject } });

export const enhanceNoteWithAudioStream = (
  noteId: string, audioPath: Opt<string>, userNotes: unknown, title?: Opt<string>, className?: Opt<string>, subject?: Opt<string>,
) => edgeFunctionStreamFetch('enhance-notes', { body: { noteId, audioPath, userNotes, title, className, subject } });

// ---------- durable AI jobs ----------
export const createAiJob = (kind: string, payload: unknown = {}) => edgeFunctionFetch('create-ai-job', { body: { kind, payload } });

export const getAiJob = async (jobId: string) => {
  const { data, error } = await supabase.from('ai_jobs').select('*').eq('id', jobId).maybeSingle();
  if (error) throwPostgrestError(error);
  return data || null;
};

export type ListAiJobsOptions = {
  kind?: string;
  status?: string;
  statuses?: string[];
  targetType?: string;
  targetId?: string | number | null;
  sourceKey?: string;
  limit?: number;
};

export const listAiJobs = async ({ kind, status, statuses, targetType, targetId, sourceKey, limit }: ListAiJobsOptions = {}) => {
  let query = supabase.from('ai_jobs').select('*').order('created_at', { ascending: false });

  // Background RAG indexing jobs are plumbing, not user-visible AI history.
  if (kind) query = query.eq('kind', kind);
  else query = query.neq('kind', 'source_ingest');
  if (Array.isArray(statuses) && statuses.length > 0) query = query.in('status', statuses);
  else if (status) query = query.eq('status', status);
  if (targetType) query = query.eq('target_type', targetType);
  if (targetId !== undefined && targetId !== null && targetId !== '') query = query.eq('target_id', String(targetId));
  if (sourceKey) query = query.eq('source_key', sourceKey);
  if (limit) query = query.limit(limit);

  const { data, error } = await query;
  if (error) throwPostgrestError(error);
  return data || [];
};

type JobPayload = RealtimePostgresChangesPayload<JsonRecord>;
export type AiJobHandlers = {
  onUpdate?: (row: unknown, payload: JobPayload) => void;
  onDelete?: (old: unknown, payload: JobPayload) => void;
  onComplete?: (row: unknown, payload: JobPayload) => void;
  onError?: (row: unknown, payload: JobPayload) => void;
};

const dispatchJobChange = (handlers: AiJobHandlers) => (payload: JobPayload) => {
  if (payload.eventType === 'DELETE') {
    handlers.onDelete?.(payload.old, payload);
    return;
  }
  handlers.onUpdate?.(payload.new, payload);
  const status = isRecord(payload?.new) ? payload.new.status : undefined;
  if (status === 'completed') handlers.onComplete?.(payload.new, payload);
  if (status === 'failed' || status === 'cancelled') handlers.onError?.(payload.new, payload);
};

export const subscribeToAiJob = (jobId: string, handlers: AiJobHandlers = {}) => {
  const channel = supabase
    .channel(`ai_job_${jobId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'ai_jobs', filter: `id=eq.${jobId}` }, dispatchJobChange(handlers));
  channel.subscribe();
  return () => supabase.removeChannel(channel);
};

export const subscribeToAiJobsForUser = (handlers: AiJobHandlers = {}) => {
  const channel = supabase
    .channel('ai_jobs_user')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'ai_jobs' }, dispatchJobChange(handlers));
  channel.subscribe();
  return () => supabase.removeChannel(channel);
};

// ---------- warmup ----------
export const warmupAiFunctions = (...functionNames: string[]) => {
  const supabaseUrl = getSupabaseUrl();
  for (const fn of functionNames) {
    fetch(`${supabaseUrl}/functions/v1/${fn}`, {
      method: 'POST',
      headers: { 'x-warmup': '1' },
    }).catch(() => {}); // fire-and-forget
  }
};
