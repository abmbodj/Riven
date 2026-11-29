#!/usr/bin/env node
// Exhaustive interleaving check of server-side XP awards: exam-complete (mock exam -> XP,
// guarded by exam_attempts.xp_awarded) and study-session-complete (tutor session -> XP,
// "before" state read from study_guides.study_state).
//
// Both handlers are Deno TypeScript files with remote imports, so they cannot be imported
// from Node. This is a faithful model: each handler is split into its SQL statements
// (each one atomic), every statement cites its line, and the explorer runs every
// interleaving of concurrent requests, at most one killed request (function timeout
// between two statements), and the writes a signed-in user can make directly through
// PostgREST under the current RLS policies.
//
//   node .claude/skills/verify-xp-awards/check.mjs          # JSON summary vs baseline.json
//   node .claude/skills/verify-xp-awards/check.mjs --trace  # also print counterexamples
//
// Exit: 0 = violations match baseline.json; 1 = new violation; 2 = a baseline violation is gone.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const { levelFromXp } = await import(pathToFileURL(path.join(ROOT, 'supabase/functions/_shared/leveling.mjs')));

// exam-complete/index.ts:19-25 computeExamXp (mirrored verbatim)
const computeExamXp = (score, total) => {
    if (total <= 0) return 0;
    const ratio = Math.max(0, Math.min(1, score / total));
    return Math.min(200, Math.round(ratio * 100) + (ratio >= 0.7 ? 20 : 0));
};
const ATTEMPT = { score: 8, total: 10 };
const EXAM_XP = computeExamXp(ATTEMPT.score, ATTEMPT.total); // 100
const STUDY_XP = 50; // stand-in for calculateSessionXp(before=fresh, after=mastered) > 0
const BASE_XP = 100;

// ---------- request programs: one entry per SQL statement ----------
// exam-complete/index.ts
const EXAM = [
    { at: '49-54', label: 'SELECT exam_attempts (score, total, xp_awarded)', run: (db, l) => { l.awarded = db.awarded; } },
    { at: '60-65', label: 'SELECT study_user_stats.xp_total', run: (db, l) => { l.xp = db.xp; } },
    // 71-82: already credited -> return 0. 87-93: UPDATE ... WHERE xp_awarded IS NULL; the
    // number of updated rows is not checked, so a lost race still continues to the upsert.
    { at: '71-93', label: 'UPDATE exam_attempts SET xp_awarded WHERE xp_awarded IS NULL', run: (db, l) => { if (l.awarded != null) return 'exit'; if (db.awarded == null) db.awarded = EXAM_XP; } },
    { at: '98-107', label: 'UPSERT study_user_stats xp_total = (read xp_total) + exam xp', run: (db, l) => { db.xp = l.xp + EXAM_XP; db.examCredits++; } },
];
// study-session-complete/index.ts
const STUDY = [
    { at: '199-204', label: 'SELECT study_guides.study_state (authoritative "before")', run: (db, l) => { l.before = db.guide; } },
    { at: '221-255', label: 'compute xp from before/after; UPDATE study_guides SET study_state = after', run: (db, l) => { l.earned = l.before === 'fresh' ? STUDY_XP : 0; db.guide = 'mastered'; } },
    { at: '357-361', label: 'SELECT study_user_stats.xp_total', run: (db, l) => { l.xp = db.xp; } },
    { at: '372-381', label: 'UPSERT study_user_stats xp_total = (read xp_total) + session xp', run: (db, l) => { db.xp = l.xp + l.earned; if (l.earned) db.studyCredits++; } },
];
// Direct PostgREST writes a signed-in user may make on their own rows.
// exam_attempts_update: FOR UPDATE USING (user_id = get_app_user_id()) with no column
// restriction (migrations/20260316120000_study_dashboard_tables.sql:170-172); xp_awarded
// was added in 20260611120000_exam_attempt_xp.sql with no grant/trigger protecting it.
const TAMPER_EXAM = [{ at: 'RLS exam_attempts_update', label: 'PostgREST: UPDATE exam_attempts SET xp_awarded = NULL', run: (db) => { db.awarded = null; } }];
// client/src/pages/GuideView.jsx:483 api.updateStudyGuide(id, { study_state }) (authApi.js:2517).
const TAMPER_GUIDE = [{ at: 'GuideView.jsx:483 / authApi.js:2517', label: 'PostgREST: UPDATE study_guides SET study_state = <fresh>', run: (db) => { db.guide = 'fresh'; } }];

const SCENARIOS = [
    { id: 'exam-duplicate-request', story: 'exam-complete is sent twice for one attempt (double submit / client retry) while a tutor session also finishes', actors: { E1: EXAM, E2: EXAM, S1: STUDY }, guide: 'fresh' },
    { id: 'exam-single-request', story: 'one exam-complete call, one tutor session finishing at the same time, at most one killed request', actors: { E1: EXAM, S1: STUDY }, guide: 'fresh' },
    { id: 'exam-replay-after-reset', story: 'user resets xp_awarded through PostgREST, then replays exam-complete', actors: { E1: EXAM, T: TAMPER_EXAM, E2: EXAM }, order: ['E1', 'T', 'E2'], guide: 'fresh' },
    { id: 'tutor-duplicate-submit', story: 'study-session-complete is sent twice with the same "after" state', actors: { S1: STUDY, S2: STUDY }, guide: 'fresh' },
    { id: 'tutor-replay-after-reset', story: 'user writes study_state back to fresh through PostgREST, then resubmits the same session', actors: { S1: STUDY, T: TAMPER_GUIDE, S2: STUDY }, order: ['S1', 'T', 'S2'], guide: 'fresh' },
];

