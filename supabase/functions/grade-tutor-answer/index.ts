import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

import { ensureApiKey, createHttpError } from '../_shared/aiCore.mjs';
import { createAiClient } from '../_shared/aiClient.ts';
import { getAiModelMap } from '../_shared/aiJobs.ts';
import { resolveSupabaseUser } from '../_shared/auth.ts';
import { getCorsHeaders, jsonResponse, normalizeRequestError } from '../_shared/http.ts';
import { checkRateLimit } from '../_shared/rateLimit.ts';
import { getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';
import { resolveTutorCardForGrading } from '../_shared/tutorXpCore.mjs';

const ALLOWED_OUTCOMES = new Set(['correct', 'partial', 'incorrect', 'misconception']);

// Grading runs LLM-first on every answer, so bound the call: the client races its own
// timeout and falls back to local matching, but a 504 here keeps a slow Groq call from
// holding the connection open.
const GRADE_TIMEOUT_MS = 9000;
const withGradeTimeout = <T>(work: Promise<T>): Promise<T> =>
  Promise.race([
    work,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(createHttpError('Grading timed out. Please try again.', 504)), GRADE_TIMEOUT_MS)),
  ]);

const asStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];

const formatIdeaList = (ideas: string[]): string =>
  ideas.length ? ideas.map((idea) => `- ${idea.replace(/-/g, ' ')}`).join('\n') : '(none specified)';

const formatMisconceptions = (
  misconceptions: Array<{ id?: string; description?: string }>,
): string => (
  misconceptions.length
    ? misconceptions
      .map((m) => `- id "${m.id}": ${m.description || 'common mistake for this concept'}`)
      .join('\n')
    : '(none specified)'
);

serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: getCorsHeaders(request) });
  }
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, { status: 405 }, request);
  }

  try {
    const body = await request.json().catch(() => ({}));
    // Parallel: rate limit + auth (no quota consumed — grading is part of the tutor experience)
    const [rl, authUser] = await Promise.all([
      checkRateLimit(request, 'grading'),
      resolveSupabaseUser(request),
    ]);
    if (rl) return rl;

    // Current clients send { guideId, cardId, studentAnswer }: grade against the caller's own
    // stored card and record the outcome (the only input to tutor XP). Older clients send the
    // card fields themselves; they are graded as before but nothing is recorded, so they
    // cannot earn per-card XP (docs/design/study-session-xp.md).
    const guideId = typeof body.guideId === 'string' ? body.guideId.trim() : '';
    const cardId = typeof body.cardId === 'string' ? body.cardId.trim() : '';
    const studentAnswer = body.studentAnswer;
    let recordFor: { guideId: string; cardId: string } | null = null;
    let card: {
      prompt: string;
      targetAnswer: string;
      requiredIdeas: string[];
      optionalIdeas: string[];
      misconceptions: Array<{ id?: string; description?: string }>;
    };

    if (guideId && cardId) {
      const { data: guide, error: guideError } = await getSupabaseAdmin()
        .from('study_guides')
        .select('guide_data')
        .eq('id', guideId)
        .eq('user_id', authUser.id)
        .maybeSingle();
      if (guideError) throw guideError;
      const stored = guide ? resolveTutorCardForGrading(guide.guide_data, cardId) : null;
      if (!stored) throw createHttpError('Study guide card not found', 404);
      card = stored;
      recordFor = { guideId, cardId };
    } else {
      card = {
        prompt: body.prompt,
        targetAnswer: body.targetAnswer,
        requiredIdeas: asStringArray(body.requiredIdeas),
        optionalIdeas: asStringArray(body.optionalIdeas),
        misconceptions: Array.isArray(body.misconceptions) ? body.misconceptions : [],
      };
    }
    const { prompt: question, targetAnswer, requiredIdeas, optionalIdeas, misconceptions } = card;

    if (!question || !studentAnswer) {
      throw createHttpError('Missing required fields: guideId and cardId (or prompt), studentAnswer', 400);
    }

    if (typeof studentAnswer === 'string' && studentAnswer.length > 5000) {
      throw createHttpError('Answer is too long. Please limit to ~1000 words.', 400);
    }

    const apiKey = Deno.env.get('OPENAI_API_KEY') ?? '';
    ensureApiKey(apiKey);

    const prompt = `You are River, a warm, encouraging tutor grading a student's free-response answer during a one-on-one study session. Grade for genuine conceptual understanding, the way a great human tutor would, NOT by matching keywords.

QUESTION:
${question}

MODEL ANSWER (a reference, not the only acceptable wording):
${targetAnswer || '(none provided)'}

REQUIRED IDEAS the answer should convey (by meaning, in any words):
${formatIdeaList(requiredIdeas)}

OPTIONAL / BONUS IDEAS:
${formatIdeaList(optionalIdeas)}

KNOWN MISCONCEPTIONS to watch for:
${formatMisconceptions(misconceptions)}

STUDENT'S ANSWER:
${studentAnswer}

GRADING PRINCIPLES:
- Judge meaning, not vocabulary. Accept synonyms, paraphrases, informal language, shorthand, and partial wording. If the student clearly understands the idea in their own words, that idea is demonstrated.
- Be generous with partial credit. A student who shows the core idea but misses a detail is "partial", not "incorrect".
- Mark "correct" when all (or essentially all) required ideas are genuinely present, even if phrased loosely.
- Mark "incorrect" only when the answer truly does not show understanding of the required ideas.
- Mark "misconception" only when the answer clearly reflects one of the listed misconceptions; set misconceptionId to that id.
- matchedIdeas / missingIdeas must come from the REQUIRED/OPTIONAL ideas above, by meaning.
- "feedback": one or two warm, specific sentences. Acknowledge what they got right first. Encouraging, never sarcastic.
- "nudge": for partial/incorrect/misconception, a short Socratic question guiding them toward the missing idea (do NOT reveal the answer). null when correct.
- Do not use em dashes.

Output ONLY a valid JSON object with these keys:
- "outcome": one of "correct" | "partial" | "incorrect" | "misconception"
- "score": number between 0 and 1
- "matchedIdeas": array of idea strings the student demonstrated
- "missingIdeas": array of required idea strings still missing
- "misconceptionId": string id or null
- "feedback": string
- "nudge": string or null

Example:
{
  "outcome": "partial",
  "score": 0.6,
  "matchedIdeas": ["two daughter cells"],
  "missingIdeas": ["identical genetic material"],
  "misconceptionId": null,
  "feedback": "Nice, you've got that mitosis makes two daughter cells. There's one more piece about the DNA in those cells.",
  "nudge": "What do the chromosomes in each new cell look like compared to the original?"
}`;

    const ai = createAiClient(apiKey, undefined, { feature: 'grading' });
    const rawText = await withGradeTimeout(ai.generateContent({
      model: getAiModelMap().grading,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 512,
      responseFormat: 'json_object',
    }));

    let result;
    try {
      let cleaned = rawText.trim();
      if (cleaned.startsWith('```json')) {
        cleaned = cleaned.replace(/^```json\s*/i, '').replace(/\s*```$/u, '');
      } else if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```\s*/u, '').replace(/\s*```$/u, '');
      }
      result = JSON.parse(cleaned.trim());
    } catch {
      throw createHttpError('AI returned invalid grading format.', 500);
    }

    const outcome = ALLOWED_OUTCOMES.has(result.outcome) ? result.outcome : null;
    let score = typeof result.score === 'number' ? result.score : null;
    if (score === null && outcome) {
      // Derive a sensible score if the model omitted it
      score = outcome === 'correct' ? 1 : outcome === 'partial' ? 0.5 : 0;
    }
    if (outcome === null || score === null) {
      throw createHttpError('AI returned invalid grading result.', 500);
    }
    score = Math.min(1, Math.max(0, score));

    if (recordFor) {
      const { error: recordError } = await getSupabaseAdmin()
        .from('tutor_card_outcomes')
        .insert({ user_id: authUser.id, guide_id: recordFor.guideId, card_id: recordFor.cardId, outcome, score });
      if (recordError) throw recordError;
    }

    return jsonResponse({
      outcome,
      score,
      matchedIdeas: asStringArray(result.matchedIdeas),
      missingIdeas: asStringArray(result.missingIdeas),
      misconceptionId: typeof result.misconceptionId === 'string' ? result.misconceptionId : null,
      feedback: typeof result.feedback === 'string' ? result.feedback : '',
      nudge: typeof result.nudge === 'string' && result.nudge.trim() ? result.nudge : null,
    }, { status: 200 }, request);
  } catch (error: unknown) {
    const requestError = normalizeRequestError(error);
    console.error('[grade-tutor-answer edge function] error', requestError);
    const status = typeof requestError.status === 'number' ? requestError.status : 500;
    return jsonResponse(
      { error: typeof requestError.status === 'number' ? requestError.message : 'An unexpected error occurred.' },
      { status },
      request,
    );
  }
});
