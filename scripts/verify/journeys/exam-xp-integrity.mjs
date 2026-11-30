// Exam XP integrity (health audit #1). Regression test for the exploit where a client
// inserted exam_attempts with score = total and called exam-complete to mint XP.
// Drives the real API as the signed-in student; the browser only shows the result.
import { PASSWORD, SUPABASE } from '../lib/config.mjs';

export const meta = {
  feature: 'mock-exams',
  covers: 'Clients cannot store or rewrite exams; forged exam attempts earn no XP; real attempts are re-scored server-side; one award per exam per day (blank and day-old attempts excluded); concurrent completes grant once; clients cannot reset xp_awarded/score or choose completed_at',
  doc: 'docs/features/mock-exams.md',
};

const QUESTIONS = [
  { type: 'mcq', question: 'Main site of ATP production?', options: ['Nucleus', 'Mitochondrion', 'Ribosome', 'Golgi'], correct_answer: 'Mitochondrion', marks: 1 },
  { type: 'true_false', question: 'The Krebs cycle produces NADH.', correct_answer: 'true', marks: 1 },
  { type: 'numeric', question: 'ATP per glucose?', correct_answer: '30', tolerance: 2, unit: 'ATP', marks: 1 },
  { type: 'multi_select', question: 'Krebs products?', options: ['NADH', 'FADH2', 'Glucose', 'CO2'], correct_answers: ['NADH', 'FADH2', 'CO2'], marks: 1 },
];

