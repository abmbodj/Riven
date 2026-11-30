#!/usr/bin/env node
// Exhaustive interleaving check of the ai_jobs lifecycle for a durable lecture
// enhancement (note_enhancement with a recording session) and for a plain generation job:
//   create-ai-job -> run-ai-job worker(s) -> Deepgram callback -> run-ai-job again ->
//   completed, with the retry-ai-jobs cron (stale reclaim, 24 h expiry, retry dispatch)
//   running at any moment, workers killed between statements, dispatches lost, and the
//   Deepgram callback arriving early, late or twice.
//
// Real code driven: supabase/functions/_shared/audioJobRecoveryCore.mjs shouldReclaimAudioJob
// and supabase/functions/_shared/aiJobRetryCore.mjs buildAiJobRetrySchedule /
// isRetryableAiJobError. The handlers themselves (Deno .ts with remote imports) are
// modeled one SQL statement per step, each citing its file:line.
//
//   node .claude/skills/verify-ai-jobs/check.mjs          # JSON summary vs baseline.json
//   node .claude/skills/verify-ai-jobs/check.mjs --trace  # also print counterexamples
//
// Exit: 0 = violations match baseline.json; 1 = new violation; 2 = a baseline violation is gone.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const SHARED = path.join(ROOT, 'supabase/functions/_shared');
const { shouldReclaimAudioJob, AUDIO_CALLBACK_WAIT_MS } = await import(pathToFileURL(path.join(SHARED, 'audioJobRecoveryCore.mjs')));
const { buildAiJobRetrySchedule, isRetryableAiJobError } = await import(pathToFileURL(path.join(SHARED, 'aiJobRetryCore.mjs')));
const { planAiJobMaintenance } = await import(pathToFileURL(path.join(SHARED, 'aiJobMaintenanceCore.mjs')));
const LIVE = new Set(['running', 'streaming', 'saving']);

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 1);
const iso = (m) => (m == null ? null : new Date(T0 + m * MIN).toISOString());
const DAY_M = 24 * 60;
const CALLBACK_WAIT_M = AUDIO_CALLBACK_WAIT_MS / MIN; // 20
const HORIZON_M = 42; // time advances in 21-minute steps: 0, 21, 42 (each step exceeds the 5 min stale and 20 min callback windows)
const MAX_WORKERS = 3; // run-ai-job invocations per run (bound)
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const PROVIDER_ERROR = Object.assign(new Error('fetch failed: upstream overloaded'), { status: 503 });

// ---------- worker program: run-ai-job/index.ts + processNoteEnhancementJob ----------
// Every reporter write (aiJobs.ts createJobReporter persist) is conditional: it matches only
// while the row still carries this worker's claim_id and a live status. Otherwise it
// matches nothing and the worker stops (AI_JOB_OWNERSHIP_LOST). The flags below record
// any write that would still break ownership, finality or a stored transcript.
function blindWrite(s, w, { status, stage, deadline, why }) {
    const db = s.db;
    if (db.owner !== w.id || !LIVE.has(db.status)) return false; // ownership lost: nothing written
    if (TERMINAL.has(db.status) && status && status !== db.status) s.flags.resurrect = s.flags.resurrect || `${db.status} job rewritten to ${status} by worker ${w.id} ("${why}")`;
    if (stage !== undefined) w.local.stage = stage;
    if (deadline !== undefined) w.local.deadline = deadline;
    if (db.stage === 'transcript_ready' && w.local.stage !== 'transcript_ready' && s.kind === 'note_enhancement') {
        s.flags.lostTranscript = s.flags.lostTranscript || `callback stored the transcript (stage transcript_ready), then worker ${w.id} overwrote recovery.stage with "${w.local.stage}" ("${why}")`;
    }
    if (status) db.status = status;
    db.stage = w.local.stage; db.deadline = w.local.deadline; db.hb = w.local.hb; db.tokenGen = w.local.tokenGen;
    db.lastWrite = s.now; db.rev++;
    return true;
}
const lost = (label) => [null, `${label} -> ownership lost (row moved on), worker stops`];

