# Generate → study flashcards

Generation reuses the `ai_jobs` machine (see [record-lecture.md](record-lecture.md));
deck jobs are not covered by the stale reclaim. Studying is `client/src/pages/StudyMode.jsx`
plus FSRS scheduling in `client/src/utils/fsrs.js` (over `ts-fsrs`). No checker covers
StudyMode; marked transitions are code-reading findings (see findings.md, "needs
confirmation").

```mermaid
stateDiagram-v2
    [*] --> Generating
    state Generating {
        [*] --> Queued
        Queued --> Running: run-ai-job claim
        Running --> Saving: markSaving flashcards
        Saving --> Completed: complete
        Running --> StuckRunning: worker killed [kind != note_enhancement]
    }
    note right of Generating
        UNSAFE (verify-ai-jobs J5 deck-generation):
        a killed deck job stays running/streaming/saving
        forever; a lost dispatch stays queued forever.
    end note
    Completed --> Studying: open deck
    state Studying {
        [*] --> Front
        Front --> Back: flip
        Back --> Rating: rate(r) [isFlipped and not isTransitioning]
        Rating --> Rating: second rate during await reviewCard (guard reads stale state)
        Rating --> Transition: reviewCard done / scheduleCard (FSRS), requeue if forgot
        Rating --> OutOfHearts: forgot [hearts reach 0]
        Transition --> Front: next card after flip-reset delay
        Transition --> SessionComplete: last card [no requeued cards]
    }
    note left of Rating
        SUSPICIOUS (S-1): isTransitioning is only set after the
        awaits, so a double tap / key repeat reviews the card twice.
    end note
    Studying --> Saved: unmount / tab hidden / pagehide [new cards] / saveStudySitting, incrementStreak
    Studying --> Saved: Restart / Start fresh [new cards] / saveStudySitting, then a new sitting
    note right of Saved
        S-2 fixed (2026-11): saves also run on visibilitychange/pagehide and are
        idempotent per (deck, started_at), so one sitting is one study_sessions row.
    end note
```

FSRS card states (`cards.card_state`): `new -> learning -> review <-> relearning`, driven only
by `scheduleCard(card, rating)`; the client computes the next state and writes it.
