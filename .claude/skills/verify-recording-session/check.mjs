#!/usr/bin/env node
// Exhaustive write-ordering check of recording_sessions.state against the app's own
// declared transition table.
//
// Oracle (REAL code): client/src/utils/recordingSessionV2.js applyRecordingEvent, the only
// place that defines legal recording-session transitions (it is used by tests only).
// Writers (modeled, cited):
//   client  RecordingSessionContext.jsx  start 883-887, pause 938-940, resume 961-963,
//           4-hour gate 300-302 (all fire-and-forget updateRecordingSession, unordered),
//           finalizeRemoteSession 411-416 (awaited; finalizeRecordingSession -> 'stopped',
//           authApi.js:2374-2385)
//   server  deepgram-transcription-callback/index.ts:156-160 -> 'transcript_ready' (unconditional)
//           apply_audio_note_enhancement_v2 (migrations/20260903000000_audio_notes_v2.sql:370-376) -> 'complete'
//
// Every client write is its own HTTP request; requests issued while earlier ones are still
// in flight may reach Postgres in any order. The explorer runs every such order.
//
//   node .claude/skills/verify-recording-session/check.mjs          # JSON summary vs baseline.json
//   node .claude/skills/verify-recording-session/check.mjs --trace  # also print counterexamples
//   node .claude/skills/verify-recording-session/check.mjs --legacy # what-if: pre-fix writers (exit 0)
//   node .claude/skills/verify-recording-session/check.mjs --unordered # old app builds (unordered) + trigger
//
// Exit: 0 = violations match baseline.json; 1 = new violation; 2 = a baseline violation is gone.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const { applyRecordingEvent } = await import(pathToFileURL(path.join(ROOT, 'client/src/utils/recordingSessionV2.js')));

const LEGACY = process.argv.includes('--legacy'); // what-if: unordered fire-and-forget writes, no DB trigger
// old app builds still send unordered writes; the trigger alone must keep the row correct
const UNORDERED = LEGACY || process.argv.includes('--unordered');
const EVENTS = ['PREFLIGHT', 'START', 'PAUSE', 'RESUME', 'NETWORK_LOST', 'NETWORK_RESTORED', 'STOP', 'TRANSCRIPT_READY', 'ENHANCE', 'COMPLETE', 'CANCEL', 'FAIL', 'RETRY'];
function legal(from, to) {
    if (from === to) return true;
    return EVENTS.some((type) => { try { return applyRecordingEvent({ state: from }, { type }).state === to; } catch { return false; } });
}

// user scripts: what the student does in the recording UI
const SCRIPTS = [
    { id: 'pause-resume-stop', steps: ['start', 'pause', 'resume', 'stop'] },
    { id: 'pause-then-stop', steps: ['start', 'pause', 'stop'] },
    { id: 'four-hour-gate-then-stop', steps: ['start', 'gate', 'stop'] },
];
// server pipeline after stop + Enhance
const PIPELINES = [
    { id: 'live-transcript-healthy', steps: ['complete'] },             // existing segments cover the audio (aiJobProcessors.ts:278-283)
    { id: 'replay-through-deepgram', steps: ['transcript_ready', 'complete'] },
];
const CLIENT_WRITE = { start: 'recording', pause: 'paused', resume: 'recording', gate: 'paused' };
// Since 2026-11-30: RecordingSessionContext.queueRemoteSessionUpdate sends these one at a time
// in order, and finalizeRemoteSession awaits that chain before 'stopped'. The trigger
// guard_recording_session_state (migration 20261130120000) keeps the old state for any
// undeclared change; it allows exactly allowedNextRecordingStates() (unit-tested).

