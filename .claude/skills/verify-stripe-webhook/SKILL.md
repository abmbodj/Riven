---
name: verify-stripe-webhook
description: Exhaustively checks that Stripe webhook deliveries (any order, concurrent duplicate deliveries, a DB error or a killed function at any statement, Stripe retries) plus the daily reconcile leave Riven web premium access correct, by running the real processStripeWebhookEvent and isPremiumActive under a replay scheduler with the real two-phase stripe_processed_events claim (claimStripeEvent) and its store mirrored. Use before merging changes to stripeWebhookCore.mjs, premiumAccess.mjs, stripe-webhook/index.ts or reconcile-subscriptions/index.ts, or when asked whether a web subscriber can lose Pro or a lifetime buyer can be downgraded.
---

# verify-stripe-webhook

## The promise

**After Stripe has delivered every event for a customer, in whatever order, concurrently
or retried, and even if one function invocation errored or was killed mid-way, and the
daily reconcile has run, the user has premium exactly when they paid for it, and a
lifetime buyer stays lifetime.**

## Run it

```bash
node .claude/skills/verify-stripe-webhook/check.mjs            # ~0.3 s, JSON vs baseline.json
node .claude/skills/verify-stripe-webhook/check.mjs --trace    # print counterexamples
node .claude/skills/verify-stripe-webhook/check.mjs --module <dir>   # check a copy of _shared/
```

Exit 0 = matches baseline; 1 = new violation; 2 = a baseline violation is gone.

## How it checks

- **Real code**: `processStripeWebhookEvent` (`_shared/stripeWebhookCore.mjs`),
  `claimStripeEvent` (`_shared/stripeEventClaimCore.mjs`, the two-phase claim decision)
  and `isPremiumActive` (`_shared/premiumAccess.mjs`), imported directly.
- **Mirrors**: the handler in `stripe-webhook/index.ts` (claim -> process -> release own
  claim on caught error -> mark done; `busy` -> 409), its `claimStore` (insert
  'processing', read, compare-and-set take-over, mark done, release; one SQL statement
  each), the persistence object (one statement each), and the reconcile rule
  `reconcile-subscriptions/index.ts` 143-190 / 245-254.
- **Time**: concurrent copies of a delivery share one instant; each Stripe retry round
  comes 5 minutes later, past the 60 s stale window, so a killed attempt's claim is taken
  over by the retry.
- **Replay scheduler** (stateless model checking): every persistence call is a pending
  DB statement; the driver chooses which runs next and, once per run, may make it throw
  (transient DB error) or kill its request (function timeout: no catch, no release).
  DFS over all choice sequences.
- **Stripe behavior**: distinct events in every order; no event or exactly one event
  delivered twice concurrently (Stripe re-sent while the first attempt was still
  running); afterwards every event without a 2xx is re-sent (up to 2 rounds).
- Scenarios: `new-subscriber`, `upgrade-to-lifetime`, `lapse-resubscribe`, `renewal`.

| Property | Statement |
|---|---|
| `S1-paid-user-has-premium` | A user who paid has premium after all deliveries and reconcile. |
| `S2-lifetime-never-lost` | A lifetime buyer ends on tier `lifetime`. |
| `S3-acked-event-was-applied` | Stripe only gets a 2xx for an event that was fully processed. |

## Known findings (baseline.json)

None. Fixed on 2026-11-29 (the checker listed every entry under `baseline.fixed`):

1. **Claim without completion lost the event** (`S3`, all scenarios; `S1 | new-subscriber`).
   The one-phase claim row was written before processing, so a killed attempt (or a
   concurrent duplicate answered `200 duplicate` before the first attempt errored and
   released) left Stripe with a 2xx for an event that was never applied. Fixed by the
   two-phase claim (`processing` -> `done`, stale take-over, 409 while busy), migration
   `20261129150000_stripe_event_two_phase_claim.sql`.
2. **Stale subscription checkout overwrote lifetime** (`S1`/`S2 | upgrade-to-lifetime`).
   A monthly `checkout.session.completed` (re)delivered after the lifetime checkout set
   `supporter`; the later `subscription.deleted` then downgraded to `free`. Fixed by
   `preserveLifetime` on supporter checkouts (atomic `subscription_tier <> 'lifetime'`
   guard in `updateUserFromCheckout`).

What-if (mutation) runs that bring them back: make `claimStripeEvent` treat any existing
row as a duplicate (all 7), or pass `preserveLifetime: false` (`S1`/`S2 | upgrade-to-lifetime`).

## Scope and limits

Not covered: signature verification, `cancelOtherSubscriptions` side effects on other
events, email fallback matching more than one user, notifications, the 7-day cleanup of
claim rows, RevenueCat (see `verify-entitlements`). A live attempt slower than the 60 s
stale window can be taken over and both attempts apply the event; the user-row writes are
idempotent for the same event, so only a duplicate notification can result (not modeled). Stripe API calls are not scheduling
points and return Stripe's final truth.

## Coverage record

| Check part | Real code |
|---|---|
| imported | `_shared/stripeWebhookCore.mjs`, `_shared/stripeEventClaimCore.mjs`, `_shared/premiumAccess.mjs` |
| `makeRuntime.deliver` | `stripe-webhook/index.ts` request handler |
| `storeFor` | `stripe-webhook/index.ts` `claimStore` |
| `persistenceFor` | `stripe-webhook/index.ts` `persistence` |
| `reconcile` | `reconcile-subscriptions/index.ts` 143-190, 245-254 |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- supabase/functions/_shared/stripeWebhookCore.mjs supabase/functions/_shared/stripeEventClaimCore.mjs supabase/functions/_shared/premiumAccess.mjs supabase/functions/stripe-webhook/index.ts supabase/functions/reconcile-subscriptions/index.ts
```
