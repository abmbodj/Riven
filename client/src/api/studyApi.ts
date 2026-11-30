// Study guides, the study coach and dashboard bootstrap, session completion and exam XP
// (RIV-025: split out of authApi.js, re-exported from it). Clients may change a guide's
// study_state (UI progress) but never its guide_data (migration 20261129160000).
import { supabase } from '../lib/supabaseClient';
import type { Json, TablesUpdate } from '../types/database';
import { throwPostgrestError } from './core/postgrestError';
import { authFetch, edgeFunctionFetch } from './core/session';
import { normalizeWeeklySummaryTimeZone } from './core/timeZone';

export const getStudyGuides = async (classId?: string | null) => {
  let query = supabase.from('study_guides').select('*').order('updated_at', { ascending: false });
  if (classId) query = query.eq('class_id', classId);
  const { data, error } = await query;
  if (error) throwPostgrestError(error);
  return data || [];
};

export const getStudyGuide = async (id: string) => {
  const { data, error } = await supabase.from('study_guides').select('*').eq('id', id).single();
  if (error) throwPostgrestError(error);
  return data;
};

export type StudyGuideUpdates = {
  title?: string;
  content?: Json;
  guide_data?: Json;
  study_state?: Json;
  format_version?: number;
  class_id?: string | null;
};

export const updateStudyGuide = async (id: string, updates: StudyGuideUpdates) => {
  const payload: TablesUpdate<'study_guides'> = {};
  if (updates.title !== undefined) payload.title = updates.title;
  if (updates.content !== undefined) payload.content = updates.content;
  if (updates.guide_data !== undefined) payload.guide_data = updates.guide_data;
  if (updates.study_state !== undefined) payload.study_state = updates.study_state;
  if (updates.format_version !== undefined) payload.format_version = updates.format_version;
  if (updates.class_id !== undefined) payload.class_id = updates.class_id;
  const { data, error } = await supabase
    .from('study_guides')
    .update(payload)
    .eq('id', id)
    .select()
    .single();
  if (error) throwPostgrestError(error);
  return data;
};

export const deleteStudyGuide = async (id: string) => {
  const { error } = await supabase.from('study_guides').delete().eq('id', id);
  if (error) throwPostgrestError(error);
  return { message: 'Study guide deleted' };
};

export const getStudyCoach = async () => edgeFunctionFetch('study-coach', { method: 'GET' });

export const getDashboardBootstrap = async (timeZone: unknown = 'UTC') => {
  const { data, error } = await supabase.rpc('get_dashboard_bootstrap', {
    p_time_zone: normalizeWeeklySummaryTimeZone(timeZone),
  });
  if (error) throwPostgrestError(error);
  return data;
};

export const completeStudyCoachSession = async (payload?: Record<string, unknown> | null) => edgeFunctionFetch('study-session-complete', {
  method: 'POST',
  body: payload || {},
});

export const getStudyCoverageMap = async (classId: string | null = null) => edgeFunctionFetch('study-coverage-map', {
  method: 'POST',
  body: { classId: classId || null },
});

export const completeExamAttempt = async (attemptId: string) => edgeFunctionFetch('exam-complete', {
  method: 'POST',
  body: { attemptId },
});

export const assistStudyCoach = async (payload?: Record<string, unknown> | null) => authFetch('/study/assist', {
  method: 'POST',
  body: JSON.stringify(payload || {}),
});
