import { describe, expect, it } from 'vitest';

import { claimStripeEvent, STRIPE_EVENT_CLAIM_STALE_MS } from '../../supabase/functions/_shared/stripeEventClaimCore.mjs';

// In-memory stripe_processed_events with the same one-statement semantics as claimStore
// in supabase/functions/stripe-webhook/index.ts.
const makeStore = (rows = {}) => {
    const table = new Map(Object.entries(rows));
    return {
        table,
        async insertProcessing(id, at) { if (table.has(id)) return false; table.set(id, { status: 'processing', claimed_at: at }); return true; },
        async read(id) { return table.has(id) ? { ...table.get(id) } : null; },
        async takeOver(id, prev, at) {
            const row = table.get(id);
            if (!row || row.status !== 'processing' || row.claimed_at !== prev) return false;
            row.claimed_at = at; return true;
        },
    };
};

const T0 = Date.parse('2026-11-29T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

describe('claimStripeEvent (two-phase Stripe event claim)', () => {
    it('claims a new event as processing', async () => {
        const store = makeStore();
        await expect(claimStripeEvent({ eventId: 'evt_1', store, now: T0 })).resolves.toEqual({ outcome: 'claimed', claimedAt: iso(T0) });
        expect(store.table.get('evt_1')).toEqual({ status: 'processing', claimed_at: iso(T0) });
    });

    it('reports a done event as a duplicate', async () => {
        const store = makeStore({ evt_1: { status: 'done', claimed_at: iso(T0 - 3_600_000) } });
        await expect(claimStripeEvent({ eventId: 'evt_1', store, now: T0 })).resolves.toEqual({ outcome: 'duplicate' });
    });

    it('reports a fresh processing claim as busy (Stripe retries later)', async () => {
        const store = makeStore({ evt_1: { status: 'processing', claimed_at: iso(T0 - 5_000) } });
        await expect(claimStripeEvent({ eventId: 'evt_1', store, now: T0 })).resolves.toEqual({ outcome: 'busy' });
        expect(store.table.get('evt_1').claimed_at).toBe(iso(T0 - 5_000));
    });

    it('takes over a stale processing claim left by a killed attempt', async () => {
        const store = makeStore({ evt_1: { status: 'processing', claimed_at: iso(T0 - STRIPE_EVENT_CLAIM_STALE_MS) } });
        await expect(claimStripeEvent({ eventId: 'evt_1', store, now: T0 })).resolves.toEqual({ outcome: 'claimed', claimedAt: iso(T0) });
        expect(store.table.get('evt_1')).toEqual({ status: 'processing', claimed_at: iso(T0) });
    });

    it('lets only one of two concurrent take-overs win', async () => {
        const store = makeStore({ evt_1: { status: 'processing', claimed_at: iso(T0 - 120_000) } });
        const results = await Promise.all([
            claimStripeEvent({ eventId: 'evt_1', store, now: T0 }),
            claimStripeEvent({ eventId: 'evt_1', store, now: T0 + 1 }),
        ]);
        expect(results.map((r) => r.outcome).sort()).toEqual(['busy', 'claimed']);
    });

    it('claims again when the row was released between insert and read', async () => {
        const store = makeStore();
        let first = true;
        const racing = { ...store, async insertProcessing(id, at) { if (first) { first = false; return false; } return store.insertProcessing(id, at); }, read: async () => null };
        await expect(claimStripeEvent({ eventId: 'evt_1', store: racing, now: T0 })).resolves.toEqual({ outcome: 'claimed', claimedAt: iso(T0) });
    });
});
