---
name: verify-recording-session
description: Exhaustively checks that every write to recording_sessions.state (client start/pause/resume/4-hour gate/finalize, Deepgram callback, apply_audio_note_enhancement_v2) is a transition the app's own table in recordingSessionV2.applyRecordingEvent allows, and that a stopped and enhanced recording ends in complete, over every arrival order of in-flight client requests. Use before merging changes to RecordingSessionContext.jsx, recordingSessionV2.js, updateRecordingSession/finalizeRecordingSession in authApi.js, the Deepgram callback, or the audio notes v2 migration, or when a recording shows as still recording after stop.
---

# verify-recording-session

## The promise

**`recording_sessions.state` only moves along the transitions declared in
`client/src/utils/recordingSessionV2.js`, and a lecture the student stopped and enhanced
ends `complete` — never stopped-and-still-recording.**

## Run it

```bash
node .claude/skills/verify-recording-session/check.mjs          # <0.1 s, JSON vs baseline.json
node .claude/skills/verify-recording-session/check.mjs --trace
node .claude/skills/verify-recording-session/check.mjs --unordered   # old app builds (unordered writes) + the DB trigger
node .claude/skills/verify-recording-session/check.mjs --legacy      # what-if: pre-fix (unordered, no trigger); exit 0
```

Exit 0 = matches baseline; 1 = new violation; 2 = a baseline violation is gone.

## How it checks

- **Oracle (real code)**: `applyRecordingEvent` from `recordingSessionV2.js`. A DB change
  `a -> b` is legal if some event takes `{state: a}` to `b`. (The table is otherwise only
  used by tests; no writer consults it.)
- **Writers (modeled, cited)**: `RecordingSessionContext.jsx` start 883-887, pause 938-940,
  resume 961-963, 4-hour gate 300-302 (fire-and-forget, not awaited by stop),
  finalize 411-416 (`state: 'stopped'`, `authApi.js:2374-2385`);
  `deepgram-transcription-callback/index.ts:156-160` (`transcript_ready`, unconditional);
  `apply_audio_note_enhancement_v2` (`migrations/20260903000000_audio_notes_v2.sql:370-376`,
  `complete`).
- Every in-flight client request may land in any order. 3 user scripts x 2 server
  pipelines (live transcript healthy; replay through Deepgram).

| Invariant | Statement |
|---|---|
| `R1-only-declared-transitions` | Every state change is accepted by `applyRecordingEvent`. |
| `R2-ends-complete` | After stop + enhancement, the row ends `complete`. |

## Known findings (baseline.json)

None. Fixed on 2026-11-30 (approved):

1. **Late state writes moved a finished recording backwards** (`R1`, `R2`): start / pause /
   resume / 4-hour-gate writes were unordered fire-and-forget requests that stop did not
   wait for. Now `RecordingSessionContext.queueRemoteSessionUpdate` sends them one at a time
   and `finalizeRemoteSession` awaits the chain; the trigger
   `guard_recording_session_state` (migration 20261130120000) keeps the old state for any
   undeclared change, so old builds are covered too (`--unordered` holds).
2. **The declared table rejected the server's own transitions**: `stopped -> complete`,
   `transcript_ready -> complete` (the enhancement RPC) and `preflight -> stopped` (stop
   before the first write) are now declared in `recordingSessionV2.js`. The trigger's map
   equals `allowedNextRecordingStates()` (`recordingSessionV2.transitions.test.ts`).

Journey: `riven-verify run recording-state-guard`.

## Scope and limits

Local (IndexedDB) session state, chunk uploads, `reconnecting` (client-only), `failed`,
native interruption handling and multi-device are not modeled.

## Coverage record

| Check part | Real code |
|---|---|
| imported | `client/src/utils/recordingSessionV2.js` `applyRecordingEvent` |
| `CLIENT_WRITE`, stop | `RecordingSessionContext.jsx` 300-302, 378-416, 883-887, 938-940, 961-963 |
| pipelines | `deepgram-transcription-callback/index.ts` 156-160; `audio_notes_v2.sql` 370-376; `aiJobProcessors.ts` 275-283 |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- client/src/context/RecordingSessionContext.jsx client/src/utils/recordingSessionV2.js client/src/api/authApi.js supabase/functions/deepgram-transcription-callback supabase/migrations
```
