// Two-phase claim of a Stripe event id (stripe_processed_events), shared by the
// stripe-webhook edge function and the verify-stripe-webhook checker.
//
// States of a row: absent -> processing -> done; processing -> absent on a handled error.
// A 'processing' row whose claim is older than STRIPE_EVENT_CLAIM_STALE_MS belongs to an
// attempt that was killed (or is far slower than any real one): the next delivery takes
// it over with a compare-and-set on claimed_at, so exactly one taker wins.
//
// store (one SQL statement each):
//   insertProcessing(eventId, claimedAtIso) -> boolean   inserted a new 'processing' row
//   read(eventId) -> { status, claimed_at } | null
//   takeOver(eventId, previousClaimedAt, claimedAtIso) -> boolean   CAS on a processing row
//   markDone(eventId) -> void
//   release(eventId, claimedAtIso) -> void   delete our own processing claim

export const STRIPE_EVENT_CLAIM_STALE_MS = 60_000;

/**
 * @returns {Promise<{ outcome: 'claimed', claimedAt: string } | { outcome: 'duplicate' } | { outcome: 'busy' }>}
 */
export async function claimStripeEvent({ eventId, store, now = Date.now(), staleMs = STRIPE_EVENT_CLAIM_STALE_MS }) {
  const claimedAt = new Date(now).toISOString();
  if (await store.insertProcessing(eventId, claimedAt)) return { outcome: 'claimed', claimedAt };

  const row = await store.read(eventId);
  if (!row) {
    // Released between our insert and read: one more insert attempt, else let Stripe retry.
    return (await store.insertProcessing(eventId, claimedAt)) ? { outcome: 'claimed', claimedAt } : { outcome: 'busy' };
  }
  if (row.status === 'done') return { outcome: 'duplicate' };

  const claimedMs = Date.parse(row.claimed_at);
  if (Number.isFinite(claimedMs) && now - claimedMs < staleMs) return { outcome: 'busy' };

  return (await store.takeOver(eventId, row.claimed_at, claimedAt)) ? { outcome: 'claimed', claimedAt } : { outcome: 'busy' };
}