const INVARIANTS = {
    'X1-xp-at-most-once': {
        says: 'Each exam attempt and each mastery gain is credited at most once (xp_total never exceeds base + one exam award + one session award).',
        check: (s) => { const max = BASE_XP + (s.db.awarded != null || s.db.examCredits ? EXAM_XP : 0) + (s.db.studyCredits ? STUDY_XP : 0); return s.db.xp > max ? `xp_total ${s.db.xp} > ${max} (exam credited ${s.db.examCredits}x, session credited ${s.db.studyCredits}x)` : null; },
    },
    'X2-no-lost-xp': {
        says: 'When every request has finished, xp_total includes every award a request reported (no lost update).',
        final: true,
        check: (s) => { const want = BASE_XP + (s.db.examCredits ? EXAM_XP : 0) + (s.db.studyCredits ? STUDY_XP : 0); return s.db.xp < want ? `xp_total ${s.db.xp} < ${want}: an award was overwritten` : null; },
    },
    'X3-marked-means-credited': {
        says: 'When every request has finished, an attempt marked xp_awarded has its XP in xp_total (a crash cannot mark without crediting).',
        final: true,
        check: (s) => (s.db.awarded != null && s.db.examCredits === 0 ? `attempt marked xp_awarded=${s.db.awarded} but XP never added; every replay now returns alreadyAwarded` : null),
    },
};

function explore(sc) {
    const names = Object.keys(sc.actors);
    const init = { pc: Object.fromEntries(names.map((n) => [n, 0])), local: Object.fromEntries(names.map((n) => [n, {}])), dead: [], kills: 1,
        db: { xp: BASE_XP, awarded: null, guide: sc.guide, examCredits: 0, studyCredits: 0 } };
    const key = (s) => JSON.stringify(s);
    const seen = new Map([[key(init), { s: init, parent: null, label: null }]]);
    const queue = [init];
    const done = (s, n) => s.pc[n] >= sc.actors[n].length || s.dead.includes(n);
    while (queue.length) {
        const s = queue.shift();
        const k = key(s);
        for (const [i, n] of names.entries()) {
            if (done(s, n)) continue;
            if (sc.order && i > 0 && !done(s, names[i - 1])) continue; // sequential scenarios
            const step = sc.actors[n][s.pc[n]];
            const t = structuredClone(s);
            const r = step.run(t.db, t.local[n]);
            t.pc[n] = r === 'exit' ? sc.actors[n].length : t.pc[n] + 1;
            const label = `${n}: ${step.label} [${step.at}]${r === 'exit' ? ' -> already awarded, returns 0' : ''}  => xp_total=${t.db.xp}, xp_awarded=${t.db.awarded}, study_state=${t.db.guide}`;
            const tk = key(t);
            if (!seen.has(tk)) { seen.set(tk, { s: t, parent: k, label }); queue.push(t); }
            if (s.kills > 0 && n !== 'T' && s.pc[n] > 0) { // killed between two statements (function timeout)
                const u = structuredClone(s); u.kills--; u.dead.push(n); u.dead.sort();
                const uk = key(u);
                if (!seen.has(uk)) { seen.set(uk, { s: u, parent: k, label: `${n}: request killed before "${step.label}"` }); queue.push(u); }
            }
        }
    }
    const traceOf = (k) => { const out = []; while (seen.get(k).parent) { const nd = seen.get(k); out.push(nd.label); k = nd.parent; } return out.reverse(); };
    const violations = {};
    for (const [k, nd] of seen) {
        const finished = names.every((n) => done(nd.s, n));
        for (const [id, inv] of Object.entries(INVARIANTS)) {
            if (inv.final && !finished) continue;
            const msg = inv.check(nd.s);
            if (!msg) continue;
            if (!violations[id]) violations[id] = { id, scenario: sc.id, story: sc.story, result: msg, levelAfter: levelFromXp(nd.s.db.xp), trace: traceOf(k), reachableStates: 0 };
            violations[id].reachableStates++;
        }
    }
    return { states: seen.size, violations: Object.values(violations) };
}

const started = Date.now();
let states = 0;
const violations = [];
for (const sc of SCENARIOS) { const r = explore(sc); states += r.states; violations.push(...r.violations); }
const found = violations.map((v) => `${v.id} | ${v.scenario}`).sort();
const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8')).knownViolations;
const summary = {
    checker: 'verify-xp-awards',
    model: 'supabase/functions/exam-complete/index.ts and study-session-complete/index.ts, one atomic step per SQL statement (modeled, cites lines); real levelFromXp',
    bound: `${SCENARIOS.length} scenarios, 2-3 requests each, every interleaving, at most one request killed between statements`,
    statesExplored: states,
    invariants: Object.entries(INVARIANTS).map(([id, inv]) => ({ id, says: inv.says, holds: !found.some((k) => k.startsWith(id)) })),
    violations,
    baseline: { new: found.filter((k) => !baseline.includes(k)), fixed: baseline.filter((k) => !found.includes(k)) },
    ms: Date.now() - started,
};
if (process.argv.includes('--trace')) for (const v of violations) console.error(`\n${v.id} | ${v.scenario}: ${v.result}\n  ${v.trace.join('\n  ')}`);
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.baseline.new.length ? 1 : summary.baseline.fixed.length ? 2 : 0);
