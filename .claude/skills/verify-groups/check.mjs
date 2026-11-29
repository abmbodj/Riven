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
        session: { id: 's1', group_id: GID, status: 'active', started_by: 1 },
        responses: [],
    };
}
function makeRuntime(db, sched, log) {
    const pending = [];
    const op = (who, label, effect) => new Promise((resolve, reject) => pending.push({ who, label, effect, resolve, reject }));
    const groupPersistence = (who) => ({
        // group-actions/index.ts:85-95 loadGroupMembership
        loadMembership: (g, u) => op(who, `SELECT membership(${u})`, () => (db.groups.has(g) && db.members.has(Number(u)) ? { role: db.members.get(Number(u)) } : null)),
        loadTargetMembership: (g, u) => op(who, `SELECT membership(${u})`, () => (db.groups.has(g) && db.members.has(Number(u)) ? { role: db.members.get(Number(u)) } : null)),
        // 97-110 countGroupMembers
        countAdmins: () => op(who, 'COUNT admins', () => [...db.members.values()].filter((r) => r === 'admin').length),
        countMembers: () => op(who, 'COUNT members', () => db.members.size),
        // 287-294 DELETE study_groups (members cascade)
        deleteGroup: () => op(who, 'DELETE study_groups (cascade members)', () => { db.groups.delete(GID); db.members.clear(); }),
        // 295-303, 316-324 DELETE group_members
        removeMembership: (_g, u) => op(who, `DELETE membership(${u})`, () => { db.members.delete(Number(u)); }),
        isActorBanned: () => op(who, 'SELECT ban state', () => false),
        // 252-262 loadGroupByCode
        loadGroupByCode: () => op(who, 'SELECT group by join code', () => (db.groups.has(GID) ? { id: GID, name: 'Bio 101' } : null)),
        // 264-273 INSERT group_members (PK + FK to study_groups)
        addMember: (g, u, role) => op(who, `INSERT membership(${u})`, () => {
            if (!db.groups.has(g)) throw Object.assign(new Error('insert violates foreign key constraint'), { status: 500 });
            if (db.members.has(Number(u))) throw Object.assign(new Error('duplicate key value violates unique constraint'), { status: 500 });
            db.members.set(Number(u), role);
        }),
        // group-sessions/index.ts session-respond / session-end
        loadSession: () => op(who, 'SELECT group_sessions', () => ({ ...db.session })),
        upsertResponse: (r) => op(who, 'UPSERT group_session_responses', () => { db.responses.push({ ...r, sessionStatus: db.session.status }); }),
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
                const msg = p.check(db, res); if (!msg) continue;
                const key = `${pid} | ${sc.id}`; const prev = failures.get(key);
                if (!prev || log.length < prev.log.length) failures.set(key, { pid, scenario: sc.id, story: sc.story, msg, log, count: (prev?.count || 0) + 1 });
                else prev.count++;
            }
            prefix = nextPrefix(sched.taken);
        }
    }
    return { failures, runs };
}

// Static check: is there any endpoint that can make another member an admin? leaveGroupAction
// tells a sole admin "You must promote another admin before leaving" (groupActionsCore.mjs:221-226).
const actionsSrc = readFileSync(path.join(ROOT, 'supabase/functions/group-actions/index.ts'), 'utf8');
const actions = [...actionsSrc.matchAll(/action === '([a-z-]+)'/g)].map((m) => m[1]);
const promoteExists = actions.some((a) => /promote|role/.test(a)) || /update\(\{\s*role:/.test(actionsSrc);

const started = Date.now();
const { failures, runs } = await check();
if (!promoteExists) failures.set('G5-sole-admin-can-leave | static', { pid: 'G5-sole-admin-can-leave', scenario: 'static', story: 'sole admin of a group with other members tries to leave', msg: `no group-actions endpoint changes a member's role (actions: ${actions.join(', ')}); the only exits are deleting the group for everyone or staying admin forever`, log: ['admin 1 leaves (members: 1 admin, 3 member) => 400 "You must promote another admin before leaving, or delete the group."', 'no promote endpoint exists'], count: 1 });
const found = [...failures.keys()].sort();
const baseline = JSON.parse(readFileSync(path.join(HERE, 'baseline.json'), 'utf8')).knownViolations;
const summary = {
    checker: 'verify-groups',
    realCode: ['_shared/groupActionsCore.mjs joinGroupAction, leaveGroupAction, removeGroupMemberAction', '_shared/groupSessionsCore.mjs respondToGroupSessionCardAction, endGroupSessionAction'],
    mirrors: ['group-actions/index.ts persistence callbacks 85-110, 240-327', 'group-sessions/index.ts session-respond / session-end'],
    bound: `${SCENARIOS.length} scenarios of 2 concurrent requests; every interleaving of their SQL statements`,
    statesExplored: runs,
    invariants: [...Object.entries(PROPERTIES).map(([id, p]) => ({ id, says: p.says })), { id: 'G5-sole-admin-can-leave', says: 'A sole admin can hand over the group and leave.' }].map((i) => ({ ...i, holds: !found.some((k) => k.startsWith(i.id)) })),
    violations: found.map((k) => { const f = failures.get(k); return { id: f.pid, scenario: f.scenario, story: f.story, failingSchedules: f.count, result: f.msg, trace: f.log }; }),
    baseline: { new: found.filter((k) => !baseline.includes(k)), fixed: baseline.filter((k) => !failures.has(k)) },
    ms: Date.now() - started,
};
if (process.argv.includes('--trace')) for (const v of summary.violations) console.error(`\n${v.id} | ${v.scenario}: ${v.result}\n  ${v.trace.join('\n  ')}`);
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.baseline.new.length ? 1 : summary.baseline.fixed.length ? 2 : 0);
