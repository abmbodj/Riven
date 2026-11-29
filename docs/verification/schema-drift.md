# Production schema drift

Production's schema predates `supabase/migrations/` and was later edited in the Supabase
dashboard, so the migrations alone cannot rebuild it. The local verification stack
rebuilds it as: `server/db.js initDb()` → `scripts/verify/db/10-baseline-gaps.sql` → every
migration. The baseline file is **local-only** (decision 2026-11-29); production's migration
history is not touched.

## How the baseline was made (2026-11-29)

No `pg_dump`: the sandbox cannot open a Postgres connection. Instead, one catalog query
fingerprinted every object in `public` (tables, columns with type/nullability/default,
constraints, indexes, function bodies as md5, triggers, RLS policies, views) plus Storage
buckets, Realtime publication tables, cron jobs and extensions. It ran against production
through the Supabase Management API's **read-only** SQL endpoint
(`POST /v1/projects/<ref>/database/query/read-only`, which runs in a read-only
transaction and rejected a test `CREATE`), and against a local replay with `psql`. The
diff drove the baseline file; exact definitions (legacy policies, `handle_new_user`,
`user_internal_id`, bucket settings) were then read with `pg_get_functiondef` /
`pg_policies`. No row data was read, only counts.

To regenerate: run the same query both sides and diff (the query lives in this file's
history: commit that added it). Re-run after any dashboard change or `db push`.

## What the baseline adds (production facts)

- `users.supabase_auth_id` (unique, indexed) and the legacy `users.auth_id` (unique,
  partial index). Both are set for every production user.
- `user_internal_id()` (resolves `auth_id`) and the `handle_new_user()` trigger on
  `auth.users`, which creates the `users` row (password placeholder `supabase_managed`,
  so `users.password` stays NOT NULL), default themes and preset tags at sign-up.
- 39 pre-migration RLS policies on `users`, `assignments`, `cards`, `classes`,
  `deck_tags`, `decks`, `folders`, `schedule_slots`, `study_sessions`, `tags`, `themes`.
  37 are self-scoped duplicates of the migration policies. The two on `users` were
  dangerous and are dropped by `20261129120000_drop_legacy_wide_user_and_group_policies.sql`.
- `group-files` bucket is public in production.

## Remaining known differences (local vs production)

| Object | Production | Local | Impact |
|---|---|---|---|
| `group_members_insert` | wide (self-insert allowed) | narrow | fixed by 20261129120000 once pushed |
| two legacy `users` policies | present | dropped | fixed by 20261129120000 once pushed |
| `avatars` bucket | **missing** | created by a migration | avatar uploads likely fail in production (audit) |
| `handle_new_user` | no `SET search_path` | pinned | SECURITY DEFINER without search_path in production (audit) |
| `user_push_*` timestamps/flags | NOT NULL | nullable | initDb created the tables locally before the migration |
| `user_push_devices` | `platform = 'ios'` check, no `installation_id` unique | unique, no check | same ordering cause |
| `users.canvas_auto_sync_enabled` | NOT NULL | nullable | same |
| pgvector | in `extensions` schema | in `public` | type names qualified differently; no behavior change |
| `audio-note-ai-retry-minute` cron | earlier command text | latest migration's | the 20261106 "skip empty retry" change is not active in production |
| `pg_graphql` extension | absent | present | local image default |
