/* @vitest-environment jsdom */
// Characterization of moderation endpoints through the public authApi surface. Written
// before moving them out of authApi.js (RIV-025); must pass unchanged afterwards.
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('../lib/supabaseClient', () => ({
  supabase: {
    from: vi.fn(),
    rpc: vi.fn(),
    channel: vi.fn(),
    removeChannel: vi.fn(),
    auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) },
  },
}));

import { supabase } from '../lib/supabaseClient';
import * as authApi from './authApi';

const rpc = supabase.rpc as unknown as Mock;

describe('moderation endpoints (characterization)', () => {
  beforeEach(() => {
    rpc.mockReset();
  });

  it('falls back to default messages when the RPC returns no data', async () => {
    rpc.mockResolvedValue({ data: null, error: null });
    await expect(authApi.blockUser('7')).resolves.toEqual({ message: 'User blocked successfully' });
    await expect(authApi.unblockUser('7')).resolves.toEqual({ message: 'User unblocked successfully' });
    await expect(authApi.reportContent({ reason: 'spam' })).resolves.toEqual({
      message: 'Report submitted successfully. Our team will review it shortly.',
    });
    expect(rpc).toHaveBeenNthCalledWith(1, 'block_user', { target_user_id: 7 });
  });

  it('sends nulls for missing report fields and coerces the user id', async () => {
    rpc.mockResolvedValue({ data: { ok: true }, error: null });
    await authApi.reportContent({ reportedUserId: '12' });
    expect(rpc).toHaveBeenCalledWith('submit_report', {
      target_user_id: 12,
      report_content_type: null,
      report_content_id: null,
      report_reason: null,
      report_details: null,
    });
    await authApi.reportContent(undefined);
    expect(rpc).toHaveBeenLastCalledWith('submit_report', expect.objectContaining({ target_user_id: null }));
  });

  it('maps PostgREST error codes to HTTP-like statuses', async () => {
    const cases: Array<[string, number]> = [['PGRST301', 401], ['42501', 403], ['23505', 400], ['23514', 400], ['22P02', 400], ['XX000', 500]];
    for (const [code, status] of cases) {
      rpc.mockResolvedValueOnce({ data: null, error: { message: `boom ${code}`, code, details: 'd', hint: 'h' } });
      await expect(authApi.blockUser(1)).rejects.toMatchObject({ message: `boom ${code}`, code, details: 'd', hint: 'h', status });
    }
    rpc.mockResolvedValueOnce({ data: null, error: { code: 'XX000' } });
    await expect(authApi.unblockUser(1)).rejects.toMatchObject({ message: 'Supabase query failed', status: 500 });
  });

  it('getBlockedUsers maps rows, returns [] on server errors, rethrows auth errors', async () => {
    rpc.mockResolvedValueOnce({ data: [{ id: 3, username: 'x', avatar: '', blocked_at: null, extra: 1 }], error: null });
    await expect(authApi.getBlockedUsers()).resolves.toEqual([{ id: 3, username: 'x', avatar: null, blocked_at: null }]);

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'down', code: 'XX000' } });
    await expect(authApi.getBlockedUsers()).resolves.toEqual([]);
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'expired', code: 'PGRST301' } });
    await expect(authApi.getBlockedUsers()).rejects.toMatchObject({ status: 401 });
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'denied', code: '42501' } });
    await expect(authApi.getBlockedUsers()).rejects.toMatchObject({ status: 403 });
    // A non-array payload throws inside the mapper; safeFetchArray swallows it as [].
    rpc.mockResolvedValueOnce({ data: 'not-an-array', error: null });
    await expect(authApi.getBlockedUsers()).resolves.toEqual([]);
    quiet.mockRestore();
  });
});
