import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createDeck, getDeckStats, saveStudySession, updateStudySession } from './indexedDB.js';

describe('guest study sessions (IndexedDB)', () => {
  it('updates a sitting in place instead of adding a row', async () => {
    const deck = await createDeck('Guest deck');
    const saved = await saveStudySession(deck.id, 2, 1, 60);
    await updateStudySession(saved.id, deck.id, 5, 4, 150);

    const stats = await getDeckStats(deck.id);
    expect(stats).toMatchObject({ totalSessions: 1, totalCorrect: 4 });
  });

  it('refuses to update a session of another deck', async () => {
    const deck = await createDeck('A');
    const other = await createDeck('B');
    const saved = await saveStudySession(deck.id, 1, 1, 10);
    await expect(updateStudySession(saved.id, other.id, 9, 9, 99)).rejects.toThrow('Study session not found');
  });
});
