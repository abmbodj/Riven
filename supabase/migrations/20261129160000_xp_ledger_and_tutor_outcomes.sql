-- Server-authoritative XP (docs/design/study-session-xp.md, approved 2026-11-29).
--
-- 1. tutor_card_outcomes: append-only record of every answer graded by grade-tutor-answer
--    against the stored card. Clients may read their own rows; only the service role writes.
-- 2. xp_ledger + award_xp(): each unit of learning (a mastered card, a daily session bonus,
--    an exam attempt) earns XP at most once; the credit is added to study_user_stats in the
--    same statement as the ledger insert (no read-modify-write).
-- 3. study_user_stats becomes server-written only. In production any signed-in student could
--    UPDATE/INSERT their own row through PostgREST and set xp_total/level directly.
-- 4. study_guides.guide_data (the tutor answer key) is set only by edge functions: client
--    updates that change it, and client inserts that carry it, are rejected.

-- 1 -------------------------------------------------------------------------------------
create table if not exists public.tutor_card_outcomes (
  id bigint generated always as identity primary key,
  user_id integer not null references public.users(id) on delete cascade,
  guide_id uuid not null references public.study_guides(id) on delete cascade,
  card_id text not null,
  outcome text not null check (outcome in ('correct', 'partial', 'incorrect', 'misconception', 'empty')),
  score numeric not null check (score between 0 and 1),
  graded_at timestamptz not null default now()
);
create index if not exists tutor_card_outcomes_user_guide_idx
  on public.tutor_card_outcomes (user_id, guide_id, graded_at);

alter table public.tutor_card_outcomes enable row level security;
drop policy if exists tutor_card_outcomes_select on public.tutor_card_outcomes;
create policy tutor_card_outcomes_select on public.tutor_card_outcomes
  for select to authenticated using (user_id = public.get_app_user_id());
revoke insert, update, delete, truncate on public.tutor_card_outcomes from anon, authenticated;

-- 2 -------------------------------------------------------------------------------------
create table if not exists public.xp_ledger (
  id bigint generated always as identity primary key,
  user_id integer not null references public.users(id) on delete cascade,
  source_type text not null check (source_type in ('tutor_card_mastered', 'tutor_session_bonus', 'exam_attempt')),
  source_id text not null,
  xp integer not null check (xp >= 0),
  created_at timestamptz not null default now(),
  unique (user_id, source_type, source_id)
);

alter table public.xp_ledger enable row level security;
drop policy if exists xp_ledger_select on public.xp_ledger;
create policy xp_ledger_select on public.xp_ledger
  for select to authenticated using (user_id = public.get_app_user_id());
revoke insert, update, delete, truncate on public.xp_ledger from anon, authenticated;

-- Returns the XP actually credited (0 when this unit was already awarded) and the user's
-- xp_total afterwards. Callers compute the level from xp_total.
create or replace function public.award_xp(
  p_user_id integer,
  p_source_type text,
  p_source_id text,
  p_xp integer
)
returns table (awarded integer, xp_total integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inserted integer := 0;
begin
  if p_xp is null or p_xp < 0 then
    raise exception 'award_xp: xp must be >= 0' using errcode = '22023';
  end if;

  insert into public.xp_ledger (user_id, source_type, source_id, xp)
  values (p_user_id, p_source_type, p_source_id, p_xp)
  on conflict (user_id, source_type, source_id) do nothing;
  get diagnostics v_inserted = row_count;

  if v_inserted = 1 and p_xp > 0 then
    insert into public.study_user_stats as s (user_id, xp_total)
    values (p_user_id, p_xp)
    on conflict (user_id) do update set xp_total = coalesce(s.xp_total, 0) + excluded.xp_total;
  end if;

  return query
    select case when v_inserted = 1 then p_xp else 0 end,
           coalesce((select s.xp_total from public.study_user_stats s where s.user_id = p_user_id), 0);
end;
$$;

-- Exam attempts credited under the old xp_awarded guard are already in xp_total: record
-- them in the ledger (without crediting again) so award_xp treats them as awarded.
insert into public.xp_ledger (user_id, source_type, source_id, xp)
select a.user_id, 'exam_attempt', a.id::text, greatest(a.xp_awarded, 0)
from public.exam_attempts a
where a.xp_awarded is not null and a.user_id is not null
on conflict (user_id, source_type, source_id) do nothing;

revoke all on function public.award_xp(integer, text, text, integer) from public, anon, authenticated;
grant execute on function public.award_xp(integer, text, text, integer) to service_role;

-- 3 -------------------------------------------------------------------------------------
drop policy if exists study_user_stats_insert on public.study_user_stats;
drop policy if exists study_user_stats_update on public.study_user_stats;
drop policy if exists study_user_stats_delete on public.study_user_stats;
revoke insert, update, delete, truncate on public.study_user_stats from anon, authenticated;

-- 4 -------------------------------------------------------------------------------------
create or replace function public.guard_study_guide_answer_key()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.guide_data is not null then
      raise exception 'guide_data is set by the server' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.guide_data is distinct from old.guide_data then
    raise exception 'guide_data is set by the server' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_study_guide_answer_key on public.study_guides;
create trigger guard_study_guide_answer_key
  before insert or update on public.study_guides
  for each row execute function public.guard_study_guide_answer_key();
