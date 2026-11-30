// The mock-exam insights hub: persona, pace, trend, habits and recommended next steps, built
// from a student's exam attempts (RIV-025: moved out of authApi.js and separated from the data
// access in api/examInsightsApi.ts, so it is pure and testable without Supabase).
import {
  buildAggregatePaceTemperament,
  buildStrengthInsights,
  MIN_HUB_INSIGHT_ATTEMPTS,
} from './examInsightSignals.js';

/** The attempt columns the hub reads (exam_attempts joined with its live mock_exams row). */
export type InsightAttempt = {
  id: string;
  exam_id?: string | null;
  exam_source_id?: string | null;
  score?: number | null;
  total?: number | null;
  completed_at?: string | null;
  exam_title?: string | null;
  class_id?: string | null;
  exam_mode?: string | null;
  duration_seconds?: number | null;
  topic_breakdown?: unknown;
  mock_exams?: { id?: string | null; class_id?: string | null; title?: string | null; exam_mode?: string | null } | null;
};

export type InsightClass = { id: string; name: string; color?: string | null };
export type ClassOption = { id: string; name: string; color?: string | null; attemptCount: number };
type PaceTemperament = ReturnType<typeof buildAggregatePaceTemperament>;

const getAttemptPercentage = (attempt: InsightAttempt | null | undefined) => {
  const total = Number(attempt?.total || 0);
  if (total <= 0) return null;
  return Math.round((Number(attempt?.score || 0) / total) * 100);
};

