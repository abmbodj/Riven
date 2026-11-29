-- Clients may insert their own exam attempts (RLS exam_attempts_insert) and the update
-- policy has no column restriction, so a student could reset xp_awarded to NULL and call
-- exam-complete again to be re-awarded XP (docs/state-machines/findings.md #2).
-- score/total/xp_awarded are owned by exam-complete (service role), which re-scores the
-- stored answers. The app never updates attempts from the client.

create or replace function public.guard_exam_attempt_server_columns()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.xp_awarded := null; -- only exam-complete may award
    return new;
  end if;

  if new.xp_awarded is distinct from old.xp_awarded
     or new.score is distinct from old.score
     or new.total is distinct from old.total then
    raise exception 'score, total and xp_awarded are set by the server'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_exam_attempt_server_columns on public.exam_attempts;
create trigger guard_exam_attempt_server_columns
  before insert or update on public.exam_attempts
  for each row execute function public.guard_exam_attempt_server_columns();
