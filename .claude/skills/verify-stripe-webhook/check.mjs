#!/usr/bin/env node
// Exhaustive delivery-order / concurrency / crash check of the Stripe webhook path.
//
// Runs the REAL processStripeWebhookEvent (supabase/functions/_shared/stripeWebhookCore.mjs)
// and the REAL isPremiumActive (premiumAccess.mjs). The claim/release wrapper, the
// persistence layer and the daily reconcile are faithful mirrors of
// supabase/functions/stripe-webhook/index.ts and reconcile-subscriptions/index.ts.
//
// Every DB statement is a scheduling point: a replay scheduler (stateless model checking)
// enumerates every interleaving of concurrent deliveries of the same event, every
// delivery order of different events, and at most one fault per run at any DB
// statement: a thrown DB error, or the function being killed (timeout / isolate
// crash: no catch, no release). Afterwards Stripe re-sends every event that never got
// a 2xx, then the daily reconcile runs once.
//
//   node .claude/skills/verify-stripe-webhook/check.mjs           # JSON summary vs baseline.json
//   node .claude/skills/verify-stripe-webhook/check.mjs --trace   # also print counterexamples
//   node .claude/skills/verify-stripe-webhook/check.mjs --module <dir>  # check a copy of _shared/
//
// Exit: 0 = violations match baseline.json; 1 = new violation; 2 = a baseline violation is gone.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const args = process.argv.slice(2);
const SHARED = args.includes('--module') ? path.resolve(args[args.indexOf('--module') + 1]) : path.join(ROOT, 'supabase/functions/_shared');
const core = await import(pathToFileURL(path.join(SHARED, 'stripeWebhookCore.mjs')));
const { isPremiumActive } = await import(pathToFileURL(path.join(SHARED, 'premiumAccess.mjs')));
const { claimStripeEvent, STRIPE_EVENT_CLAIM_STALE_MS } = await import(pathToFileURL(path.join(SHARED, 'stripeEventClaimCore.mjs')));

const DAY_S = 86_400;
const NOW_S = Math.floor(Date.now() / 1000);
const quiet = { info() {}, warn() {}, error() {} };

// ---------- scenarios ----------
// stripe: Stripe's own truth when the handlers query it (the scenario has already happened).
// expect(user): what Riven must show after all deliveries + one reconcile.
const checkout = (id, mode, sub) => ({ id, type: 'checkout.session.completed', data: { object: { id: `cs_${id}`, client_reference_id: '7', customer: 'cus_1', subscription: sub, mode } } });
const deleted = (id, sub, endDays) => ({ id, type: 'customer.subscription.deleted', data: { object: { id: sub, customer: 'cus_1', current_period_end: NOW_S + endDays * DAY_S } } });
const invoicePaid = (id, sub) => ({ id, type: 'invoice.paid', data: { object: { customer: 'cus_1', subscription: sub } } });
const SCENARIOS = [
    {
        id: 'new-subscriber', story: 'free user buys the monthly plan',
        user: { subscription_tier: 'free', stripe_customer_id: null },
        events: [checkout('evt_checkout', 'subscription', 'sub_A')],
        stripe: { sessions: { cs_evt_checkout: { payment_status: 'paid', mode: 'subscription', subscription: 'sub_A' } }, subs: { sub_A: { status: 'active', end: 30 } } },
        expect: { premium: true },
    },
    {
        id: 'upgrade-to-lifetime', story: 'monthly subscriber buys lifetime; the lifetime handler cancels sub_A, so Stripe sends subscription.deleted',
        user: { subscription_tier: 'free', stripe_customer_id: null },
        events: [checkout('evt_monthly', 'subscription', 'sub_A'), checkout('evt_lifetime', 'payment', null), deleted('evt_deleted_A', 'sub_A', 20)],
        stripe: { sessions: { cs_evt_monthly: { payment_status: 'paid', mode: 'subscription', subscription: 'sub_A' }, cs_evt_lifetime: { payment_status: 'paid', mode: 'payment', subscription: null } }, subs: { sub_A: { status: 'canceled', end: 20 } } },
        expect: { premium: true, tier: 'lifetime' },
    },
    {
        id: 'lapse-resubscribe', story: 'sub_A ends (deleted), user buys sub_B the same day',
        user: { subscription_tier: 'supporter', stripe_customer_id: 'cus_1', subscription_expires_at: new Date((NOW_S - DAY_S) * 1000).toISOString() },
        events: [deleted('evt_deleted_A', 'sub_A', -1), checkout('evt_checkout_B', 'subscription', 'sub_B')],
        stripe: { sessions: { cs_evt_checkout_B: { payment_status: 'paid', mode: 'subscription', subscription: 'sub_B' } }, subs: { sub_A: { status: 'canceled', end: -1 }, sub_B: { status: 'active', end: 30 } } },
        expect: { premium: true },
    },
    {
        id: 'renewal', story: 'supporter renews; invoice.paid extends the period',
        user: { subscription_tier: 'supporter', stripe_customer_id: 'cus_1', subscription_expires_at: new Date((NOW_S - 3600) * 1000).toISOString() },
        events: [invoicePaid('evt_invoice', 'sub_A')],
        stripe: { sessions: {}, subs: { sub_A: { status: 'active', end: 30 } } },
        expect: { premium: true },
    },
];

