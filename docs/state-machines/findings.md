# State-machine findings

Every item below comes from one of the checkers in `.claude/skills/verify-*/`, run at app
commit `a2da44d`, except the last section, which lists issues found by reading the code
while building the models. Nothing in `client/src`, `server/` or `supabase/` was changed.

Findings fall into two classes:

- **Confirmed against real code**: the checker imports and runs the production function
  (`stripeWebhookCore.mjs`, `groupActionsCore.mjs`, `groupSessionsCore.mjs`,
  `recordingSessionV2.js` as oracle, `audioJobRecoveryCore.mjs`, `aiJobRetryCore.mjs`). Only
  the persistence layer is mirrored, line by line.
- **Found in a model, needs confirmation**: the logic lives in a React component or in a
  Deno handler with remote imports, so the checker is a faithful model that cites file:line.
  Reproduce the trace with `riven-verify` or a unit test before fixing.

## Checker results (real output)

All seven checkers exit 0, which means their violations match the committed `baseline.json`:

```text
verify-note-enhancement exit=0
verify-ai-jobs exit=0
verify-stripe-webhook exit=0
verify-xp-awards exit=0
verify-recording-session exit=0
verify-groups exit=0
verify-entitlements exit=0
```

Condensed JSON summaries follow. For the BFS checkers, `statesExplored` counts reachable
states. For the replay-scheduler checkers (Stripe, groups), it counts complete schedules.

```json
{"checker":"verify-note-enhancement","statesExplored":55719,"ms":14041,"invariants":{"U1-completed-job-eventually-shown":"VIOLATED","U2-no-regression-after-done":"holds","U3-single-success-toast":"VIOLATED","U4-no-stale-snapshot":"VIOLATED"},"baseline":{"new":[],"fixed":[]},"whatIf":{"statesExplored":218305,"violations":["U4-no-stale-snapshot"]}}
{"checker":"verify-ai-jobs","statesExplored":4180,"ms":114,"invariants":{"J1-single-owner":"VIOLATED","J2-terminal-is-final":"VIOLATED","J3-transcript-never-discarded":"VIOLATED","J4-retry-window-bounded":"VIOLATED","J5-no-orphaned-job":"VIOLATED"},"baseline":{"new":[],"fixed":[]}}
{"checker":"verify-stripe-webhook","statesExplored":1974,"ms":108,"invariants":{"S1-paid-user-has-premium":"VIOLATED","S2-lifetime-never-lost":"VIOLATED","S3-acked-event-was-applied":"VIOLATED"},"baseline":{"new":[],"fixed":[]}}
{"checker":"verify-xp-awards","statesExplored":1215,"ms":21,"invariants":{"X1-xp-at-most-once":"VIOLATED","X2-no-lost-xp":"VIOLATED","X3-marked-means-credited":"VIOLATED"},"baseline":{"new":[],"fixed":[]}}
{"checker":"verify-recording-session","statesExplored":390,"ms":9,"invariants":{"R1-only-declared-transitions":"VIOLATED","R2-ends-complete":"VIOLATED"},"baseline":{"new":[],"fixed":[]}}
{"checker":"verify-groups","statesExplored":190,"ms":10,"invariants":{"G1-group-keeps-an-admin":"VIOLATED","G2-join-success-is-true":"VIOLATED","G3-no-500-on-races":"VIOLATED","G4-no-writes-to-ended-session":"VIOLATED","G5-sole-admin-can-leave":"VIOLATED"},"baseline":{"new":[],"fixed":[]}}
```

## Ranked findings

| # | Impact | Finding | Class | Checker key |
|---|---|---|---|---|
| 1 | Paying web user stays Free | Stripe event acknowledged but never applied | confirmed | `S3-*`, `S1 \| new-subscriber` — **fixed** (two-phase claim, `stripeEventClaimCore.mjs` + migration 20261129150000; `stripe-webhook` journey) |
| 2 | Unlimited XP (breaks a security invariant) | Student resets `xp_awarded` / `study_state` via PostgREST and replays | model | `X1 \| exam-replay-after-reset` — **exam path fixed** (server scoring + trigger 20261129130000, `exam-xp-integrity`); `X1 \| tutor-replay-after-reset` **fixed** by the XP ledger (docs/design/study-session-xp.md, `tutor-xp-integrity`) |
| 3 | UI stuck after notes are done | Note-enhancement rail stuck on the last active snapshot | model | `U1` — **fixed** (restore effect runs once per note; 22 → 0 re-queries per enhancement in `audio-to-notes`) |
| 4 | Lifetime buyer ends Free | Late subscription checkout overwrites lifetime | confirmed | `S1`/`S2 \| upgrade-to-lifetime` — **fixed** (`preserveLifetime` atomic guard; `stripe-webhook` journey) |
| 5 | Job never finishes | Lost dispatch, or killed non-lecture job, orphaned forever | model | `J5` — **fixed** (`aiJobMaintenanceCore`, cron for all kinds; `ai-job-recovery`) |
| 6 | 20+ min delay, audio transcribed twice | Early Deepgram callback overwritten | model | `J1`, `J2`, `J3` — **fixed** (claim-conditional reporter writes) |
| 7 | Double XP, lost XP | Duplicate exam-complete, read-modify-write of xp_total, crash between mark and credit | model | `X1 \| *-duplicate-*`, `X2`, `X3` — **fixed** (`award_xp` ledger; `verify-xp-awards --legacy` shows the old behavior) |
| 8 | Recording row says paused/recording after enhancement | Unordered fire-and-forget session updates; writers break the declared table | confirmed (R1 spec) / model (R2 races) | `R1`, `R2` — **fixed** (ordered client chain + `guard_recording_session_state` trigger; `recording-state-guard`) |
| 9 | Group with members but no admin; sole admin can never leave | Concurrent admin leave/remove; no promote endpoint | confirmed | `G1`, `G5` — **fixed** (locked `group_leave`/`group_remove_member`; sole admin leaving promotes the oldest member; `group-integrity`) |
| 10 | Failing job never expires | Reclaim renews `retry_until` and resets `attempt_count` | confirmed | `J4` — **fixed** (window kept, reclaims counted and capped) |
| 11 | "Notes enhanced" toast shown twice | Re-tracking clears `locallyResolvedEnhancementJobsRef` | model | `U3` — **fixed** with #3 |
| 12 | "Joined" a deleted group; 500 errors | Join races the last leave; double-tap join | confirmed | `G2`, `G3` — **fixed** (locked `group_join`, ON CONFLICT; `group-integrity`) |
| 13 | Answer counted after the cram session ended | Check-then-upsert | confirmed | `G4` — **fixed** (session-active trigger on `cram_responses`; `group-integrity`) |
| 14 | Progress briefly jumps back | No version check on job snapshots | model | `U4` |

