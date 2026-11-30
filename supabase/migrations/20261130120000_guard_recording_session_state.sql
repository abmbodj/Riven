-- recording_sessions.state only moves along the declared transitions (findings #8,
-- verify-recording-session R1/R2; approved 2026-11-30).
--
-- The client sent state updates as unordered fire-and-forget requests, so a late 'paused' or
-- 'recording' could land after the enhancement had set 'complete' (and the Deepgram callback
-- writes 'transcript_ready' unconditionally). A write whose state change is not declared
-- keeps the previous state; the rest of the row update still applies, so a late request
-- never fails, it just cannot move the session backwards.
--
-- The map below must equal allowedNextRecordingStates() in
-- client/src/utils/recordingSessionV2.js (checked by
-- client/src/utils/recordingSessionV2.transitions.test.js).
create or replace function public.guard_recording_session_state()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  allowed text[];
begin
  if new.state is not distinct from old.state then
    return new;
  end if;

  allowed := case old.state
    -- ALLOWED_TRANSITIONS_BEGIN
    when 'preflight' then array['failed', 'recording', 'stopped']
    when 'recording' then array['failed', 'paused', 'reconnecting', 'stopped']
    when 'paused' then array['failed', 'reconnecting', 'recording', 'stopped']
    when 'reconnecting' then array['failed', 'paused', 'recording', 'stopped']
    when 'stopped' then array['complete', 'failed', 'transcript_ready']
    when 'transcript_ready' then array['complete', 'enhancing', 'failed']
    when 'enhancing' then array['complete', 'failed', 'transcript_ready']
    when 'complete' then array['enhancing']
    when 'failed' then array['enhancing', 'paused', 'preflight', 'reconnecting', 'recording', 'stopped', 'transcript_ready']
    -- ALLOWED_TRANSITIONS_END
    else array[]::text[]
  end;

  if not (new.state = any(allowed)) then
    new.state := old.state;
  end if;
  return new;
end;
$$;

drop trigger if exists guard_recording_session_state on public.recording_sessions;
create trigger guard_recording_session_state
  before update of state on public.recording_sessions
  for each row execute function public.guard_recording_session_state();
