---
name: verify-xp-awards
description: Exhaustively checks that server-side XP awards (exam-complete and study-session-complete crediting through the xp_ledger / award_xp ledger, tutor XP from recorded tutor_card_outcomes) grant XP at most once, never lose XP to a concurrent award, and survive a killed request, by exploring every interleaving of their SQL statements, duplicate requests and the direct PostgREST writes RLS allows. Use before merging changes to exam-complete, study-session-complete, study_user_stats, exam_attempts / study_guides RLS, or ExamView/GuideView XP calls, or when asked whether XP can be farmed or lost.
---

# verify-xp-awards

## The promise

**Each exam attempt and each tutor mastery gain adds its XP to `study_user_stats.xp_total`
exactly once, whatever the timing of duplicate requests, other XP awards or a crashed
request, and a student cannot mint XP by writing their own rows.**

## Run it

```bash
node .claude/skills/verify-xp-awards/check.mjs          # <0.1 s, JSON vs baseline.json
node .claude/skills/verify-xp-awards/check.mjs --trace
node .claude/skills/verify-xp-awards/check.mjs --legacy   # what-if: the pre-ledger handlers (always exit 0)
```

Exit 0 = matches baseline; 1 = new violation; 2 = a baseline violation is gone.

## How it checks

Both handlers are Deno TypeScript with remote imports, so this is a **faithful model**:
each handler is a list of atomic SQL statements citing its lines; BFS over every
interleaving of 2-3 requests, at most one request killed between two statements.
`computeExamXp` is mirrored verbatim (`exam-complete/index.ts:19-25`); `levelFromXp` is
imported from `_shared/leveling.mjs`.

| Actor | Steps |
|---|---|
| exam-complete | SELECT attempt (`xp_awarded` set -> return 0); `award_xp('exam_attempt', id)`; `UPDATE exam_attempts SET xp_awarded, score, total WHERE xp_awarded IS NULL`; UPDATE level |
| study-session-complete | SELECT `tutor_card_outcomes`; UPDATE `study_state` (UI only); `award_xp` per mastered card + daily bonus; UPSERT stats without `xp_total` |
| `award_xp` (migration 20261129160000) | one atomic step: ledger INSERT ... ON CONFLICT DO NOTHING and, only if inserted, `xp_total = xp_total + xp` |
| tamper (exam) | PostgREST `UPDATE exam_attempts SET xp_awarded=NULL`: refused by the guard trigger (20261129130000) |
| tamper (guide) | PostgREST `UPDATE study_guides SET study_state` (still allowed; XP no longer reads it) |
| tamper (stats) | PostgREST `UPDATE study_user_stats SET xp_total`: refused, no client write grant (20261129160000) |

`--legacy` swaps in the pre-ledger programs (read-modify-write of `xp_total`, XP from the
`study_state` diff, writable `xp_awarded` and `study_user_stats`) to show what the ledger fixed.

| Invariant | Statement |
|---|---|
| `X1-xp-at-most-once` | xp_total never exceeds base + one exam award + one session award. |
| `X2-no-lost-xp` | When all requests finish, every reported award is in xp_total. |
| `X3-marked-means-credited` | An attempt marked `xp_awarded` has its XP in xp_total. |

## Known findings (baseline.json)

None. All fixed on 2026-11-29 by the XP ledger (docs/design/study-session-xp.md,
migration `20261129160000_xp_ledger_and_tutor_outcomes.sql`); `--legacy` still shows each:

1. **Double grant on duplicate request** (`X1 | exam-duplicate-request`, `X1 | tutor-duplicate-submit`).
2. **XP farming via RLS** (`X1 | exam-replay-after-reset`, `X1 | tutor-replay-after-reset`):
   reset `xp_awarded` / `study_state` on one's own row and replay.
3. **Lost update between XP sources** (`X2`): read-modify-write of `xp_total`.
4. **Crash between mark and credit** (`X3`): the attempt said awarded, XP was missing.
5. **Direct write of `xp_total`** (`X1 | stats-direct-write`, found 2026-11-29 and confirmed
   read-only in production): `study_user_stats` had a client UPDATE/INSERT policy with full
   column grants, so a student could set any XP and level.

## Scope and limits

XP amounts are fixed stand-ins (exam 8/10 -> 100, one tutor unit 50); the per-card unit
selection is the real `planTutorAwards` logic, unit-tested in `server/test/tutor-xp-core.test.js`
rather than modeled here. Forged `mock_exams` rows are impossible since migration 20261130130000
(server-written only; `exam-xp-integrity` journey), so they are not modeled. Achievements, streaks,
`study_sessions` rows and level-up toasts are not modeled. Statement atomicity is assumed
(each PostgREST call is one statement under READ COMMITTED).

## Coverage record

| Check part | Real code |
|---|---|
| `EXAM` | `supabase/functions/exam-complete/index.ts` |
| `STUDY` | `supabase/functions/study-session-complete/index.ts`, `_shared/tutorXpCore.mjs` |
| `awardXp` | `award_xp()` in `migrations/20261129160000_xp_ledger_and_tutor_outcomes.sql` |
| `TAMPER_*` | `migrations/20261129130000_guard_exam_attempt_xp_columns.sql`, `20261129160000_...`; `client/src/pages/GuideView.jsx` |
| `LEGACY_*` | the handlers before this change (commit 9abbab1) |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- supabase/functions/exam-complete supabase/functions/study-session-complete supabase/migrations client/src/pages/GuideView.jsx client/src/pages/ExamView.jsx
```