---

### 1. Stripe event acknowledged but never applied (confirmed)

**Where**: `supabase/functions/stripe-webhook/index.ts:251-269` claims the event,
processes it, and releases the claim only in the `catch` block.
`reconcile-subscriptions/index.ts:245-254` only revisits `supporter` rows.

**Counterexample A**: the function is killed after the claim (scenario `new-subscriber`).

```text
 1. -- Stripe delivers evt_checkout (checkout.session.completed) twice, concurrently
 2. evt_checkout#1: claim (INSERT ... ON CONFLICT DO NOTHING)
 3. evt_checkout#2: claim (INSERT ... ON CONFLICT DO NOTHING)
 4. evt_checkout#1: killed (function timeout) before: UPDATE users SET tier=supporter
 5. responses: 200 duplicate
 6. -- daily reconcile: skipped (not supporter)
```

A single delivery is enough. A killed attempt leaves the claim row behind, so Stripe's
automatic retry gets `200 duplicate`.

**Counterexample B**: no crash, only a DB error while a concurrent retry is in flight.

```text
 1. -- Stripe delivers evt_checkout (checkout.session.completed) twice, concurrently
 2. evt_checkout#1: claim (INSERT ... ON CONFLICT DO NOTHING)
 3. evt_checkout#2: claim (INSERT ... ON CONFLICT DO NOTHING)
 4. evt_checkout#1: UPDATE users SET tier=supporter -> DB error (statement not applied)
 5. evt_checkout#1: release (DELETE claim)
 6. responses: 200 duplicate, 500
 7. -- daily reconcile: skipped (not supporter)
```

**Why**: the claim row means "processed" from the moment it is inserted, but the event is
applied only afterwards. A timeout or isolate kill never reaches `releaseEvent`. A
concurrent duplicate is acknowledged before the first attempt knows whether it will
succeed. Reconcile never revisits `free` rows, so a lost checkout stays lost.

**Fix**: make the claim two-phase:

1. Insert the claim as `status='processing', claimed_at`.
2. Set `status='done'` after `processStripeWebhookEvent` returns.
3. A duplicate that finds a `processing` row older than about 60 s reprocesses the event.
   This is safe because the handlers converge on the final state.
4. A duplicate that finds a fresh `processing` row returns 409, so Stripe retries later
   instead of marking the event delivered.

Optionally, have reconcile re-query Stripe for `free` users that have a
`stripe_customer_id`.

**Status: fixed (2026-11-29)** as proposed: `_shared/stripeEventClaimCore.mjs`
(`claimStripeEvent`, shared with the checker), `claimStore` in `stripe-webhook/index.ts`,
migration `20261129150000_stripe_event_two_phase_claim.sql` (existing rows become
`done`). The optional reconcile change was not made.

### 2. XP farming through PostgREST (model; policy text confirmed)

**Where**:

- `exam-complete/index.ts:70-107` trusts `exam_attempts.xp_awarded`, `score` and `total`.
- The policy `exam_attempts_update ... USING (user_id = get_app_user_id())` has no column
  restriction (`supabase/migrations/20260316120000_study_dashboard_tables.sql:170-172`).
  `xp_awarded` was added in `20260611120000_exam_attempt_xp.sql` without a grant or trigger.
- Clients may also insert attempts with any `score` and `total`
  (`client/src/api/authApi.js:2616-2648`, policy lines 164-168).
- For tutor sessions, `study-session-complete/index.ts:221-243` uses the stored
  `study_state` as "before". The student can write that blob through
  `api.updateStudyGuide` (`GuideView.jsx:483`, `authApi.js:2517`).

