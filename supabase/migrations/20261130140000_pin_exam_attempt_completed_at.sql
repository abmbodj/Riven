-- exam_attempts.completed_at is set by the database (approved 2026-11-30: "all prod steps").
--
-- exam-complete credits XP once per exam per UTC day of the attempt (xp_ledger key
-- exam:<exam_id>:<day>). The day must come from the attempt, not the request, so a replay
-- across midnight gets the same key; and it must not be client-chosen, or backdating
-- attempts would open a new day per insert. Client inserts get completed_at = now(), and
-- clients can no longer change it. Extends guard_exam_attempt_server_columns
-- (20261129130000); service-role writes are unaffected.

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
    new.completed_at := now();
    return new;
  end if;

  if new.xp_awarded is distinct from old.xp_awarded
     or new.score is distinct from old.score
     or new.total is distinct from old.total
     or new.completed_at is distinct from old.completed_at then
    raise exception 'score, total, xp_awarded and completed_at are set by the server'
      using errcode = '42501';
  end if;
  return new;
end;
$$;
