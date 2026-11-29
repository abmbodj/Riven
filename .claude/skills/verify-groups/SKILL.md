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
- **Mirrors**: their persistence callbacks from `group-actions/index.ts` (85-110, 240-327)
  and `group-sessions/index.ts`, one SQL statement each, over in-memory tables with the
  `group_members` primary key and the FK to `study_groups` (cascade on delete).
- **Replay scheduler**: every statement is a scheduling point; DFS over all interleavings
  of the two concurrent requests in each scenario.
- **Static check**: scans `group-actions/index.ts` for any action that changes a member role.

| Invariant | Statement |
|---|---|
| `G1-group-keeps-an-admin` | A group that still has members has an admin. |
| `G2-join-success-is-true` | "Successfully joined" implies membership of an existing group. |
| `G3-no-500-on-races` | Racing requests get a 4xx, never a raw DB 500. |
| `G4-no-writes-to-ended-session` | No card response is stored after the session ended. |
| `G5-sole-admin-can-leave` | A sole admin can hand the group over and leave. |

## Known findings (baseline.json)

1. **Two admins leaving (or removing each other) at once leave an admin-less group** (`G1`):
   each request counts 2 admins / checks its own admin role before either delete lands.
2. **Join racing the last member's leave** (`G2`, `G3`): the join can insert, then the
   group delete cascades it away while the joiner is told "Successfully joined"; or the
   insert hits the FK and returns 500.
3. **Double-tap join returns 500** (`G3 | double-join`): check-then-insert hits the PK.
4. **Response after end** (`G4`): `respondToGroupSessionCardAction` checks `status='active'`
   then upserts without a guard.
5. **No way to promote** (`G5 | static`): `leaveGroupAction` demands "promote another
   admin", but no endpoint (or RPC/client write) changes a member's role.

## Scope and limits

Group creation, decks/folders/files, meetups and availability (SQL RPCs in
`migrations/20260413120000_group_scheduling_hub.sql`), bans and RLS are not covered.

## Coverage record

| Check part | Real code |
|---|---|
| imported | `_shared/groupActionsCore.mjs` 168-257, `_shared/groupSessionsCore.mjs` 86-141 |
| `groupPersistence` | `group-actions/index.ts` 85-110, 240-327; `group-sessions/index.ts` 131-190 |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- supabase/functions/_shared/groupActionsCore.mjs supabase/functions/_shared/groupSessionsCore.mjs supabase/functions/group-actions supabase/functions/group-sessions
```