const NOTE_STEPS = {
    // run-ai-job/index.ts:56-60 SELECT * FROM ai_jobs
    LOAD: (s, w) => { w.local.snap = { status: s.db.status, nextAt: s.db.nextAt, rev: s.db.rev }; return ['CLAIM', 'SELECT ai_jobs row']; },
    // 73-82 status guards; 84-94 claim: UPDATE SET status=running WHERE status='queued'
    CLAIM: (s, w) => {
        const snap = w.local.snap;
        if (TERMINAL.has(snap.status)) return [null, `skip: job already ${snap.status}`];
        if (snap.status !== 'queued') return [null, 'skip: already_claimed'];
        if (snap.nextAt != null && snap.nextAt > s.now) return [null, 'skip: retry_not_due'];
        // claim CAS: WHERE status='queued' AND updated_at=<read>; stamps result_payload.claim_id
        if (s.db.status !== 'queued') return [null, 'claim_lost (CAS failed)'];
        if (s.db.rev !== snap.rev) { // row changed but still queued: re-read and retry (3 attempts)
            w.local.claimTries = (w.local.claimTries || 1) + 1;
            if (w.local.claimTries > 3) return [null, 'claim_lost (CAS failed 3 times)'];
            w.local.snap = { status: s.db.status, nextAt: s.db.nextAt, rev: s.db.rev };
            return ['CLAIM', 'claim CAS missed (row changed): re-read, retry'];
        }
        s.db.status = 'running'; s.db.nextAt = null; s.db.owner = w.id; s.db.lastWrite = s.now; s.db.rev++;
        Object.assign(w.local, { stage: s.db.stage, deadline: s.db.deadline, hb: s.db.hb, tokenGen: s.db.tokenGen, attempts: s.db.attempts, retryUntil: s.db.retryUntil });
        return [s.kind === 'note_enhancement' ? 'ACCEPT' : 'DRAFT', 'claim: UPDATE status=running WHERE status=queued -> won'];
    },
    // aiJobProcessors.ts:1233 markRunning('accepted', 5); 1245 update('processing_media', 18, ...)
    ACCEPT: (s, w) => (blindWrite(s, w, { status: 'running', why: 'markRunning accepted 5%' }) ? ['P18', 'markRunning("accepted", 5%)'] : lost('markRunning("accepted")')),
    P18: (s, w) => (blindWrite(s, w, { why: 'update 18% Preparing timestamped class transcript' }) ? ['RECOVER', 'update(18% "Preparing timestamped class transcript")'] : lost('update(18%)')),
    // recoverDurableRecordingTranscript (aiJobProcessors.ts:250-386): 275 transcript_ready -> skip;
    // else 306-317 new callback token + markRunning(stage submitting, deadline now+20m)
    RECOVER: (s, w) => {
        if (w.local.stage === 'transcript_ready') return ['DRAFT', 'transcript already recovered: continue to drafting'];
        w.local.tokenGen = (s.tokenGens = Math.min(s.tokenGens + 1, 3));
        w.local.hb = s.now;
        if (!blindWrite(s, w, { status: 'running', stage: 'submitting', deadline: s.now + CALLBACK_WAIT_M, why: 'markRunning submitting_transcript 12%' })) return lost('markRunning(submitting)');
        return ['SUBMIT', 'markRunning(12%, recovery.stage=submitting_transcript, new token, deadline +20m)'];
    },
    // 361-373 submitDeepgramRecordingForCallback: Deepgram accepts and will POST the callback later
    SUBMIT: (s, w) => { s.callbacks.push({ gen: w.local.tokenGen, pc: 'READ', snap: null }); return ['AWAIT', 'Deepgram accepted audio (callback will arrive later)']; },
    // 374-384 markRunning(32%, stage awaiting_callback); returns { deferred: true }
    AWAIT: (s, w) => { w.local.hb = s.now; return blindWrite(s, w, { status: 'running', stage: 'awaiting_callback', why: 'markRunning awaiting_callback 32%' }) ? [null, 'markRunning(32%, recovery.stage=awaiting_callback) and return deferred'] : lost('markRunning(awaiting_callback)'); },
    // drafting / streaming (aiJobProcessors.ts:607 markStreaming); provider errors are possible
    DRAFT: (s, w, choice) => {
        if (choice === 'error') return ['ERROR', 'LLM provider returns 503'];
        return blindWrite(s, w, { status: 'streaming', why: 'markStreaming draft preview' }) ? ['SAVE', 'markStreaming(draft preview)'] : lost('markStreaming');
    },
    SAVE: (s, w) => (blindWrite(s, w, { status: 'saving', why: 'markSaving' }) ? ['DONE', 'markSaving(final_doc, note_persisted)'] : lost('markSaving')),
    DONE: (s, w) => { if (!blindWrite(s, w, { status: 'completed', why: 'complete' })) return lost('complete()'); s.db.owner = null; return [null, 'complete()']; },
    // run-ai-job/index.ts:106-144: retryable -> blind UPDATE to queued with backoff; else reporter.fail
    ERROR: (s, w) => {
        const sched = s.kind === 'note_enhancement' && isRetryableAiJobError(PROVIDER_ERROR)
            ? buildAiJobRetrySchedule({ createdAt: iso(0), retryUntil: iso(w.local.retryUntil), attemptCount: w.local.attempts, now: new Date(T0 + s.now * MIN) })
            : null;
        if (sched) {
            // run-ai-job retry write: WHERE claim_id = ours AND status IN live
            if (s.db.owner !== w.id || !LIVE.has(s.db.status)) return lost('retry re-queue');
            Object.assign(s.db, { status: 'queued', attempts: Math.min(sched.attemptCount, 3), nextAt: (Date.parse(sched.nextAttemptAt) - T0) / MIN, retryUntil: (Date.parse(sched.retryUntil) - T0) / MIN, owner: null, lastWrite: s.now, rev: s.db.rev + 1 });
            return [null, `retry scheduled: queued, attempt_count=${sched.attemptCount}, next_attempt_at=+${Math.round((Date.parse(sched.nextAttemptAt) - T0) / MIN)}m`];
        }
        if (!blindWrite(s, w, { status: 'failed', why: 'reporter.fail' })) return lost('reporter.fail');
        s.db.owner = null;
        return [null, 'reporter.fail -> failed'];
    },
};

