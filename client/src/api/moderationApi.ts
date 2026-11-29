// Blocking and reporting users (RIV-025: split out of authApi.js, re-exported from it).
import { supabase } from '../lib/supabaseClient';
import { throwPostgrestError } from './core/postgrestError';
import { safeFetchArray } from './core/safeFetch';
import type { Json } from '../types/appDatabase';

export type BlockedUser = {
  id: number;
  username: string;
  avatar: string | null;
  blocked_at: string | null;
};

/** RPCs return JSON from the database, or this default message when they return none. */
export type ModerationResult = Json;

export type ReportInput = {
  reportedUserId?: number | string | null;
  contentType?: string | null;
  contentId?: string | null;
  reason?: string | null;
  details?: string | null;
};

type BlockedUserRow = { id: number; username: string; avatar: string | null; blocked_at: string | null };

const mapBlockedUserRow = (row: BlockedUserRow): BlockedUser => ({
  id: row.id,
  username: row.username,
  avatar: row.avatar || null,
  blocked_at: row.blocked_at || null,
});

export const blockUser = async (userId: number | string): Promise<ModerationResult> => {
  const { data, error } = await supabase.rpc('block_user', {
    target_user_id: Number(userId),
  });
  if (error) throwPostgrestError(error);
  return data || { message: 'User blocked successfully' };
};

export const unblockUser = async (userId: number | string): Promise<ModerationResult> => {
  const { data, error } = await supabase.rpc('unblock_user', {
    target_user_id: Number(userId),
  });
  if (error) throwPostgrestError(error);
  return data || { message: 'User unblocked successfully' };
};

export const getBlockedUsers = async (): Promise<BlockedUser[]> => safeFetchArray<BlockedUser>((async () => {
  const { data, error } = await supabase.rpc('list_blocked_users');
  if (error) throwPostgrestError(error);
  return (data || []).map(mapBlockedUserRow);
})());

export const reportContent = async (reportData?: ReportInput | null): Promise<ModerationResult> => {
  const { data, error } = await supabase.rpc('submit_report', {
    target_user_id: reportData?.reportedUserId == null ? null : Number(reportData.reportedUserId),
    report_content_type: reportData?.contentType ?? null,
    report_content_id: reportData?.contentId ?? null,
    report_reason: reportData?.reason ?? null,
    report_details: reportData?.details ?? null,
  });
  if (error) throwPostgrestError(error);
  return data || { message: 'Report submitted successfully. Our team will review it shortly.' };
};
