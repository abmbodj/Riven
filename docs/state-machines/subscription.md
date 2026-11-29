# Subscribe / cancel (web Stripe + iOS RevenueCat)

Entitlement is `users.subscription_tier` + `subscription_expires_at`, read by
`_shared/premiumAccess.mjs` `isPremiumActive`. Writers: `stripe-webhook`,
`revenuecat-webhook`, `sync-revenuecat`, `reconcile-subscriptions` (daily, only
`supporter` rows with null/past expiry).

```mermaid
stateDiagram-v2
    [*] --> Free
    state Intake {
        [*] --> Claim
        Claim --> Duplicate: [row status = done] / 200
        Claim --> Busy: [row processing, claimed < 60 s ago] / 409, Stripe retries later
        Claim --> Processing: insert won, or CAS take-over of a stale processing row
        Processing --> Done: processStripeWebhookEvent ok / status = done, 200
        Processing --> Released: caught error / delete own claim, 500, Stripe retries
        Processing --> Stale: function killed / row stays processing
        Stale --> Processing: Stripe retry after 60 s takes over
    }
    note right of Intake
        Two-phase claim (stripeEventClaimCore.mjs, 2026-11-29). Before it, a
        killed attempt left the claim and every retry got Duplicate 200
        (verify-stripe-webhook S3, now holds).
    end note
    Free --> Supporter: checkout.session.completed [paid, mode=subscription] / tier, expires_at = period end
    Free --> Lifetime: checkout.session.completed [paid, mode=payment] / cancel active subs
    Supporter --> Supporter: invoice.paid / refresh expires_at
    Supporter --> Supporter: customer.subscription.updated [cancel_at_period_end] / no-op
    Supporter --> Free: customer.subscription.deleted [not lifetime, no other active sub]
    Supporter --> Free: reconcile [expired at provider]
    Supporter --> Lifetime: lifetime checkout
    Lifetime --> Lifetime: stale subscription checkout delivered late / kept (WHERE tier <> lifetime)
    note left of Lifetime
        Stripe S1/S2 fixed 2026-11-29. RevenueCat events can still overwrite
        lifetime (verify-entitlements P3).
    end note
    Supporter --> Free: RC EXPIRATION retried after re-purchase (verify-entitlements P1)
```