// ---------- Deepgram callback: deepgram-transcription-callback/index.ts ----------
const CALLBACK_STEPS = {
    READ: (s, c) => { c.snap = { status: s.db.status, stage: s.db.stage, tokenGen: s.db.tokenGen, deadline: s.db.deadline }; c.pc = 'APPLY'; return 'SELECT ai_jobs row (75-80)'; },
    APPLY: (s, c) => {
        c.pc = null;
        // 90-95 isCallbackTokenValid(token, recovery.callback_token_hash, recovery.callback_deadline_at)
        if (c.snap.tokenGen !== c.gen || c.snap.deadline == null || c.snap.deadline <= s.now) return '401 invalid or expired token (Deepgram gives up)';
        if (c.snap.stage === 'transcript_ready' || c.snap.status === 'completed') return '200 duplicate (97-99)';
        // 149-161 segments upsert + recording_sessions.state=transcript_ready; 163-181 CAS on the read status
        if (s.db.status !== c.snap.status) return `200 but CAS lost (status is ${s.db.status}, read ${c.snap.status}): transcript rows saved, job not re-queued`;
        Object.assign(s.db, { status: 'queued', stage: 'transcript_ready', nextAt: s.now, hb: s.now, owner: null, lastWrite: s.now, rev: s.db.rev + 1 });
        s.flags.transcriptAccepted = true;
        if (!s.dispatch.includes('callback')) s.dispatch.push('callback');
        return 'segments saved; UPDATE status=queued, stage=transcript_ready WHERE status=<read>; triggerRunJob';
    },
};

