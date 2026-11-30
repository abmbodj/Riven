# Mock exam → XP

Client: `client/src/pages/ExamView.jsx` (`saveAttempt`, `attemptSaveStartedRef`),
runner in `client/src/components/exam/*`. Server: `exam-complete/index.ts`,
`exam_attempts.xp_awarded` (`migrations/20260611120000_exam_attempt_xp.sql`).

```mermaid
stateDiagram-v2
    [*] --> Loading
    Loading --> Taking: getMockExam / shuffle options
    state Taking {
        [*] --> Question
        Question --> Question: answer / navigate
        Question --> Graded: submit or timer expires / score computed in the browser
    }
    Graded --> SavingAttempt: saveAttempt [attemptSaveStartedRef false]
    SavingAttempt --> SavingAttempt: insert response lost / ref reset, user retries -> second attempt row
    SavingAttempt --> AwardingXp: createExamAttempt ok (client-supplied score/total)
    AwardingXp --> Saved: exam-complete returns
    AwardingXp --> Saved: exam-complete fails / XP silently skipped, never retried
    state ExamComplete {
        [*] --> ReadAttempt
        ReadAttempt --> ReadStats
        ReadStats --> AlreadyAwarded: [xp_awarded not null]
        ReadStats --> Mark: [xp_awarded null] / UPDATE ... WHERE xp_awarded IS NULL (rows not checked)
        Mark --> Credit: UPSERT xp_total = read + xp
    }
    AwardingXp --> ExamComplete
    Saved --> Taking: retake / new attempt
    note right of ExamComplete
        UNSAFE (verify-xp-awards):
        X1 duplicate request double-credits (Mark matched 0 rows, Credit runs anyway).
        X1 replay: student sets xp_awarded = NULL via PostgREST (RLS) and replays.
        X3 killed between Mark and Credit: XP lost for good.
        X2 concurrent tutor award overwritten.
    end note
```
