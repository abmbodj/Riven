# Verification stack: failed approaches and why

Logged so they are not retried. Context: building `scripts/verify/` (Phase 1 of the
2026-11 quality pass) in a Claude Code cloud container (Docker available, egress through
a TLS-intercepting proxy, open-file hard limit 20000).

| # | Tried | What happened | What works instead |
|---|---|---|---|
| 1 | `npx supabase@2.58.5 start` | `config.toml` has keys this CLI does not know (`db.health_timeout`, `storage.analytics`…) | CLI `2.99.0` (pinned in `lib/config.mjs`) |
| 2 | Default image registry `public.ecr.aws` | Blob downloads (CloudFront) refused by the egress proxy | `SUPABASE_INTERNAL_IMAGE_REGISTRY=docker.io` |
| 3 | Letting `supabase start` apply `supabase/migrations/` | Fails on the first migration: production's base tables predate the migration history | Migrations disabled at start; `lib/schema.mjs` replays legacy `initDb` → gap file → migrations |
| 4 | Supabase `edge-runtime` container (`supabase start` / `functions serve`) | `error setting rlimits … type 7: operation not permitted` (asks for more open files than the sandbox allows) | — |
| 5 | Running the edge-runtime image by hand with a lower `--ulimit` and a custom main service | Starts, but user workers ignore `DENO_CERT`/system CA for npm fetches (`UnknownIssuer`) behind the TLS proxy | Host Deno (`edge/host.ts`) honors `DENO_CERT` |
| 6 | Forwarding the host's egress proxy into containers | Denied by the session's permission policy | Do not retry; containers do not need egress with approach 5's replacement |
| 7 | `deno.land` / `esm.sh` imports from the default environment | `unsuccessful tunnel` (hosts not allowed) | Personal cloud environment "Riven" allowing exactly those two hosts |
| 8 | Capturing handlers by patching `Deno.serve` only | Functions use std@0.224 `serve`, which opens its own listener | Import-map shim `edge/std-serve-shim.ts` |
| 9 | `nodeModulesDir: "auto"` for the host | Deno's CJS resolution walked up into the repo-root `node_modules` (`supports-color`), `require is not defined`, host crashed | `nodeModulesDir: "none"` (global npm cache) + `unhandledrejection` guard |
| 10 | Excluding Realtime from the stack | YouTube import never finishes: the page listens to `ai_jobs` over Realtime only | Realtime enabled |
| 11 | `SUPABASE_URL=http://127.0.0.1:54321` for edge functions | `note_enhancement` fails with `DEEPGRAM_CALLBACK_INVALID` (callback must be https) | Project URL `https://supabase.riven.local`, rewritten to Kong by the fetch fake |
| 12 | Concurrent first requests to one function | Second request saw another module's handler (`did not call Deno.serve`) | Serialized imports, one load promise per function |
| 13 | Asserting a study session after `page.goto` away | Study mode saves on unmount; a hard reload never saves | Leave through the app's **Back to Deck** link |
| 14 | run-ai-job claim as a single CAS on `status='queued' AND updated_at=<read>` (no retry) | `youtube-import` flaked (1 of 2 derived jobs never ran): any touch of a queued row between read and claim made the worker give up, leaving the job for the 2-minute lost-dispatch cron, past the journey's 120 s | Re-read and retry the claim up to 3 times while the row is still queued |
| 15 | Treating every `youtube-import` miss as the claim race (#14) | It recurred after the claim retry; the edge log showed `run-ai-job` failing on `An invalid response was received from the upstream server` (the local gateway returning 502 while many journeys run). Non-lecture jobs fail instead of retrying by design, so the journey sees 1 of 2 results | Not a code bug: passes alone (3/3). Run with `--retry 1` in full-suite runs; if it ever fails alone, look at the job's `error_payload` before the next reset |
| 16 | Re-running journeys after editing an edge function | The host Deno process imports every function once at startup, so the run used the old code (a fixed Stripe bug still reproduced) | `riven-verify run` now restarts the edge host when `supabase/functions/**` is newer than the running host (`ensureEdgeFresh`) |

## Schema drift

Superseded by `docs/verification/schema-drift.md`, built from read-only catalog queries
against production on 2026-11-29. One earlier guess here was wrong: production's
`users.password` is NOT NULL; the `handle_new_user` signup trigger fills a placeholder.

## 17. Trusting a journey run right after editing client modules

A journey started seconds after editing `client/src/api.js` ran against a Vite dev server
that had not yet picked up the new export, so the recorder's `updateLiveRecordingSession`
call threw (swallowed by the update chain) and `started_at` stayed null while the journey
still passed. Rerunning gave the right result. Journeys now assert the side effect
(`audio-to-notes` checks `started_at`); when a DB result looks wrong right after an edit,
rerun before debugging.

## 18. Failing a passed step because its evidence screenshot failed

`billing-paywall` flaked with `Page.captureScreenshot: Unable to capture screenshot` on the
step that ends by redirecting to Stripe checkout: the post-step screenshot ran mid-navigation.
The harness now retries the capture once and records `screenshot: null` instead of failing a
step whose assertions passed. Don't "fix" this with longer journey waits.
