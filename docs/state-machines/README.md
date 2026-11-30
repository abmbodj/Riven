# Implicit state machines in Riven

Riven has no single place that defines legal transitions for most of its long-lived
flows. State is spread across DB status columns, JSON blobs, React state and refs,
timers, fire-and-forget requests, webhooks and a cron. This folder inventories those
machines, draws the important ones as statecharts, and lists what the exhaustive checkers
in `.claude/skills/verify-*/` found.

- Inventory: this file
- Statecharts: [record-lecture.md](record-lecture.md), [flashcards.md](flashcards.md),
  [tutor-session.md](tutor-session.md), [mock-exam.md](mock-exam.md),
  [subscription.md](subscription.md), [groups.md](groups.md)
- Bugs and counterexamples: [findings.md](findings.md)

## Checkers

| Skill | Subsystem | Drives real code | Runtime |
|---|---|---|---|
| `verify-note-enhancement` | NoteEditor enhancement progress UI | model (cites NoteEditor.jsx lines) | ~15 s |
| `verify-ai-jobs` | ai_jobs lifecycle, Deepgram callback, retry cron | `shouldReclaimAudioJob`, `buildAiJobRetrySchedule`, `isRetryableAiJobError` | <1 s |
| `verify-stripe-webhook` | Stripe webhook + claim/release + reconcile | `processStripeWebhookEvent`, `isPremiumActive` | <1 s |
| `verify-entitlements` (existing) | RevenueCat webhook + reconcile | `processRevenueCatWebhookEvent`, `isPremiumActive` | <1 s |
| `verify-xp-awards` | exam-complete / study-session-complete XP | model + `levelFromXp` | <1 s |
| `verify-recording-session` | `recording_sessions.state` writers | `applyRecordingEvent` (oracle) | <1 s |
| `verify-groups` | group membership + cram sessions | `joinGroupAction`, `leaveGroupAction`, `removeGroupMemberAction`, `respondToGroupSessionCardAction`, `endGroupSessionAction` | <1 s |

Run all of them from the repo root:

```bash
for s in note-enhancement ai-jobs stripe-webhook entitlements xp-awards recording-session groups; do
  node .claude/skills/verify-$s/check.mjs > /dev/null; echo "verify-$s exit=$?"; done
```

## Inventory

Risk: **H** = can lose money, data, paid access or leave the UI stuck; **M** = wrong but
self-healing or needs an unusual timing; **L** = cosmetic.

