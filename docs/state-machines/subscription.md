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
        Claim --> Duplicate: [stripe_processed_events row exists] / 200
        Claim --> Processing: insert won
        Processing --> Acked: processStripeWebhookEvent ok / 200
        Processing --> Released: caught error / delete claim, 500, Stripe retries
        Processing --> Orphaned: function killed / claim stays
    }
    note right of Intake
        UNSAFE (verify-stripe-webhook S3): Orphaned -> retry -> Duplicate
        acknowledges an event that was never applied. Also: retry #2 gets
        Duplicate 200 while #1 later fails and releases.
    end note
    Free --> Supporter: checkout.session.completed [paid, mode=subscription] / tier, expires_at = period end
    Free --> Lifetime: checkout.session.completed [paid, mode=payment] / cancel active subs
    Supporter --> Supporter: invoice.paid / refresh expires_at
    Supporter --> Supporter: customer.subscription.updated [cancel_at_period_end] / no-op
    Supporter --> Free: customer.subscription.deleted [not lifetime, no other active sub]
    Supporter --> Free: reconcile [expired at provider]
    Supporter --> Lifetime: lifetime checkout
    Lifetime --> Supporter: stale subscription checkout delivered late (blind update)
    note left of Lifetime
        UNSAFE (S1/S2 upgrade-to-lifetime): the lifetime guard exists only
        on subscription.deleted. RevenueCat events also overwrite lifetime
        (verify-entitlements P3).
    end note
    Supporter --> Free: RC EXPIRATION retried after re-purchase (verify-entitlements P1)
```
