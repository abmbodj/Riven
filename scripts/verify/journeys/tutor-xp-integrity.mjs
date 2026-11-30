// Tutor XP integrity (docs/design/study-session-xp.md; findings #2 tutor variant, #7).
// XP for tutor sessions comes only from outcomes grade-tutor-answer recorded against the
// stored card, credited once per unit by award_xp. Drives the real API as the student.
import { PASSWORD, SUPABASE } from '../lib/config.mjs';

export const meta = {
  feature: 'ai-tutor',
  covers: 'Tutor XP from recorded outcomes only: legacy grades record nothing; replay after a study_state reset and fabricated states earn 0; concurrent completes award once; clients cannot write guide_data, study_user_stats, tutor_card_outcomes or xp_ledger',
  doc: 'docs/features/ai-tutor.md',
};

const card = (id, prompt) => ({
  id, concept_id: 'k1', type: 'recall', prompt, target_answer: 'In the cytoplasm',
  required_idea_tags: ['cytoplasm'], optional_idea_tags: [], misconception_tags: [],
});
const GUIDE_DATA = {
  session_meta: { title: 'XP integrity' },
  river: { opening: 'Let us look at glycolysis.' },
  knowledge_map: { concepts: [{ id: 'k1', title: 'Glycolysis', summary: 'Splitting glucose' }] },
  cards: [card('c1', 'Where does glycolysis happen?'), card('c2', 'Where is glucose split?')],
};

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
  const fn = async (name, body) => {
    const res = await fetch(`${SUPABASE.url}/functions/v1/${name}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const rest = (path, method, body) => fetch(`${SUPABASE.url}/rest/v1/${path}`, { method, headers: { ...headers, Prefer: 'return=representation' }, body: body && JSON.stringify(body) });
  const [{ id: userId }] = await sql("select id from public.users where email = 'student@riven.test'");
  const xpTotal = async () => (await sql('select coalesce((select xp_total from public.study_user_stats where user_id = $1), 0)::int as xp', [userId]))[0].xp;
  const outcomeCount = async (guideId) => (await sql('select count(*)::int as n from public.tutor_card_outcomes where guide_id = $1', [guideId]))[0].n;

  let guideId;
  await step('seed a generated guide (server-side insert)', async () => {
    [{ id: guideId }] = await sql("insert into public.study_guides (user_id, title, guide_data, format_version) values ($1, 'XP integrity', $2::jsonb, 2) returning id", [userId, JSON.stringify(GUIDE_DATA)]);
    expect(await xpTotal()).toBe(0);
  });

  await step('a legacy grade (card fields from the client) is graded but not recorded', async () => {
    const res = await fn('grade-tutor-answer', { prompt: 'anything', targetAnswer: 'x', studentAnswer: 'cytoplasm' });
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('correct');
    expect(await outcomeCount(guideId)).toBe(0);
  });

  await step('a grade against the stored card is recorded; an unknown card is 404', async () => {
    const res = await fn('grade-tutor-answer', { guideId, cardId: 'c1', studentAnswer: 'In the cytoplasm', prompt: 'ignored', targetAnswer: 'ignored' });
    expect(res.status).toBe(200);
    expect(await outcomeCount(guideId)).toBe(1);
    expect((await fn('grade-tutor-answer', { guideId, cardId: 'nope', studentAnswer: 'x' })).status).toBe(404);
  });

  await step('completing the session awards the mastered card and the daily bonus', async () => {
    const res = await fn('study-session-complete', { guideId, mode: 'guided' });
    expect(res.status).toBe(200);
    expect(res.body.xpEarned).toBe(30); // 20 (c1 mastered) + 10 daily bonus
    expect(await xpTotal()).toBe(30);
    const ledger = await sql('select source_type, source_id, xp from public.xp_ledger where user_id = $1 order by source_type', [userId]);
    expect(ledger.map((r) => r.source_type)).toEqual(['tutor_card_mastered', 'tutor_session_bonus']);
  });

  await step('resetting study_state and replaying earns nothing; a fabricated state earns nothing', async () => {
    expect((await rest(`study_guides?id=eq.${guideId}`, 'PATCH', { study_state: {} })).ok).toBe(true);
    expect((await fn('study-session-complete', { guideId })).body.xpEarned).toBe(0);
    const fabricated = { card_states: { c1: { status: 'mastered', completed: true, attempts: 1 }, c2: { status: 'mastered', completed: true, attempts: 1 } }, concept_mastery: { k1: { score: 100, attempts: 9, correct_attempts: 9 } } };
    expect((await fn('study-session-complete', { guideId, studyStateAfter: fabricated, mode: 'cram' })).body.xpEarned).toBe(0);
    expect(await xpTotal()).toBe(30);
  });

  await step('concurrent completes after a new correct answer award it once', async () => {
    await fn('grade-tutor-answer', { guideId, cardId: 'c2', studentAnswer: 'In the cytoplasm' });
    const results = await Promise.all([1, 2, 3].map(() => fn('study-session-complete', { guideId })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results.reduce((sum, r) => sum + r.body.xpEarned, 0)).toBe(20);
    expect(await xpTotal()).toBe(50);
  });

  await step('clients cannot rewrite the answer key, forge a guide, or write XP tables', async () => {
    expect((await rest(`study_guides?id=eq.${guideId}`, 'PATCH', { guide_data: { ...GUIDE_DATA, cards: [card('c1', '1+1?')] } })).ok).toBe(false);
    expect((await rest('study_guides', 'POST', { user_id: userId, title: 'forged', guide_data: GUIDE_DATA })).ok).toBe(false);
    expect((await rest('study_guides', 'POST', { user_id: userId, title: 'plain guide' })).ok).toBe(true);
    expect((await rest(`study_user_stats?user_id=eq.${userId}`, 'PATCH', { xp_total: 99999 })).ok).toBe(false);
    expect((await rest('tutor_card_outcomes', 'POST', { user_id: userId, guide_id: guideId, card_id: 'c1', outcome: 'correct', score: 1 })).ok).toBe(false);
    expect((await rest('xp_ledger', 'POST', { user_id: userId, source_type: 'exam_attempt', source_id: 'x', xp: 500 })).ok).toBe(false);
    expect(await xpTotal()).toBe(50);
    // Reads of the student's own rows still work.
    const own = await (await rest(`xp_ledger?select=xp`, 'GET')).json();
    expect(own.reduce((sum, r) => sum + r.xp, 0)).toBe(50);
  });

  await step('the dashboard renders with the server-awarded XP', async () => {
    await signIn('student');
    await page.goto('/dashboard');
    await expect(page.locator('[data-dashboard-ready="true"]').first()).toBeVisible({ timeout: 30_000 });
  });
}
