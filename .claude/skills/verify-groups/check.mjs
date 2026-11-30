#!/usr/bin/env node
// Exhaustive concurrency check of study-group membership and cram sessions.
//
// Runs the REAL action functions from supabase/functions/_shared/groupActionsCore.mjs
// (joinGroupAction, leaveGroupAction, removeGroupMemberAction) and
// supabase/functions/_shared/groupSessionsCore.mjs (respondToGroupSessionCardAction,
// endGroupSessionAction). Their persistence callbacks mirror
// supabase/functions/group-actions/index.ts and group-sessions/index.ts: one SQL statement
// each, and each statement is a scheduling point. A replay scheduler enumerates every
// interleaving of the concurrent requests in each scenario.
//
//   node .claude/skills/verify-groups/check.mjs          # JSON summary vs baseline.json
//   node .claude/skills/verify-groups/check.mjs --trace  # also print counterexamples
//
// Exit: 0 = violations match baseline.json; 1 = new violation; 2 = a baseline violation is gone.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const SHARED = path.join(ROOT, 'supabase/functions/_shared');
const groups = await import(pathToFileURL(path.join(SHARED, 'groupActionsCore.mjs')));
const sessions = await import(pathToFileURL(path.join(SHARED, 'groupSessionsCore.mjs')));

const settle = () => new Promise((r) => setImmediate(r));
const makeScheduler = (prefix) => { const taken = []; return { taken, choose(n) { const c = taken.length < prefix.length ? prefix[taken.length] : 0; taken.push({ c, n }); return c; } }; };
const nextPrefix = (taken) => { let k = taken.length - 1; while (k >= 0 && taken[k].c + 1 >= taken[k].n) k--; return k < 0 ? null : [...taken.slice(0, k).map((t) => t.c), taken[k].c + 1]; };

const GID = 'g1';
// ---------- in-memory tables with the FK / PK behavior the SQL has ----------
function makeDb(members) {
    return {
        groups: new Set([GID]),
        members: new Map(Object.entries(members).map(([u, role]) => [Number(u), role])), // group_members PK (group_id, user_id)
        joined: new Map(Object.keys(members).map((u, i) => [Number(u), i])), // joined_at order
        clock: 100,
        session: { id: 's1', group_id: GID, status: 'active', started_by: 1 },
        responses: [],
    };
}
function makeRuntime(db, sched, log) {
    const pending = [];
    const op = (who, label, effect) => new Promise((resolve, reject) => pending.push({ who, label, effect, resolve, reject }));
    // Mirrors of the locked SQL functions in migrations/20261130100000_atomic_group_membership.sql.
    // Each one locks the study_groups row first, so it is one atomic step here.
    const groupPersistence = (who) => ({
        // group_leave(p_group_id, p_user_id)
        leaveGroup: (g, u) => op(who, `group_leave(${u}) [locked]`, () => {
            if (!db.groups.has(g) || !db.members.has(Number(u))) return { outcome: 'not_member', promoted_user_id: null };
            const others = [...db.members.keys()].filter((m) => m !== Number(u));
            if (!others.length) { db.groups.delete(GID); db.members.clear(); return { outcome: 'deleted_group', promoted_user_id: null }; }
            let promoted = null;
            if (db.members.get(Number(u)) === 'admin' && !others.some((m) => db.members.get(m) === 'admin')) {
                promoted = [...others].sort((x, y) => db.joined.get(x) - db.joined.get(y) || x - y)[0];
                db.members.set(promoted, 'admin');
            }
            db.members.delete(Number(u));
            return { outcome: 'left', promoted_user_id: promoted };
        }),
        // group_remove_member(p_group_id, p_actor_id, p_target_id)
        removeMember: (g, actor, target) => op(who, `group_remove_member(${actor} -> ${target}) [locked]`, () => {
            if (!db.groups.has(g) || db.members.get(Number(actor)) !== 'admin') return 'not_admin';
            if (Number(actor) === Number(target)) return 'self';
            if (!db.members.has(Number(target))) return 'not_member';
            db.members.delete(Number(target)); return 'removed';
        }),
        isActorBanned: () => op(who, 'SELECT ban state', () => false),
        // group_join(p_join_code, p_user_id): INSERT ... ON CONFLICT DO NOTHING under the group lock
        joinByCode: (_code, u) => op(who, `group_join(${u}) [locked]`, () => {
            if (!db.groups.has(GID)) return { outcome: 'invalid_code', group_id: null, group_name: null };
            if (db.members.has(Number(u))) return { outcome: 'already_member', group_id: GID, group_name: 'Bio 101' };
            db.members.set(Number(u), 'member'); db.joined.set(Number(u), db.clock++);
            return { outcome: 'joined', group_id: GID, group_name: 'Bio 101' };
        }),
        // group-sessions/index.ts loadMembership
        loadMembership: (g, u) => op(who, `SELECT membership(${u})`, () => (db.groups.has(g) && db.members.has(Number(u)) ? { role: db.members.get(Number(u)) } : null)),
        // group-sessions/index.ts session-respond / session-end
        loadSession: () => op(who, 'SELECT group_sessions', () => ({ ...db.session })),
        // UPSERT cram_responses; trigger guard_cram_response_session_active (FOR SHARE on the
        // session row) refuses it once the session has ended -> 409.
        upsertResponse: (r) => op(who, 'UPSERT cram_responses (guarded by session-active trigger)', () => {
            if (db.session.status !== 'active') throw Object.assign(new Error('This cram session has ended'), { status: 409 });
            db.responses.push({ ...r, sessionStatus: db.session.status });
        }),
        endSession: () => op(who, "UPDATE group_sessions SET status='ended'", () => { db.session.status = 'ended'; }),
    });
    async function drive() {
        await settle();
        while (pending.length) {
            const p = pending.splice(sched.choose(pending.length), 1)[0];
            try { const v = p.effect(); log.push(`${p.who}: ${p.label}`); p.resolve(v); } catch (e) { log.push(`${p.who}: ${p.label} -> ERROR ${e.message}`); p.reject(e); }
            await settle();
        }
    }
    return { groupPersistence, drive };
}