// ---------- the world: one users row, stripe_processed_events, Stripe truth ----------
function makeWorld(scenario) {
    const db = {
        user: { id: 7, email: 'u@example.test', role: 'user', simulate_free_tier: false, subscription_expires_at: null, stripe_subscription_id: null, ...structuredClone(scenario.user) },
        processed: new Map(), // stripe_processed_events: event_id -> { status, claimed_at }
        notifications: 0,
    };
    const applied = new Set();
    const truth = structuredClone(scenario.stripe);
    const sub = (id) => (truth.subs[id] ? { id, status: truth.subs[id].status, current_period_end: NOW_S + truth.subs[id].end * DAY_S } : null);
    const stripe = { // Stripe API calls are not scheduling points (they read Stripe's truth)
        checkout: { sessions: { retrieve: async (id) => truth.sessions[id] } },
        subscriptions: {
            retrieve: async (id) => sub(id),
            list: async ({ status }) => ({ data: Object.keys(truth.subs).map(sub).filter((s) => s.status === status) }),
            cancel: async (id) => { if (truth.subs[id]) truth.subs[id].status = 'canceled'; },
        },
        customers: { retrieve: async () => ({ id: 'cus_1', email: db.user.email }) },
    };
    // Clock: concurrent copies share an instant; Stripe's automatic retries come minutes later.
    const clock = { now: Date.now() };
    return { db, stripe, applied, clock };
}

// ---------- replay scheduler ----------
// Every persistence call registers a pending DB statement. The driver picks which pending
// statement runs next (and, while the fault budget lasts, whether it throws or kills its
// request). Choices are replayed from a prefix so the DFS can enumerate all schedules.
const settle = () => new Promise((r) => setImmediate(r));
function makeScheduler(prefix) {
    const taken = [];
    return {
        taken,
        choose(n) { const c = taken.length < prefix.length ? prefix[taken.length] : 0; taken.push({ c, n }); return c; },
    };
}
function nextPrefix(taken) {
    let k = taken.length - 1;
    while (k >= 0 && taken[k].c + 1 >= taken[k].n) k--;
    return k < 0 ? null : [...taken.slice(0, k).map((t) => t.c), taken[k].c + 1];
}

