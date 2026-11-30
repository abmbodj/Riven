import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createDeck, getDeckStats, saveStudySitting } from './indexedDB.js';

describe('guest study sittings (IndexedDB)', () => {
  it('saves one row per sitting start and updates it in place', async () => {
    const deck = await createDeck('Guest deck');
    await saveStudySitting(deck.id, '2026-03-10T09:00:00.000Z', 2, 1, 60);
    await saveStudySitting(deck.id, '2026-03-10T09:00:00.000Z', 5, 4, 150);
    expect(await getDeckStats(deck.id)).toMatchObject({ totalSessions: 1, totalCorrect: 4 });

    await saveStudySitting(deck.id, '2026-03-10T10:00:00.000Z', 1, 1, 20);
    expect(await getDeckStats(deck.id)).toMatchObject({ totalSessions: 2, totalCorrect: 5 });
  });

  it('keeps sittings of different decks apart', async () => {
    const a = await createDeck('A');
    const b = await createDeck('B');
    await saveStudySitting(a.id, '2026-03-10T09:00:00.000Z', 1, 1, 10);
    await saveStudySitting(b.id, '2026-03-10T09:00:00.000Z', 3, 3, 30);
    expect(await getDeckStats(a.id)).toMatchObject({ totalSessions: 1, totalCorrect: 1 });
  });
});
