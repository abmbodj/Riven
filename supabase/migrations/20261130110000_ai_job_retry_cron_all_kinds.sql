-- retry-ai-jobs now maintains every ai_jobs kind (findings #5, approved 2026-11-30): it
-- re-dispatches queued jobs whose dispatch was lost and fails generation jobs whose worker
-- died. The one-minute cron used to fire only while a note_enhancement job was pending, so a
-- stuck deck/guide/exam job was never looked at. Widen the predicate to any pending job; it
-- still skips the HTTP call when nothing is pending.
DO $migration$
DECLARE
  retry_job_id bigint;
BEGIN
  SELECT jobid INTO retry_job_id FROM cron.job WHERE jobname = 'audio-note-ai-retry-minute';
  IF retry_job_id IS NULL THEN
    RAISE EXCEPTION 'audio retry cron job not found';
  END IF;
  PERFORM cron.alter_job(retry_job_id, command := $job$
    SELECT net.http_post(
      url := (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'project_url')
        || '/functions/v1/retry-ai-jobs',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-ai-job-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'ai_job_runner_secret')
      ),
      body := '{"source":"pg_cron"}'::jsonb
    ) AS request_id
    WHERE EXISTS (
      SELECT 1 FROM public.ai_jobs
      WHERE status IN ('queued', 'running', 'streaming', 'saving')
    );
  $job$);
END;
$migration$;
