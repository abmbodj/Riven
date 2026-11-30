// ai_jobs recovery by the retry-ai-jobs cron (findings #5, #6, #10; verify-ai-jobs J1-J5).
// Seeds stuck jobs the way real failures leave them, calls the real cron once, and checks
// what planAiJobMaintenance + the compare-and-set updates did to each row. Also proves a
// worker that lost its job cannot write to it any more.
import { SUPABASE } from '../lib/config.mjs';

export const meta = {
  feature: 'ai-jobs',
  covers: 'Cron recovers every job kind: lost dispatch re-sent, dead generation worker -> failed, lecture reclaim keeps its 24 h window and counts reclaims, repeated reclaims fail; a stale worker write is refused',
  doc: 'docs/features/README.md',
};

const RUNNER_SECRET = 'local-runner-secret'; // scripts/verify/edge/local.env

export default async function ({ step, expect, sql }) {
  const [{ id: userId }] = await sql("select id from public.users where email = 'student@riven.test'");
  const insertJob = async ({ kind, status, ageMin, createdMin = ageMin, retryUntil, nextAttemptMin = null, attempts = 0, payload = {} }) => {
    // retry_until is NOT NULL (default created + 24 h, migration 20260903000000).
    retryUntil ??= new Date(Date.now() - createdMin * 60_000 + 24 * 3_600_000).toISOString();
    const [{ id }] = await sql(
      `insert into public.ai_jobs (user_id, kind, status, phase, input_payload, result_payload, attempt_count, created_at, retry_until, next_attempt_at)
       values ($1, $2, $3, 'accepted', '{}'::jsonb, $4::jsonb, $5, now() - make_interval(mins => $6), $7, case when $8::int is null then null else now() - make_interval(mins => $8::int) end)
       returning id`,
      [userId, kind, status, JSON.stringify(payload), attempts, createdMin, retryUntil, nextAttemptMin],
    );
    // updated_at is maintained by a trigger; backdate it to the moment the worker died.
    await sql("alter table public.ai_jobs disable trigger set_updated_at_ai_jobs");
    await sql("update public.ai_jobs set updated_at = now() - make_interval(mins => $2) where id = $1", [id, ageMin]);
    await sql("alter table public.ai_jobs enable trigger set_updated_at_ai_jobs");
    return id;
  };
  const row = async (id) => (await sql('select status, retry_until, attempt_count, result_payload, error_payload from public.ai_jobs where id = $1', [id]))[0];
  const runCron = async () => {
    const res = await fetch(`${SUPABASE.url}/functions/v1/retry-ai-jobs`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-ai-job-secret': RUNNER_SECRET }, body: '{"source":"journey"}',
    });
    return { status: res.status, body: await res.json() };
  };

  let deadDeck; let lostDispatch; let lecture; let flapping; let expired;
  await step('seed stuck jobs', async () => {
    deadDeck = await insertJob({ kind: 'deck_generation', status: 'saving', ageMin: 15 });
    // Queued 5 min ago, never claimed: create-ai-job's fire-and-forget dispatch was lost.
    lostDispatch = await insertJob({ kind: 'guide_generation', status: 'queued', ageMin: 5, nextAttemptMin: 5 });
    const recovery = (stage, count) => ({ recovery: { version: 1, stage, heartbeat_at: new Date(Date.now() - 30 * 60_000).toISOString(), callback_deadline_at: new Date(Date.now() - 60_000).toISOString(), reclaim_count: count } });
    lecture = await insertJob({ kind: 'note_enhancement', status: 'running', ageMin: 30, createdMin: 60, retryUntil: new Date(Date.now() + 23 * 3_600_000).toISOString(), attempts: 2, payload: recovery('awaiting_callback', 1) });
    flapping = await insertJob({ kind: 'note_enhancement', status: 'running', ageMin: 30, createdMin: 120, retryUntil: new Date(Date.now() + 22 * 3_600_000).toISOString(), payload: recovery('drafting', 5) });
    expired = await insertJob({ kind: 'note_enhancement', status: 'queued', ageMin: 10, createdMin: 25 * 60, retryUntil: new Date(Date.now() - 3_600_000).toISOString(), nextAttemptMin: 10 });
  });

  await step('one cron run recovers each job as planned', async () => {
    const res = await runCron();
    expect(res.status).toBe(200);
    expect((await row(deadDeck)).status).toBe('failed');
    expect((await row(deadDeck)).error_payload.code).toBe('worker_lost');
    // Re-dispatched: run-ai-job claims it (it then fails on its empty test input).
    await expect.poll(async () => (await row(lostDispatch)).status, { timeout: 15_000 }).not.toBe('queued');
    const reclaimed = await row(lecture);
    expect(reclaimed.result_payload.recovery).toMatchObject({ stage: 'verifying', reclaim_count: 2, reclaim_reason: 'callback_deadline_expired' });
    expect(reclaimed.attempt_count).toBe(2);
    expect(new Date(reclaimed.retry_until).getTime()).toBeLessThan(Date.now() + 23.1 * 3_600_000); // not renewed to now+24h
    expect((await row(flapping)).error_payload.code).toBe('too_many_reclaims');
    expect((await row(expired)).status).toBe('failed');
  });

  await step('a worker that lost its claim cannot write to the job', async () => {
    // Simulate a worker holding claim A while the row was reclaimed and re-claimed as B.
    const id = await insertJob({ kind: 'deck_generation', status: 'running', ageMin: 0, payload: { claim_id: 'B' } });
    const res = await fetch(`${SUPABASE.url}/rest/v1/ai_jobs?id=eq.${id}&result_payload->>claim_id=eq.A&status=in.(running,streaming,saving)`, {
      method: 'PATCH',
      headers: { apikey: SUPABASE.serviceKey, authorization: `Bearer ${SUPABASE.serviceKey}`, 'content-type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ status: 'completed' }),
    });
    expect(res.ok).toBe(true);
    expect(await res.json()).toEqual([]); // the reporter's conditional write matched nothing
    expect((await row(id)).status).toBe('running');
  });
}
