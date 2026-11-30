-- Remove RLS policies that predate the migration history and override the intended ones.
-- Found by a read-only catalog diff of production vs. a replay of this repo (2026-11-29).
-- Permissive policies are OR'd, so each of these silently bypassed a narrower policy:
--
-- 1. users "Authenticated users can read all profiles" (USING true): any signed-in user
--    could read every user's row, including password hashes, 2FA secrets, Canvas/Edlink
--    tokens, emails and Stripe ids. Own-row reads stay allowed by users_select_self;
--    other users' public fields go through get_public_user_profile().
-- 2. users "Users can update their own profile" (auth_id = auth.uid(), no column check):
--    let users set their own subscription_tier, role and is_admin, bypassing
--    users_update_self / user_self_update_allowed().
-- 3. group_members_insert had been re-widened to allow inserting your own membership
--    row, so anyone could join any group without its join code. Restore the
--    2026-06 remediation (20260610000000): only the group creator may insert members;
--    joins go through the group-actions edge function, which validates the code.

drop policy if exists "Authenticated users can read all profiles" on public.users;
drop policy if exists "Users can update their own profile" on public.users;

drop policy if exists group_members_insert on public.group_members;
create policy group_members_insert on public.group_members
  for insert with check (public.is_group_creator(group_id));
