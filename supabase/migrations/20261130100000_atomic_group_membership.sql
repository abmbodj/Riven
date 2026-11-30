-- Atomic study-group membership changes (docs/state-machines/findings.md #9, #12, #13;
-- verify-groups G1-G5). Approved 2026-11-30.
--
-- group-actions checked roles and counts in one request and wrote in another, so two
-- admins leaving (or removing each other) at once left a group with members and no admin,
-- and a join could "succeed" into a group the last member was deleting. Each function
-- below locks the study_groups row first, so membership changes in one group run one at a
-- time, and decides and writes in the same transaction.
--
-- Called only by the group-actions edge function (service role).

-- Leave. A sole admin leaving a group that still has members hands admin to the
-- longest-standing member (there is no promote UI). The last member leaving deletes it.
create or replace function public.group_leave(p_group_id uuid, p_user_id integer)
returns table (outcome text, promoted_user_id integer)
language plpgsql
set search_path = ''
as $$
declare
  v_role text;
  v_promoted integer;
begin
  perform 1 from public.study_groups g where g.id = p_group_id for update;
  if not found then
    return query select 'not_member'::text, null::integer;
    return;
  end if;

  select m.role into v_role from public.group_members m
  where m.group_id = p_group_id and m.user_id = p_user_id;
  if v_role is null then
    return query select 'not_member'::text, null::integer;
    return;
  end if;

  if not exists (select 1 from public.group_members m
                 where m.group_id = p_group_id and m.user_id <> p_user_id) then
    delete from public.study_groups g where g.id = p_group_id;
    return query select 'deleted_group'::text, null::integer;
    return;
  end if;

  if v_role = 'admin' and not exists (
    select 1 from public.group_members m
    where m.group_id = p_group_id and m.user_id <> p_user_id and m.role = 'admin'
  ) then
    select m.user_id into v_promoted from public.group_members m
    where m.group_id = p_group_id and m.user_id <> p_user_id
    order by m.joined_at nulls last, m.user_id
    limit 1;
    update public.group_members m set role = 'admin'
    where m.group_id = p_group_id and m.user_id = v_promoted;
  end if;

  delete from public.group_members m where m.group_id = p_group_id and m.user_id = p_user_id;
  return query select 'left'::text, v_promoted;
end;
$$;

-- Remove another member. The actor must still be an admin while the lock is held, so two
-- admins removing each other leaves exactly one of them.
create or replace function public.group_remove_member(p_group_id uuid, p_actor_id integer, p_target_id integer)
returns text
language plpgsql
set search_path = ''
as $$
begin
  perform 1 from public.study_groups g where g.id = p_group_id for update;
  if not found or not exists (
    select 1 from public.group_members m
    where m.group_id = p_group_id and m.user_id = p_actor_id and m.role = 'admin'
  ) then
    return 'not_admin';
  end if;
  if p_actor_id = p_target_id then
    return 'self';
  end if;
  delete from public.group_members m where m.group_id = p_group_id and m.user_id = p_target_id;
  if not found then
    return 'not_member';
  end if;
  return 'removed';
end;
$$;

-- Join by code. Waits for a concurrent leave/delete of the same group; a deleted group
-- reads as an invalid code and a repeated join as already_member (never a raw PK error).
create or replace function public.group_join(p_join_code text, p_user_id integer)
returns table (outcome text, group_id uuid, group_name text)
language plpgsql
set search_path = ''
as $$
declare
  v_id uuid;
  v_name text;
begin
  select g.id, g.name into v_id, v_name from public.study_groups g
  where g.join_code = p_join_code for update;
  if v_id is null then
    return query select 'invalid_code'::text, null::uuid, null::text;
    return;
  end if;

  insert into public.group_members (group_id, user_id, role)
  values (v_id, p_user_id, 'member')
  on conflict on constraint group_members_pkey do nothing;
  if not found then
    return query select 'already_member'::text, v_id, v_name;
    return;
  end if;
  return query select 'joined'::text, v_id, v_name;
end;
$$;

revoke all on function public.group_leave(uuid, integer) from public, anon, authenticated;
revoke all on function public.group_remove_member(uuid, integer, integer) from public, anon, authenticated;
revoke all on function public.group_join(text, integer) from public, anon, authenticated;
grant execute on function public.group_leave(uuid, integer) to service_role;
grant execute on function public.group_remove_member(uuid, integer, integer) to service_role;
grant execute on function public.group_join(text, integer) to service_role;

-- Cram responses only while the session is active. The share lock waits for a concurrent
-- "end session" UPDATE and then sees its result, so no response lands after the end.
create or replace function public.guard_cram_response_session_active()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  perform 1 from public.cram_sessions s
  where s.id = new.session_id and s.status = 'active'
  for share;
  if not found then
    raise exception 'This cram session has ended' using errcode = 'P0001', hint = 'session_ended';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_cram_response_session_active on public.cram_responses;
create trigger guard_cram_response_session_active
  before insert or update on public.cram_responses
  for each row execute function public.guard_cram_response_session_active();
