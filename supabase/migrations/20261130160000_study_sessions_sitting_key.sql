-- One study_sessions row per flashcard sitting (approved 2026-11-30: "all prod steps").
--
-- StudyMode saves a sitting's running totals on every tab hide and on exit through
-- saveStudySitting, keyed by (deck_id, started_at). This index makes that key unique so two
-- saves of one sitting racing each other (a quick leave-and-reopen, two tabs) upsert one row
-- instead of inserting two. NULLs stay distinct, so older deck rows (no started_at) and
-- guide sessions (no deck_id) are unaffected. Production had no conflicting rows
-- (checked 2026-11-30: 32 deck rows, none with started_at).
create unique index if not exists study_sessions_deck_sitting_key
  on public.study_sessions (deck_id, started_at);
