---
name: verify-xp-awards
description: Exhaustively checks that server-side XP awards (exam-complete with the exam_attempts.xp_awarded guard, study-session-complete for tutor sessions) grant XP at most once, never lose XP to a concurrent award, and survive a killed request, by exploring every interleaving of their SQL statements, duplicate requests and the direct PostgREST writes RLS allows. Use before merging changes to exam-complete, study-session-complete, study_user_stats, exam_attempts / study_guides RLS, or ExamView/GuideView XP calls, or when asked whether XP can be farmed or lost.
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
```

Exit 0 = matches baseline; 1 = new violation; 2 = a baseline violation is gone.

## How it checks

Both handlers are Deno TypeScript with remote imports, so this is a **faithful model**:
each handler is a list of atomic SQL statements citing its lines; BFS over every
interleaving of 2-3 requests, at most one request killed between two statements.
`computeExamXp` is mirrored verbatim (`exam-complete/index.ts:19-25`); `levelFromXp` is
imported from `_shared/leveling.mjs`.

| Actor | Steps (cited) |
|---|---|
| exam-complete | SELECT attempt 49-54; SELECT stats 60-65; guard + `UPDATE ... WHERE xp_awarded IS NULL` 71-93 (row count unchecked); UPSERT xp = read + earned 98-107 |
| study-session-complete | SELECT guide.study_state 199-204; compute + UPDATE study_state 221-255; SELECT stats 357-361; UPSERT 372-381 |
| tamper (exam) | PostgREST `UPDATE exam_attempts SET xp_awarded=NULL` (policy `exam_attempts_update`, `migrations/20260316120000_study_dashboard_tables.sql:170-172`, no column restriction) |
| tamper (guide) | PostgREST `UPDATE study_guides SET study_state` (`GuideView.jsx:483`, `authApi.js:2517`) |

| Invariant | Statement |
|---|---|
| `X1-xp-at-most-once` | xp_total never exceeds base + one exam award + one session award. |
| `X2-no-lost-xp` | When all requests finish, every reported award is in xp_total. |
| `X3-marked-means-credited` | An attempt marked `xp_awarded` has its XP in xp_total. |

## Known findings (baseline.json)

1. **Double grant on duplicate request** (`X1 | exam-duplicate-request`): request 2 reads
   `xp_awarded = NULL` before request 1 marks it; its own conditional UPDATE matches 0 rows
   but the handler never checks, so it upserts XP again.
2. **XP farming via RLS** (`X1 | exam-replay-after-reset`, `X1 | tutor-replay-after-reset`):
   the student resets `xp_awarded` (or `study_state`) on their own row through PostgREST
   and replays; each replay grants full XP. (Also, `exam_attempts` rows with any
   `score`/`total` are client-inserted: `authApi.js:2616-2648`.)
3. **Lost update between XP sources** (`X2`): both handlers do read-modify-write of
   `xp_total`; concurrent exam + tutor completion keeps only one award.
4. **Crash between mark and credit** (`X3`): killed after the mark, before the upsert:
   the attempt says awarded, XP is missing, and every retry returns `alreadyAwarded`.
5. **Tutor duplicate submit** (`X1 | tutor-duplicate-submit`): two submits read the same
   "before" state and both grant.

## Scope and limits

XP amounts are fixed stand-ins (exam 8/10 -> 100, session 50); achievements, streaks,
`study_sessions` rows and level-up toasts are not modeled. Statement atomicity is assumed
(each PostgREST call is one statement under READ COMMITTED).

## Coverage record

| Check part | Real code |
|---|---|
| `EXAM` | `supabase/functions/exam-complete/index.ts` 19-25, 49-107 |
| `STUDY` | `supabase/functions/study-session-complete/index.ts` 199-255, 357-381 |
| `TAMPER_*` | `migrations/20260316120000_study_dashboard_tables.sql` 170-172, `20260611120000_exam_attempt_xp.sql`; `client/src/pages/GuideView.jsx` 483 |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- supabase/functions/exam-complete supabase/functions/study-session-complete supabase/migrations client/src/pages/GuideView.jsx client/src/pages/ExamView.jsx
```