const join = (P, u) => groups.joinGroupAction({ actorId: u, joinCode: 'riv-abc', ...P });
const leave = (P, u) => groups.leaveGroupAction({ actorId: u, groupId: GID, ...P });
const remove = (P, u, target) => groups.removeGroupMemberAction({ actorId: u, groupId: GID, targetUserId: target, ...P });
const respond = (P, u) => sessions.respondToGroupSessionCardAction({ actorId: u, sessionId: 's1', cardId: 9, knewIt: true, ...P });
const end = (P, u) => sessions.endGroupSessionAction({ actorId: u, sessionId: 's1', ...P });

const SCENARIOS = [
    { id: 'two-admins-leave', story: 'admins 1 and 2 both tap Leave at the same time; member 3 stays', members: { 1: 'admin', 2: 'admin', 3: 'member' },
        requests: [['admin 1 leaves', (P) => leave(P, 1)], ['admin 2 leaves', (P) => leave(P, 2)]] },
    { id: 'admins-remove-each-other', story: 'admin 1 removes admin 2 while admin 2 removes admin 1; member 3 stays', members: { 1: 'admin', 2: 'admin', 3: 'member' },
        requests: [['admin 1 removes 2', (P) => remove(P, 1, 2)], ['admin 2 removes 1', (P) => remove(P, 2, 1)]] },
    { id: 'join-while-last-member-leaves', story: 'sole admin 1 leaves (group is deleted) while user 4 joins with the code', members: { 1: 'admin' },
        requests: [['admin 1 leaves', (P) => leave(P, 1)], ['user 4 joins', (P) => join(P, 4)]] },
    { id: 'double-join', story: 'user 4 double-taps Join', members: { 1: 'admin' },
        requests: [['user 4 joins (tap 1)', (P) => join(P, 4)], ['user 4 joins (tap 2)', (P) => join(P, 4)]] },
    { id: 'sole-admin-leaves', story: 'sole admin 1 leaves a group with members 3 and 5 (member 3 joined first)', members: { 1: 'admin', 3: 'member', 5: 'member' },
        requests: [['admin 1 leaves', (P) => leave(P, 1)]], expectLeaves: [1] },
    { id: 'sole-admin-and-heir-leave', story: 'sole admin 1 and member 3 (next in line) leave at the same time; member 5 stays', members: { 1: 'admin', 3: 'member', 5: 'member' },
        requests: [['admin 1 leaves', (P) => leave(P, 1)], ['member 3 leaves', (P) => leave(P, 3)]], expectLeaves: [1, 3] },
    { id: 'respond-while-session-ends', story: 'member 3 answers a cram card while starter 1 ends the session', members: { 1: 'admin', 3: 'member' },
        requests: [['member 3 responds', (P) => respond(P, 3)], ['starter 1 ends session', (P) => end(P, 1)]] },
];

