#!/usr/bin/env node
// Exhaustive interleaving check of the note-enhancement progress UI in
// client/src/pages/NoteEditor.jsx (Realtime subscription + 3 s poll + "restore active
// job" effect + local "saving" grace logic) against a server job that advances
// queued -> running 18% -> streaming -> saving -> saving(persisted) -> completed.
//
// The tracking logic lives inside a React component, so it cannot be imported. This is
// a faithful model; every transition cites the NoteEditor.jsx line it comes from.
//
//   node .claude/skills/verify-note-enhancement/check.mjs          # JSON summary, compares to baseline.json
//   node .claude/skills/verify-note-enhancement/check.mjs --trace  # also print counterexamples as text
//
// Exit: 0 = violations match baseline.json; 1 = new violation; 2 = a baseline violation is gone.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// ---------- server timeline (what ai_jobs row holds over time) ----------
// Mirrors processNoteEnhancementJob in supabase/functions/_shared/aiJobProcessors.ts:
//   1245 update('processing_media', 18, 'Preparing timestamped class transcript')
//   607  markStreaming(... preview_doc ...)
//   1567 markSaving(final_doc)               (note not yet written)
//   1636 markSaving(final_doc, note_persisted: true)
//   1656 complete(final_doc, note_persisted: true)
const TIMELINE = [
    { id: 'Q', status: 'queued', label: 'queued 0%' },
    { id: 'R18', status: 'running', label: 'running 18% "Preparing timestamped class transcript"' },
    { id: 'STR', status: 'streaming', label: 'streaming 40% (preview)' },
    { id: 'SV1', status: 'saving', label: 'saving 90% (final_doc, note not persisted)' },
    { id: 'SV2', status: 'saving', label: 'saving 90% (final_doc, note_persisted)' },
    { id: 'DONE', status: 'completed', label: 'completed 100%' },
];
const LAST = TIMELINE.length - 1;
const ACTIVE = new Set(['queued', 'running', 'streaming', 'saving']); // NoteEditor.jsx:34
const isActive = (i) => i != null && ACTIVE.has(TIMELINE[i].status);
const MAX_INFLIGHT = 4; // bound: at most 4 HTTP requests in flight at once

// ---------- client state ----------
// tracked      trackedEnhancementJobIdRef.current === jobId          (NoteEditor.jsx:166)
// rt           Realtime channel: none | joining | joined              (authApi.js:1909-1935)
// rtQ          postgres_changes events delivered in order once joined
// active       activeEnhancementJob snapshot index, null = no job     (NoteEditor.jsx:145)
// localResolved locallyResolvedEnhancementJobsRef has jobId           (NoteEditor.jsx:168)
// handledDone  handledJobStatesRef has `${id}:completed`             (NoteEditor.jsx:173)
// grace        savingGraceStateRef polls for the same final_doc       (NoteEditor.jsx:169)
// pollArmed    enhancementPollTimerRef armed                          (NoteEditor.jsx:167)
// render       a commit is pending; recorderChanged = recorder object identity changed
// reqs         in-flight requests {k: list|get|poll, cur, val}; val=null until the DB read happens
const init = (mode) => ({
    mode,
    db: 0,
    tracked: false, rt: 'none', rtQ: [],
    active: 0, localResolved: false, handledDone: false, grace: 0,
    pollArmed: false, render: false, recorderChanged: false,
    reqs: [],
    toasts: 0, everDone: false, maxShown: 0,
    // handleEnhance (1246-1312) just returned a job id and calls trackEnhancementJob(jobId, fallback queued).
    boot: true,
});

const canon = (s) => JSON.stringify({ ...s, reqs: [...s.reqs].map((r) => `${r.k}:${r.cur ? 1 : 0}:${r.val}`).sort() });

// stopEnhancementTracking (NoteEditor.jsx:270-275): ref=null, clear poll, remove channel, clear grace.
function stopTracking(s) {
    s.tracked = false; s.pollArmed = false; s.rt = 'none'; s.rtQ = []; s.grace = 0;
}

