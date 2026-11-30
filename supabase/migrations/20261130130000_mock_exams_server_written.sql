-- Mock exams are written by edge functions only (approved 2026-11-30).
--
-- exam-complete re-scores an attempt against the caller's own stored exam and awards XP
-- (docs/design/study-session-xp.md). RLS let a signed-in student INSERT or UPDATE their own
-- mock_exams rows, so they could store an exam whose answers they chose and earn exam XP on
-- it without limit, the same hole the study_guides answer-key guard closed for tutor XP.
--
-- No app build has ever written mock_exams from the browser: generate-exam,
-- generate-from-youtube and the ai_jobs processors insert them with the service role. Clients
-- keep SELECT and DELETE (the exam library removes exams).
drop policy if exists mock_exams_insert on public.mock_exams;
drop policy if exists mock_exams_update on public.mock_exams;
revoke insert, update on public.mock_exams from anon, authenticated;