function makeRuntime(world, sched, faultBudget, log) {
    const pending = [];
    let budget = faultBudget;
    const op = (who, label, effect) => new Promise((resolve, reject) => pending.push({ who, label, effect, resolve, reject }));
    const { db } = world;
    const pick = (u) => ({ id: u.id, email: u.email, role: u.role, simulate_free_tier: u.simulate_free_tier, subscription_tier: u.subscription_tier, subscription_expires_at: u.subscription_expires_at });
    // Mirrors supabase/functions/stripe-webhook/index.ts:73-206 (one SQL statement each).
    const persistenceFor = (who) => ({
        updateUserFromCheckout: (p) => op(who, `UPDATE users SET tier=${p.tier}${p.preserveLifetime ? " WHERE tier IS NULL OR tier <> 'lifetime'" : ''}`, () => { // 74-112: update by id, atomic lifetime guard for supporter checkouts
            if (p.preserveLifetime && db.user.subscription_tier === 'lifetime') return 'kept-lifetime';
            Object.assign(db.user, { subscription_tier: p.tier, stripe_customer_id: p.stripeCustomerId, stripe_subscription_id: p.stripeSubscriptionId, subscription_expires_at: p.expiresAt ?? null });
            return true;
        }),
        getUserBillingStateByCustomerId: (c) => op(who, 'SELECT user by customer', () => (db.user.stripe_customer_id === c ? pick(db.user) : null)), // 110-120
        getUserBillingStateByEmail: () => op(who, 'SELECT user by email', () => pick(db.user)), // 122-133
        downgradeUserByCustomerId: (c, exp) => op(who, 'UPDATE users SET tier=free (by customer)', () => { // 135-146
            if (db.user.stripe_customer_id !== c) return null;
            Object.assign(db.user, { subscription_tier: 'free', subscription_expires_at: exp }); return pick(db.user);
        }),
        downgradeUserByEmail: (_e, exp) => op(who, 'UPDATE users SET tier=free (by email)', () => { Object.assign(db.user, { subscription_tier: 'free', subscription_expires_at: exp }); return pick(db.user); }), // 148-160
        refreshSubscriptionExpiry: (p) => op(who, 'UPDATE users SET expires_at (supporter only)', () => { // 162-178
            if (db.user.stripe_customer_id === p.stripeCustomerId && db.user.subscription_tier === 'supporter') Object.assign(db.user, { subscription_expires_at: p.expiresAt, stripe_subscription_id: p.stripeSubscriptionId });
        }),
        createUserNotification: () => op(who, 'INSERT notification', () => { db.notifications++; }), // 180-205
    });
    // Mirrors claimStore in stripe-webhook/index.ts (one SQL statement each); the claim
    // decision itself is the REAL claimStripeEvent.
    const storeFor = (who) => ({
        insertProcessing: (id, at) => op(who, "claim INSERT 'processing' ON CONFLICT DO NOTHING", () => {
            if (db.processed.has(id)) return false;
            db.processed.set(id, { status: 'processing', claimed_at: at }); return true;
        }),
        read: (id) => op(who, 'SELECT claim', () => (db.processed.has(id) ? { ...db.processed.get(id) } : null)),
        takeOver: (id, prev, at) => op(who, 'UPDATE claim SET claimed_at (CAS on stale processing row)', () => {
            const row = db.processed.get(id);
            if (!row || row.status !== 'processing' || row.claimed_at !== prev) return false;
            row.claimed_at = at; return true;
        }),
        markDone: (id) => op(who, "UPDATE claim SET status='done'", () => { const row = db.processed.get(id); if (row) row.status = 'done'; }),
        release: (id, at) => op(who, 'DELETE own processing claim', () => {
            const row = db.processed.get(id);
            if (row && row.status === 'processing' && row.claimed_at === at) db.processed.delete(id);
        }),
    });
    // Mirrors the request handler in stripe-webhook/index.ts (claim, process, release on error, mark done).
    async function deliver(event, who) {
        const store = storeFor(who);
        try {
            const claim = await claimStripeEvent({ eventId: event.id, store, now: world.clock.now });
            if (claim.outcome === 'duplicate') return { status: 200, note: 'duplicate' };
            if (claim.outcome === 'busy') return { status: 409, note: 'busy' };
            try {
                await core.processStripeWebhookEvent({ event, stripe: world.stripe, persistence: persistenceFor(who), logger: quiet });
                world.applied.add(event.id);
            } catch (error) {
                await store.release(event.id, claim.claimedAt).catch(() => {});
                throw error;
            }
            await store.markDone(event.id);
            return { status: 200 };
        } catch {
            return { status: 500 };
        }
    }
    async function drive() {
        await settle();
        while (pending.length) {
            const kinds = budget > 0 ? 3 : 1;
            const c = sched.choose(pending.length * kinds);
            const p = pending.splice(Math.floor(c / kinds), 1)[0];
            const mode = c % kinds; // 0 ok, 1 throw, 2 kill
            if (mode === 0) { log.push(`${p.who}: ${p.label}`); p.resolve(p.effect()); }
            else if (mode === 1) { budget--; log.push(`${p.who}: ${p.label} -> DB error (statement not applied)`); p.reject(new Error('transient db error')); }
            else { budget--; log.push(`${p.who}: killed (function timeout) before: ${p.label}`); }
            await settle();
        }
    }
    return { deliver, drive };
}

