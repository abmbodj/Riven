---
name: verify-ai-jobs
description: Exhaustively checks the ai_jobs lifecycle (create-ai-job dispatch, run-ai-job claim and blind reporter writes, Deepgram transcription callback, retry-ai-jobs stale reclaim / 24 h expiry / retry dispatch) for a durable lecture enhancement and a plain generation job, under killed workers, lost dispatches, early/duplicate callbacks and provider errors. Drives the real shouldReclaimAudioJob and buildAiJobRetrySchedule. Use before merging changes to run-ai-job, retry-ai-jobs, create-ai-job, deepgram-transcription-callback, _shared/aiJobs.ts, aiJobRetryCore.mjs, audioJobRecoveryCore.mjs or the job phases in aiJobProcessors.ts, or when a job is reported stuck or resurrected.
---

# verify-ai-jobs

## The promise

**Every AI job reaches `completed` or `failed`; once terminal it stays terminal; only
one worker writes to a job at a time; a transcript delivered by Deepgram is never thrown
away; and a job that keeps failing gives up within 24 hours.**

## Run it

```bash
node .claude/skills/verify-ai-jobs/check.mjs          # ~0.2 s, JSON vs baseline.json
node .claude/skills/verify-ai-jobs/check.mjs --trace
```

Exit 0 = matches baseline; 1 = new violation; 2 = a baseline violation is gone.

## How it checks

Explicit-state BFS over a model where each step is one SQL statement or external event:

- **Real code**: `planAiJobMaintenance` (`_shared/aiJobMaintenanceCore.mjs`) is the whole
  cron decision per row (dispatch / reclaim / fail), built on `shouldReclaimAudioJob`
  (`_shared/audioJobRecoveryCore.mjs`); `buildAiJobRetrySchedule` / `isRetryableAiJobError`
  (`_shared/aiJobRetryCore.mjs`) decide worker retries.
- **Worker** (`run-ai-job/index.ts` + `processNoteEnhancementJob`): load, claim (CAS on
  `status='queued'` and `updated_at`, stamping `result_payload.claim_id`), then reporter
  writes. Every reporter write (`createJobReporter` in `_shared/aiJobs.ts`) and the retry
  re-queue match only `claim_id = ours AND status IN (running, streaming, saving)`; a write
  that matches nothing stops the worker (`AI_JOB_OWNERSHIP_LOST`).
- **Callback** (`deepgram-transcription-callback/index.ts` 75-181): read, token check, CAS
  `queued / transcript_ready` on the read status, trigger.
- **Cron** (`retry-ai-jobs/index.ts`) as one atomic step: the real `planAiJobMaintenance`
  on the row, applied as a CAS on status/`updated_at`.
- `retry_until` is NOT NULL with default created + 24 h (migration 20260903000000); the
  model starts there. (The first model assumed NULL, which was wrong; see findings #5.)
- Faults, one class per run: a worker killed between statements; a lost fire-and-forget
  dispatch; a duplicate callback. LLM step may 503. Time 0/21/42 min; time only advances
  when no worker is live (edge wall-clock limit). 3 worker invocations max.
- J5 looks one cron run past the horizon so a job the cron would still rescue is not
  reported as stuck.

| Invariant | Statement |
|---|---|
| `J1-single-owner` | No worker writes after another actor took the job over. |
| `J2-terminal-is-final` | completed/failed never changes again. |
| `J3-transcript-never-discarded` | Once the callback stored stage `transcript_ready`, nobody moves it back. |
| `J4-retry-window-bounded` | `retry_until` never exceeds created_at + 24 h. |
| `J5-no-orphaned-job` | When nothing can act any more, the job is terminal. |

## Known findings (baseline.json)

None. Fixed on 2026-11-30 (approved; the checker listed every entry under `baseline.fixed`):

1. **Orphaned jobs** (`J5`, both kinds): the cron only looked at `note_enhancement` (and
   only fired while one was pending), so a lost dispatch or a killed worker left deck,
   guide and exam jobs queued or running forever. Now every kind is maintained: lost
   dispatches are re-sent after 2 min, a generation job with no progress for 10 min fails
   (never re-run), and the pg_cron predicate covers any pending job (migration
   20261130110000).
2. **Early Deepgram callback overwritten, zombie and resurrecting writes** (`J1`, `J2`,
   `J3`): reporter writes are conditional on the worker's claim and a live status, and the
   claim itself is a CAS on `updated_at`, so a worker can no longer overwrite the callback,
   the cron or a newer worker.
3. **Reclaim renewed the window** (`J4`): reclaims keep `retry_until` and `attempt_count`,
   count `recovery.reclaim_count`, and fail after 5. `create-ai-job`'s user-triggered
   reclaim uses the same update (and no longer discards a stored transcript).

Mutation check: disabling the stalled-generation rule in `planAiJobMaintenance` brings back
`J5 | deck-generation`.

## Scope and limits

Not covered: YouTube / source_ingest job graphs, `waitForJobCompletion`, the text-only
enhancement path, rate limits/quota, transcript_segments content, Realtime. Progress
percentages and messages are collapsed into stage + status.

## Coverage record

| Check part | Real code |
|---|---|
| imported | `_shared/audioJobRecoveryCore.mjs`, `_shared/aiJobRetryCore.mjs` |
| `NOTE_STEPS` | `run-ai-job/index.ts` 56-144; `_shared/aiJobs.ts` 352-490; `_shared/aiJobProcessors.ts` 1233-1245, 250-386, 607, 1567-1663 |
| `CALLBACK_STEPS` | `deepgram-transcription-callback/index.ts` 75-181 |
| `cron` | `retry-ai-jobs/index.ts` 209-277 |
| `initState` | `create-ai-job/index.ts` 245-265 |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- supabase/functions/run-ai-job supabase/functions/retry-ai-jobs supabase/functions/create-ai-job supabase/functions/deepgram-transcription-callback supabase/functions/_shared/aiJobs.ts supabase/functions/_shared/aiJobProcessors.ts supabase/functions/_shared/aiJobRetryCore.mjs supabase/functions/_shared/audioJobRecoveryCore.mjs
```