| # | Subsystem | Where state lives | States | Events | Drivers | Risk | Checked |
|---|---|---|---|---|---|---|---|
| 1 | Audio recording session | `recording_sessions.state` (CHECK in `migrations/20260903000000_audio_notes_v2.sql:13-16`); client `session.state` / `transcriptState` in `client/src/context/RecordingSessionContext.jsx` (`sessionRef`, `serverSessionPromiseRef`, `liveTranscriptHealthRef`, `durationTimerRef`); IndexedDB `recordingChunkStore.js` (`RECOVERABLE_STATES`); localStorage active-session snapshot; declared table `client/src/utils/recordingSessionV2.js:18-29` (unused by writers) | DB: preflight, recording, paused, reconnecting, stopped, transcript_ready, enhancing, complete, failed. Client: idle, requesting_permission, connecting, recording, paused, reconnecting, uploading, stopped, processing, complete, error | start, pause, resume, 4 h gate, stop, MediaRecorder onstop/onerror, native interruption, app relaunch recovery, Deepgram live reconnect/finalize, callback, enhancement RPC | client (fire-and-forget updates), edge callback, SQL RPC `apply_audio_note_enhancement_v2` | **H** | `verify-recording-session` |
| 2 | Deepgram live client | `client/src/services/deepgramLive.js` socket state, retry counters; `liveTranscriptHealthRef` (`everFailed`, `disconnectedRanges`, `finalSegmentCount`) | connecting, open, reconnecting, failed, closed | socket open/close/error, retry, `finalizeAndClose` | browser | M | inventory only (feeds `completed_healthily`, which decides replay) |
| 3 | AI jobs | `ai_jobs.status`, `phase`, `progress_percent`, `attempt_count`, `next_attempt_at`, `retry_until`, `result_payload.recovery.{stage, heartbeat_at, callback_token_hash, callback_deadline_at, provider_request_id, submission_attempt}` | status: queued, running, streaming, saving, completed, failed, cancelled; recovery.stage: verifying, submitting_transcript, awaiting_callback, transcript_ready, drafting | create, dispatch, claim, progress writes, provider error, crash, callback, reclaim, expiry | `create-ai-job`, `run-ai-job`, `deepgram-transcription-callback`, `retry-ai-jobs` cron, `_shared/aiJobs.ts` reporter (blind writes) | **H** | `verify-ai-jobs` |
| 4 | Note enhancement UI | `NoteEditor.jsx`: `activeEnhancementJob`, `enhancing`, `enhancementCompletionRail`, refs `trackedEnhancementJobIdRef`, `enhancementUnsubscribeRef`, `enhancementPollTimerRef`, `locallyResolvedEnhancementJobsRef`, `savingGraceStateRef`, `handledJobStatesRef`, `completionRefreshAttemptedRef`; recorder `processingState` | idle, pending, tracking(queued/running/streaming/saving), resolved-locally, completed, failed | click Enhance, Realtime event, poll tick, get/list responses, React commits (effect re-runs), unmount | browser | **H** | `verify-note-enhancement` |
| 5 | Stripe subscriptions | `users.subscription_tier`, `subscription_expires_at`, `stripe_customer_id`, `stripe_subscription_id`; `stripe_processed_events` claim rows; Stripe's own subscription state | free, supporter(active/expired), lifetime | checkout.session.completed, invoice.paid, customer.subscription.deleted/updated, invoice.payment_failed, Stripe retries, reconcile | `stripe-webhook` edge fn, `reconcile-subscriptions` cron, Stripe | **H** | `verify-stripe-webhook` |
| 6 | RevenueCat entitlements | same `users` columns; `_shared/revenuecatWebhookCore.mjs`, `premiumAccess.mjs`, `sync-revenuecat` | free, supporter, lifetime | RC webhook events, client restore sync, reconcile | `revenuecat-webhook`, `sync-revenuecat`, cron | **H** | `verify-entitlements` (existing; 8 known findings) |
| 7 | Tutor sessions | `study_guides.study_state` JSON (`current_card_id`, `session_phase`, `card_states[*].{status, attempts, hints_used, last_outcome, completed, revealed_answer, skipped}`, `concept_mastery`); normalized by `_shared/studyGuideCore.mjs:1087` `normalizeStudyGuideState`; `client/src/pages/GuideView.jsx` | per card: not_started/in_progress/completed/skipped; per concept: score bands | answer, grade (`grade-tutor-answer`), hint, reveal, skip, session complete | client writes the whole blob via PostgREST (`GuideView.jsx:483`), `study-session-complete` writes it again | **H** (XP), M (lost update across tabs) | `verify-xp-awards` (XP part) |
| 8 | Flashcard scheduling + study session | `cards.card_state`, `next_review`, FSRS fields (`client/src/utils/fsrs.js` over `ts-fsrs`); `StudyMode.jsx` `cardsStudied`, `sessionDataRef`, `navigationTimeoutRef`, `isTransitioning`, localStorage resume blob | FSRS new/learning/review/relearning; session: loading, studying, transitioning, complete, out-of-hearts | flip, rate, requeue, shuffle, unmount (save), hearts decrement | browser; `hearts` Express route | M | inventory only (see findings S-1, S-2) |
| 9 | Mock exams + XP | `exam_attempts` (client-inserted `score`, `total`, `answers`, `xp_awarded`), `study_user_stats.xp_total/level`; `ExamView.jsx` `attemptSaveStartedRef`, `attemptSaved`, `results`; `components/exam/*` runner state | taking, graded, saving, saved, xp-awarded | finish, retake, save, exam-complete | browser, `exam-complete` edge fn | **H** | `verify-xp-awards` |
| 10 | Groups + cram sessions | `group_members(role)`, `study_groups.join_code`, `group_sessions.status`, `group_session_responses` | member/admin/none; session active/ended | create, join, leave, remove, delete, start/respond/end session | `group-actions`, `group-sessions` edge fns | M | `verify-groups` |
| 11 | Group meetups / availability | `migrations/20260413120000_group_scheduling_hub.sql` tables + RPCs; `components/groups/GroupScheduleHub.jsx`, `ProposeSessionSheet.jsx` | proposed, joined, cancelled | propose, join, leave, cancel | SQL RPCs | M | inventory only |
| 12 | Auth bootstrap | `AuthContext.jsx` `user`, `loading`, `pendingTwoFactor`; Supabase session; legacy Express JWT (`authApi.setToken`), `AUTH_SESSION_EXPIRED_EVENT`; `revoked_tokens` | loading, anonymous, pending-2FA, signed-in, expired | restore (10 s timeout race), login, 2FA verify, token refresh, expiry event, logout | browser, Express, Supabase Auth | M | inventory only (finding A-1) |
| 13 | Onboarding | `users.onboarding_completed_at`, `onboarding_step`; `utils/onboardingGate.js` client markers | step 0..n, done | step advance, complete, hydrate-if-missing | browser | L | inventory only |
| 14 | Streaks | `useStreak.js` `streakData` (client-computed `currentStreak`, `lastStudyDate`) saved to server | none, active, broken | incrementStreak on StudyMode unmount, break check | browser | M (client-trusted value) | inventory only |
| 15 | Hearts | Express `hearts` route + `StudyMode` `heartsStatus` | n hearts, 0 (blocked), unlimited | forgot rating, refill | client + Express | L | inventory only |

### Candidates confirmed / rejected

All nine suggested candidates were confirmed as implicit state machines. Two extra ones
were found (streaks, hearts). Rejected as "not a state machine": the Canvas/LMS iCal
import (stateless fetch-and-upsert) and referrals (single insert).