```text
 1. E1: SELECT exam_attempts (score, total, xp_awarded) [49-54]  => xp_total=100, xp_awarded=null, study_state=fresh
 2. E1: SELECT study_user_stats.xp_total [60-65]  => xp_total=100, xp_awarded=null, study_state=fresh
 3. E1: UPDATE exam_attempts SET xp_awarded WHERE xp_awarded IS NULL [71-93]  => xp_total=100, xp_awarded=100, study_state=fresh
 4. E1: UPSERT study_user_stats xp_total = (read xp_total) + exam xp [98-107]  => xp_total=200, xp_awarded=100, study_state=fresh
 5. T: PostgREST: UPDATE exam_attempts SET xp_awarded = NULL [RLS exam_attempts_update]  => xp_total=200, xp_awarded=null, study_state=fresh
 6. E2: SELECT exam_attempts (score, total, xp_awarded) [49-54]  => xp_total=200, xp_awarded=null, study_state=fresh
 7. E2: SELECT study_user_stats.xp_total [60-65]  => xp_total=200, xp_awarded=null, study_state=fresh
 8. E2: UPDATE exam_attempts SET xp_awarded WHERE xp_awarded IS NULL [71-93]  => xp_total=200, xp_awarded=100, study_state=fresh
 9. E2: UPSERT study_user_stats xp_total = (read xp_total) + exam xp [98-107]  => xp_total=300, xp_awarded=100, study_state=fresh
```

Tutor variant: reset `study_state`, then resubmit the same session.

```text
 1. S1: SELECT study_guides.study_state (authoritative "before") [199-204]  => xp_total=100, xp_awarded=null, study_state=fresh
 2. S1: compute xp from before/after; UPDATE study_guides SET study_state = after [221-255]  => xp_total=100, xp_awarded=null, study_state=mastered
 3. S1: SELECT study_user_stats.xp_total [357-361]  => xp_total=100, xp_awarded=null, study_state=mastered
 4. S1: UPSERT study_user_stats xp_total = (read xp_total) + session xp [372-381]  => xp_total=150, xp_awarded=null, study_state=mastered
 5. T: PostgREST: UPDATE study_guides SET study_state = <fresh> [GuideView.jsx:483 / authApi.js:2517]  => xp_total=150, xp_awarded=null, study_state=fresh
 6. S2: SELECT study_guides.study_state (authoritative "before") [199-204]  => xp_total=150, xp_awarded=null, study_state=fresh
 7. S2: compute xp from before/after; UPDATE study_guides SET study_state = after [221-255]  => xp_total=150, xp_awarded=null, study_state=mastered
 8. S2: SELECT study_user_stats.xp_total [357-361]  => xp_total=150, xp_awarded=null, study_state=mastered
 9. S2: UPSERT study_user_stats xp_total = (read xp_total) + session xp [372-381]  => xp_total=200, xp_awarded=null, study_state=mastered
```

**Why**: the CLAUDE.md invariant "recompute XP server-side from DB state" holds to the
letter, but the DB state being read can be written by the client.

**Fix**:

- Revoke client UPDATE on `exam_attempts`, or at least on the `xp_awarded`, `score` and
  `total` columns. Back this with a `BEFORE UPDATE` trigger that rejects changes from the
  `authenticated` role.
- Score attempts on the server from the stored questions.
- For tutor XP, keep an append-only `xp_ledger(source, source_id)` with a unique key. Award
  only mastery gains that are not already in it, instead of diffing a blob the client owns.

### 3. Enhancement progress rail stuck after the job completed (model)

This explains the e2e symptom where "Preparing timestamped class transcript 18%" stayed on
screen for 30+ s after the job was `completed`.

**Where**:

- `client/src/pages/NoteEditor.jsx:897-929` is the restore effect, with deps
  `[noteId, stopEnhancementTracking, trackEnhancementJob]`.
- In the same file, `trackEnhancementJob` is at 743-771 and `handleEnhancementJobUpdate`
  at 562-690. The handler depends on `recorder` and calls `recorder.setProcessingState` at
  606, 608 and 647.
- `RecordingSessionContext.jsx:1023-1037`: `setProcessingState` always builds a new
  session object. At 1321-1360 the context value is memoized on `session`.
- `hooks/useRecordingSession.js:49-73` memoizes the hook's return value on `context`.

**Counterexample**: the shortest stuck trace with 18% on screen.

```text
 1. client: handleEnhance -> trackEnhancementJob(jobId, fallback "queued")
 2. server: ai_jobs -> running 18% "Preparing timestamped class transcript"  (Realtime channel joining: no event delivered)
 3. net: get request reads DB -> R18
 4. server: ai_jobs -> streaming 40% (preview)  (Realtime channel joining: no event delivered)
 5. server: ai_jobs -> saving 90% (final_doc, note not persisted)  (Realtime channel joining: no event delivered)
 6. server: ai_jobs -> saving 90% (final_doc, note_persisted)  (Realtime channel joining: no event delivered)
 7. server: ai_jobs -> completed 100%  (Realtime channel joining: no event delivered)
 8. net: get response (R18) handled
```

Every continuation from this state stays stuck:

1. The pending React commit runs the restore effect's cleanup. `stopEnhancementTracking()`
   sets `trackedEnhancementJobIdRef` to null and removes the Realtime channel, which has
   not joined yet.
2. The effect runs again and calls `listAiJobs(statuses: active)`. The job is already
   `completed`, so the query returns nothing and nothing re-tracks the job.