// ---------- retry-ai-jobs cron (one invocation = one atomic step) ----------
// The decision is the REAL planAiJobMaintenance; applying it is a CAS on status/updated_at.
function cron(s) {
    const db = s.db; const notes = [];
    if (TERMINAL.has(db.status)) return notes;
    const row = {
        kind: s.kind, status: db.status, created_at: iso(0), updated_at: iso(db.lastWrite),
        next_attempt_at: iso(db.nextAt), retry_until: iso(db.retryUntil), attempt_count: db.attempts,
        result_payload: { recovery: { version: 1, stage: db.stage, heartbeat_at: iso(db.hb), callback_deadline_at: iso(db.deadline), reclaim_count: db.reclaims } },
    };
    const plan = planAiJobMaintenance(row, new Date(T0 + s.now * MIN));
    if (!plan) return notes;
    const minutes = (v) => (v == null ? null : (Date.parse(v) - T0) / MIN);
    if (plan.action === 'fail') {
        db.status = 'failed'; db.owner = null; db.lastWrite = s.now; db.rev++;
        notes.push(`failed (${plan.reason})`);
    } else if (plan.action === 'reclaim') {
        const rec = plan.update.result_payload.recovery;
        Object.assign(db, { status: 'queued', stage: rec.stage, reclaims: Math.min(rec.reclaim_count, 9), nextAt: s.now, retryUntil: minutes(plan.update.retry_until), hb: s.now, owner: null, lastWrite: s.now, rev: db.rev + 1 });
        if (!s.dispatch.includes('cron')) s.dispatch.push('cron');
        notes.push(`reclaimed (${plan.reason}): queued, attempt_count=${db.attempts}, retry_until=+${db.retryUntil}m, reclaim_count=${db.reclaims}`);
    } else {
        if (plan.update?.retry_until) { db.retryUntil = minutes(plan.update.retry_until); db.lastWrite = s.now; db.rev++; }
        if (!s.dispatch.includes('cron')) s.dispatch.push('cron');
        notes.push(`dispatched (${plan.reason})`);
    }
    return notes;
}

// Past the time horizon the cron keeps running: a job is only orphaned if a later cron
// run (21 min after the last state) would still do nothing for it.
function cronWouldAct(s) { const t = structuredClone(s); t.now += 21; return cron(t).length > 0; }

// ---------- explorer ----------
const FAULTS = [
    { id: 'no-fault', faults: {} },
    { id: 'kill', faults: { kill: 1 } },
    { id: 'lost-dispatch', faults: { lostDispatch: 1 } },
    { id: 'dup-callback', faults: { dupCallback: 1 } },
];
const SCENARIOS = [
    { id: 'lecture-enhancement', kind: 'note_enhancement', story: 'recorded lecture whose live transcript must be replayed through Deepgram', draftErrors: true },
    { id: 'deck-generation', kind: 'generate_deck', story: 'flashcard generation job', draftErrors: false },
].flatMap((sc) => FAULTS.map((f) => ({ ...sc, base: sc.id, fault: f.id, faults: f.faults })));

function initState(sc) {
    return {
        kind: sc.kind, now: 0, tokenGens: 0, workersSpawned: 0,
        // create-ai-job/index.ts:245-265 insert (status queued, next_attempt_at now, retry_until NULL) + triggerRunAiJob
        // retry_until = created + 24 h (fixed window)
        db: { status: 'queued', stage: null, attempts: 0, retryUntil: DAY_M, nextAt: 0, lastWrite: 0, hb: null, deadline: null, tokenGen: 0, owner: null, rev: 0, reclaims: 0 },
        workers: [], callbacks: [], dispatch: ['create-ai-job'],
        faults: { kill: 0, lostDispatch: 0, dupCallback: 0, ...sc.faults },
        flags: {},
    };
}