// trackEnhancementJob (NoteEditor.jsx:743-771)
function track(s, fallbackIdx, log) {
    stopTracking(s);                         // 746
    s.localResolved = false;                 // 747 locallyResolvedEnhancementJobsRef.clear()
    s.tracked = true;                        // 749
    s.grace = 0;                             // 751
    s.rt = 'joining';                        // 753 subscribeToAiJob -> channel.subscribe() (join is async)
    if (fallbackIdx != null) handleUpdate(s, fallbackIdx, log); // 758-760
    s.reqs.push({ k: 'get', cur: true, val: null });       // 763 api.getAiJob(jobId)
}

// resolveEnhancementLocally (NoteEditor.jsx:413-498)
function resolveLocally(s, log) {
    if (s.localResolved) return false;       // 416
    s.localResolved = true;                  // 425
    s.active = null;                         // 449 setActiveEnhancementJob(null)
    s.toasts = Math.min(s.toasts + 1, 3);    // 459 toast.success('Notes enhanced')
    s.everDone = true;
    s.render = true; s.recorderChanged = true; // 456 recorder.setProcessingState('complete')
    stopTracking(s);                         // 457
    log.push('  resolveEnhancementLocally: rail cleared, toast "Notes enhanced"');
    return true;
}

// handleEnhancementJobUpdate (NoteEditor.jsx:562-680), called through processTrackedEnhancementJob
// (735-741) which already checked `trackedEnhancementJobIdRef.current === jobId`.
// The awaits inside (maybeResolveSavingEnhancementJob) are treated as atomic.
function handleUpdate(s, i, log) {
    if (s.localResolved) return;             // 563
    if (i < s.maxShown) s.staleShown = `${TIMELINE[i].id} shown after ${TIMELINE[s.maxShown].id}`;
    s.maxShown = Math.max(s.maxShown, i);
    s.active = i;                            // 567 setActiveEnhancementJob(job)
    s.render = true;
    const snap = TIMELINE[i];
    if (isActive(i)) {
        // 590-596 saving: maybeResolveSavingEnhancementJob(allowNoteRead: note_persisted)
        if (snap.id === 'SV2') { if (resolveLocally(s, log)) return; }
        s.recorderChanged = true;            // 605-609 recorder.setProcessingState('processing')
        return;
    }
    if (snap.status === 'completed') {
        if (s.handledDone) return;           // 613-617 handledJobStatesRef
        s.handledDone = true;
        s.active = null;                     // 641
        s.recorderChanged = true;            // 644
        s.toasts = Math.min(s.toasts + 1, 3);
        s.everDone = true;
        stopTracking(s);                     // 645
        log.push('  completed branch: rail cleared, toast "Notes enhanced"');
    }
}

function readDb(s, k) {
    // listAiJobs(statuses: ACTIVE) returns the row only while it is active (NoteEditor.jsx:903-909)
    if (k === 'list') return isActive(s.db) ? s.db : 'none';
    return s.db;
}

