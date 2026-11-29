// Answers River graded offline (the grader was unreachable) earn no XP until the server
// grades them: grade-tutor-answer records the outcome, and study-session-complete awards XP
// from recorded outcomes only (docs/design/study-session-xp.md). This queue keeps those
// answers on the device and resubmits them when the app is back online, so XP arrives late
// instead of never. The resubmitted grade is not shown; the UI already showed the local one.

export type QueuedTutorGrade = { guideId: string; cardId: string; studentAnswer: string };
export type TutorGradeFn = (payload: QueuedTutorGrade) => Promise<unknown>;

const STORAGE_KEY = 'riven:tutor-grade-queue';
const MAX_QUEUED = 50;

const isQueuedGrade = (value: unknown): value is QueuedTutorGrade => {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.guideId === 'string' && typeof item.cardId === 'string' && typeof item.studentAnswer === 'string';
};

const read = (): QueuedTutorGrade[] => {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter(isQueuedGrade) : [];
  } catch {
    return [];
  }
};

const write = (items: QueuedTutorGrade[]) => {
  try {
    if (items.length) window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage unavailable (private mode, quota): the answer just earns no XP.
  }
};

export const getQueuedTutorGrades = (): QueuedTutorGrade[] => read();

export const enqueueTutorGrade = (item: QueuedTutorGrade) => {
  if (!item.guideId || !item.cardId || !item.studentAnswer.trim()) return;
  // Newest answer for a card replaces an older queued one; keep the most recent MAX_QUEUED.
  const rest = read().filter((queued) => !(queued.guideId === item.guideId && queued.cardId === item.cardId));
  write([...rest, item].slice(-MAX_QUEUED));
};

let flushing: Promise<number> | null = null;

/**
 * Resubmits queued answers in order and drops each one the server accepted (or rejected as
 * a client error, e.g. the guide was deleted). Stops at the first network or server failure
 * and keeps the rest for next time. Returns how many were removed. Concurrent calls share one run.
 */
export const flushTutorGradeQueue = (gradeFn: TutorGradeFn): Promise<number> => {
  if (flushing) return flushing;
  flushing = (async () => {
    let removed = 0;
    for (const item of read()) {
      try {
        await gradeFn(item);
      } catch (error) {
        const status = (error as { status?: unknown } | null)?.status;
        const permanent = typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
        if (!permanent) break;
      }
      write(read().filter((queued) => !(queued.guideId === item.guideId && queued.cardId === item.cardId && queued.studentAnswer === item.studentAnswer)));
      removed++;
    }
    return removed;
  })().finally(() => { flushing = null; });
  return flushing;
};