3. The poll effect finds no tracked job and arms no timer.

The rail keeps showing 18% until the page is reloaded.

**Why**: every job update the editor handles calls `recorder.setProcessingState(...)`.
That gives `recorder` a new identity, and it is a dependency of
`handleEnhancementJobUpdate`. That handler is a dependency of `processTrackedEnhancementJob`,
which is a dependency of `trackEnhancementJob`. All three get new identities, so the
restore effect re-runs. During an enhancement the editor therefore runs this loop once per
round trip: tear down tracking, list active jobs, track again.

Inside that loop, the Realtime channel is removed before its join completes, and the 3 s
poll is cleared before it fires. The client only learns the job state from the loop's own
list and get reads. A `getAiJob` response that arrives while the ref is null is dropped by
the guard in `processTrackedEnhancementJob` (735-741). Whether the completion is noticed
depends on which read sees it first, which fits the observed "about 1 run in 3".

**Fix**:

- Stop the restore effect from depending on handler identity. Either keep the latest
  handler in a ref (`handleUpdateRef.current = handleEnhancementJobUpdate`) and give the
  restore effect deps `[noteId]` only, or make the `recorder` methods stable and depend on
  `recorder.setProcessingState` instead of `recorder`.
- When `listAiJobs(active)` returns nothing while `activeEnhancementJob` is still set,
  fetch that job by id instead of leaving it on screen.

The checker also runs a what-if variant in which the restore effect does not re-run when
`recorder` changes. That variant removes U1 and U3 (`whatIf.violations:
["U4-no-stale-snapshot"]` in the summary above).

### 4. Late subscription checkout overwrites lifetime (confirmed)

**Where**: `_shared/stripeWebhookCore.mjs:139-145`. `updateUserFromCheckout` is a blind
update for any paid checkout. The lifetime guard exists only in the
`customer.subscription.deleted` branch (213-217). Persistence is in
`stripe-webhook/index.ts:74-96`.

```text
 1. -- Stripe delivers evt_lifetime (checkout.session.completed)
 2. evt_lifetime#1: claim (INSERT ... ON CONFLICT DO NOTHING)
 3. evt_lifetime#1: UPDATE users SET tier=lifetime
 4. responses: 200
 5. -- Stripe delivers evt_monthly (checkout.session.completed)
 6. evt_monthly#1: claim (INSERT ... ON CONFLICT DO NOTHING)
 7. evt_monthly#1: UPDATE users SET tier=supporter
 8. responses: 200
 9. -- Stripe delivers evt_deleted_A (customer.subscription.deleted)
10. evt_deleted_A#1: claim (INSERT ... ON CONFLICT DO NOTHING)
11. evt_deleted_A#1: SELECT user by customer
12. evt_deleted_A#1: UPDATE users SET tier=free (by customer)
13. evt_deleted_A#1: INSERT notification
14. responses: 200
15. -- daily reconcile: skipped (not supporter)
```

**Why**: Stripe does not guarantee delivery order, and it retries a failed delivery for up
to 3 days. Suppose the first delivery of the monthly checkout failed and its retry lands
after the lifetime purchase:

1. The late monthly checkout sets the user to `supporter`, on a subscription that has
   already been cancelled.
2. The `subscription.deleted` event for that subscription sees `supporter`, not
   `lifetime`, and downgrades the user to `free`.
3. Reconcile skips `free` rows, so nothing repairs the account.

**Fix**: in `checkout.session.completed`, never downgrade `lifetime` to `supporter`. Read
the current tier first, or use `UPDATE ... WHERE subscription_tier <> 'lifetime'` for
supporter checkouts. This is the same kind of bug as the existing `verify-entitlements` P3
finding for RevenueCat.

**Status: fixed (2026-11-29)**: supporter checkouts pass `preserveLifetime`, and
`updateUserFromCheckout` adds `subscription_tier <> 'lifetime'` to the UPDATE (no
read-then-write), returning `checkout-kept-lifetime`. The RevenueCat P3 variant is open.

### 5. Jobs orphaned forever (model)

**Where**:

- `create-ai-job/index.ts:245-265` inserts the job and calls `triggerRunAiJob` (20-44),
  which starts `run-ai-job` without awaiting it. **Correction (2026-11-30):** `retry_until`
  is NOT NULL with default `now() + 24h` (migration 20260903000000, same in production),
  so the "NULL never matches" part below was wrong. The orphan was real for every
  non-lecture kind, which the cron never looked at.
- `retry-ai-jobs/index.ts:264-273` only dispatches rows that match
  `.gt('retry_until', now)`, and a NULL `retry_until` never matches. It only expires rows
  that match `.lte('retry_until', now)`, which NULL does not match either.
- The stale reclaim only selects `kind = 'note_enhancement'` (209-216).
- When the user retries, an existing queued job is returned without being triggered
  (`create-ai-job/index.ts:104-145`).

The worker is killed before its claim. A lost first dispatch ends the same way.

```text
 1. dispatch from create-ai-job starts run-ai-job worker 1
 2. worker 1: SELECT ai_jobs row
 3. worker 1 killed (edge function wall-clock limit) before CLAIM
 4. time passes: +21 min (now +21m)
 5. time passes: +21 min (now +42m)
```

Deck generation is killed mid-run. The same happens in `streaming` and `saving`.

