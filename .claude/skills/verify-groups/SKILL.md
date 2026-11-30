---
name: verify-groups
description: Exhaustively checks study-group membership and cram-session actions under concurrency by running the real joinGroupAction, leaveGroupAction, removeGroupMemberAction, respondToGroupSessionCardAction and endGroupSessionAction under a replay scheduler that interleaves their SQL statements. Use before merging changes to groupActionsCore.mjs, groupSessionsCore.mjs, group-actions/index.ts or group-sessions/index.ts, or when asked whether a group can end up without an admin or a join can silently fail.
---

# verify-groups

## The promise

**A group with members always has an admin, a successful join really joins, racing taps
get a clean 4xx instead of a 500, and no answers are recorded into an ended cram session.**

## Run it

```bash
node .claude/skills/verify-groups/check.mjs          # <0.1 s, JSON vs baseline.json
node .claude/skills/verify-groups/check.mjs --trace
```

Exit 0 = matches baseline; 1 = new violation; 2 = a baseline violation is gone.

## How it checks

- **Real code**: the action functions in `_shared/groupActionsCore.mjs` and
  `_shared/groupSessionsCore.mjs`, imported directly.
- **Mirrors**: join, leave and remove call the locked SQL functions `group_join`,
  `group_leave` and `group_remove_member` (migration
  `20261130100000_atomic_group_membership.sql`). Each locks the `study_groups` row before
  deciding, so the checker models each as **one atomic step** (a mirror of the SQL).
  `cram_responses` writes go through the session-active trigger (refused with 409 once
  the session ended). Sessions persistence mirrors `group-sessions/index.ts`.
- **Replay scheduler**: every statement is a scheduling point; DFS over all interleavings
  of the concurrent requests in each scenario.
- **Real-lock evidence**: the atomic-step assumption rests on the SQL row locks, so the
  `group-integrity` journey (`riven-verify run group-integrity`) races real requests
  against real Postgres for each scenario.

| Invariant | Statement |
|---|---|
| `G1-group-keeps-an-admin` | A group that still has members has an admin. |
| `G2-join-success-is-true` | "Successfully joined" implies membership of an existing group. |
| `G3-no-500-on-races` | Racing requests get a 4xx, never a raw DB 500. |
| `G4-no-writes-to-ended-session` | No card response is stored after the session ended. |
| `G5-sole-admin-can-leave` | A sole admin can hand the group over and leave. |

## Known findings (baseline.json)

None. Fixed on 2026-11-30 (approved) by the locked SQL functions and trigger in
`20261130100000_atomic_group_membership.sql`:

1. Two admins leaving or removing each other at once left an admin-less group (`G1`).
2. A join racing the last member's leave reported success into a deleted group, or
   returned a raw FK 500 (`G2`, `G3`).
3. A double-tapped join returned a raw PK 500 (`G3 | double-join`); now a 400.
4. A cram answer could be stored after the session ended (`G4`); now refused.
5. A sole admin of a group with members could never leave (`G5`); leaving now promotes
   the longest-standing member (decided 2026-11-30; there is no promote UI).

## Scope and limits

Group creation, decks/folders/files, meetups and availability (SQL RPCs in
`migrations/20260413120000_group_scheduling_hub.sql`), bans and RLS are not covered.

## Coverage record

| Check part | Real code |
|---|---|
| imported | `_shared/groupActionsCore.mjs` join/leave/remove actions, `_shared/groupSessionsCore.mjs` respond/end |
| `groupPersistence` | `migrations/20261130100000_atomic_group_membership.sql` (group_join, group_leave, group_remove_member, cram trigger); `group-sessions/index.ts` session persistence |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- supabase/migrations/20261130100000_atomic_group_membership.sql supabase/functions/_shared/groupActionsCore.mjs supabase/functions/_shared/groupSessionsCore.mjs supabase/functions/group-actions supabase/functions/group-sessions
```