function* successors(s0, sc) {
    const clone = () => structuredClone(s0);
    for (let i = 0; i < s0.dispatch.length; i++) {
        if (s0.workersSpawned < MAX_WORKERS) {
            const t = clone(); const from = t.dispatch.splice(i, 1)[0]; const id = ++t.workersSpawned;
            t.workers.push({ id, pc: 'LOAD', local: {} });
            yield [`dispatch from ${from} starts run-ai-job worker ${id}`, t];
        }
        if (s0.faults.lostDispatch > 0) {
            const t = clone(); const from = t.dispatch.splice(i, 1)[0]; t.faults.lostDispatch--;
            yield [`dispatch from ${from} is lost (fire-and-forget fetch to run-ai-job fails)`, t];
        }
    }
    for (let i = 0; i < s0.workers.length; i++) {
        const w0 = s0.workers[i];
        const choices = w0.pc === 'DRAFT' && sc.draftErrors ? ['ok', 'error'] : ['ok'];
        for (const choice of choices) {
            const t = clone(); const w = t.workers[i];
            const [nextPc, label] = NOTE_STEPS[w.pc](t, w, choice);
            if (nextPc) w.pc = nextPc; else t.workers.splice(i, 1);
            yield [`worker ${w.id}: ${label}`, t];
        }
        if (s0.faults.kill > 0 && w0.pc !== 'LOAD') {
            const t = clone(); t.workers.splice(i, 1); t.faults.kill--;
            yield [`worker ${w0.id} killed (edge function wall-clock limit) before ${w0.pc}`, t];
        }
    }
    for (let i = 0; i < s0.callbacks.length; i++) {
        const t = clone(); const c = t.callbacks[i];
        const label = CALLBACK_STEPS[c.pc](t, c);
        if (!c.pc) t.callbacks.splice(i, 1);
        yield [`Deepgram callback (token ${c.gen}): ${label}`, t];
        if (s0.faults.dupCallback > 0 && s0.callbacks[i].pc === 'READ') { // Deepgram re-sends after a timeout
            const u = clone(); u.faults.dupCallback--; u.callbacks.push({ gen: s0.callbacks[i].gen, pc: 'READ', snap: null });
            yield [`Deepgram re-sends callback (token ${s0.callbacks[i].gen})`, u];
        }
    }
    { const t = clone(); const notes = cron(t); if (notes.length && JSON.stringify(t) !== JSON.stringify(s0)) yield [`cron retry-ai-jobs at +${t.now}m: ${notes.join('; ')}`, t]; }
    for (const dt of [21]) {
        if (s0.now + dt > HORIZON_M) continue;
        if (s0.workers.length) continue; // a live run-ai-job invocation finishes or is killed well inside 21 min (edge wall-clock limit)
        const t = clone(); t.now += dt; yield [`time passes: +${dt} min (now +${t.now}m)`, t];
    }
}

const INVARIANTS = {
    'J1-single-owner': { says: 'No worker writes to a job after another worker (or the callback/cron) took it over.', check: (s) => s.flags.zombie },
    // Writes are conditional on ownership, so a zombie write cannot happen; the flag stays for --legacy-style mutations.
    'J2-terminal-is-final': { says: 'A completed or failed job never changes status again.', check: (s) => s.flags.resurrect },
    'J3-transcript-never-discarded': { says: 'Once the Deepgram callback stored the transcript (stage transcript_ready), no writer moves recovery.stage back.', check: (s) => s.flags.lostTranscript },
    'J4-retry-window-bounded': { says: 'retry_until never moves past created_at + 24 h, so a failing job eventually fails.', check: (s) => (s.db.retryUntil != null && s.db.retryUntil > DAY_M ? `retry_until renewed to created+${Math.round(s.db.retryUntil / 60)}h (attempt_count reset to ${s.db.attempts})` : null) },
    'J5-no-orphaned-job': { says: 'When nothing is running and nothing can still act (no worker, callback, dispatch, cron action, or time left), the job is terminal.', final: true,
        check: (s) => (!TERMINAL.has(s.db.status) && !cronWouldAct(s) ? `job stuck in "${s.db.status}" (stage ${s.db.stage ?? 'none'}, retry_until ${s.db.retryUntil == null ? 'NULL' : `+${s.db.retryUntil}m`}) with no worker, callback, dispatch or cron able to move it` : null) },
};