```text
 1. dispatch from create-ai-job starts run-ai-job worker 1
 2. worker 1: SELECT ai_jobs row
 3. worker 1: claim: UPDATE status=running WHERE status=queued -> won
 4. worker 1 killed (edge function wall-clock limit) before DRAFT
 5. time passes: +21 min (now +21m)
 6. time passes: +21 min (now +42m)
```

**Fix**:

- Set `retry_until = created_at + 24h` on insert, or treat NULL as `created_at + 24h` in
  both cron filters.
- Extend the stale reclaim to every job kind, or add a simpler rule: a `running` job with
  no heartbeat for 10 minutes becomes `failed`.

**Status: fixed (2026-11-30)** with the simpler rule plus lost-dispatch re-sends for every
kind (`_shared/aiJobMaintenanceCore.mjs`, migration 20261130110000).

### 6. Early Deepgram callback is overwritten (model)

**Where**:

- `_shared/aiJobProcessors.ts:361-384` writes `awaiting_callback` only after
  `submitDeepgramRecordingForCallback` returns.
- The reporter's `persist` (`_shared/aiJobs.ts:390-407`) is a blind `UPDATE ... WHERE id`.
  It writes the status and the worker's local copy of `result_payload`.
- The callback's compare-and-set is at `deepgram-transcription-callback/index.ts:163-181`.

```text
 1. dispatch from create-ai-job starts run-ai-job worker 1
 2. worker 1: SELECT ai_jobs row
 3. worker 1: claim: UPDATE status=running WHERE status=queued -> won
 4. worker 1: markRunning("accepted", 5%)
 5. worker 1: update(18% "Preparing timestamped class transcript")
 6. worker 1: markRunning(12%, recovery.stage=submitting_transcript, new token, deadline +20m)
 7. worker 1: Deepgram accepted audio (callback will arrive later)
 8. Deepgram callback (token 1): SELECT ai_jobs row (75-80)
 9. Deepgram callback (token 1): segments saved; UPDATE status=queued, stage=transcript_ready WHERE status=<read>; triggerRunJob
10. worker 1: markRunning(32%, recovery.stage=awaiting_callback) and return deferred
```

What follows:

1. The job is back in `running / awaiting_callback`, although the transcript is already
   stored.
2. The worker started by the callback sees `running` and skips the job (`already_claimed`).
3. The job waits for the 20-minute deadline, is reclaimed to `verifying`, and the audio is
   sent to Deepgram a second time.

If the second pass finishes first, the late write turns a `completed` job back into
`running` (invariant `J2`; the trace is in the JSON).

**Why**: two writers update `result_payload.recovery` without a version check, and the
worker's write is unconditional. The race is realistic for short recordings: Deepgram can
call back within about a second, and the window is one DB round trip.

**Fix**: write `awaiting_callback` before submitting, since the token and deadline are
already known at that point. Alternatively, make reporter writes conditional (on the
expected status, plus a `recovery.version` or `updated_at` check) and stop the worker when
the row has moved on.

**Status: fixed (2026-11-30)** with the second option: claims stamp
`result_payload.claim_id` (CAS on `updated_at`), and every reporter write requires that
claim and a live status, else the worker stops (`AI_JOB_OWNERSHIP_LOST`).

### 7. Double XP, lost XP, crash between mark and credit (model)

**Where**: `exam-complete/index.ts:87-107` does not check how many rows its conditional
UPDATE changed. It reads xp_total at 60-65 and writes back the value it read plus the new
XP. `study-session-complete/index.ts:357-381` does the same read-modify-write.

A duplicate request credits the exam twice:

```text
 1. E1: SELECT exam_attempts (score, total, xp_awarded) [49-54]  => xp_total=100, xp_awarded=null, study_state=fresh
 2. E1: SELECT study_user_stats.xp_total [60-65]  => xp_total=100, xp_awarded=null, study_state=fresh
 3. E2: SELECT exam_attempts (score, total, xp_awarded) [49-54]  => xp_total=100, xp_awarded=null, study_state=fresh
 4. E1: UPDATE exam_attempts SET xp_awarded WHERE xp_awarded IS NULL [71-93]  => xp_total=100, xp_awarded=100, study_state=fresh
 5. E1: UPSERT study_user_stats xp_total = (read xp_total) + exam xp [98-107]  => xp_total=200, xp_awarded=100, study_state=fresh
 6. E2: SELECT study_user_stats.xp_total [60-65]  => xp_total=200, xp_awarded=100, study_state=fresh
 7. E2: UPDATE exam_attempts SET xp_awarded WHERE xp_awarded IS NULL [71-93]  => xp_total=200, xp_awarded=100, study_state=fresh
 8. E2: UPSERT study_user_stats xp_total = (read xp_total) + exam xp [98-107]  => xp_total=300, xp_awarded=100, study_state=fresh
```

An exam award and a tutor award finish at the same time, and one of them is lost:

