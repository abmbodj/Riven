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

- **Real code**: `shouldReclaimAudioJob` (`_shared/audioJobRecoveryCore.mjs`) decides
  reclaims; `buildAiJobRetrySchedule` / `isRetryableAiJobError` (`_shared/aiJobRetryCore.mjs`)
  decide retries.
- **Worker** (`run-ai-job/index.ts` 56-144 + `processNoteEnhancementJob`): load, CAS claim,
  then reporter writes. Reporter `persist` (`_shared/aiJobs.ts:360-411`) is a blind
  `UPDATE ... WHERE id` of status and the worker's *local copy* of `result_payload`.
- **Callback** (`deepgram-transcription-callback/index.ts` 75-181): read, token check, CAS
  `queued / transcript_ready` on the read status, trigger.
- **Cron** (`retry-ai-jobs/index.ts` 209-277) as one atomic step.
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

1. **Lost dispatch orphans a job forever** (`J5`, both kinds). `create-ai-job` inserts with
   `retry_until = NULL` (245-265) and fires `run-ai-job` without awaiting. If that request is
   lost, the cron's dispatch filter `.gt('retry_until', now)` never matches NULL and the
   expiry filter neither; a user retry returns the existing queued job without
   re-triggering it (`create-ai-job/index.ts:104-145`).
2. **Non-enhancement jobs killed mid-run stay `running`/`streaming`/`saving` forever**
   (`J5 | deck-generation`): the stale reclaim only selects `kind = 'note_enhancement'`.
3. **Early Deepgram callback is overwritten** (`J1`, `J2`, `J3 | lecture-enhancement`).
   The worker writes `awaiting_callback` *after* Deepgram accepts the audio
   (`aiJobProcessors.ts:374-384`). If the callback runs in between, it re-queues the job
   with the transcript; the worker's blind write then sets it back to `running /
   awaiting_callback` (and can even rewrite a `completed` job if the second pass finished
   first). The job then waits for the 20-min callback deadline and re-submits audio.
4. **Reclaim renews the 24 h retry window and resets `attempt_count`** (`J4`):
   `retry-ai-jobs/index.ts:233-235` and `create-ai-job/index.ts:115-121`, so a job that keeps
   stalling is never failed by the expiry step.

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
