# Design: server-authoritative XP for tutor sessions

Status: **implemented 2026-11-29** (approved as proposed; answers to the open questions at
the end). Migration `20261129160000_xp_ledger_and_tutor_outcomes.sql`, `_shared/tutorXpCore.mjs`,
`grade-tutor-answer`, `study-session-complete`, `exam-complete`, client
`utils/tutorGradeQueue.ts`; journeys `tutor-xp-integrity` and `ai-tutor`; checker
`verify-xp-awards`. Context: health audit #1 and docs/state-machines/findings.md #2 (tutor variant).

## Problem

Exam XP is now computed from server-scored answers and guarded against client writes. Tutor
(study-guide) XP is not. Today:

1. **The answer key comes from the client.** `grade-tutor-answer` grades against
   `prompt`, `targetAnswer`, `requiredIdeas`, `optionalIdeas` and `misconceptions` sent in
   the request body (`supabase/functions/grade-tutor-answer/index.ts:56-64`,
   `client/src/utils/studyGuides.js:1201`). It receives no guide or card id and stores
   nothing.
2. **The grading result lives in the client.** The outcome is folded into
   `study_guides.study_state` in the browser. When the AI grader is unavailable, a local
   deterministic grader produces the outcome (`gradedOffline`).
3. **XP is a diff of two client-writable blobs.** `study-session-complete` uses the stored
   `study_state` as "before" and the request's `studyStateAfter` as "after"
   (`study-session-complete/index.ts:217-243`). The client can write both `study_state` and
   `guide_data` directly through PostgREST (`api.updateStudyGuide`,
   `client/src/api/authApi.js:1926`).

So a student can reset `study_state` and resubmit (found by `verify-xp-awards`, scenario
`tutor-replay-after-reset`), fabricate a mastered "after" state, or rewrite cards to trivial
ones. A single submission is capped at 600 XP, but submissions are unlimited.

## Goals

- XP for tutor work is derived only from facts the server recorded itself.
- Each unit of learning earns XP at most once, even under replays and concurrent calls.
- The tutor UI keeps working offline and keeps its current feel; only XP becomes
  server-owned.
- Old iOS builds keep working (they may earn less XP until they update, never more).

Non-goals: changing the XP amounts or the mastery model; redesigning the tutor UI.

## Proposal

### 1. Grade against the stored card

`grade-tutor-answer` takes `{ guideId, cardId, studentAnswer }`, loads the card from the
caller's own `study_guides.guide_data`, and grades against that. Fields in the body other
than these are ignored (accepted for old clients, never trusted).

### 2. Record every graded outcome (append-only)

```sql
create table public.tutor_card_outcomes (
  id bigint generated always as identity primary key,
  user_id integer not null references public.users(id) on delete cascade,
  guide_id uuid not null references public.study_guides(id) on delete cascade,
  card_id text not null,
  outcome text not null check (outcome in ('correct','partial','incorrect','misconception','empty')),
  score numeric not null check (score between 0 and 1),
  graded_at timestamptz not null default now()
);
-- RLS: select own rows; no insert/update/delete for authenticated (service role only).
```

`grade-tutor-answer` inserts one row per graded answer, then returns the grade as today.

### 3. Award XP from a ledger, once per unit

```sql
create table public.xp_ledger (
  id bigint generated always as identity primary key,
  user_id integer not null references public.users(id) on delete cascade,
  source_type text not null,          -- 'tutor_card_mastered' | 'tutor_session_bonus' | 'exam_attempt'
  source_id text not null,            -- e.g. '<guide_id>:<card_id>', '<guide_id>:<yyyy-mm-dd>', '<attempt_id>'
  xp integer not null check (xp >= 0),
  created_at timestamptz not null default now(),
  unique (user_id, source_type, source_id)
);
```

An `award_xp(user_id, source_type, source_id, xp)` SQL function (SECURITY DEFINER,
`SET search_path`, service role only) inserts with `ON CONFLICT DO NOTHING` and, only when a
row was inserted, adds to `study_user_stats.xp_total` in the same transaction
(`xp_total = xp_total + xp`, not read-modify-write). That removes the lost-update and
double-grant races the checker found (X1/X2/X3), for exams too.