```text
 1. E1: SELECT exam_attempts (score, total, xp_awarded) [49-54]  => xp_total=100, xp_awarded=null, study_state=fresh
 2. E1: SELECT study_user_stats.xp_total [60-65]  => xp_total=100, xp_awarded=null, study_state=fresh
 3. E1: UPDATE exam_attempts SET xp_awarded WHERE xp_awarded IS NULL [71-93]  => xp_total=100, xp_awarded=100, study_state=fresh
 4. S1: SELECT study_guides.study_state (authoritative "before") [199-204]  => xp_total=100, xp_awarded=100, study_state=fresh
 5. S1: compute xp from before/after; UPDATE study_guides SET study_state = after [221-255]  => xp_total=100, xp_awarded=100, study_state=mastered
 6. S1: SELECT study_user_stats.xp_total [357-361]  => xp_total=100, xp_awarded=100, study_state=mastered
 7. E1: UPSERT study_user_stats xp_total = (read xp_total) + exam xp [98-107]  => xp_total=200, xp_awarded=100, study_state=mastered
 8. S1: UPSERT study_user_stats xp_total = (read xp_total) + session xp [372-381]  => xp_total=150, xp_awarded=100, study_state=mastered
```

The request is killed between the mark and the credit. Every replay now returns
`alreadyAwarded`:

```text
 1. E1: SELECT exam_attempts (score, total, xp_awarded) [49-54]  => xp_total=100, xp_awarded=null, study_state=fresh
 2. E1: SELECT study_user_stats.xp_total [60-65]  => xp_total=100, xp_awarded=null, study_state=fresh
 3. E1: UPDATE exam_attempts SET xp_awarded WHERE xp_awarded IS NULL [71-93]  => xp_total=100, xp_awarded=100, study_state=fresh
 4. E1: request killed before "UPSERT study_user_stats xp_total = (read xp_total) + exam xp"
 5. S1: SELECT study_guides.study_state (authoritative "before") [199-204]  => xp_total=100, xp_awarded=100, study_state=fresh
 6. S1: compute xp from before/after; UPDATE study_guides SET study_state = after [221-255]  => xp_total=100, xp_awarded=100, study_state=mastered
 7. S1: SELECT study_user_stats.xp_total [357-361]  => xp_total=100, xp_awarded=100, study_state=mastered
 8. S1: UPSERT study_user_stats xp_total = (read xp_total) + session xp [372-381]  => xp_total=150, xp_awarded=100, study_state=mastered
```

**Fix**:

- Add one SQL function, `award_xp(user, source, source_id, amount)`. It inserts into a
  ledger with a unique key and runs `UPDATE study_user_stats SET xp_total = xp_total +
  amount` in the same transaction.
- In `exam-complete`, use `.update(...).is('xp_awarded', null).select('id')` and stop if no
  row comes back.

### 8. `recording_sessions.state` regressions (R1 confirmed against the spec, R2 model)

**Where**:

- `RecordingSessionContext.jsx` sends fire-and-forget state updates at 300-302, 883-887,
  938-940 and 961-963. `finalizeRemoteSession` (378-416) does not wait for them.
- The RPC `apply_audio_note_enhancement_v2`
  (`migrations/20260903000000_audio_notes_v2.sql:370-376`) sets `complete`.
- No writer uses the declared transition table in
  `client/src/utils/recordingSessionV2.js:18-29`.

A late `paused` write lands after the enhancement completed:

```text
 1. client: start -> fire-and-forget updateRecordingSession({ state: 'recording' })
 2. client: pause -> fire-and-forget updateRecordingSession({ state: 'paused' })
 3. client: stop -> finalizeRemoteSession -> finalizeRecordingSession({ state: 'stopped' }) (awaited)
 4. db: earlier client request lands: state=recording
 5. db: finalize lands: state=stopped (UI shows "stopped", student taps Enhance)
 6. server: enhancement saved (RPC) sets state=complete
 7. db: earlier client request lands: state=paused
```

Even when every write arrives in order, the app's own table rejects the RPC's transition.
`stopped -> complete` is not allowed, and `transcript_ready -> complete` skips `enhancing`,
which nothing ever writes:

```text
 1. client: start -> fire-and-forget updateRecordingSession({ state: 'recording' })
 2. client: pause -> fire-and-forget updateRecordingSession({ state: 'paused' })
 3. client: stop -> finalizeRemoteSession -> finalizeRecordingSession({ state: 'stopped' }) (awaited)
 4. db: earlier client request lands: state=recording
 5. db: finalize lands: state=stopped (UI shows "stopped", student taps Enhance)
 6. server: enhancement saved (RPC) sets state=complete
```

**Impact**: on relaunch, recovery code that trusts a `paused` or `recording` server row
can treat a finished lecture as still active. Analytics and `audio-retention-cleanup` also
see the wrong state.

**Fix**:

- Chain the state updates on a single promise and wait for it in `finalizeRemoteSession`.
  Alternatively, send a monotonic `client_revision` and use `UPDATE ... WHERE
  client_revision < $n`.
- Guard the server writers with a `WHERE state IN (...)` clause derived from
  `applyRecordingEvent`'s table.
- If `stopped -> complete` is the intended design, add it to the table instead.

### 9. Groups without an admin; a sole admin can never leave (confirmed)

**Where**: `_shared/groupActionsCore.mjs:203-257`. `leaveGroupAction` counts admins and
then deletes the membership. `removeGroupMemberAction` never looks at the target's role.
Persistence is in `group-actions/index.ts:280-327`. No action in `group-actions/index.ts`
changes a member's role.

