// Study-group membership under concurrency (findings #9, #12, #13; verify-groups G1-G5).
// Fires real concurrent requests at group-actions / group-sessions as three seeded users,
// so the row locks in migration 20261130100000 are exercised against real Postgres.
import { PASSWORD, SUPABASE } from '../lib/config.mjs';

export const meta = {
  feature: 'groups',
  covers: 'Concurrent admin leave/remove keeps an admin; sole admin leaving promotes the oldest member; join racing the last leave; double-tap join is a 400; cram answers after the session ends are refused',
  doc: 'docs/features/README.md',
};

const EMAILS = { student: 'student@riven.test', pro: 'pro@riven.test', newbie: 'new@riven.test' };

async function tokenFor(email) {
  const res = await fetch(`${SUPABASE.url}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: SUPABASE.anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return (await res.json()).access_token;
}

export default async function ({ page, step, expect, signIn, sql }) {
  const tokens = Object.fromEntries(await Promise.all(Object.entries(EMAILS).map(async ([k, e]) => [k, await tokenFor(e)])));
  const ids = Object.fromEntries(await Promise.all(Object.entries(EMAILS).map(async ([k, e]) => [k, (await sql('select id from public.users where email = $1', [e]))[0].id])));
  const call = async (who, fn, method, body) => {
    const res = await fetch(`${SUPABASE.url}/functions/v1/${fn}`, {
      method,
      headers: { apikey: SUPABASE.anonKey, authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  // Seed a group directly (service-level insert); members in joined_at order.
  const makeGroup = async (code, members) => {
    const [{ id }] = await sql("insert into public.study_groups (name, join_code, created_by) values ($1, $2, $3) returning id", [`G ${code}`, code, ids[members[0][0]]]);
    for (const [i, [who, role]] of members.entries()) {
      await sql("insert into public.group_members (group_id, user_id, role, joined_at) values ($1, $2, $3, now() - make_interval(mins => $4))", [id, ids[who], role, 100 - i]);
    }
    return id;
  };
  const roles = async (groupId) => Object.fromEntries((await sql('select user_id, role from public.group_members where group_id = $1', [groupId])).map((r) => [r.user_id, r.role]));

  await step('two admins leaving at once: both leave, the remaining member becomes admin', async () => {
    const g = await makeGroup('RIV-T01', [['student', 'admin'], ['pro', 'admin'], ['newbie', 'member']]);
    const results = await Promise.all([call('student', 'group-actions', 'DELETE', { action: 'group-leave', groupId: g }), call('pro', 'group-actions', 'DELETE', { action: 'group-leave', groupId: g })]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await roles(g)).toEqual({ [ids.newbie]: 'admin' });
  });

  await step('admins removing each other at once: exactly one admin remains', async () => {
    const g = await makeGroup('RIV-T02', [['student', 'admin'], ['pro', 'admin'], ['newbie', 'member']]);
    const results = await Promise.all([
      call('student', 'group-actions', 'DELETE', { action: 'group-member-remove', groupId: g, userId: ids.pro }),
      call('pro', 'group-actions', 'DELETE', { action: 'group-member-remove', groupId: g, userId: ids.student }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
    const left = await roles(g);
    expect(Object.values(left).filter((r) => r === 'admin').length).toBe(1);
    expect(left[ids.newbie]).toBe('member');
  });

  await step('a sole admin can leave; the longest-standing member is promoted', async () => {
    const g = await makeGroup('RIV-T03', [['student', 'admin'], ['pro', 'member'], ['newbie', 'member']]);
    const res = await call('student', 'group-actions', 'DELETE', { action: 'group-leave', groupId: g });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ message: 'Left group successfully', promotedUserId: ids.pro });
    expect(await roles(g)).toEqual({ [ids.pro]: 'admin', [ids.newbie]: 'member' });
  });

  await step('join racing the last member leaving never reports a phantom join', async () => {
    const g = await makeGroup('RIV-T04', [['student', 'admin']]);
    const [leave, join] = await Promise.all([
      call('student', 'group-actions', 'DELETE', { action: 'group-leave', groupId: g }),
      call('newbie', 'group-actions', 'POST', { action: 'group-join', join_code: 'RIV-T04' }),
    ]);
    expect(leave.status).toBe(200);
    expect([200, 404]).toContain(join.status);
    const [{ n: groupsLeft }] = await sql('select count(*)::int as n from public.study_groups where id = $1', [g]);
    if (join.status === 200) {
      // Join won the lock: the student left a group that still had a member.
      expect(groupsLeft).toBe(1);
      expect(await roles(g)).toEqual({ [ids.newbie]: 'admin' });
    } else {
      expect(groupsLeft).toBe(0);
    }
  });

  await step('a double-tapped join is one membership and a 400, never a 500', async () => {
    const g = await makeGroup('RIV-T05', [['student', 'admin']]);
    const results = await Promise.all([1, 2].map(() => call('pro', 'group-actions', 'POST', { action: 'group-join', join_code: 'rIv-t05' })));
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(await roles(g)).toEqual({ [ids.student]: 'admin', [ids.pro]: 'member' });
  });

  await step('no cram answer is stored after the session ended', async () => {
    const g = await makeGroup('RIV-T06', [['student', 'admin'], ['pro', 'member']]);
    const [{ id: deckId }] = await sql("insert into public.decks (user_id, title) values ($1, 'Cram deck') returning id", [ids.student]);
    const [{ id: cardId }] = await sql("insert into public.cards (deck_id, front, back) values ($1, 'Q', 'A') returning id", [deckId]);
    const [{ id: sessionId }] = await sql("insert into public.cram_sessions (group_id, deck_id, started_by, status) values ($1, $2, $3, 'active') returning id", [g, deckId, ids.student]);
    const ok = await call('pro', 'group-sessions', 'POST', { action: 'session-respond', sessionId, cardId, knewIt: true });
    expect(ok.status).toBe(200);
    expect((await call('student', 'group-sessions', 'POST', { action: 'session-end', sessionId })).status).toBe(200);
    const late = await call('pro', 'group-sessions', 'POST', { action: 'session-respond', sessionId, cardId, knewIt: false });
    expect(late.status).toBe(404); // the pre-check sees the ended session
    // The race the pre-check cannot close: the trigger refuses any write after the end.
    let refused = false;
    try { await sql('insert into public.cram_responses (session_id, user_id, card_id, knew_it) values ($1, $2, $3, false) on conflict (session_id, user_id, card_id) do update set knew_it = false', [sessionId, ids.pro, cardId]); } catch (e) { refused = /has ended/.test(e.message); }
    expect(refused).toBe(true);
    const [{ knew_it: knewIt }] = await sql('select knew_it from public.cram_responses where session_id = $1', [sessionId]);
    expect(knewIt).toBe(true);

    // Answer and end at the same moment, several times: no answer is stored after the end.
    for (let i = 0; i < 5; i++) {
      const [{ id: s2 }] = await sql("insert into public.cram_sessions (group_id, deck_id, started_by, status) values ($1, $2, $3, 'active') returning id", [g, deckId, ids.student]);
      const [answer] = await Promise.all([
        call('pro', 'group-sessions', 'POST', { action: 'session-respond', sessionId: s2, cardId, knewIt: true }),
        call('student', 'group-sessions', 'POST', { action: 'session-end', sessionId: s2 }),
      ]);
      expect([200, 404, 409]).toContain(answer.status);
      const [{ n }] = await sql('select count(*)::int as n from public.cram_responses r join public.cram_sessions s on s.id = r.session_id where r.session_id = $1 and r.responded_at > s.ended_at', [s2]);
      expect(n).toBe(0);
      const [{ stored }] = await sql('select count(*)::int as stored from public.cram_responses where session_id = $1', [s2]);
      expect(stored).toBe(answer.status === 200 ? 1 : 0);
    }
  });

  await step('the groups page still renders for the promoted admin', async () => {
    await signIn('pro');
    await page.goto('/groups');
    await expect(page.getByText('G RIV-T03').filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
  });
}
