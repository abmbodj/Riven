import { describe, expect, it } from 'vitest';

import {
    GENERATION_STALL_MS,
    LOST_DISPATCH_MS,
    MAX_AUDIO_RECLAIMS,
    buildAudioReclaimUpdate,
    planAiJobMaintenance,
    retryWindowEnd,
} from '../../supabase/functions/_shared/aiJobMaintenanceCore.mjs';

const T = Date.parse('2026-11-30T12:00:00.000Z');
const at = (ms) => new Date(T + ms).toISOString();
const job = (over) => ({ id: 'j1', kind: 'generate_deck', status: 'queued', created_at: at(-60 * 60_000), updated_at: at(-60 * 60_000), next_attempt_at: at(-60 * 60_000), retry_until: null, attempt_count: 0, result_payload: {}, error_payload: {}, ...over });
const now = new Date(T);

describe('retryWindowEnd', () => {
    it('is retry_until, or created_at + 24 h when NULL', () => {
        expect(retryWindowEnd(job({ retry_until: at(5) }))).toBe(at(5));
        expect(retryWindowEnd(job({}))).toBe(at(-60 * 60_000 + 24 * 60 * 60_000));
    });
});

describe('planAiJobMaintenance', () => {
    it('re-dispatches a queued job whose dispatch was lost, filling in a NULL retry_until', () => {
        const plan = planAiJobMaintenance(job({}), now);
        expect(plan).toMatchObject({ action: 'dispatch', reason: 'lost_dispatch', update: { retry_until: retryWindowEnd(job({})) } });
    });

    it('leaves a freshly queued job to its own dispatch', () => {
        const fresh = job({ created_at: at(-30_000), updated_at: at(-30_000), next_attempt_at: at(-30_000) });
        expect(planAiJobMaintenance(fresh, now)).toBeNull();
        expect(planAiJobMaintenance(fresh, new Date(T - 30_000 + LOST_DISPATCH_MS))).toMatchObject({ action: 'dispatch' });
    });

    it('dispatches a due retry immediately and waits for a future one', () => {
        expect(planAiJobMaintenance(job({ updated_at: at(-40_000), next_attempt_at: at(-10_000), attempt_count: 1, retry_until: at(60_000) }), now)).toMatchObject({ action: 'dispatch', reason: 'retry_due', update: null });
        expect(planAiJobMaintenance(job({ next_attempt_at: at(10_000), retry_until: at(60_000) }), now)).toBeNull();
    });

    it('fails a queued job past its window (any kind)', () => {
        const plan = planAiJobMaintenance(job({ kind: 'note_enhancement', retry_until: at(-1) }), now);
        expect(plan).toMatchObject({ action: 'fail', reason: 'retry_window_expired', update: { status: 'failed' } });
    });

    it('fails a generation job whose worker died, never re-runs it', () => {
        expect(planAiJobMaintenance(job({ status: 'saving', updated_at: at(-GENERATION_STALL_MS) }), now)).toMatchObject({ action: 'fail', reason: 'worker_lost' });
        expect(planAiJobMaintenance(job({ status: 'running', updated_at: at(-GENERATION_STALL_MS + 1000) }), now)).toBeNull();
    });

    it('reclaims a stale lecture job without extending its window or resetting attempts', () => {
        const stale = job({ kind: 'note_enhancement', status: 'running', updated_at: at(-6 * 60_000), attempt_count: 2, retry_until: at(3 * 60 * 60_000), result_payload: { recovery: { version: 1, stage: 'awaiting_callback', heartbeat_at: at(-6 * 60_000), callback_deadline_at: at(-60_000), reclaim_count: 1 } } });
        const plan = planAiJobMaintenance(stale, now);
        expect(plan.action).toBe('reclaim');
        expect(plan.update).toMatchObject({ status: 'queued', retry_until: at(3 * 60 * 60_000), result_payload: { recovery: { stage: 'verifying', reclaim_count: 2 } } });
        expect(plan.update).not.toHaveProperty('attempt_count');
    });

    it('keeps a stored transcript when reclaiming', () => {
        const update = buildAudioReclaimUpdate(job({ result_payload: { recovery: { stage: 'transcript_ready' } } }), 'worker_heartbeat_stale', now);
        expect(update.result_payload.recovery.stage).toBe('transcript_ready');
    });

    it('fails a lecture job after too many reclaims', () => {
        const flapping = job({ kind: 'note_enhancement', status: 'running', updated_at: at(-6 * 60_000), retry_until: at(60 * 60_000), result_payload: { recovery: { version: 1, stage: 'drafting', heartbeat_at: at(-6 * 60_000), reclaim_count: MAX_AUDIO_RECLAIMS } } });
        expect(planAiJobMaintenance(flapping, now)).toMatchObject({ action: 'fail', reason: 'too_many_reclaims' });
    });

    it('ignores terminal jobs', () => {
        expect(planAiJobMaintenance(job({ status: 'completed' }), now)).toBeNull();
    });
});
