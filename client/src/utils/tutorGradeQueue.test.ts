/* @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { enqueueTutorGrade, flushTutorGradeQueue, getQueuedTutorGrades } from './tutorGradeQueue';

const item = (cardId: string, studentAnswer = 'answer') => ({ guideId: 'g1', cardId, studentAnswer });

beforeEach(() => window.localStorage.clear());

describe('tutor grade queue', () => {
  it('keeps only the newest answer per card and ignores blank answers', () => {
    enqueueTutorGrade(item('c1', 'first'));
    enqueueTutorGrade(item('c1', 'second'));
    enqueueTutorGrade(item('c2', '   '));
    expect(getQueuedTutorGrades()).toEqual([item('c1', 'second')]);
  });

  it('resubmits in order and empties the queue on success', async () => {
    enqueueTutorGrade(item('c1'));
    enqueueTutorGrade(item('c2'));
    const gradeFn = vi.fn().mockResolvedValue({ outcome: 'correct' });
    await expect(flushTutorGradeQueue(gradeFn)).resolves.toBe(2);
    expect(gradeFn.mock.calls.map(([p]) => p.cardId)).toEqual(['c1', 'c2']);
    expect(getQueuedTutorGrades()).toEqual([]);
  });

  it('stops at a network/server failure and keeps the rest', async () => {
    enqueueTutorGrade(item('c1'));
    enqueueTutorGrade(item('c2'));
    const gradeFn = vi.fn().mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 503 }));
    await expect(flushTutorGradeQueue(gradeFn)).resolves.toBe(0);
    expect(gradeFn).toHaveBeenCalledTimes(1);
    expect(getQueuedTutorGrades().map((q) => q.cardId)).toEqual(['c1', 'c2']);
  });

  it('drops an answer the server rejects permanently (guide deleted)', async () => {
    enqueueTutorGrade(item('c1'));
    const gradeFn = vi.fn().mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }));
    await expect(flushTutorGradeQueue(gradeFn)).resolves.toBe(1);
    expect(getQueuedTutorGrades()).toEqual([]);
  });

  it('keeps an answer queued while it is being resubmitted if a newer one replaced it', async () => {
    enqueueTutorGrade(item('c1', 'old'));
    const gradeFn = vi.fn(async () => { enqueueTutorGrade(item('c1', 'new')); });
    await flushTutorGradeQueue(gradeFn);
    expect(getQueuedTutorGrades()).toEqual([item('c1', 'new')]);
  });
});
