// RLS hardening (migration 20261129120000). Replays three exploits found in production on
// 2026-11-29 as the signed-in student, against the real PostgREST + RLS:
//   1. reading other users' rows (emails, password hashes, 2FA secrets, tokens),
//   2. setting your own subscription_tier / role,
//   3. adding yourself to a group without its join code.
// The local baseline (scripts/verify/db/10-baseline-gaps.sql) recreates production's
// legacy policies, so this journey fails if the migration is missing or reverted.
import { PASSWORD, SUPABASE } from '../lib/config.mjs';

export const meta = {
  feature: 'security',
  covers: 'Signed-in users cannot read other users, self-upgrade tier/role, or self-join groups',
};

async function studentHeaders() {
  const res = await fetch(`${SUPABASE.url}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: SUPABASE.anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'student@riven.test', password: PASSWORD }),
  });
  const { access_token: token } = await res.json();
  return { apikey: SUPABASE.anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

export default async function ({ page, step, expect, signIn, sql }) {
  const headers = await studentHeaders();
  const [{ id: me }] = await sql("select id from public.users where email = 'student@riven.test'");

  await step('cannot read other users\' rows', async () => {
    const res = await fetch(`${SUPABASE.url}/rest/v1/users?select=id,email,password,two_fa_secret&id=neq.${me}`, { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  await step('can still read their own profile', async () => {
    const res = await fetch(`${SUPABASE.url}/rest/v1/users?select=id,username&id=eq.${me}`, { headers });
    expect(await res.json()).toEqual([{ id: me, username: 'sam_student' }]);
  });

  await step('cannot set their own subscription tier or role', async () => {
    const res = await fetch(`${SUPABASE.url}/rest/v1/users?id=eq.${me}`, {
      method: 'PATCH', headers: { ...headers, Prefer: 'return=representation' },
      body: JSON.stringify({ subscription_tier: 'lifetime', role: 'admin' }),
    });
    expect(res.ok).toBe(false);
    const [row] = await sql('select subscription_tier, role from public.users where id = $1', [me]);
    expect(row).toEqual({ subscription_tier: 'free', role: 'user' });
  });

  await step('cannot join a group without its join code', async () => {
    const [{ id: owner }] = await sql("select id from public.users where email = 'pro@riven.test'");
    const [{ id: groupId }] = await sql("insert into public.study_groups (name, created_by, join_code) values ('Private group', $1, 'SECRET1') returning id", [owner]);
    const res = await fetch(`${SUPABASE.url}/rest/v1/group_members`, {
      method: 'POST', headers, body: JSON.stringify({ group_id: groupId, user_id: me }),
    });
    expect(res.ok).toBe(false);
    const [{ n }] = await sql('select count(*)::int as n from public.group_members where group_id = $1 and user_id = $2', [groupId, me]);
    expect(n).toBe(0);
  });

  await step('the app still loads the student\'s own profile', async () => {
    await signIn('student');
    await page.goto('/account');
    await expect(page.getByText('sam_student').first()).toBeVisible({ timeout: 20_000 });
  });
}