// Mirrors reconcile-subscriptions/index.ts: batch = supporter rows with null/past expiry
// (245-254); reconcileUser re-queries Stripe (143-190).
async function reconcile(world) {
    const u = world.db.user;
    if (u.subscription_tier !== 'supporter') return 'skipped (not supporter)';
    if (u.subscription_expires_at && Date.parse(u.subscription_expires_at) > Date.now()) return 'skipped (not expired)';
    const active = (await world.stripe.subscriptions.list({ status: 'active' })).data[0];
    if (active) { u.subscription_expires_at = new Date(active.current_period_end * 1000).toISOString(); return 'refreshed expiry'; }
    u.subscription_tier = 'free'; return 'downgraded to free';
}

function* permutations(xs) {
    if (xs.length <= 1) { yield xs; return; }
    for (let i = 0; i < xs.length; i++) for (const rest of permutations([...xs.slice(0, i), ...xs.slice(i + 1)])) yield [xs[i], ...rest];
}

// One run: units in `order`; unit `dup` gets two concurrent deliveries (Stripe re-sent it
// while the first attempt was still running). Then Stripe retries anything without 2xx.
async function runOnce(scenario, order, dup, sched) {
    const world = makeWorld(scenario);
    const log = [];
    const rt = makeRuntime(world, sched, 1, log);
    const acked = new Set();
    for (const idx of order) {
        const ev = scenario.events[idx];
        const copies = idx === dup ? 2 : 1;
        log.push(`-- Stripe delivers ${ev.id} (${ev.type})${copies === 2 ? ' twice, concurrently' : ''}`);
        const results = [];
        for (let c = 0; c < copies; c++) rt.deliver(ev, `${ev.id}#${c + 1}`).then((r) => { results.push(r); if (r.status === 200) acked.add(ev.id); });
        await rt.drive();
        await settle();
        log.push(`   responses: ${results.map((r) => r.status + (r.note ? ` ${r.note}` : '')).join(', ') || 'none (killed)'}`);
    }
    for (let round = 0; round < 2; round++) {
        world.clock.now += 5 * 60_000; // Stripe's first retries come minutes apart (> STRIPE_EVENT_CLAIM_STALE_MS)
        for (const ev of scenario.events) {
            if (acked.has(ev.id)) continue;
            log.push(`-- Stripe automatic retry of ${ev.id}`);
            const r = await (async () => { const p = rt.deliver(ev, `${ev.id}#retry`); await rt.drive(); return p; })();
            if (r.status === 200) acked.add(ev.id);
            log.push(`   response: ${r.status}${r.note ? ` ${r.note}` : ''}`);
        }
    }
    log.push(`-- daily reconcile: ${await reconcile(world)}`);
    return { world, log, acked };
}