function* next(s0) {
    const s = () => structuredClone(s0);
    const inflight = s0.reqs.length;

    if (s0.boot) {
        const t = s(); t.boot = false; const log = [];
        track(t, 0, log);
        yield ['client: handleEnhance -> trackEnhancementJob(jobId, fallback "queued")', t, log];
        return; // boot is a single deterministic first step
    }

    // server advances the job; Realtime only carries the change if the channel has joined
    if (s0.db < LAST) {
        const t = s(); t.db += 1;
        if (t.rt === 'joined') t.rtQ.push(t.db);
        yield [`server: ai_jobs -> ${TIMELINE[t.db].label}${s0.rt === 'joined' ? '' : `  (Realtime channel ${s0.rt}: no event delivered)`}`, t, []];
    }
    if (s0.rt === 'joining') { const t = s(); t.rt = 'joined'; yield ['realtime: channel join acknowledged', t, []]; }
    if (s0.rtQ.length) {
        const t = s(); const i = t.rtQ.shift(); const log = [];
        if (t.tracked) handleUpdate(t, i, log);
        yield [`realtime: deliver ${TIMELINE[i].id}${t.tracked || s0.tracked ? '' : ' (ignored: not tracked)'}`, t, log];
    }
    // request DB reads and responses, in any order
    for (let idx = 0; idx < s0.reqs.length; idx++) {
        const r = s0.reqs[idx];
        if (r.val === null) {
            const t = s(); t.reqs[idx].val = readDb(t, r.k);
            yield [`net: ${r.k} request reads DB -> ${t.reqs[idx].val === 'none' ? 'no active job' : TIMELINE[t.reqs[idx].val].id}`, t, []];
        } else {
            const t = s(); const [req] = t.reqs.splice(idx, 1); const log = [];
            let note = '';
            if (req.k === 'list') {
                // restoreEnhancementJob (902-919): ignored if the effect was cleaned up (cancelled)
                if (!req.cur) note = ' (ignored: effect was cleaned up)';
                else if (req.val === 'none') note = ' (no active job: nothing tracked)';
                else if (inflight < MAX_INFLIGHT) track(t, req.val, log);
                else continue;
            } else if (req.k === 'get') {
                if (t.tracked) handleUpdate(t, req.val, log); else note = ' (dropped: trackedEnhancementJobIdRef is null)';
            } else if (req.k === 'poll') {
                // pollEnhancement (868-891)
                if (!t.tracked) note = ' (dropped: not tracked)';
                else if (TIMELINE[req.val].id === 'SV2') resolveLocally(t, log);
                else if (TIMELINE[req.val].id === 'SV1') {
                    t.grace = Math.min(t.grace + 1, 2); // 545-555 countGracePoll
                    if (t.grace >= 2) resolveLocally(t, log); else handleUpdate(t, req.val, log);
                } else handleUpdate(t, req.val, log);
            }
            const v = req.val === 'none' ? 'no active job' : TIMELINE[req.val].id;
            yield [`net: ${req.k} response (${v}) handled${note}`, t, log];
        }
    }

    // React commit: effects re-run. Poll effect (857-896) depends on activeEnhancementJob and
    // the handler callbacks; restore effect (897-929) depends on trackEnhancementJob, whose
    // identity follows handleEnhancementJobUpdate -> `recorder` (deps line 680-690).
    // `recorder` is a new object after every recorder.setProcessingState call:
    // RecordingSessionContext.jsx:1023-1037 always builds a new session object, the context
    // value memo (1321-1360) depends on `session`, and useRecordingSession.js:49-73 memoizes on it.
    if (s0.render) {
        const t = s(); t.render = false; const log = [];
        const restoreReruns = t.mode === 'real' && t.recorderChanged;
        t.recorderChanged = false;
        t.pollArmed = false;                                  // poll effect cleanup (895)
        if (restoreReruns && inflight < MAX_INFLIGHT) {
            stopTracking(t);                                  // restore cleanup (924-927)
            t.reqs.forEach((r) => { if (r.k === 'list') r.cur = false; });
            t.reqs.push({ k: 'list', cur: true, val: null }); // restore setup: listAiJobs (903)
            log.push('  restore effect cleanup: stopEnhancementTracking() (unsubscribe, poll cleared); re-list active jobs');
        }
        if (t.tracked && isActive(t.active)) t.pollArmed = true; // poll effect setup (860-893)
        yield [`react: commit${restoreReruns ? ' with new `recorder` identity' : ''}`, t, log];
    }
    if (s0.pollArmed && inflight < MAX_INFLIGHT) {
        const t = s(); t.pollArmed = false; t.reqs.push({ k: 'poll', cur: true, val: null });
        yield ['timer: 3 s enhancement poll fires -> api.getAiJob', t, []];
    }
}

// ---------- invariants ----------
const railShown = (s) => isActive(s.active); // NoteEditor.jsx:1666-1669 enhancementLocked
const INVARIANTS = {
    'U1-completed-job-eventually-shown': {
        says: 'Once the job is completed in the DB, the UI can always still reach a state with no progress rail (it is never stuck).',
        kind: 'liveness',
    },
    'U2-no-regression-after-done': {
        says: 'After the UI showed "Notes enhanced", the progress rail never comes back.',
        check: (s) => (s.everDone && railShown(s) ? `rail shows ${TIMELINE[s.active].label} after success` : null),
    },
    'U3-single-success-toast': {
        says: 'The "Notes enhanced" toast fires at most once per enhancement.',
        check: (s) => (s.toasts > 1 ? `${s.toasts} success toasts` : null),
    },
    'U4-no-stale-snapshot': {
        says: 'The UI never replaces a newer job snapshot with an older one.',
        check: (s) => s.staleShown || null,
    },
};