async function session() {
  const res = await fetch(`${SUPABASE.url}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: SUPABASE.anonKey, 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'student@riven.test', password: PASSWORD }),
  });
  return (await res.json()).access_token;
}

export default async function ({ page, step, expect, signIn, sql }) {
  const token = await session();
  const headers = { apikey: SUPABASE.anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const insertAttempt = async (row) => {
    const res = await fetch(`${SUPABASE.url}/rest/v1/exam_attempts`, { method: 'POST', headers: { ...headers, Prefer: 'return=representation' }, body: JSON.stringify(row) });
    const body = await res.json();
    if (!res.ok) throw new Error(`insert failed ${res.status} ${JSON.stringify(body)}`);
    return body[0].id;
  };
  const complete = async (attemptId) => (await fetch(`${SUPABASE.url}/functions/v1/exam-complete`, { method: 'POST', headers, body: JSON.stringify({ attemptId }) })).json();
  const xpTotal = async () => (await sql("select coalesce((select xp_total from public.study_user_stats s join public.users u on u.id = s.user_id where u.email = 'student@riven.test'), 0)::int as xp"))[0].xp;

  await step('a forged attempt with no exam earns no XP', async () => {
    const id = await insertAttempt({ score: 100, total: 100, exam_title: 'never taken', answers: [] });
    const res = await complete(id);
    expect(res.xpEarned).toBe(0);
    expect(await xpTotal()).toBe(0);
    const [row] = await sql('select score, total, xp_awarded from public.exam_attempts where id = $1', [id]);
    expect(row).toEqual({ score: 0, total: 0, xp_awarded: 0 });
  });

  let examId;
  await step('a forged score on a real exam is replaced by the server score', async () => {
    const [{ id: userId }] = await sql("select id from public.users where email = 'student@riven.test'");
    [{ id: examId }] = await sql("insert into public.mock_exams (user_id, title, questions) values ($1, 'XP integrity', $2::jsonb) returning id", [userId, JSON.stringify(QUESTIONS)]);
    // Two right (mcq via raw response, numeric via a legacy display string), two wrong but
    // claimed correct, and a client score of 4/4.
    const id = await insertAttempt({
      exam_id: examId, score: 4, total: 4,
      answers: [
        { response: 'Mitochondrion', isCorrect: true },
        { response: 'false', isCorrect: true },
        { selected: '31 ATP', isCorrect: false },
        { response: ['NADH'], isCorrect: true },
      ],
    });
    const res = await complete(id);
    expect(res.xpEarned).toBe(50); // 2/4 -> 50 XP, no 70% bonus
    const [row] = await sql('select score, total, xp_awarded from public.exam_attempts where id = $1', [id]);
    expect(row).toEqual({ score: 2, total: 4, xp_awarded: 50 });
  });

  const ALL_RIGHT = [{ response: 'Mitochondrion' }, { response: 'true' }, { response: '30' }, { response: ['NADH', 'FADH2', 'CO2'] }];
  await step('retaking the same exam the same day earns nothing more', async () => {
    const before = await xpTotal();
    const id = await insertAttempt({ exam_id: examId, score: 0, total: 0, answers: ALL_RIGHT });
    const res = await complete(id);
    expect(res.xpEarned).toBe(0);
    expect(await xpTotal()).toBe(before);
    const [row] = await sql('select score, total, xp_awarded from public.exam_attempts where id = $1', [id]);
    expect(row).toEqual({ score: 4, total: 4, xp_awarded: 0 });
  });

  let secondExamId;
  await step('a blank attempt does not use up the day; concurrent completes of one attempt grant XP once', async () => {
    const [{ id: userId }] = await sql("select id from public.users where email = 'student@riven.test'");
    [{ id: secondExamId }] = await sql("insert into public.mock_exams (user_id, title, questions) values ($1, 'XP integrity 2', $2::jsonb) returning id", [userId, JSON.stringify(QUESTIONS)]);
    const blank = await complete(await insertAttempt({ exam_id: secondExamId, score: 0, total: 0, answers: [] }));
    expect(blank.xpEarned).toBe(0);
    const before = await xpTotal();
    const id = await insertAttempt({ exam_id: secondExamId, score: 0, total: 0, answers: ALL_RIGHT });
    const results = await Promise.all([complete(id), complete(id), complete(id)]);
    const granted = results.filter((r) => r.xpEarned > 0);
    expect(granted.length).toBe(1);
    expect(granted[0].xpEarned).toBe(120);
    expect(await xpTotal()).toBe(before + 120);
    // 50 + 120 = 170 XP crosses the 120 XP level line; the level write only ever raises it.
    const [{ level }] = await sql("select level from public.study_user_stats s join public.users u on u.id = s.user_id where u.email = 'student@riven.test'");
    expect(level).toBe(2);
  });

  await step('an attempt finished more than a day ago earns nothing (legacy backdated rows)', async () => {
    const [{ id: userId }] = await sql("select id from public.users where email = 'student@riven.test'");
    const [{ id: oldExamId }] = await sql("insert into public.mock_exams (user_id, title, questions) values ($1, 'XP integrity old', $2::jsonb) returning id", [userId, JSON.stringify(QUESTIONS)]);
    const id = await insertAttempt({ exam_id: oldExamId, score: 0, total: 0, answers: ALL_RIGHT });
    // As written before completed_at was pinned (the database role bypasses the guard).
    await sql("update public.exam_attempts set completed_at = now() - interval '3 days' where id = $1", [id]);
    const before = await xpTotal();
    const res = await complete(id);
    expect(res.xpEarned).toBe(0);
    expect(await xpTotal()).toBe(before);
  });

  await step('resetting xp_awarded or score through PostgREST is refused', async () => {
    const [{ id }] = await sql('select id from public.exam_attempts where exam_id = $1 and xp_awarded = 120', [secondExamId]);
    const before = await xpTotal();
    for (const patch of [{ xp_awarded: null }, { score: 0 }, { total: 1 }, { completed_at: '2020-01-01T00:00:00Z' }]) {
      const res = await fetch(`${SUPABASE.url}/rest/v1/exam_attempts?id=eq.${id}`, { method: 'PATCH', headers, body: JSON.stringify(patch) });
      expect(res.ok).toBe(false);
    }
    const replay = await complete(id);
    expect(replay.xpEarned).toBe(0);
    expect(await xpTotal()).toBe(before);
    // A backdated attempt would open a fresh XP day: the database sets completed_at itself.
    const forgedInsert = await insertAttempt({ exam_id: examId, score: 4, total: 4, xp_awarded: 999, completed_at: '2020-01-01T00:00:00Z', answers: [] });
    const [row] = await sql("select xp_awarded, completed_at > now() - interval '1 minute' as fresh from public.exam_attempts where id = $1", [forgedInsert]);
    expect(row).toEqual({ xp_awarded: null, fresh: true });
  });

  await step('clients cannot store or rewrite an exam (its answers decide XP), but can delete one', async () => {
    const [{ id: userId }] = await sql("select id from public.users where email = 'student@riven.test'");
    const forged = await fetch(`${SUPABASE.url}/rest/v1/mock_exams`, { method: 'POST', headers, body: JSON.stringify({ user_id: userId, title: 'forged', questions: [{ type: 'true_false', question: 'Yes?', correct_answer: 'true', marks: 100 }] }) });
    expect(forged.ok).toBe(false);
    const rewrite = await fetch(`${SUPABASE.url}/rest/v1/mock_exams?id=eq.${examId}`, { method: 'PATCH', headers, body: JSON.stringify({ questions: [] }) });
    expect(rewrite.ok).toBe(false);
    const [{ n }] = await sql("select jsonb_array_length(questions)::int as n from public.mock_exams where id = $1", [examId]);
    expect(n).toBe(QUESTIONS.length);
    const [{ id: spare }] = await sql("insert into public.mock_exams (user_id, title, questions) values ($1, 'spare', '[]'::jsonb) returning id", [userId]);
    const del = await fetch(`${SUPABASE.url}/rest/v1/mock_exams?id=eq.${spare}`, { method: 'DELETE', headers });
    expect(del.ok).toBe(true);
    const [{ left }] = await sql('select count(*)::int as left from public.mock_exams where id = $1', [spare]);
    expect(left).toBe(0);
  });

  await step('the dashboard shows the server-awarded XP', async () => {
    await signIn('student');
    await page.goto('/dashboard');
    await expect(page.locator('[data-dashboard-ready="true"]').first()).toBeVisible({ timeout: 30_000 });
  });
}
