// Answers River graded offline (the grader was unreachable) earn no XP until the server
// grades them: grade-tutor-answer records the outcome, and study-session-complete awards XP
// from recorded outcomes only (docs/design/study-session-xp.md). This queue keeps those
// answers on the device and resubmits them when the app is back online, so XP arrives late
// instead of never. The resubmitted grade is not shown; the UI already showed the local one.
// The queue is per account, so answers queued by one student are never resubmitted under
// another student's session on a shared device.

import { isRecord } from '../api/core/json';

export type QueuedTutorGrade = { guideId: string; cardId: string; studentAnswer: string };
export type TutorGradeFn = (payload: QueuedTutorGrade) => Promise<unknown>;

type UserId = string | number | null | undefined;

const STORAGE_PREFIX = 'riven:tutor-grade-queue';
const storageKey = (userId: UserId) => (userId == null || userId === '' ? null : `${STORAGE_PREFIX}:${userId}`);
const MAX_QUEUED = 50;

const isQueuedGrade = (value: unknown): value is QueuedTutorGrade => (
  isRecord(value)
  && typeof value.guideId === 'string'
  && typeof value.cardId === 'string'
  && typeof value.studentAnswer === 'string'
);

const read = (userId: UserId): QueuedTutorGrade[] => {
  const key = storageKey(userId);
  if (!key) return [];
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(key) || '[]');
    return Array.isArray(parsed) ? parsed.filter(isQueuedGrade) : [];
  } catch {
    return [];
  }
};

const write = (userId: UserId, items: QueuedTutorGrade[]) => {
  const key = storageKey(userId);
  if (!key) return;
  try {
    if (items.length) window.localStorage.setItem(key, JSON.stringify(items));
    else window.localStorage.removeItem(key);
  } catch {
    // Storage unavailable (private mode, quota): the answer just earns no XP.
  }
};

export const getQueuedTutorGrades = (userId: UserId): QueuedTutorGrade[] => read(userId);

export const enqueueTutorGrade = (userId: UserId, item: QueuedTutorGrade) => {
  if (!item.guideId || !item.cardId || !item.studentAnswer.trim()) return;
  // Newest answer for a card replaces an older queued one; keep the most recent MAX_QUEUED.
  const rest = read(userId).filter((queued) => !(queued.guideId === item.guideId && queued.cardId === item.cardId));
  write(userId, [...rest, item].slice(-MAX_QUEUED));
};

const statusOf = (error: unknown) => (isRecord(error) && typeof error.status === 'number' ? error.status : null);

const flushing = new Map<string, Promise<number>>();

/**
 * Resubmits queued answers in order and drops each one the server accepted (or rejected as
 * a client error, e.g. the guide was deleted). Stops at the first network or server failure
 * and keeps the rest for next time. Returns how many were removed. Concurrent calls for one
 * account share one run; with no signed-in account it does nothing.
 */
export const flushTutorGradeQueue = (userId: UserId, gradeFn: TutorGradeFn): Promise<number> => {
  const key = storageKey(userId);
  if (!key) return Promise.resolve(0);
  const running = flushing.get(key);
  if (running) return running;
  const run = (async () => {
    let removed = 0;
    for (const item of read(userId)) {
      try {
        await gradeFn(item);
      } catch (error) {
        const status = statusOf(error);
        const permanent = status != null && status >= 400 && status < 500 && status !== 408 && status !== 429;
        if (!permanent) break;
      }
      write(userId, read(userId).filter((queued) => !(queued.guideId === item.guideId && queued.cardId === item.cardId && queued.studentAnswer === item.studentAnswer)));
      removed++;
    }
    return removed;
  })().finally(() => { flushing.delete(key); });
  flushing.set(key, run);
  return run;
};