const PROPERTIES = {
    'G1-group-keeps-an-admin': { says: 'A group that still has members always has at least one admin.',
        check: (db) => (db.groups.has(GID) && db.members.size > 0 && ![...db.members.values()].includes('admin') ? `group has ${db.members.size} member(s) and no admin; nobody can manage, rename or delete it` : null) },
    'G2-join-success-is-true': { says: 'If join returns "Successfully joined", the user is a member of an existing group.',
        check: (db, res) => { const ok = res.find((r) => r.ok && r.value?.message === 'Successfully joined group'); return ok && !(db.groups.has(GID) && db.members.has(4)) ? 'join reported success but the group (and the new membership) no longer exist' : null; } },
    'G3-no-500-on-races': { says: 'Racing requests get a 4xx answer, never an unhandled 500 database error.',
        check: (_db, res) => { const e = res.find((r) => !r.ok && (r.error.status ?? 500) >= 500); return e ? `${e.name}: 500 "${e.error.message}"` : null; } },
    'G5-sole-admin-can-leave': { says: 'An admin who taps Leave leaves (and the group keeps an admin while it has members).',
        check: (db, res, sc) => { const stuck = (sc.expectLeaves || []).filter((u) => db.members.has(u)); const failed = res.find((r) => !r.ok && /leaves/.test(r.name)); return stuck.length || failed ? `user(s) ${stuck.join(', ') || failed.name} could not leave${failed ? `: ${failed.error.status} ${failed.error.message}` : ''}` : null; } },
    'G4-no-writes-to-ended-session': { says: 'No card response is recorded after the cram session ended.',
        check: (db) => (db.responses.some((r) => r.sessionStatus === 'ended') ? 'response stored for an ended session (counts toward a closed leaderboard)' : null) },
};

async function check() {
    const failures = new Map(); let runs = 0;
    for (const sc of SCENARIOS) {
        let prefix = [];
        while (prefix) {
            const sched = makeScheduler(prefix); const log = []; const db = makeDb(sc.members);
            const rt = makeRuntime(db, sched, log);
            const res = [];
            for (const [name, fn] of sc.requests) fn(rt.groupPersistence(name)).then((value) => res.push({ name, ok: true, value }), (error) => res.push({ name, ok: false, error }));
            await rt.drive(); await settle();
            for (const r of res) log.push(`=> ${r.name}: ${r.ok ? r.value.message || 'ok' : `${r.error.status ?? 500} ${r.error.message}`}`);
            runs++;
            for (const [pid, p] of Object.entries(PROPERTIES)) {
                const msg = p.check(db, res, sc); if (!msg) continue;
                const key = `${pid} | ${sc.id}`; const prev = failures.get(key);
                if (!prev || log.length < prev.log.length) failures.set(key, { pid, scenario: sc.id, story: sc.story, msg, log, count: (prev?.count || 0) + 1 });
                else prev.count++;
            }
            prefix = nextPrefix(sched.taken);
        }
    }
    return { failures, runs };
}

const started = Date.now();
const { failures, runs } = await check();
const found = [...failures.keys()].sort();
const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8')).knownViolations;
const summary = {
    checker: 'verify-groups',
    realCode: ['_shared/groupActionsCore.mjs joinGroupAction, leaveGroupAction, removeGroupMemberAction', '_shared/groupSessionsCore.mjs respondToGroupSessionCardAction, endGroupSessionAction'],
    mirrors: ['migrations/20261130100000_atomic_group_membership.sql group_join, group_leave, group_remove_member (locked: one atomic step each) and the cram_responses session-active trigger', 'group-sessions/index.ts session-respond / session-end'],
    bound: `${SCENARIOS.length} scenarios of 2 concurrent requests; every interleaving of their SQL statements`,
    statesExplored: runs,
    invariants: Object.entries(PROPERTIES).map(([id, p]) => ({ id, says: p.says, holds: !found.some((k) => k.startsWith(id)) })),
    violations: found.map((k) => { const f = failures.get(k); return { id: f.pid, scenario: f.scenario, story: f.story, failingSchedules: f.count, result: f.msg, trace: f.log }; }),
    baseline: { new: found.filter((k) => !baseline.includes(k)), fixed: baseline.filter((k) => !failures.has(k)) },
    ms: Date.now() - started,
};
if (process.argv.includes('--trace')) for (const v of summary.violations) console.error(`\n${v.id} | ${v.scenario}: ${v.result}\n  ${v.trace.join('\n  ')}`);
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.baseline.new.length ? 1 : summary.baseline.fixed.length ? 2 : 0);