const PROPERTIES = {
    'S1-paid-user-has-premium': {
        says: 'After every delivery has been acknowledged and reconcile ran, a user who paid has premium.',
        check: (sc, w) => (sc.expect.premium && !isPremiumActive(w.db.user) ? `user has no premium (tier ${w.db.user.subscription_tier})` : null),
    },
    'S2-lifetime-never-lost': {
        says: 'A user who bought lifetime ends on tier lifetime whatever order Stripe delivers in.',
        check: (sc, w) => (sc.expect.tier === 'lifetime' && w.db.user.subscription_tier !== 'lifetime' ? `lifetime buyer ends on tier ${w.db.user.subscription_tier}` : null),
    },
    'S3-acked-event-was-applied': {
        says: 'Stripe only gets a 2xx for an event that was fully processed (no event is acknowledged and lost).',
        check: (sc, w, r) => { const lost = [...r.acked].filter((id) => !w.applied.has(id)); return lost.length ? `Stripe got 2xx for ${lost.join(', ')} but it was never processed; Stripe will not send it again` : null; },
    },
};

async function check() {
    const failures = new Map();
    let runs = 0;
    for (const sc of SCENARIOS) {
        const idxs = sc.events.map((_, i) => i);
        for (const order of permutations(idxs)) {
            for (const dup of [-1, ...idxs]) {
                let prefix = [];
                while (prefix) {
                    const sched = makeScheduler(prefix);
                    const r = await runOnce(sc, order, dup, sched);
                    runs++;
                    for (const [pid, p] of Object.entries(PROPERTIES)) {
                        const msg = p.check(sc, r.world, r);
                        if (!msg) continue;
                        const key = `${pid} | ${sc.id}`;
                        const prev = failures.get(key);
                        const fault = r.log.some((l) => l.includes('DB error')) ? 'db-error' : r.log.some((l) => l.includes('killed')) ? 'killed' : 'no-fault';
                        const byFault = { ...(prev?.byFault || {}) };
                        if (!byFault[fault] || r.log.length < byFault[fault].length) byFault[fault] = r.log;
                        if (!prev || r.log.length < prev.log.length) failures.set(key, { pid, scenario: sc.id, story: sc.story, msg, log: r.log, count: (prev?.count || 0) + 1, byFault });
                        else { prev.count++; prev.byFault = byFault; }
                    }
                    prefix = nextPrefix(sched.taken);
                }
            }
        }
    }
    return { failures, runs };
}

const started = Date.now();
const { failures, runs } = await check();
const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8')).knownViolations;
const found = [...failures.keys()].sort();
const summary = {
    checker: 'verify-stripe-webhook',
    realCode: ['supabase/functions/_shared/stripeWebhookCore.mjs processStripeWebhookEvent', 'supabase/functions/_shared/premiumAccess.mjs isPremiumActive'],
    realCodeAlso: 'supabase/functions/_shared/stripeEventClaimCore.mjs claimStripeEvent (stale window ' + STRIPE_EVENT_CLAIM_STALE_MS + ' ms)',
    mirrors: ['stripe-webhook/index.ts claimStore, persistence, handler (claim -> process -> release on error -> mark done)', 'reconcile-subscriptions/index.ts 143-190, 245-254'],
    bound: `${SCENARIOS.length} scenarios; every delivery order of distinct events; no event or exactly one event delivered twice concurrently; at most one fault (DB error or kill) at any DB statement; then up to 2 Stripe retry rounds and one reconcile`,
    statesExplored: runs,
    invariants: Object.entries(PROPERTIES).map(([id, p]) => ({ id, says: p.says, holds: !found.some((k) => k.startsWith(id)) })),
    violations: found.map((k) => { const f = failures.get(k); return { id: f.pid, scenario: f.scenario, story: f.story, failingSchedules: f.count, result: f.msg, trace: f.log, shortestTraceByFault: f.byFault }; }),
    baseline: { new: found.filter((k) => !baseline.includes(k)), fixed: baseline.filter((k) => !failures.has(k)) },
    ms: Date.now() - started,
};
if (args.includes('--trace')) for (const v of summary.violations) console.error(`\n${v.id} | ${v.scenario}: ${v.result}\n  ${v.trace.join('\n  ')}`);
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.baseline.new.length ? 1 : summary.baseline.fixed.length ? 2 : 0);
