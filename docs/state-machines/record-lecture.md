# Record lecture → enhanced notes

Three machines run at once: the client recording session (`RecordingSessionContext.jsx`),
the `ai_jobs` row (`run-ai-job`, callback, cron) and the note editor progress UI
(`NoteEditor.jsx`). Transitions marked **UNSAFE** were found by a checker; see
[findings.md](findings.md).

## Recording (client + `recording_sessions.state`)

```mermaid
stateDiagram-v2
    [*] --> Idle
    Idle --> Preflight: start(noteId) / createRecordingSession (row = preflight)
    Preflight --> Recording: mic granted / fire-and-forget update state=recording
    Preflight --> Error: permission denied
    state Capturing {
        Recording --> Paused: pause / fire-and-forget update state=paused
        Paused --> Recording: resume [not requiresContinuation] / fire-and-forget update state=recording
        Recording --> Paused: 4 h gate / requiresContinuation=true
        Recording --> Reconnecting: live socket lost (client only)
        Reconnecting --> Recording: socket restored
    }
    Capturing --> Uploading: stop / MediaRecorder.onstop
    Uploading --> Stopped: chunks verified / await finalizeRecordingSession (state=stopped)
    Uploading --> Error: recording_upload_incomplete
    Stopped --> TranscriptReady: Deepgram callback [live transcript unhealthy]
    Stopped --> Complete: enhancement RPC [live transcript healthy]
    TranscriptReady --> Complete: enhancement RPC
    Stopped --> Paused: late fire-and-forget write lands
    Complete --> Recording: late fire-and-forget write lands
    note right of Stopped
        UNSAFE (verify-recording-session R1/R2):
        pause/resume writes are not awaited by stop,
        so they can land after stopped or complete.
        stopped -> complete and transcript_ready -> complete
        are also rejected by recordingSessionV2 (needs enhancing).
    end note
```

## Enhancement job (`ai_jobs`)

```mermaid
stateDiagram-v2
    [*] --> Queued: create-ai-job insert (retry_until NULL) / fire-and-forget run-ai-job
    Queued --> Running: run-ai-job claim [status = queued, CAS]
    state Running {
        [*] --> Accepted
        Accepted --> Preparing18: update 18%
        Preparing18 --> Submitting: [stage != transcript_ready] / new token, deadline +20 m
        Submitting --> AwaitingCallback: Deepgram accepted / blind write stage=awaiting_callback
        Preparing18 --> Drafting: [stage = transcript_ready]
    }
    AwaitingCallback --> Queued: callback [token valid, CAS on read status] / stage=transcript_ready, trigger worker
    Running --> Queued: cron reclaim [stale 5 m or callback deadline passed] / attempt_count=0, retry_until=now+24 h
    Drafting --> Streaming: markStreaming
    Streaming --> Saving: markSaving
    Saving --> Completed: complete
    Running --> Queued: retryable provider error / backoff (buildAiJobRetrySchedule)
    Running --> Failed: non-retryable error
    Queued --> Failed: cron expiry [retry_until <= now]
    Completed --> Running: late blind write from first worker
    note right of Queued
        UNSAFE (verify-ai-jobs J5): if the first dispatch is lost,
        retry_until is NULL so the cron never dispatches or expires it.
    end note
    note left of AwaitingCallback
        UNSAFE (J1/J2/J3): a callback landing before the
        awaiting_callback write is overwritten by it.
        J4: reclaim renews retry_until and resets attempt_count.
    end note
```

## Progress rail (`NoteEditor.jsx`)

```mermaid
stateDiagram-v2
    [*] --> NoJob
    NoJob --> Tracking: Enhance clicked / trackEnhancementJob(jobId, fallback)
    state Tracking {
        [*] --> Subscribing
        Subscribing --> Subscribed: Realtime join ack
        Subscribed --> Subscribed: event [active] / setActiveEnhancementJob, setProcessingState
        Subscribing --> Polling: 3 s timer [tracked, active]
        Polling --> Subscribing: getAiJob response [active]
    }
    Tracking --> Relisting: React commit with new recorder / restore effect cleanup = stopEnhancementTracking
    Relisting --> Tracking: listAiJobs(active) returns job / trackEnhancementJob (clears locallyResolved)
    Relisting --> StuckRail: listAiJobs returns nothing [job finished meanwhile]
    Tracking --> Done: completed snapshot / clear rail, toast
    Tracking --> Done: saving with note_persisted / resolveEnhancementLocally
    Done --> Tracking: relist sees saving again / second toast
    StuckRail --> [*]: page reload
    note right of StuckRail
        UNSAFE (verify-note-enhancement U1, U3):
        every handled update re-runs the restore effect,
        tearing down Realtime and the poll before they act.
    end note
```