`study-session-complete` stops diffing blobs. It awards:

- `tutor_card_mastered` per card whose **recorded** outcomes reach the mastery rule for the
  first time (same rule as today's mastery band, evaluated over `tutor_card_outcomes`);
- `tutor_session_bonus` at most once per guide per day when at least one outcome was
  recorded in the session.

It still writes the client's `study_state` (it drives the UI), but XP never reads it.

### 4. Stop clients rewriting the answer key

Revoke client UPDATE of `study_guides.guide_data` (trigger like the exam guard, or a
column-level REVOKE). The app writes `guide_data` only when a guide is generated or
repaired, which already happens in edge functions; any client editing path moves behind an
edge function. `study_state`, `title`, `class_id` stay client-writable.

### 5. Offline grading

Offline (locally graded) answers keep updating the UI but earn no XP when graded. On
reconnect the client resubmits pending answers to `grade-tutor-answer`, which grades and
records them server-side, so XP arrives late instead of never.

## Compatibility and rollout

1. Migration: the two tables, `award_xp`, the `guide_data` guard. Backfill nothing; existing
   `study_user_stats.xp_total` stays as the opening balance.
2. Deploy `grade-tutor-answer` accepting both request shapes (records outcomes only when
   `guideId`/`cardId` are present) and the new `study-session-complete`.
3. Ship the client sending `guideId`/`cardId` and the offline resubmit queue.
4. Old iOS builds: their grades are not recorded, so their sessions earn only the daily
   bonus until they update. No path gives them more XP than today.
5. Move `exam-complete` onto `award_xp` (source `exam_attempt`), replacing the
   `xp_awarded` guard column (kept for history).

## Verification

- Extend `verify-xp-awards` to model the ledger: X1 (at most once) and X2 (no lost XP)
  must hold for exams and tutor sessions under replays, resets and concurrency; keep the
  current behavior as a what-if.
- New journey `tutor-xp-integrity`: reset `study_state` via PostgREST and resubmit → 0 XP;
  edit `guide_data` → 403; two concurrent completes → one award; honest session → same XP
  as before for the same answers.
- `ai-tutor` journey asserts outcome rows and ledger entries.

## Open questions (owner)

1. **XP amounts:** keep today's formula (20 per reviewed section + mastery gain, capped)
   mapped onto per-card awards, or simplify to a flat amount per mastered card plus a
   daily bonus?
2. **Guide editing:** the client's only `study_guides` write today is `study_state`
   (`GuideView.jsx:483`); nothing edits `guide_data` from the browser. Is any planned
   feature going to need it? If not, the guard in step 4 is free.
3. **Offline XP:** award late on reconnect (proposed), or never for offline answers?
4. **Rollout order:** acceptable that old iOS builds earn only the daily bonus until they
   update?

## Decisions (2026-11-29)

1. **XP amounts:** 20 XP the first time a card has a recorded `correct` outcome
   (`tutor_card_mastered`, source `<guide>:<card>`); 10 XP once per guide per UTC day when an
   outcome was recorded that day (`tutor_session_bonus`, source `<guide>:<yyyy-mm-dd>`),
   +12 in cram mode.
2. **Guide editing:** guarded for both UPDATE and INSERT: a client may not change
   `guide_data`, nor insert a guide that carries one (a forged guide with trivial cards
   would otherwise earn per-card XP). Edge functions (service role) are unaffected.
3. **Offline XP:** awarded late. Offline-graded answers are queued on the device and
   resubmitted on reconnect, on opening a guide, and before completing a session.
4. **Rollout:** accepted; old builds earn only the daily bonus (their grades are not recorded).

Also in this change (approved): `study_user_stats` is server-written only. Production let a
signed-in student UPDATE/INSERT their own row and set `xp_total`/`level` directly. And
`exam-complete` credits through `award_xp` (source `exam_attempt`); attempts credited before
the ledger are backfilled into it without crediting again.

Closed 2026-11-30: clients could insert or rewrite their own `mock_exams` rows and earn exam
XP on an exam whose answers they chose. Mock exams are now server-written only (migration
`20261130130000_mock_exams_server_written.sql`; clients keep SELECT and DELETE), checked by
the `exam-xp-integrity` journey.
