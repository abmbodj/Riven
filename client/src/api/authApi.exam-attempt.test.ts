/* @vitest-environment jsdom */
// createExamAttempt with a client-chosen id is idempotent: a retry after a lost response
// returns the row the first insert created instead of inserting a second attempt
// (findings "suspicious" #5: a duplicate attempt also earned XP a second time).
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('../lib/supabaseClient', () => ({
  supabase: {
    from: vi.fn(),
    auth: { getSession: vi.fn().mockResolvedValue({ data: { session: null } }) },
  },
}));

import { supabase } from '../lib/supabaseClient';
import * as authApi from './authApi';

const from = supabase.from as unknown as Mock;

const jsonResponse = (body: unknown) => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  text: vi.fn().mockResolvedValue(JSON.stringify(body)),
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  authApi.setToken('legacy-token');
  globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ id: 42, email: 'student@example.com' })) as unknown as typeof fetch;
});

describe('createExamAttempt', () => {
  it('sends the client-chosen id with the insert', async () => {
    const single = vi.fn().mockResolvedValue({ data: { id: 'a1' }, error: null });
    const insert = vi.fn().mockReturnValue({ select: () => ({ single }) });
    from.mockReturnValue({ insert });

    await expect(authApi.createExamAttempt('exam-1', 3, 4, [], { attemptId: 'a1' })).resolves.toEqual({ id: 'a1' });
    expect(insert.mock.calls[0][0]).toMatchObject({ id: 'a1', user_id: 42, exam_id: 'exam-1' });
  });

  it('returns the existing row when a retry hits the primary key', async () => {
    const insertSingle = vi.fn().mockResolvedValue({ data: null, error: { code: '23505', message: 'duplicate key value' } });
    const insert = vi.fn().mockReturnValue({ select: () => ({ single: insertSingle }) });
    const readSingle = vi.fn().mockResolvedValue({ data: { id: 'a1', score: 3 }, error: null });
    const eq = vi.fn().mockReturnValue({ single: readSingle });
    from.mockReturnValueOnce({ insert }).mockReturnValueOnce({ select: () => ({ eq }) });

    await expect(authApi.createExamAttempt('exam-1', 3, 4, [], { attemptId: 'a1' })).resolves.toEqual({ id: 'a1', score: 3 });
    expect(eq).toHaveBeenCalledWith('id', 'a1');
  });

  it('still throws other insert errors', async () => {
    const single = vi.fn().mockResolvedValue({ data: null, error: { code: '42501', message: 'permission denied' } });
    from.mockReturnValue({ insert: () => ({ select: () => ({ single }) }) });
    await expect(authApi.createExamAttempt('exam-1', 3, 4, [], { attemptId: 'a1' })).rejects.toThrow('permission denied');
  });
});