function explore(script, pipeline) {
    // createRecordingSession (RecordingSessionContext.jsx:589) inserts the row; DB default 'preflight'
    const init = { db: 'preflight', pc: 0, inflight: [], stopIssued: false, stopApplied: false, spc: 0, history: ['preflight'], bad: null };
    const key = (s) => JSON.stringify({ ...s, history: undefined, inflight: UNORDERED ? [...s.inflight].sort() : s.inflight });
    const seen = new Map([[key(init), { s: init, parent: null, label: null }]]);
    const queue = [init];
    const finals = [];
    const apply = (t, to, who) => {
        if (!legal(t.db, to)) {
            if (!LEGACY) { t.history.push(`${to} refused by trigger`); return; }
            if (!t.bad) t.bad = `${who} wrote ${t.db} -> ${to}, which applyRecordingEvent rejects`;
        }
        t.db = to; t.history.push(to);
    };
    while (queue.length) {
        const s = queue.shift(); const k = key(s);
        const succ = [];
        const step = script.steps[s.pc];
        if (step && step !== 'stop') {
            const t = structuredClone(s); t.pc++; t.inflight.push(CLIENT_WRITE[step]);
            succ.push([`client: ${step} -> fire-and-forget updateRecordingSession({ state: '${CLIENT_WRITE[step]}' })`, t]);
        }
        if (step === 'stop' && !s.stopIssued) {
            // stop -> MediaRecorder.onstop -> finalizeStoppedSession -> finalizeRemoteSession awaits chunk uploads, not the state updates above
            const t = structuredClone(s); t.pc++; t.stopIssued = true;
            succ.push(["client: stop -> finalizeRemoteSession -> finalizeRecordingSession({ state: 'stopped' }) (awaited)", t]);
        }
        s.inflight.forEach((w, i) => {
            if (!UNORDERED && i > 0) return; // ordered chain: only the oldest request is in flight
            const t = structuredClone(s); t.inflight.splice(i, 1); apply(t, w, 'client');
            succ.push([`db: earlier client request lands: state=${w}`, t]);
        });
        if (s.stopIssued && !s.stopApplied && (UNORDERED || !s.inflight.length)) {
            const t = structuredClone(s); t.stopApplied = true; apply(t, 'stopped', 'client');
            succ.push(['db: finalize lands: state=stopped (UI shows "stopped", student taps Enhance)', t]);
        }
        if (s.stopApplied && s.spc < pipeline.steps.length) {
            const to = pipeline.steps[s.spc];
            const t = structuredClone(s); t.spc++; apply(t, to, to === 'complete' ? 'apply_audio_note_enhancement_v2' : 'deepgram callback');
            succ.push([`server: ${to === 'complete' ? 'enhancement saved (RPC)' : 'Deepgram callback'} sets state=${to}`, t]);
        }
        for (const [label, t] of succ) { const tk = key(t); if (!seen.has(tk)) { seen.set(tk, { s: t, parent: k, label }); queue.push(t); } }
        if (!succ.length) finals.push(k);
    }
    const traceOf = (k) => { const out = []; while (seen.get(k).parent) { const n = seen.get(k); out.push(n.label); k = n.parent; } return out.reverse(); };
    const v = {};
    const rec = (id, k, msg) => { const g = `${id}|${msg.replace(/ \(history.*$/, "")}`; if (!v[g]) v[g] = { id, scenario: `${script.id} / ${pipeline.id}`, result: msg, trace: traceOf(k), reachableStates: 0 }; v[g].reachableStates++; };
    for (const [k, n] of seen) if (n.s.bad) rec('R1-only-declared-transitions', k, n.s.bad);
    for (const k of finals) {
        const s = seen.get(k).s;
        if (s.db !== 'complete') rec('R2-ends-complete', k, `all writes landed, row ends in '${s.db}' (history ${s.history.join(' -> ')})`);
    }
    return { states: seen.size, violations: Object.values(v) };
}

const INVARIANTS = {
    'R1-only-declared-transitions': 'Every change of recording_sessions.state is a transition recordingSessionV2.applyRecordingEvent accepts.',
    'R2-ends-complete': 'After the student stops and the enhancement is saved, the row ends in complete (never stopped-but-recording/paused).',
};
const started = Date.now();
let states = 0; const all = [];
for (const sc of SCRIPTS) for (const p of PIPELINES) { const r = explore(sc, p); states += r.states; all.push(...r.violations); }
// one entry per (invariant, writer kind): group violations whose message names the same writer and transition
const found = [...new Set(all.map((v) => `${v.id} | ${v.result.replace(/ \(history.*$/, '')}`))].sort();
const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8')).knownViolations;
const shortest = {};
for (const v of all) { const k = `${v.id} | ${v.result.replace(/ \(history.*$/, '')}`; if (!shortest[k] || v.trace.length < shortest[k].trace.length) shortest[k] = v; }
const summary = {
    checker: 'verify-recording-session',
    realCode: ['client/src/utils/recordingSessionV2.js applyRecordingEvent (oracle)'],
    model: `${LEGACY ? 'WHAT-IF (--legacy): unordered client writes, no trigger. ' : 'ordered client update chain + guard_recording_session_state trigger. '}RecordingSessionContext.jsx client writes, deepgram-transcription-callback, apply_audio_note_enhancement_v2`,
    bound: `${SCRIPTS.length} user scripts x ${PIPELINES.length} server pipelines; every arrival order of in-flight client writes`,
    statesExplored: states,
    invariants: Object.entries(INVARIANTS).map(([id, says]) => ({ id, says, holds: !found.some((k) => k.startsWith(id)) })),
    violations: Object.entries(shortest).map(([key, v]) => ({ key, ...v })),
    baseline: { new: found.filter((k) => !baseline.includes(k)), fixed: baseline.filter((k) => !found.includes(k)) },
    ms: Date.now() - started,
};
if (process.argv.includes('--trace')) for (const v of summary.violations) console.error(`\n${v.key} [${v.scenario}]\n  ${v.trace.join('\n  ')}`);
console.log(JSON.stringify(summary, null, 2));
process.exit(LEGACY ? 0 : summary.baseline.new.length ? 1 : summary.baseline.fixed.length ? 2 : 0);