function explore(mode) {
    const start = init(mode);
    const seen = new Map([[canon(start), { s: start, parent: null, label: null, log: [] }]]);
    const edges = new Map();
    const queue = [start];
    while (queue.length) {
        const s = queue.shift();
        const k = canon(s);
        const outs = [];
        for (const [label, t, log] of next(s)) {
            const tk = canon(t);
            outs.push(tk);
            if (!seen.has(tk)) { seen.set(tk, { s: t, parent: k, label, log }); queue.push(t); }
        }
        edges.set(k, outs);
    }
    // liveness: states with db=DONE from which no reachable state hides the rail
    const rev = new Map();
    for (const [k, outs] of edges) for (const o of outs) { if (!rev.has(o)) rev.set(o, []); rev.get(o).push(k); }
    const good = new Set([...seen.keys()].filter((k) => !railShown(seen.get(k).s)));
    const stack = [...good];
    while (stack.length) { const k = stack.pop(); for (const p of rev.get(k) || []) if (!good.has(p)) { good.add(p); stack.push(p); } }

    const violations = {};
    const stuckAt = {}; // displayed snapshot -> shortest stuck state showing it
    const keep = (id, k, msg) => { if (!violations[id]) violations[id] = { id, msg, key: k, count: 0 }; violations[id].count++; };
    for (const [k, node] of seen) { // BFS insertion order => first hit is a shortest trace
        for (const [id, inv] of Object.entries(INVARIANTS)) {
            if (inv.check) { const m = inv.check(node.s); if (m) keep(id, k, m); }
        }
        if (node.s.db === LAST && !good.has(k)) {
            keep('U1-completed-job-eventually-shown', k, `stuck showing ${TIMELINE[node.s.active].label} with the job completed; no poll, no subscription, nothing in flight can fix it`);
            const shown = TIMELINE[node.s.active].id;
            if (!stuckAt[shown]) stuckAt[shown] = k;
        }
    }
    const traceOf = (k) => { const out = []; while (seen.get(k).parent) { const n = seen.get(k); out.push(n.label, ...n.log); k = n.parent; } return out.reverse(); };
    const out = Object.values(violations).map((v) => ({ id: v.id, reachableStates: v.count, result: v.msg, trace: traceOf(v.key) }));
    const u1 = out.find((v) => v.id === 'U1-completed-job-eventually-shown');
    if (u1) u1.shortestStuckTraceByDisplayedSnapshot = Object.fromEntries(Object.entries(stuckAt).map(([id, k]) => [id, traceOf(k)]));
    return { states: seen.size, violations: out };
}

const args = process.argv.slice(2);
const started = Date.now();
// NoteEditor.jsx now keeps the tracking callbacks in refs and runs the restore effect
// once per note (findings #3), which is the 'stable-recorder' model. The old behavior
// stays as a what-if so the regression it caused remains visible.
const real = explore('stable-recorder');
const fixed = explore('real');
const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8')).knownViolations;
const found = real.violations.map((v) => v.id).sort();
const summary = {
    checker: 'verify-note-enhancement',
    model: 'client/src/pages/NoteEditor.jsx enhancement tracking (modeled, cites lines)',
    bound: `server timeline ${TIMELINE.map((t) => t.id).join('->')}; at most ${MAX_INFLIGHT} requests in flight; every interleaving of server writes, Realtime join/delivery, request reads/responses, React commits and poll timers`,
    statesExplored: real.states,
    invariants: Object.entries(INVARIANTS).map(([id, inv]) => ({ id, says: inv.says, holds: !found.includes(id) })),
    violations: real.violations,
    whatIf: {
        variant: 'pre-fix behavior: restore effect re-runs whenever `recorder` identity changes',
        statesExplored: fixed.states,
        violations: fixed.violations.map((v) => v.id),
    },
    baseline: { new: found.filter((k) => !baseline.includes(k)), fixed: baseline.filter((k) => !found.includes(k)) },
    ms: Date.now() - started,
};
if (args.includes('--trace')) {
    for (const v of real.violations) console.error(`\n${v.id}: ${v.result}\n  ${v.trace.join('\n  ')}`);
}
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.baseline.new.length ? 1 : summary.baseline.fixed.length ? 2 : 0);
