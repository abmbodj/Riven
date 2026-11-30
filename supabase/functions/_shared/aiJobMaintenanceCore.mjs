// What the retry-ai-jobs cron does with one ai_jobs row (docs/state-machines/findings.md #5,
// #10). Runtime-agnostic: used by retry-ai-jobs and create-ai-job (Deno) and driven directly
// by the verify-ai-jobs checker (Node).
//
// Rules:
// - The retry window is fixed at creation: retry_until, or created_at + 24 h when it is NULL
//   (rows created before create-ai-job set it). Nothing ever extends it.
// - queued: dispatched when due. A freshly queued row (its writer dispatches it itself) is
//   left alone for LOST_DISPATCH_MS, after which the dispatch is presumed lost. Past the
//   window it fails.
// - running/streaming/saving lecture enhancement: reclaimed when shouldReclaimAudioJob says
//   the worker is gone, at most MAX_AUDIO_RECLAIMS times and only inside the window; then it
//   fails. attempt_count is not reset.
// - running/streaming/saving of any other kind: no edge function runs for GENERATION_STALL_MS,
//   so a row that long without progress lost its worker and fails (the UI offers retry).
//   It is never re-run automatically: the worker may have died half-way through saving.
import { shouldReclaimAudioJob } from './audioJobRecoveryCore.mjs';

export const AI_JOB_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_AUDIO_RECLAIMS = 5;
export const LOST_DISPATCH_MS = 2 * 60 * 1000;
export const GENERATION_STALL_MS = 10 * 60 * 1000;

const LIVE_STATUSES = new Set(['running', 'streaming', 'saving']);
const toMs = (value) => {
  if (value == null || value === '') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
};
const asRecord = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** End of the job's retry window as an ISO string (never extended). */
export function retryWindowEnd(job) {
  const until = toMs(job?.retry_until);
  if (until != null) return new Date(until).toISOString();
  const created = toMs(job?.created_at);
  return created == null ? null : new Date(created + AI_JOB_RETRY_WINDOW_MS).toISOString();
}

const failUpdate = (job, nowIso, code, message) => ({
  status: 'failed',
  phase: 'error',
  progress_message: message,
  completed_at: nowIso,
  error_payload: { ...asRecord(job?.error_payload), code, message },
});

/** Update that re-queues a lecture enhancement whose worker is gone, keeping its window. */
export function buildAudioReclaimUpdate(job, reason, now = new Date(), message = 'Saved lecture recovery resumed automatically') {
  const nowIso = now.toISOString();
  const resultPayload = asRecord(job?.result_payload);
  const recovery = asRecord(resultPayload.recovery);
  return {
    status: 'queued',
    phase: 'accepted',
    progress_message: message,
    next_attempt_at: nowIso,
    retry_until: retryWindowEnd(job),
    result_payload: {
      ...resultPayload,
      recovery: {
        ...recovery,
        // A transcript the callback already stored is kept; a lost callback is re-verified.
        stage: recovery.stage === 'awaiting_callback' ? 'verifying' : recovery.stage || 'verifying',
        reclaim_reason: reason,
        reclaim_count: Number(recovery.reclaim_count || 0) + 1,
        heartbeat_at: nowIso,
      },
    },
    error_payload: {},
  };
}

/**
 * @returns {null | { action: 'dispatch' | 'reclaim' | 'fail', reason: string, update: object | null }}
 *   dispatch: start run-ai-job (apply `update` first when present);
 *   reclaim: apply `update` (re-queue) then dispatch; fail: apply `update`.
 */
export function planAiJobMaintenance(job, now = new Date()) {
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const windowEnd = retryWindowEnd(job);
  const windowEndMs = toMs(windowEnd);
  const updatedMs = toMs(job?.updated_at) ?? toMs(job?.created_at) ?? nowMs;
  const pastWindow = windowEndMs != null && nowMs >= windowEndMs;

  if (job?.status === 'queued') {
    if (pastWindow) {
      return { action: 'fail', reason: 'retry_window_expired', update: failUpdate(job, nowIso, 'retry_window_expired', 'Provider remained unavailable for 24 hours') };
    }
    const nextMs = toMs(job.next_attempt_at);
    if (nextMs != null && nextMs > nowMs) return null;
    // Queued "now" by its writer (create-ai-job, the callback, a reclaim), which dispatches
    // it itself: give that dispatch LOST_DISPATCH_MS before treating it as lost.
    const queuedForNow = nextMs == null || nextMs <= updatedMs + 1000;
    if (queuedForNow && nowMs - updatedMs < LOST_DISPATCH_MS) return null;
    return {
      action: 'dispatch',
      reason: queuedForNow ? 'lost_dispatch' : 'retry_due',
      update: job.retry_until == null && windowEnd ? { retry_until: windowEnd } : null,
    };
  }

  if (!LIVE_STATUSES.has(job?.status)) return null;

  if (job.kind === 'note_enhancement') {
    const decision = shouldReclaimAudioJob(job, now);
    if (!decision.reclaim) return null;
    const reclaims = Number(asRecord(asRecord(job.result_payload).recovery).reclaim_count || 0);
    if (pastWindow || reclaims >= MAX_AUDIO_RECLAIMS) {
      return {
        action: 'fail',
        reason: pastWindow ? 'retry_window_expired' : 'too_many_reclaims',
        update: failUpdate(job, nowIso, pastWindow ? 'retry_window_expired' : 'too_many_reclaims', 'Lecture recovery stopped after repeated interruptions. Please try again.'),
      };
    }
    return { action: 'reclaim', reason: decision.reason, update: buildAudioReclaimUpdate(job, decision.reason, now) };
  }

  if (nowMs - updatedMs >= GENERATION_STALL_MS) {
    return { action: 'fail', reason: 'worker_lost', update: failUpdate(job, nowIso, 'worker_lost', 'Generation stopped unexpectedly. Please try again.') };
  }
  return null;
}
