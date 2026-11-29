# Tutor session (study guide)

State: `study_guides.study_state` (normalized by `_shared/studyGuideCore.mjs:1087`
`normalizeStudyGuideState`), edited by `client/src/pages/GuideView.jsx` and saved whole
through PostgREST (`GuideView.jsx:483`), then submitted to `study-session-complete`
which awards XP from the DB "before" state and the client "after" state.

```mermaid
stateDiagram-v2
    [*] --> Session
    state Session {
        state Card {
            [*] --> NotStarted
            NotStarted --> InProgress: answer submitted / attempts++
            InProgress --> InProgress: grade = partial or incorrect / hint or retry, hints_used++
            InProgress --> Completed: grade = correct / last_outcome, completed=true
            InProgress --> Revealed: reveal answer / revealed_answer=true
            Revealed --> Completed: continue
            NotStarted --> Skipped: skip / skipped=true
        }
        Card --> Card: next card / current_card_id = getNextActiveCardId
        Card --> ConceptUpdate: grade / concept_mastery score, status band
    }
    Session --> Persisted: each step / PostgREST UPDATE study_state (whole blob)
    Persisted --> Submitted: finish / study-session-complete(studyStateAfter)
    Submitted --> XpAwarded: before = DB study_state, xp = f(before, after) <= 600 / UPSERT xp_total = read + xp
    XpAwarded --> Persisted: student writes study_state back (RLS allows)
    note right of XpAwarded
        UNSAFE (verify-xp-awards):
        X1 tutor-duplicate-submit: two submits read the same before.
        X1 tutor-replay-after-reset: reset study_state, resubmit, farm XP.
        X2: read-modify-write of xp_total loses concurrent awards.
    end note
```

Lost update (needs confirmation): two tabs on the same guide each write the whole
`study_state` blob, so the later write erases the other tab's card progress.
