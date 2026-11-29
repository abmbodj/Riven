-- Pin the signup trigger's search_path (CLAUDE.md: SECURITY DEFINER functions must SET
-- search_path). 20261106144609 pinned every other application function but deliberately
-- excluded handle_new_user() "until it can be verified". It is now exercised end to end:
-- the riven-verify stack creates every seeded account through Supabase Auth, which fires
-- this trigger (sign-in and all journeys pass with the pin). Same path as 20261106144609.
alter function public.handle_new_user() set search_path = pg_catalog, public, extensions, pg_temp;
