# Join group / propose meetup / cram session

Membership: `group_members(group_id, user_id, role)` via `group-actions`
(`_shared/groupActionsCore.mjs`). Cram sessions: `cram_sessions.status`,
`cram_responses` via `group-sessions` (`_shared/groupSessionsCore.mjs`).
Meetups: SQL RPCs from `migrations/20260413120000_group_scheduling_hub.sql`, UI in
`components/groups/GroupScheduleHub.jsx` (not checked).

```mermaid
stateDiagram-v2
    [*] --> Outsider
    Outsider --> Member: join(code) [code valid, not banned] / group_join: lock group, INSERT ON CONFLICT DO NOTHING
    Outsider --> Outsider: join [already member] / 400
    Outsider --> Outsider: join [group deleted meanwhile] / 404
    Member --> Outsider: leave / DELETE membership
    Member --> Outsider: removed by admin
    state Admin {
        [*] --> OneOfSeveralAdmins
        OneOfSeveralAdmins --> SoleAdmin: other admin leaves
    }
    Outsider --> Admin: create group / INSERT role=admin
    Admin --> Outsider: leave [admins > 1] / DELETE membership
    Admin --> Outsider: leave [sole admin, other members] / promote longest-standing member, DELETE membership
    Admin --> GroupDeleted: leave [sole admin, sole member] / DELETE study_groups
    Admin --> GroupDeleted: delete group
    note right of Admin
        Leave/remove/join run as locked SQL functions (group_leave,
        group_remove_member, group_join; 20261130100000), so concurrent
        changes to one group serialize. verify-groups G1-G5 hold.
    end note
    note left of Member
        Fixed 2026-11-30: a join racing the last leave either joins a
        surviving group or gets 404; a double-tap join is a 400.
    end note
    state CramSession {
        [*] --> Active: session-start [member, deck shared]
        Active --> Active: respond [status = active] / UPSERT response
        Active --> Ended: end [starter or admin]
        Ended --> Ended: respond in flight at end / refused by trigger (409)
    }
    note right of CramSession
        cram_responses trigger (FOR SHARE on the session) refuses
        any answer once the session ended (G4 holds).
    end note
    state Meetup {
        [*] --> Proposed: propose (availability heatmap slot)
        Proposed --> Proposed: join / leave
        Proposed --> Cancelled: cancel
    }
```
