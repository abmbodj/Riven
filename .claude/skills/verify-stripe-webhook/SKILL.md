---
name: verify-stripe-webhook
description: Exhaustively checks that Stripe webhook deliveries (any order, concurrent duplicate deliveries, a DB error or a killed function at any statement, Stripe retries) plus the daily reconcile leave Riven web premium access correct, by running the real processStripeWebhookEvent and isPremiumActive under a replay scheduler with the stripe_processed_events claim/release wrapper mirrored. Use before merging changes to stripeWebhookCore.mjs, premiumAccess.mjs, stripe-webhook/index.ts or reconcile-subscriptions/index.ts, or when asked whether a web subscriber can lose Pro or a lifetime buyer can be downgraded.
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

- **Real code**: `processStripeWebhookEvent` (`_shared/stripeWebhookCore.mjs`) and
  `isPremiumActive` (`_shared/premiumAccess.mjs`), imported directly.
- **Mirrors**: the handler wrapper `stripe-webhook/index.ts:251-274` (claim -> process ->
  release on caught error), `claimEvent` 45-54 (INSERT ... ON CONFLICT DO NOTHING),
  `releaseEvent` 57-60, the persistence object 73-206 (one SQL statement each), and the
  reconcile rule `reconcile-subscriptions/index.ts` 143-190 / 245-254.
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

1. **Claim without completion loses the event** (`S3`, all scenarios; `S1 | new-subscriber`).
   (a) The function is killed after `claimEvent` (timeout): the claim row stays, Stripe's
   retry gets `200 duplicate`, the purchase is never applied. (b) Delivery #1 claims,
   Stripe's concurrent retry #2 gets `200 duplicate`, #1 then hits a DB error and
   releases, too late: Stripe already has its 2xx. Reconcile only revisits `supporter`
   rows, so a paying user stays `free`.
2. **Stale subscription checkout overwrites lifetime** (`S1`/`S2 | upgrade-to-lifetime`,
   no fault needed). If the monthly `checkout.session.completed` is (re)delivered after
   the lifetime checkout, `updateUserFromCheckout` blindly sets `supporter`; the
   subsequent `customer.subscription.deleted` for the cancelled monthly sub downgrades to
   `free`. The lifetime guard exists only in the deleted branch.

## Scope and limits

Not covered: signature verification, `cancelOtherSubscriptions` side effects on other
events, email fallback matching more than one user, notifications, the 7-day cleanup of
claim rows, RevenueCat (see `verify-entitlements`). Stripe API calls are not scheduling
points and return Stripe's final truth.

## Coverage record

| Check part | Real code |
|---|---|
| imported | `_shared/stripeWebhookCore.mjs`, `_shared/premiumAccess.mjs` |
| `makeRuntime.deliver` | `stripe-webhook/index.ts` 45-60, 251-274 |
| `persistenceFor` | `stripe-webhook/index.ts` 73-206 |
| `reconcile` | `reconcile-subscriptions/index.ts` 143-190, 245-254 |

**Sync commit: `a2da44d`.**

```bash
git log --oneline a2da44d..HEAD -- supabase/functions/_shared/stripeWebhookCore.mjs supabase/functions/_shared/premiumAccess.mjs supabase/functions/stripe-webhook/index.ts supabase/functions/reconcile-subscriptions/index.ts
```
