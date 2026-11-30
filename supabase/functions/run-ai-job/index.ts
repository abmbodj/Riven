import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

import { createJobReporter, ensureInternalJobAuth, isJobOwnershipLost, LIVE_JOB_STATUSES, normalizeAiJobError } from '../_shared/aiJobs.ts';
import { buildAiJobRetrySchedule, isRetryableAiJobError } from '../_shared/aiJobRetryCore.mjs';
import { getCorsHeaders, jsonResponse, normalizeRequestError } from '../_shared/http.ts';
import { processAiJob } from '../_shared/aiJobProcessors.ts';
import { reportEdgeException } from '../_shared/sentry.ts';
import { getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';

const redispatchJob = (jobId: string) => {
  const supabaseUrl = Deno.env.get('SUPABASE_URL')?.replace(/\/+$/, '');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const runnerSecret = Deno.env.get('AI_JOB_RUNNER_SECRET');
  if (!supabaseUrl || !serviceRoleKey) return;
  const task = fetch(`${supabaseUrl}/functions/v1/run-ai-job`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${serviceRoleKey}`,
      ...(runnerSecret ? { 'x-ai-job-secret': runnerSecret } : {}),
    },
    body: JSON.stringify({ jobId }),
  }).catch(() => undefined);
  const edgeRuntime = (globalThis as { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } }).EdgeRuntime;
  edgeRuntime?.waitUntil?.(task);
};

serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(request) });
  }
  if (request.headers.get('x-warmup') === '1') {
    return new Response('ok', { status: 200, headers: getCorsHeaders(request) });
  }

  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 }, request);
  }

  let jobId = '';
  let jobKind = '';
  let checkpointStage = '';
  let jobAttempt = 0;
  let sessionId = '';

  try {
    ensureInternalJobAuth(request);

    const body = await request.json().catch(() => ({}));
    jobId = typeof body.jobId === 'string' ? body.jobId : '';
    if (!jobId) {
      return jsonResponse({ error: 'jobId is required.' }, { status: 400 }, request);
    }

    const admin = getSupabaseAdmin();
    const { data: loadedJob, error } = await admin
      .from('ai_jobs')
      .select('*')
      .eq('id', jobId)
      .maybeSingle();

    if (error) throw error;
    if (!loadedJob) {
      return jsonResponse({ error: 'AI job not found.' }, { status: 404 }, request);
    }
    let job = loadedJob;
    jobKind = typeof job.kind === 'string' ? job.kind : '';
    const initialRecovery = job?.result_payload?.recovery || {};
    checkpointStage = String(initialRecovery.stage || '');
    jobAttempt = Number(initialRecovery.submission_attempt || job.attempt_count || 0);
    sessionId = String(job?.input_payload?.sessionId || initialRecovery.session_id || '');

    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
      return jsonResponse({ ok: true, skipped: true }, { status: 200 }, request);
    }

    if (job.status !== 'queued') {
      return jsonResponse({ ok: true, skipped: true, reason: 'already_claimed' }, { status: 200 }, request);
    }
    if (job.next_attempt_at && new Date(job.next_attempt_at).getTime() > Date.now()) {
      return jsonResponse({ ok: true, skipped: true, reason: 'retry_not_due' }, { status: 200 }, request);
    }

    // Claim: CAS on status='queued' AND updated_at=<our read>, so the stale copy of
    // result_payload we write back cannot overwrite something stored meanwhile (e.g. a
    // transcript from the Deepgram callback). If the row changed but is still queued, re-read
    // and try again instead of giving up, or the job would wait for the cron.
    let claimedJob: typeof job | null = null;
    for (let attempt = 0; attempt < 3 && !claimedJob; attempt += 1) {
      if (attempt > 0) {
        const { data: fresh, error: reloadError } = await admin.from('ai_jobs').select('*').eq('id', job.id).maybeSingle();
        if (reloadError) throw reloadError;
        if (!fresh || fresh.status !== 'queued') {
          return jsonResponse({ ok: true, skipped: true, reason: 'claim_lost' }, { status: 200 }, request);
        }
        if (fresh.next_attempt_at && new Date(fresh.next_attempt_at).getTime() > Date.now()) {
          return jsonResponse({ ok: true, skipped: true, reason: 'retry_not_due' }, { status: 200 }, request);
        }
        job = fresh;
      }
      const { data, error: claimError } = await admin
        .from('ai_jobs')
        .update({
          status: 'running',
          started_at: job.started_at || new Date().toISOString(),
          next_attempt_at: null,
          // Ownership stamp checked by every later write of this worker (createJobReporter).
          result_payload: { ...(job.result_payload || {}), claim_id: crypto.randomUUID() },
        })
        .eq('id', job.id)
        .eq('status', 'queued')
        .eq('updated_at', job.updated_at)
        .select('*')
        .maybeSingle();
      if (claimError) throw claimError;
      claimedJob = data;
    }
    if (!claimedJob) {
      return jsonResponse({ ok: true, skipped: true, reason: 'claim_lost' }, { status: 200 }, request);
    }
    job = claimedJob;

    try {
      const outcome = await processAiJob({ admin, job });
      if (outcome && typeof outcome === 'object' && (outcome as { redispatch?: boolean }).redispatch) {
        redispatchJob(job.id);
      }
    } catch (error) {
      if (isJobOwnershipLost(error)) {
        // Another writer owns the job now (callback, cron reclaim, newer worker): stop quietly.
        return jsonResponse({ ok: true, skipped: true, reason: 'ownership_lost' }, { status: 200 }, request);
      }
      const retrySchedule = (job.kind === 'note_enhancement' || job.kind === 'source_ingest') && isRetryableAiJobError(error)
        ? buildAiJobRetrySchedule({
          createdAt: job.created_at,
          retryUntil: job.retry_until,
          attemptCount: job.attempt_count,
        })
        : null;
      if (retrySchedule) {
        const normalized = normalizeAiJobError(error);
        const isInvalidOutput = normalized.code === 'AI_OUTPUT_INVALID';
        const { data: requeued, error: retryError } = await admin
          .from('ai_jobs')
          .update({
            status: 'queued',
            phase: 'accepted',
            progress_message: isInvalidOutput
              ? 'Note format needs another pass — retrying automatically'
              : 'Provider temporarily unavailable — retrying automatically',
            attempt_count: retrySchedule.attemptCount,
            next_attempt_at: retrySchedule.nextAttemptAt,
            retry_until: retrySchedule.retryUntil,
            error_payload: {
              ...normalized,
              retry_scheduled: true,
              next_attempt_at: retrySchedule.nextAttemptAt,
            },
          })
          .eq('id', job.id)
          .eq('result_payload->>claim_id', job.result_payload?.claim_id ?? '')
          .in('status', [...LIVE_JOB_STATUSES])
          .select('id');
        if (retryError) throw retryError;
        if (!requeued?.length) {
          return jsonResponse({ ok: true, skipped: true, reason: 'ownership_lost' }, { status: 200 }, request);
        }
        return jsonResponse({
          ok: true,
          retryScheduled: true,
          nextAttemptAt: retrySchedule.nextAttemptAt,
        }, { status: 202 }, request);
      }
      await createJobReporter(admin, job).fail(error).catch((failError: unknown) => {
        if (!isJobOwnershipLost(failError)) throw failError;
      });
      throw error;
    }

    return jsonResponse({ ok: true }, { status: 200 }, request);
  } catch (error) {
    const requestError = normalizeRequestError(error);
    console.error('[run-ai-job] failed', requestError);
    await reportEdgeException(requestError, {
      request,
      functionName: 'run-ai-job',
      tags: {
        job_id: jobId || undefined,
        job_kind: jobKind || undefined,
        session_id: sessionId || undefined,
        checkpoint_stage: checkpointStage || undefined,
        attempt: jobAttempt || undefined,
        provider_category: String((requestError as Error & { code?: string }).code || 'job_error'),
      },
    });
    return jsonResponse({
      error: requestError.message || 'Failed to run AI job.',
    }, { status: requestError.status || 500 }, request);
  }
});
