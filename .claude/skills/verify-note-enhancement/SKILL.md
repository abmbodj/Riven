---
name: verify-note-enhancement
description: Exhaustively checks that the note-enhancement progress UI in NoteEditor.jsx (Realtime subscription, 3 s poll, restore-active-job effect, saving grace logic) always ends up showing a completed enhancement, by exploring every interleaving of server job updates, Realtime join/delivery, request reads/responses, React commits and poll timers in a faithful model. Use before merging any change to NoteEditor.jsx enhancement tracking, subscribeToAiJob / getAiJob / listAiJobs in authApi.js, useRecordingSession.js or RecordingSessionContext.jsx (recorder identity), or when the progress rail is reported stuck.
---

# verify-note-enhancement

## The promise

**Once the `ai_jobs` row for a note enhancement is `completed`, the note editor stops
showing the progress rail, shows "Notes enhanced" exactly once, and never goes back to
an older progress snapshot.**

If this breaks, students stare at "Preparing timestamped class transcript 18%" after
their notes are already done, or see the success toast twice.

## Run it

```bash
node .claude/skills/verify-note-enhancement/check.mjs          # ~15 s, JSON summary, compares to baseline.json
node .claude/skills/verify-note-enhancement/check.mjs --trace  # also print counterexamples to stderr
```

Node 18+; no installs, no network.

| Exit | Meaning |
|---|---|
| 0 | violations are exactly the known ones in `baseline.json` |
| 1 | a **new** violation |
| 2 | a known violation no longer reproduces (probably fixed: confirm, then remove it from `baseline.json`) |

## How it checks

The tracking logic lives inside a React component, so the checker is a **faithful model**
(explicit-state BFS, shortest counterexamples) with every transition citing
`client/src/pages/NoteEditor.jsx`:

- Server timeline (from `aiJobProcessors.ts`): `queued -> running 18% -> streaming ->
  saving(final_doc) -> saving(note_persisted) -> completed`.
- Client: `trackEnhancementJob` (743-771), `processTrackedEnhancementJob` guard (735-741),
  `handleEnhancementJobUpdate` (562-680), `resolveEnhancementLocally` (413-498), saving
  grace (499-560), poll effect (857-896), restore-active-job effect (897-929).
- The key modeling fact: `recorder` is a new object after every
  `recorder.setProcessingState(...)` (`RecordingSessionContext.jsx:1023-1037` builds a
  new session object; the context value memo (1321-1360) and `useRecordingSession.js:49-73`
  follow it). `handleEnhancementJobUpdate` depends on `recorder`, so `trackEnhancementJob`
  changes identity and the restore effect (deps line 929) is cleaned up and re-run after
  **every** job update it handles.
- Realtime events are only delivered once the channel has joined; the join is async.
- Bound: at most 4 requests in flight. ~55k states for the real code.

It also runs a **what-if** variant in which the restore effect does not re-run on
`recorder` identity changes, to show whether the suggested fix removes each violation.

| Invariant | Statement |
|---|---|
| `U1-completed-job-eventually-shown` | Once the DB job is completed, the UI can always still reach "no progress rail". |
| `U2-no-regression-after-done` | After "Notes enhanced", the rail never comes back. |
| `U3-single-success-toast` | The success toast fires at most once. |
| `U4-no-stale-snapshot` | The UI never replaces a newer snapshot with an older one. |

## Known findings (baseline.json)

1. **U1 — stuck progress rail** (explains the "18% for 30+ s" e2e symptom). Each handled
   update calls `recorder.setProcessingState`, which re-runs the restore effect; its cleanup
   calls `stopEnhancementTracking()` (unsubscribe, clear poll, ref = null) and re-lists
   *active* jobs. The Realtime channel is torn down before it can join and the 3 s poll is
   cleared before it fires, so the client only learns state from the list / get responses
   of this loop. If the job finishes between those reads, `listAiJobs(active)` returns
   nothing, nothing re-tracks, and the last active snapshot stays on screen until reload.
   See `shortestStuckTraceByDisplayedSnapshot.R18` in the JSON.
2. **U3 — duplicate toast**: the same loop clears `locallyResolvedEnhancementJobsRef`
   (747) on every re-track, so a `saving(note_persisted)` row seen twice resolves twice.
3. **U4 — stale snapshot**: a `getAiJob` response read before a Realtime event is applied
   after it (no version check). Self-heals on the next update; also present in the what-if.

With the what-if fix, U1 and U3 disappear; only U4 remains.

## Reading a failure

Ask: does the trace need an ordering the browser cannot produce? (The model treats each
`await` in the handlers as atomic, and assumes the getAiJob request starts before React
commits, which holds because `trackEnhancementJob` issues it synchronously after the
fallback update.) If the code changed, update the cited transition, rerun, and only then
believe the result.

## Scope and limits

- Not covered: text-only enhancement, failure/cancel branches, `hydrateEnhancedContentFromNote`
  awaits, `getNote` reads inside the saving grace path (treated as immediate), multiple tabs.
- Realtime is modeled as in-order and lossless after join.

## Coverage record

| Check part | Real code it stands for |
|---|---|
| model `track`, `handleUpdate`, `resolveLocally`, `stopTracking` | `NoteEditor.jsx` 270-275, 413-498, 562-680, 735-771 |
| model `react: commit` | `NoteEditor.jsx` 857-929; `RecordingSessionContext.jsx` 1023-1037, 1321-1360; `useRecordingSession.js` 49-73 |
| model `readDb` | `authApi.js` getAiJob 1869-1878, listAiJobs 1880-1907; `NoteEditor.jsx` 903-909 |
| server timeline | `_shared/aiJobProcessors.ts` 1245, 607, 1567, 1636, 1656 |

**Sync commit: `a2da44d`.** Before trusting a result:

```bash
git log --oneline a2da44d..HEAD -- client/src/pages/NoteEditor.jsx client/src/hooks/useRecordingSession.js client/src/context/RecordingSessionContext.jsx client/src/api/authApi.js
```