```text
 1. admin 1 leaves: SELECT membership(1)
 2. admin 2 leaves: SELECT membership(2)
 3. admin 1 leaves: COUNT admins
 4. admin 2 leaves: COUNT admins
 5. admin 1 leaves: DELETE membership(1)
 6. admin 2 leaves: DELETE membership(2)
 7. => admin 1 leaves: Left group successfully
 8. => admin 2 leaves: Left group successfully
```

**Fix**:

- Do leave and remove in one SQL function that locks the group's member rows
  (`SELECT ... FOR UPDATE`) and refuses to remove the last admin.
- Add a promote or transfer endpoint. The leave error message already tells users to use
  one.

### 10. Reclaim renews the retry window (confirmed)

**Where**: `retry-ai-jobs/index.ts:229-246` and `create-ai-job/index.ts:115-127` set
`attempt_count: 0` and `retry_until: now + 24h` on every reclaim. The decision to reclaim
comes from the real `shouldReclaimAudioJob`.

```text
 1. dispatch from create-ai-job starts run-ai-job worker 1
 2. worker 1: SELECT ai_jobs row
 3. worker 1: claim: UPDATE status=running WHERE status=queued -> won
 4. worker 1 killed (edge function wall-clock limit) before ACCEPT
 5. time passes: +21 min (now +21m)
 6. cron retry-ai-jobs at +21m: reclaimed (worker_heartbeat_stale): queued, attempt_count=0, retry_until=now+24h
```

A worker that dies every time (bad audio, out of memory) is reclaimed every 5 to 20 minutes
forever, so the 24 h expiry never applies.

**Fix**: keep `retry_until` from the first attempt, count reclaims in
`recovery.reclaim_count`, and fail the job after a fixed number of them.

### 11. "Notes enhanced" toast shown twice (model)

This comes from the same loop as finding 3. `trackEnhancementJob` clears
`locallyResolvedEnhancementJobsRef` (`NoteEditor.jsx:747`). When the next re-list still
sees `saving(note_persisted)`, the editor resolves the job a second time.

```text
 1. client: handleEnhance -> trackEnhancementJob(jobId, fallback "queued")
 2. server: ai_jobs -> running 18% "Preparing timestamped class transcript"  (Realtime channel joining: no event delivered)
 3. server: ai_jobs -> streaming 40% (preview)  (Realtime channel joining: no event delivered)
 4. server: ai_jobs -> saving 90% (final_doc, note not persisted)  (Realtime channel joining: no event delivered)
 5. server: ai_jobs -> saving 90% (final_doc, note_persisted)  (Realtime channel joining: no event delivered)
 6. net: get request reads DB -> SV2
 7. resolveEnhancementLocally: rail cleared, toast "Notes enhanced"
 8. net: get response (SV2) handled
 9. restore effect cleanup: stopEnhancementTracking() (unsubscribe, poll cleared); re-list active jobs
10. react: commit with new `recorder` identity
11. net: list request reads DB -> SV2
12. resolveEnhancementLocally: rail cleared, toast "Notes enhanced"
13. net: list response (SV2) handled
```

The fix for finding 3 also fixes this one.

### 12. Join races (confirmed)

```text
 1. admin 1 leaves: SELECT membership(1)
 2. user 4 joins: SELECT ban state
 3. admin 1 leaves: COUNT admins
 4. user 4 joins: SELECT group by join code
 5. admin 1 leaves: COUNT members
 6. user 4 joins: SELECT membership(4)
 7. user 4 joins: INSERT membership(4)
 8. admin 1 leaves: DELETE study_groups (cascade members)
 9. => user 4 joins: Successfully joined group
10. => admin 1 leaves: Group deleted as the last member left
```

A double-tapped join also returns a raw 500 from the primary key.

**Fix**:

- Use `INSERT ... ON CONFLICT DO NOTHING RETURNING`.
- Map foreign-key violations to 404 and primary-key violations to 400.
- Do the delete-on-last-leave inside the same locked transaction.

### 13. Card response recorded after the cram session ended (confirmed)

**Where**: `_shared/groupSessionsCore.mjs:102-110`.

```text
 1. member 3 responds: SELECT group_sessions
 2. starter 1 ends session: SELECT group_sessions
 3. member 3 responds: SELECT membership(3)
 4. starter 1 ends session: UPDATE group_sessions SET status='ended'
 5. member 3 responds: UPSERT group_session_responses
 6. => starter 1 ends session: Session ended
 7. => member 3 responds: ok
```

**Fix**: insert through a statement that joins `group_sessions` on `status = 'active'`, or
enforce the rule with a trigger, instead of checking first and upserting afterwards.

### 14. Stale snapshot shown (model)

`handleEnhancementJobUpdate` applies whichever snapshot arrives last. A `getAiJob` result
read before a Realtime event can therefore be applied after it.

```text
 1. client: handleEnhance -> trackEnhancementJob(jobId, fallback "queued")
 2. realtime: channel join acknowledged
 3. net: get request reads DB -> Q
 4. server: ai_jobs -> running 18% "Preparing timestamped class transcript"
 5. realtime: deliver R18
 6. net: get response (Q) handled
```

The effect is cosmetic and corrects itself on the next update.

**Fix**: ignore any snapshot whose `updated_at` is older than the one on screen.

---

## Suspicious transitions found while reading the code (not checked, need confirmation)

