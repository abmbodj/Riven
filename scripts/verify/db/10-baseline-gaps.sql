-- LOCAL VERIFICATION ONLY. Never applied to production; never a migration.
-- Production's schema predates supabase/migrations/: base tables were created by
-- server/db.js initDb() and then edited in the Supabase dashboard. This file adds the
-- objects production had before the first migration, so the migration history replays on
-- an empty local database and the result matches production.
--
-- Source: read-only catalog queries against production (project ghmnsmjipdbpnrohjyrg,
-- 2026-11-29) diffed with a local replay. Regenerate the same way when it drifts:
-- docs/verification/schema-drift.md.

-- users: Supabase Auth link columns. auth_id is the original link (set by the
-- on_auth_user_created trigger); supabase_auth_id was added later and is what the app uses.
alter table public.users add column if not exists supabase_auth_id uuid;
alter table public.users add constraint users_supabase_auth_id_key unique (supabase_auth_id);
create index if not exists idx_users_supabase_auth_id on public.users (supabase_auth_id);
alter table public.users add column if not exists auth_id uuid;
alter table public.users add constraint users_auth_id_key unique (auth_id);
create index if not exists idx_users_auth_id on public.users (auth_id) where auth_id is not null;

-- Legacy helper used by the pre-migration policies below (production definition).
CREATE OR REPLACE FUNCTION public.user_internal_id()
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
    SELECT id FROM public.users WHERE auth_id = auth.uid() LIMIT 1;
$function$;

-- Signup trigger: creates the users row, default themes and preset tags (production definition).
CREATE OR REPLACE FUNCTION public.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
BEGIN
  -- First check if this user already exists (e.g., during migration)
  IF EXISTS (SELECT 1 FROM public.users WHERE email = NEW.email) THEN
    -- Just link the auth_id and do nothing else (they already have a profile, themes, etc)
    UPDATE public.users SET auth_id = NEW.id WHERE email = NEW.email;
    RETURN NEW;
  END IF;

  -- If it's a completely new user, create their profile
  INSERT INTO public.users (
    auth_id, username, display_name, email, password, share_code, email_verified
  ) VALUES (
    NEW.id,
    COALESCE(NEW.raw_user_meta_data->>'username', split_part(NEW.email, '@', 1)),
    COALESCE(NEW.raw_user_meta_data->>'display_name', NEW.raw_user_meta_data->>'username', split_part(NEW.email, '@', 1)),
    NEW.email,
    'supabase_managed',  -- password is managed by Supabase Auth, not stored here
    substr(md5(random()::text), 1, 8),
    COALESCE(NEW.email_confirmed_at IS NOT NULL, FALSE)
  );

  -- Get the new user's integer ID
  DECLARE
    new_user_id INTEGER;
  BEGIN
    SELECT id INTO new_user_id FROM public.users WHERE auth_id = NEW.id;

    -- Insert default themes
    INSERT INTO public.themes (user_id, name, bg_color, surface_color, text_color, secondary_text_color, border_color, accent_color, font_family_display, font_family_body, is_active, is_default)
    VALUES
      (new_user_id, 'Riven', '#162a31', '#1e3840', '#e4ddd0', '#8fa6a8', '#233e46', '#deb96a', 'Cormorant Garamond', 'Lora', 1, 1),
      (new_user_id, 'Riven Light', '#f5f0e8', '#ffffff', '#1e3840', '#6b7d7f', '#ddd5c8', '#deb96a', 'Cormorant Garamond', 'Lora', 0, 1);

    -- Insert preset tags
    INSERT INTO public.tags (user_id, name, color, is_preset) VALUES
      (new_user_id, 'Language', '#3b82f6', 1),
      (new_user_id, 'Science', '#22c55e', 1),
      (new_user_id, 'Math', '#f59e0b', 1),
      (new_user_id, 'History', '#8b5cf6', 1),
      (new_user_id, 'Programming', '#06b6d4', 1),
      (new_user_id, 'Medical', '#ef4444', 1),
      (new_user_id, 'Business', '#ec4899', 1),
      (new_user_id, 'Art', '#f97316', 1);
  END;

  RETURN NEW;
END;
$function$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- Pre-migration RLS policies still present in production (dashboard-era). Two of them on
-- users are dangerous and are dropped by 20261129120000_drop_legacy_wide_user_and_group_policies.

create policy "Users can delete their assignments" on public.assignments as permissive for delete to public
  using ((user_id = user_internal_id()));
create policy "Users can insert their assignments" on public.assignments as permissive for insert to public
  with check ((user_id = user_internal_id()));
create policy "Users can update their assignments" on public.assignments as permissive for update to public
  using ((user_id = user_internal_id()))
  with check ((user_id = user_internal_id()));
