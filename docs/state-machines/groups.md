# Join group / propose meetup / cram session

Membership: `group_members(group_id, user_id, role)` via `group-actions`
(`_shared/groupActionsCore.mjs`). Cram sessions: `group_sessions.status`,
`group_session_responses` via `group-sessions` (`_shared/groupSessionsCore.mjs`).
Meetups: SQL RPCs from `migrations/20260413120000_group_scheduling_hub.sql`, UI in
`components/groups/GroupScheduleHub.jsx` (not checked).

```mermaid
stateDiagram-v2
    [*] --> Outsider
    Outsider --> Member: join(code) [code valid, not banned, no membership] / INSERT role=member
    Outsider --> Outsider: join [already member] / 400
    Member --> Outsider: leave / DELETE membership
    Member --> Outsider: removed by admin
    state Admin {
        [*] --> OneOfSeveralAdmins
        OneOfSeveralAdmins --> SoleAdmin: other admin leaves
        SoleAdmin --> SoleAdmin: leave [other members exist] / 400 promote first
    }
    Outsider --> Admin: create group / INSERT role=admin
    Admin --> Outsider: leave [admins > 1] / DELETE membership
    Admin --> GroupDeleted: leave [sole admin, sole member] / DELETE study_groups
    Admin --> GroupDeleted: delete group
    note right of Admin
        UNSAFE (verify-groups G1): two admins leaving or removing
        each other concurrently both pass their checks -> no admin.
        G5: there is no promote endpoint, so SoleAdmin with members
        can never leave.
    end note
    note left of Member
        UNSAFE (G2/G3): join racing the last leave reports success for a
        deleted group or 500s on the FK; a double-tap join 500s on the PK.
    end note
    state CramSession {
        [*] --> Active: session-start [member, deck shared]
        Active --> Active: respond [status = active] / UPSERT response
        Active --> Ended: end [starter or admin]
        Ended --> Ended: respond that read Active earlier / UPSERT lands
    }
    note right of CramSession
        UNSAFE (G4): check-then-upsert lets a response land after end.
    end note
    state Meetup {
        [*] --> Proposed: propose (availability heatmap slot)
        Proposed --> Proposed: join / leave
        Proposed --> Cancelled: cancel
    }
```