1. **Stall detection reads the wrong field.**
   - `NoteEditor.jsx:66` reads `recovery.callback_deadline`, but the checkpoint field is
     named `callback_deadline_at` (`_shared/audioJobRecoveryCore.mjs:43`).
     `shouldReclaimAudioJob` and the callback both use that name.
   - Effect: while a long lecture waits for Deepgram, the editor shows the "stalled" state
     and a Retry button after 5 minutes. Retry returns the same job
     (`create-ai-job/index.ts:139-145`).
   - **Confirmed and fixed (2026-11-30):** NoteEditor reads `callback_deadline_at`.
2. **Await race in the saving branch.**
   - In `handleEnhancementJobUpdate`, the `saving` branch awaits
     `maybeResolveSavingEnhancementJob` (591-596). Only after that does it call
     `setEnhancing(true)` and `recorder.setProcessingState('processing')` (600-609).
   - Effect: if a `completed` event is handled during that await, these calls run after
     it and leave `enhancing = true` with no active job.
   - **Confirmed and fixed (2026-11-30):** each handled update is numbered; the saving branch's continuation stops if a newer update was handled during its await.
3. **Double rating in StudyMode.**
   - `handleRate` (`StudyMode.jsx:272-320`) guards on `isTransitioning`. That flag is only
     set in `queueCardTransition`, after the awaits on `decrementHeart` and `reviewCard`.
   - Effect: a key repeat, or a swipe plus a tap, reviews the same card twice. The FSRS
     state advances twice and `cardsStudied` goes up by 2.
   - **Confirmed and fixed (2026-11-30):** an in-flight ref guards `handleRate` across its awaits.
4. **Study session saved only on unmount.**
   - `StudyMode.jsx:220-235` saves the session in an effect cleanup whose deps are
     `[id, incrementStreak]`.
   - Effect: closing the tab or killing the app loses the session. If `incrementStreak`
     gets a new identity (`useStreak.js:157-192`; it changes with `isLoggedIn`), a partial
     session is saved, and later the cumulative session is saved again.
   - Related: streaks are computed on the client and saved as plain values
     (`useStreak.js:104-108`).
   - **Confirmed and fixed (2026-11-30):** the session is also saved on `pagehide`/hidden, sending only unsaved cards (no double count), and the effect depends on `id` only. Streak computation is unchanged (separate concern).
5. **Exam attempt duplicated on retry.**
   - `ExamView.jsx:59-87` resets `attemptSaveStartedRef` whenever `createExamAttempt`
     throws, including when the insert committed but the response was lost.
   - Effect: the retry inserts a second attempt, which earns XP a second time.
   - **Confirmed and fixed (2026-11-30):** the client picks the attempt id once per finished exam; a retried insert that hits the primary key returns the existing row (`authApi.exam-attempt.test.ts`).
6. **XP silently skipped.**
   - If `exam-complete` fails, `ExamView.jsx:77-81` swallows the error and marks the
     attempt as saved.
   - Effect: nothing ever retries the XP award.
   - **Confirmed and fixed (2026-11-30):** ExamView retries `exam-complete` (0 s, 1.5 s, 5 s) on network/5xx errors; the XP ledger makes repeats free.
7. **Checkout fallback ignores the payment status.**
   - When `checkout.sessions.retrieve` fails, `stripeWebhookCore.mjs:124-127` grants
     `metadata.tier || 'supporter'` without checking `payment_status`.
   - Effect: a checkout paid with a delayed payment method can still be unpaid at that
     point.
   - **Confirmed and fixed (2026-11-30, approved):** an unverifiable session now throws, so the claim is released and Stripe retries; nothing is granted without `payment_status = 'paid'`.
8. **`subscription-delete-list-error` is acknowledged.**
   - When listing subscriptions fails, `stripeWebhookCore.mjs:225-228` returns normally
     instead of throwing.
   - Effect: the claim is kept, so Stripe does not retry. The user keeps `supporter` until
     reconcile notices the past expiry.
   - **Confirmed and fixed (2026-11-30, approved):** a failed list now throws, so Stripe retries the deletion.
9. **An auth restore timeout looks like a logout.**
   - `AuthContext.jsx:47-79` races `restoreSessionUser` against a 10 s timer. On a timeout
     (as opposed to a 401), `user` stays `null` and `loading` becomes false.
   - Effect: on a slow network the app shows the signed-out UI even though the session is
     valid, and the late result is thrown away.
   - **Confirmed and fixed (2026-11-30, approved):** the timer only stops the spinner; the late result is applied unless the session changed meanwhile (`AuthContext.restore.test.tsx`).
10. **Lost update on tutor `study_state`.**
    - Two tabs on the same guide each write the whole blob (`GuideView.jsx:483`).
    - Effect: the later write erases the other tab's progress.
    - **Open, low impact:** since 2026-11-29 XP never reads `study_state`, so only UI
      progress can be lost, and only with two tabs open on one guide.
11. **The callback writes `transcript_ready` unconditionally.**
    - `deepgram-transcription-callback/index.ts:156-160` updates
      `recording_sessions.state` before the job's compare-and-set.
    - Effect: the write happens whatever state the session is in.
    - **Fixed (2026-11-30)** by the `guard_recording_session_state` trigger: a callback
      landing on a completed session keeps `complete`.
