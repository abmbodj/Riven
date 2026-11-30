import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

import { ensureInternalJobAuth } from '../_shared/aiJobs.ts';
import { getCorsHeaders, jsonResponse, normalizeRequestError } from '../_shared/http.ts';
import { reportEdgeException } from '../_shared/sentry.ts';
import { getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';
import { LOST_DISPATCH_MS, planAiJobMaintenance } from '../_shared/aiJobMaintenanceCore.mjs';

const runJob = async (jobId: string) => {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const runnerSecret = Deno.env.get('AI_JOB_RUNNER_SECRET');
  if (!supabaseUrl || !serviceRoleKey) throw new Error('Supabase runner configuration is missing');

  const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/functions/v1/run-ai-job`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${serviceRoleKey}`,
      ...(runnerSecret ? { 'x-ai-job-secret': runnerSecret } : {}),
    },
    body: JSON.stringify({ jobId }),
  });
  if (!response.ok) {
    throw new Error(`run-ai-job returned ${response.status}`);
  }
};

serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 }, request);
  }

  try {
    ensureInternalJobAuth(request);
    const admin = getSupabaseAdmin();
    const nowDate = new Date();
    const now = nowDate.toISOString();
    const COLUMNS = 'id, kind, status, phase, created_at, updated_at, next_attempt_at, retry_until, attempt_count, result_payload, error_payload';

    // Every job kind (findings #5): rows nobody has touched for a while, plus queued retries
    // that are due. planAiJobMaintenance decides what each one needs.
    const [{ data: idle, error: idleError }, { data: due, error: dueError }] = await Promise.all([
      admin.from('ai_jobs').select(COLUMNS)
        .in('status', ['queued', 'running', 'streaming', 'saving'])
        .lt('updated_at', new Date(nowDate.getTime() - LOST_DISPATCH_MS).toISOString())
        // A queued retry scheduled for later needs nothing until it is due or its window
        // closes; left in, a backlog of them would fill the batch and starve stuck jobs.
        .or(`status.neq.queued,next_attempt_at.is.null,next_attempt_at.lte.${now},retry_until.lte.${now}`)
        .order('updated_at', { ascending: true })
        .limit(100),
      admin.from('ai_jobs').select(COLUMNS)
        .eq('status', 'queued')
        .not('next_attempt_at', 'is', null)
        .lte('next_attempt_at', now)
        .order('next_attempt_at', { ascending: true })
        .limit(50),
    ]);
    if (idleError) throw idleError;
    if (dueError) throw dueError;

    const candidates = new Map<string, Record<string, any>>();
    for (const row of [...(idle || []), ...(due || [])]) candidates.set(row.id, row);

    const dispatchable: string[] = [];
    const reclaimedIds: string[] = [];
    let failedCount = 0;
    for (const job of candidates.values()) {
      const plan = planAiJobMaintenance(job, nowDate);
      if (!plan) continue;
      if (plan.update) {
        // Compare-and-set on the row we planned from, so a worker or callback that moved it
        // meanwhile wins and this run leaves it alone.
        const { data: applied, error: applyError } = await admin.from('ai_jobs')
          .update(plan.update)
          .eq('id', job.id)
          .eq('status', job.status)
          .eq('updated_at', job.updated_at)
          .select('id')
          .maybeSingle();
        if (applyError) throw applyError;
        if (!applied?.id) continue;
      }
      if (plan.action === 'fail') failedCount++;
      else if (plan.action === 'reclaim') { reclaimedIds.push(job.id); dispatchable.push(job.id); }
      else dispatchable.push(job.id);
    }
    const dispatchIds = [...new Set(dispatchable)];
    const settled = await Promise.allSettled(dispatchIds.map((jobId) => runJob(jobId)));
    const dispatched = settled.filter((result) => result.status === 'fulfilled').length;
    const failedDispatches = settled.length - dispatched;
    if (failedDispatches > 0) {
      await reportEdgeException(new Error('One or more queued AI retries failed to dispatch'), {
        request,
        functionName: 'retry-ai-jobs',
        extras: { queued: settled.length, failedDispatches },
      });
    }

    return jsonResponse({ ok: true, queued: settled.length, reclaimed: reclaimedIds.length, failed: failedCount, dispatched, failedDispatches }, {}, request);
  } catch (error) {
    const requestError = normalizeRequestError(error);
    if ((requestError.status || 500) >= 500) {
      await reportEdgeException(error, { request, functionName: 'retry-ai-jobs' });
    }
    return jsonResponse({
      error: requestError.message || 'Failed to dispatch AI retries',
    }, { status: requestError.status || 500 }, request);
  }
});
