-- Recompute every study level from xp_total, once (approved 2026-11-30: "all prod steps").
--
-- Until 20261129160000 students could write study_user_stats.level directly. Edge functions
-- now only ever raise the level (_shared/studyLevel.ts: update ... where level < new), so
-- a forged or stale-high level would never be corrected. After that migration nobody but
-- the service role writes the table, so one recompute leaves every level derived from XP.
-- Formula: _shared/leveling.mjs levelFromXp (XP_PER_LEVEL = 120, level 1 at 0 XP).
update public.study_user_stats
set level = greatest(1, floor(greatest(coalesce(xp_total, 0), 0) / 120.0)::integer + 1)
where level is distinct from greatest(1, floor(greatest(coalesce(xp_total, 0), 0) / 120.0)::integer + 1);