const averageNumbers = (values: number[]) => {
  if (!Array.isArray(values) || values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
};

const isNumber = (value: number | null): value is number => value != null;
const formatEvidencePercent = (value: number) => `${Math.round(value)}%`;

const getAttemptLiveExam = (attempt: InsightAttempt | null | undefined) => attempt?.mock_exams || null;
const getAttemptTitle = (attempt: InsightAttempt | null | undefined) => getAttemptLiveExam(attempt)?.title || attempt?.exam_title || 'Exam';
export const getAttemptClassId = (attempt: InsightAttempt | null | undefined) => getAttemptLiveExam(attempt)?.class_id || attempt?.class_id || null;
const getAttemptExamMode = (attempt: InsightAttempt | null | undefined) => getAttemptLiveExam(attempt)?.exam_mode || attempt?.exam_mode || 'standard';
const getAttemptSourceExamId = (attempt: InsightAttempt | null | undefined) => attempt?.exam_source_id || attempt?.exam_id || getAttemptLiveExam(attempt)?.id || null;
const getAttemptLiveExamId = (attempt: InsightAttempt | null | undefined) => getAttemptLiveExam(attempt)?.id || null;

const hasMediumOrHighConfidence = (temperament: PaceTemperament | null) => (
  temperament?.confidence === 'medium' || temperament?.confidence === 'high'
);

type PersonaInput = {
  totalAttempts: number;
  averageScore: number | null;
  averagePaceSeconds: number | null;
  trendDelta: number | null;
  retryRate: number;
  latestAttempt: InsightAttempt | null;
  paceTemperament: PaceTemperament | null;
};

export type Persona = {
  key: string;
  label: string;
  description: string;
  evidence: string[];
  strengths?: string[];
  improvements: string[];
  paceTemperament: PaceTemperament | null;
  strengthInsights?: unknown;
};

const buildExamPersona = ({
  totalAttempts,
  averageScore,
  averagePaceSeconds,
  trendDelta,
  retryRate,
  latestAttempt,
  paceTemperament,
}: PersonaInput): Persona => {
  const temperament = paceTemperament || null;
  const isRushingTemperament = temperament?.key === 'rushing' && hasMediumOrHighConfidence(temperament);
  const isNaturalFast = temperament?.key === 'natural-fast' && hasMediumOrHighConfidence(temperament);

  if (totalAttempts < MIN_HUB_INSIGHT_ATTEMPTS) {
    return {
      key: 'getting-started',
      label: 'Getting Started',
      description: 'You are still building a useful exam pattern. A few more attempts will reveal pace, pressure points, and score trends.',
      evidence: [
        `${totalAttempts} completed attempt${totalAttempts === 1 ? '' : 's'}`,
        `Need ${MIN_HUB_INSIGHT_ATTEMPTS}+ attempts for trend data`,
      ],
      improvements: [
        'Take another mock exam this week to establish a baseline.',
        'Keep your next attempt linked to a class so your stats stay organized by subject.',
      ],
      paceTemperament: temperament,
    };
  }

  const retakeWithoutLift = retryRate >= 0.5 && (trendDelta == null || trendDelta < 5);
  const rushingBand = isRushingTemperament && averageScore != null && averageScore >= 60 && averageScore < 80;
  const shouldCrammingLoop = (averageScore != null && averageScore < 60)
    || (trendDelta != null && trendDelta <= -8)
    || retakeWithoutLift
    || rushingBand;

  if (shouldCrammingLoop) {
    const rushingDescription = isRushingTemperament
      ? 'You are finishing quickly, but harder questions and fast misses suggest you may be moving on before ideas fully land.'
      : 'You are putting attempts on the board, but the results suggest you may be repeating tests faster than you are closing knowledge gaps.';
    return {
      key: isRushingTemperament ? 'cramming-loop-rushing' : 'cramming-loop',
      label: 'Cramming Loop',
      description: rushingDescription,
      evidence: [
        averageScore != null ? `${formatEvidencePercent(averageScore)} average score` : 'Low recent performance',
        isRushingTemperament && temperament?.evidence?.[0]
          ? temperament.evidence[0]
          : retryRate > 0 ? `${formatEvidencePercent(retryRate * 100)} retake rate` : 'Trend slipping',
      ],
      improvements: [
        isRushingTemperament
          ? 'Slow down on the next timed run and leave room for a short review pass.'
          : 'Pause back-to-back retakes and switch to a fresh mock after reviewing one recent attempt.',
        latestAttempt?.mock_exams?.title
          ? `Review the misses from ${latestAttempt.mock_exams.title} before taking it again.`
          : 'Review one recent attempt before starting another full exam.',
      ],
      paceTemperament: temperament,
    };
  }

  if (isNaturalFast && averageScore != null && averageScore >= 80 && averagePaceSeconds != null && averagePaceSeconds <= 75) {
    return {
      key: 'fast-and-accurate',
      label: 'Fast & Accurate',
      description: 'You are exam-ready under time pressure — quick pacing with accuracy that holds on harder questions.',
      evidence: [
        `${formatEvidencePercent(averageScore)} average score`,
        `${Math.round(averagePaceSeconds)}s per question`,
        ...(temperament?.evidence?.filter((item: string) => item.includes('hard')) || []),
      ],
      strengths: [
        temperament?.label ? `${temperament.label} on recent timed mocks` : 'Strong pace with controlled accuracy',
        `${formatEvidencePercent(averageScore)} average with fast pacing`,
      ],
      improvements: [
        'Mix in a fresh exam from the same class so your fastest lane stays honest.',
        'Retake a recent exam only after reviewing mistakes once to keep practice challenging.',
      ],
      paceTemperament: temperament,
    };
  }

  if (totalAttempts >= 4 && trendDelta != null && trendDelta >= 8 && !isRushingTemperament) {
    return {
      key: 'steady-climber',
      label: 'Steady Climber',
      description: 'You are building momentum — recent mocks are meaningfully stronger than your early baseline.',
      evidence: [
        `Recent trend +${Math.round(trendDelta)} pts`,
        `${formatEvidencePercent(averageScore || 0)} average score`,
      ],
      strengths: [
        `+${Math.round(trendDelta)} pt lift on recent attempts`,
        `${formatEvidencePercent(averageScore || 0)} average score across your history`,
      ],
      improvements: [
        'Lock in the gains with one fresh mock exam before the signal cools off.',
        'Keep spacing attempts instead of bunching multiple retakes into one sitting.',
      ],
      paceTemperament: temperament,
    };
  }

  const isStrongDeliberate = averageScore != null
    && averageScore >= 80
    && !isRushingTemperament
    && (temperament?.key === 'deliberate' || temperament?.key === 'natural-fast');

  const deliberateDescription = isStrongDeliberate
    ? 'You are a strong, careful exam taker — your pacing stays controlled and your scores back it up.'
    : temperament?.key === 'deliberate'
      ? 'You take more time per question and keep accuracy reasonably controlled — a solid base for targeted improvement.'
      : temperament?.key === 'slow'
        ? 'Your pacing is slower and scores are still building. Extra review before timed runs can help accuracy catch up.'
        : 'Your exam results are stable and reasonably controlled, which is a good base for more targeted improvement.';

  const deliberateStrengths = isStrongDeliberate
    ? [
      `${formatEvidencePercent(averageScore)} average with deliberate pacing`,
      temperament?.label || 'Controlled pace on timed attempts',
    ]
    : [];

  return {
    key: 'deliberate-builder',
    label: 'Deliberate Builder',
    description: deliberateDescription,
    evidence: [
      `${formatEvidencePercent(averageScore || 0)} average score`,
      trendDelta == null ? 'Trend still forming' : `${trendDelta >= 0 ? '+' : ''}${Math.round(trendDelta)} pt trend`,
    ],
    strengths: deliberateStrengths,
    improvements: [
      isRushingTemperament
        ? 'Add a short review pass between questions on your next timed attempt.'
        : 'Add one fresh mock exam to pressure-test your next study block.',
      'Keep one full-length exam in the mix so your pacing stays realistic.',
    ],
    paceTemperament: temperament,
  };
};

const mapRecentExamAttempt = (attempt: InsightAttempt) => ({
  id: attempt.id,
  examId: getAttemptSourceExamId(attempt),
  completedAt: attempt.completed_at,
  durationSeconds: Number(attempt.duration_seconds || 0) || null,
  score: Number(attempt.score || 0),
  total: Number(attempt.total || 0),
  percentage: getAttemptPercentage(attempt),
  title: getAttemptTitle(attempt),
  classId: getAttemptClassId(attempt),
  examMode: getAttemptExamMode(attempt),
});

type RecommendedAction = {
  id: string;
  kind: string;
  label: string;
  description: string;
  examId?: string;
  payload?: { classId?: string; title?: string };
};

const buildExamRecommendedActions = ({
  sortedAttempts,
  classOptions,
  classId = null,
  retryRate = 0,
  paceTemperament = null,
}: {
  sortedAttempts: InsightAttempt[];
  classOptions: ClassOption[];
  classId?: string | null;
  retryRate?: number;
  paceTemperament?: PaceTemperament | null;
}): RecommendedAction[] => {
  const latestAttempt = sortedAttempts[0] || null;
  const recommendedActions: RecommendedAction[] = [];
  const standardActionClassId = classId || getAttemptClassId(latestAttempt) || null;
  const standardActionClass = classOptions.find((option) => option.id === standardActionClassId) || null;

  recommendedActions.push({
    id: 'generate-next-exam',
    kind: 'generate_standard',
    label: standardActionClass?.name ? `Build another ${standardActionClass.name} exam` : 'Build a fresh mock exam',
    description: retryRate >= 0.5
      ? 'Use a fresh exam to break the retake loop.'
      : 'Keep your signal clean with a new mock exam.',
    payload: {
      ...(standardActionClassId ? { classId: standardActionClassId } : {}),
      ...(standardActionClass?.name ? { title: `${standardActionClass.name} Mock Exam` } : {}),
    },
  });

  const isRushingTemperament = paceTemperament?.key === 'rushing' && hasMediumOrHighConfidence(paceTemperament);
  const latestSourceExamId = getAttemptSourceExamId(latestAttempt);
  const latestLiveExamId = getAttemptLiveExamId(latestAttempt);
  const latestExamRetakeCount = latestSourceExamId
    ? sortedAttempts.filter((attempt) => getAttemptSourceExamId(attempt) === latestSourceExamId).length
    : 0;
  const suppressRetake = isRushingTemperament && latestExamRetakeCount >= 1;

  if (latestLiveExamId && !suppressRetake) {
    const latestAttemptPct = getAttemptPercentage(latestAttempt);
    recommendedActions.push({
      id: 'retake-latest-exam',
      kind: 'retake_exam',
      examId: latestLiveExamId,
      label: `Retake ${getAttemptTitle(latestAttempt)}`,
      description: latestAttemptPct != null
        ? `Your latest result was ${latestAttemptPct}%. Try it again after a quick review.`
        : 'Run the latest exam again after reviewing your misses.',
    });
  }

  return recommendedActions;
};

const buildCollectingExamInsights = ({ sortedAttempts, classOptions, classId = null }: {
  sortedAttempts: InsightAttempt[];
  classOptions: ClassOption[];
  classId?: string | null;
}) => {
  const totalAttempts = sortedAttempts.length;
  const remaining = MIN_HUB_INSIGHT_ATTEMPTS - totalAttempts;

  return {
    hubReady: false,
    minAttemptsRequired: MIN_HUB_INSIGHT_ATTEMPTS,
    summary: {
      totalAttempts,
      averageScore: null,
      bestScore: null,
      averagePaceSeconds: null,
      trendDelta: null,
    },
    persona: {
      key: 'getting-started',
      label: 'Getting Started',
      description: `Complete ${remaining} more mock exam${remaining === 1 ? '' : 's'} to unlock persona, pace, and trend insights.`,
      evidence: [
        `${totalAttempts} of ${MIN_HUB_INSIGHT_ATTEMPTS} completed attempts`,
        `Need ${MIN_HUB_INSIGHT_ATTEMPTS}+ attempts for reliable trend data`,
      ],
      improvements: [
        'Take another timed mock exam to build your profile.',
        'Link exams to a class so future recommendations stay organized by subject.',
      ],
      paceTemperament: null,
      strengths: [],
    },
    paceTemperament: null,
    strengthInsights: {
      level: 'forming',
      affirmation: `Complete ${remaining} more mock${remaining === 1 ? '' : 's'} for a full performance read.`,
      strengths: [],
    },
    habits: {
      retryRate: 0,
      strongestStudyDay: null,
      averageDurationMinutes: null,
    },
    recentAttempts: sortedAttempts.slice(0, 8).map(mapRecentExamAttempt),
    recommendedActions: buildExamRecommendedActions({ sortedAttempts, classOptions, classId }),
    classOptions,
  };
};

const createEmptyExamInsights = (classOptions: ClassOption[]) => ({
  hubReady: false,
  minAttemptsRequired: MIN_HUB_INSIGHT_ATTEMPTS,
  summary: {
    totalAttempts: 0,
    averageScore: null,
    bestScore: null,
    averagePaceSeconds: null,
    trendDelta: null,
  },
  persona: {
    key: 'getting-started',
    label: 'Getting Started',
    description: 'Your mock exam hub will start filling in after three completed mock exams.',
    evidence: ['0 completed attempts', 'No trend yet'],
    improvements: [
      'Generate your first mock exam to start tracking your exam habits.',
      'Link the exam to a class so future insights stay organized by subject.',
    ],
    paceTemperament: null,
    strengths: [],
  },
  paceTemperament: null,
  strengthInsights: {
    level: 'forming',
    affirmation: 'Complete your first mock exams to see what is working.',
    strengths: [],
  },
  habits: {
    retryRate: 0,
    strongestStudyDay: null,
    averageDurationMinutes: null,
  },
  recentAttempts: [],
  recommendedActions: [
    {
      id: 'generate-first-exam',
      kind: 'generate_standard',
      label: 'Generate your first mock exam',
      description: 'Start with one practice run so the hub can learn your pattern.',
    },
  ],
  classOptions,
});

// Same as the old `new Date(completed_at)`: null is the epoch, undefined is invalid.
const toDate = (value: string | null | undefined) => (value === null ? new Date(0) : new Date(value ?? NaN));
const timeOf = (value: string | null | undefined) => toDate(value).getTime();

/** The whole hub payload for a student's attempts and classes. */
export const buildExamInsights = ({ attempts, classes, classId = null }: {
  attempts: InsightAttempt[];
  classes: InsightClass[];
  classId?: string | null;
}) => {
  const sortedAttempts = [...attempts].sort((left, right) => timeOf(right.completed_at) - timeOf(left.completed_at));

  const classAttemptCounts = attempts.reduce((counts, attempt) => {
    const attemptClassId = getAttemptClassId(attempt);
    if (!attemptClassId) return counts;
    counts.set(attemptClassId, (counts.get(attemptClassId) || 0) + 1);
    return counts;
  }, new Map<string, number>());

  const classOptions: ClassOption[] = classes
    .filter((classItem) => classAttemptCounts.has(classItem.id))
    .map((classItem) => ({
      id: classItem.id,
      name: classItem.name,
      color: classItem.color,
      attemptCount: classAttemptCounts.get(classItem.id) || 0,
    }))
    .sort((left, right) => right.attemptCount - left.attemptCount || left.name.localeCompare(right.name));

  if (sortedAttempts.length === 0) {
    return createEmptyExamInsights(classOptions);
  }
  if (sortedAttempts.length < MIN_HUB_INSIGHT_ATTEMPTS) {
    return buildCollectingExamInsights({ sortedAttempts, classOptions, classId });
  }

  const attemptsAscending = [...sortedAttempts].reverse();
  const scoredPercentages = sortedAttempts.map(getAttemptPercentage).filter(isNumber);
  const bestScore = scoredPercentages.length > 0 ? Math.max(...scoredPercentages) : null;
  const averageScore = averageNumbers(scoredPercentages);

  const durationAttempts = sortedAttempts.filter((attempt) => Number(attempt?.duration_seconds || 0) > 0 && Number(attempt?.total || 0) > 0);
  const totalDurationSeconds = durationAttempts.reduce((sum, attempt) => sum + Number(attempt.duration_seconds || 0), 0);
  const totalQuestionsTimed = durationAttempts.reduce((sum, attempt) => sum + Number(attempt.total || 0), 0);
  const averagePaceSeconds = totalQuestionsTimed > 0 ? totalDurationSeconds / totalQuestionsTimed : null;
  const averageDurationMinutes = durationAttempts.length > 0
    ? averageNumbers(durationAttempts.map((attempt) => Number(attempt.duration_seconds || 0) / 60))
    : null;

  const earliestThreeAverage = averageNumbers(attemptsAscending.slice(0, 3).map(getAttemptPercentage).filter(isNumber));
  const recentThreeAverage = averageNumbers(sortedAttempts.slice(0, 3).map(getAttemptPercentage).filter(isNumber));
  const trendDelta = earliestThreeAverage != null && recentThreeAverage != null ? recentThreeAverage - earliestThreeAverage : null;

  const uniqueExamIds = new Set<string>();
  let retakeCount = 0;
  sortedAttempts.forEach((attempt) => {
    const examId = getAttemptSourceExamId(attempt);
    if (!examId) return;
    if (uniqueExamIds.has(examId)) {
      retakeCount += 1;
      return;
    }
    uniqueExamIds.add(examId);
  });
  const retryRate = sortedAttempts.length > 0 ? retakeCount / sortedAttempts.length : 0;

  const weekdayStats = sortedAttempts.reduce((map, attempt) => {
    const date = toDate(attempt.completed_at);
    if (Number.isNaN(date.getTime())) return map;

    const key = date.toLocaleDateString('en-US', { weekday: 'long' });
    const current = map.get(key) || { label: key, scores: [], attempts: 0 };
    const percentage = getAttemptPercentage(attempt);
    if (percentage != null) current.scores.push(percentage);
    current.attempts += 1;
    map.set(key, current);
    return map;
  }, new Map<string, { label: string; scores: number[]; attempts: number }>());

  const strongestStudyDay = [...weekdayStats.values()]
    .map((item) => ({ day: item.label, averageScore: averageNumbers(item.scores), attempts: item.attempts }))
    .sort((left, right) => {
      const scoreDiff = (right.averageScore ?? -1) - (left.averageScore ?? -1);
      if (scoreDiff !== 0) return scoreDiff;
      return right.attempts - left.attempts;
    })[0] || null;

  const latestAttempt = sortedAttempts[0] || null;
  const paceTemperament = buildAggregatePaceTemperament(sortedAttempts, averageScore);
  const persona = buildExamPersona({
    totalAttempts: sortedAttempts.length,
    averageScore,
    averagePaceSeconds,
    trendDelta,
    retryRate,
    latestAttempt,
    paceTemperament,
  });

  const strengthInsights = buildStrengthInsights({
    totalAttempts: sortedAttempts.length,
    averageScore,
    bestScore,
    trendDelta,
    personaKey: persona.key,
    paceTemperament,
    latestAttempt,
    personaStrengths: persona.strengths || [],
  });
  persona.strengthInsights = strengthInsights;

  return {
    hubReady: true,
    minAttemptsRequired: MIN_HUB_INSIGHT_ATTEMPTS,
    summary: {
      totalAttempts: sortedAttempts.length,
      averageScore,
      bestScore,
      averagePaceSeconds,
      trendDelta,
    },
    paceTemperament,
    persona,
    strengthInsights,
    habits: { retryRate, strongestStudyDay, averageDurationMinutes },
    recentAttempts: sortedAttempts.slice(0, 8).map(mapRecentExamAttempt),
    recommendedActions: buildExamRecommendedActions({ sortedAttempts, classOptions, classId, retryRate, paceTemperament }),
    classOptions,
  };
};