function explore(sc) {
    const init = initState(sc);
    const key = (s) => JSON.stringify(s);
    const seen = new Map([[key(init), { s: init, parent: null, label: null }]]);
    const queue = [init];
    const violations = {};
    const traceOf = (k) => { const out = []; while (seen.get(k).parent) { const n = seen.get(k); out.push(n.label); k = n.parent; } return out.reverse(); };
    let iters = 0;
    while (queue.length) {
        const s = queue.shift(); const k = key(s);
        if (process.env.DEBUG && (++iters) % 20000 === 0) console.error(sc.id, seen.size, queue.length);
        let any = false;
        const broken = Object.entries(INVARIANTS).some(([, inv]) => !inv.final && inv.check(s));
        for (const [label, t] of broken ? [] : successors(s, sc)) { // stop expanding past a safety violation
            any = true;
            const tk = key(t);
            if (!seen.has(tk)) { seen.set(tk, { s: t, parent: k, label }); queue.push(t); }
        }
        for (const [id, inv] of Object.entries(INVARIANTS)) {
            if (inv.final && (any || broken)) continue;
            const msg = inv.check(s);
            if (!msg) continue;
            if (!violations[id]) violations[id] = { id, scenario: sc.base, fault: sc.fault, story: sc.story, result: msg, trace: traceOf(k), reachableStates: 0, byStuckStatus: {} };
            violations[id].reachableStates++;
            if (id === 'J5-no-orphaned-job' && !violations[id].byStuckStatus[s.db.status]) violations[id].byStuckStatus[s.db.status] = { fault: sc.fault, result: msg, trace: traceOf(k) };
        }
    }
    return { states: seen.size, violations: Object.values(violations) };
}

const started = Date.now();
let states = 0; const violations = [];
for (const sc of SCENARIOS) {
    const r = explore(sc); if (process.env.DEBUG) console.error(sc.base, sc.fault, r.states); states += r.states;
    for (const v of r.violations) { // keep the shortest counterexample per (invariant, scenario) across fault classes
        const i = violations.findIndex((o) => o.id === v.id && o.scenario === v.scenario);
        if (i < 0) violations.push(v); else {
            violations[i].byStuckStatus = { ...v.byStuckStatus, ...violations[i].byStuckStatus }; violations[i].reachableStates += v.reachableStates; if (v.trace.length < violations[i].trace.length) violations[i] = { ...v, reachableStates: violations[i].reachableStates, byStuckStatus: violations[i].byStuckStatus }; }
    }
}
const found = violations.map((v) => `${v.id} | ${v.scenario}`).sort();
const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8')).knownViolations;
const summary = {
    checker: 'verify-ai-jobs',
    realCode: ['_shared/aiJobMaintenanceCore.mjs planAiJobMaintenance (the whole cron decision)', '_shared/audioJobRecoveryCore.mjs shouldReclaimAudioJob', '_shared/aiJobRetryCore.mjs buildAiJobRetrySchedule, isRetryableAiJobError'],
    model: 'create-ai-job, run-ai-job, retry-ai-jobs, deepgram-transcription-callback, aiJobs.ts reporter, aiJobProcessors.ts processNoteEnhancementJob (one step per SQL statement, cites lines)',
    bound: `${MAX_WORKERS} worker invocations, time 0/21/42 min, one fault class per run (none | 1 killed worker | 1 lost dispatch | 1 duplicate Deepgram callback), LLM step may return 503; every interleaving`,
    statesExplored: states,
    invariants: Object.entries(INVARIANTS).map(([id, inv]) => ({ id, says: inv.says, holds: !found.some((k) => k.startsWith(id)) })),
    violations: violations.map(({ byStuckStatus, ...v }) => (Object.keys(byStuckStatus).length ? { ...v, byStuckStatus } : v)),
    baseline: { new: found.filter((k) => !baseline.includes(k)), fixed: baseline.filter((k) => !found.includes(k)) },
    ms: Date.now() - started,
};
if (process.argv.includes('--trace')) for (const v of violations) console.error(`\n${v.id} | ${v.scenario}: ${v.result}\n  ${v.trace.join('\n  ')}`);
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.baseline.new.length ? 1 : summary.baseline.fixed.length ? 2 : 0);