create policy "Users can view their assignments" on public.assignments as permissive for select to public
  using ((user_id = user_internal_id()));
create policy "Users can delete their own cards" on public.cards as permissive for delete to public
  using ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = cards.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can insert their own cards" on public.cards as permissive for insert to public
  with check ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = cards.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can update their own cards" on public.cards as permissive for update to public
  using ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = cards.deck_id) AND (decks.user_id = user_internal_id())))))
  with check ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = cards.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can view their own cards" on public.cards as permissive for select to public
  using ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = cards.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can delete their classes" on public.classes as permissive for delete to public
  using ((user_id = user_internal_id()));
create policy "Users can insert their classes" on public.classes as permissive for insert to public
  with check ((user_id = user_internal_id()));
create policy "Users can update their classes" on public.classes as permissive for update to public
  using ((user_id = user_internal_id()))
  with check ((user_id = user_internal_id()));
create policy "Users can view their classes" on public.classes as permissive for select to public
  using ((user_id = user_internal_id()));
create policy "Users can remove tags from their decks" on public.deck_tags as permissive for delete to public
  using ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = deck_tags.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can tag their own decks" on public.deck_tags as permissive for insert to public
  with check ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = deck_tags.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can view tags on their decks" on public.deck_tags as permissive for select to public
  using ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = deck_tags.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can delete their own decks" on public.decks as permissive for delete to public
  using ((user_id = user_internal_id()));
create policy "Users can insert their own decks" on public.decks as permissive for insert to public
  with check ((user_id = user_internal_id()));
create policy "Users can update their own decks" on public.decks as permissive for update to public
  using ((user_id = user_internal_id()))
  with check ((user_id = user_internal_id()));
create policy "Users can view their own decks" on public.decks as permissive for select to public
  using ((user_id = user_internal_id()));
create policy "Users can delete their own folders" on public.folders as permissive for delete to public
  using ((user_id = user_internal_id()));
create policy "Users can insert their own folders" on public.folders as permissive for insert to public
  with check ((user_id = user_internal_id()));
create policy "Users can update their own folders" on public.folders as permissive for update to public
  using ((user_id = user_internal_id()))
  with check ((user_id = user_internal_id()));
create policy "Users can view their own folders" on public.folders as permissive for select to public
  using ((user_id = user_internal_id()));
create policy "Users can delete their schedule slots" on public.schedule_slots as permissive for delete to public
  using ((user_id = user_internal_id()));
create policy "Users can insert their schedule slots" on public.schedule_slots as permissive for insert to public
  with check ((user_id = user_internal_id()));
create policy "Users can view their schedule slots" on public.schedule_slots as permissive for select to public
  using ((user_id = user_internal_id()));
create policy "Users can delete their study sessions" on public.study_sessions as permissive for delete to public
  using ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = study_sessions.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can insert study sessions" on public.study_sessions as permissive for insert to public
  with check ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = study_sessions.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can view their study sessions" on public.study_sessions as permissive for select to public
  using ((EXISTS ( SELECT 1
   FROM decks
  WHERE ((decks.id = study_sessions.deck_id) AND (decks.user_id = user_internal_id())))));
create policy "Users can delete their own tags" on public.tags as permissive for delete to public
  using (((user_id = user_internal_id()) AND (is_preset = 0)));
create policy "Users can insert their own tags" on public.tags as permissive for insert to public
  with check (((user_id = user_internal_id()) AND (is_preset = 0)));
create policy "Users can update their own tags" on public.tags as permissive for update to public
  using (((user_id = user_internal_id()) AND (is_preset = 0)))
  with check (((user_id = user_internal_id()) AND (is_preset = 0)));
create policy "Users can view their own tags" on public.tags as permissive for select to public
  using (((user_id = user_internal_id()) OR (is_preset = 1)));
create policy "Users can delete their themes" on public.themes as permissive for delete to public
  using (((user_id = user_internal_id()) AND (is_default = 0)));
create policy "Users can insert their themes" on public.themes as permissive for insert to public
  with check ((user_id = user_internal_id()));
create policy "Users can update their themes" on public.themes as permissive for update to public
  using ((user_id = user_internal_id()))
  with check ((user_id = user_internal_id()));
create policy "Users can view their themes" on public.themes as permissive for select to public
  using ((user_id = user_internal_id()));
create policy "Authenticated users can read all profiles" on public.users as permissive for select to authenticated
  using (true);
create policy "Users can update their own profile" on public.users as permissive for update to authenticated
  using ((auth_id = auth.uid()))
  with check ((auth_id = auth.uid()));

-- Storage: group-files is public in production. (There is no avatars bucket in production
-- even though the client uploads to it; see docs/health-audit.md.)
insert into storage.buckets (id, name, public) values ('group-files', 'group-files', true)
on conflict (id) do update set public = excluded.public;
