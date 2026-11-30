import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StudyMode from './StudyMode.jsx';

vi.mock('../api', () => ({
  api: {
    getDeck: vi.fn(),
    getHeartsStatus: vi.fn(),
    reviewCard: vi.fn(),
    saveStudySitting: vi.fn(),
    decrementHeart: vi.fn(),
    practiceRefill: vi.fn(),
  },
}));

const streakMocks = vi.hoisted(() => ({ incrementStreak: vi.fn() }));
vi.mock('../hooks/useStreakContext', () => ({
  useStreakContext: () => ({
    incrementStreak: streakMocks.incrementStreak,
  }),
}));

vi.mock('../hooks/useHaptics', () => ({
  default: () => ({
    light: vi.fn(),
    medium: vi.fn(),
    selection: vi.fn(),
  }),
}));

vi.mock('../hooks/useSwipeGesture', () => ({
  default: () => ({}),
}));

vi.mock('../components/ui/OutOfHeartsModal', () => ({
  default: () => null,
}));

vi.mock('../components/ui/StudyHeartsDisplay', () => ({
  default: () => <div data-testid="hearts-display" />,
}));

vi.mock('gsap', () => {
  const timeline = {
    to: vi.fn().mockReturnThis(),
    play: vi.fn(),
    reverse: vi.fn(),
    kill: vi.fn(),
  };

  return {
    default: {
      registerPlugin: vi.fn(),
      timeline: vi.fn(() => timeline),
      to: vi.fn(),
      set: vi.fn(),
    },
    gsap: {
      registerPlugin: vi.fn(),
      timeline: vi.fn(() => timeline),
      to: vi.fn(),
      set: vi.fn(),
    },
    ScrollTrigger: {},
  };
});

const { api } = await import('../api');

describe('StudyMode', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    window.localStorage.clear();

    api.getDeck.mockResolvedValue({
      title: 'Biology Midterm',
      description: 'Memorize the pathways and energy exchange terms.',
      cards: [
        {
          id: 1,
          front: 'Front 1',
          back: 'Back 1',
          difficulty: 0,
          next_review: '2026-03-10T09:00:00.000Z',
        },
        {
          id: 2,
          front: 'Front 2',
          back: 'Back 2',
          difficulty: 0,
          next_review: '2026-03-11T09:00:00.000Z',
        },
      ],
    });
    api.getHeartsStatus.mockResolvedValue({
      hearts: 'Unlimited',
      max: 'Unlimited',
      isUnlimited: true,
    });
    api.reviewCard.mockResolvedValue({});
    api.saveStudySitting.mockResolvedValue({ id: 501 });
    api.decrementHeart.mockResolvedValue({
      hearts: 'Unlimited',
      max: 'Unlimited',
      isUnlimited: true,
    });
    api.practiceRefill.mockResolvedValue({
      hearts: 'Unlimited',
      max: 'Unlimited',
      isUnlimited: true,
    });
  });

  it('lets users grade the last card before completing a spaced repetition session', async () => {
    render(
      <MemoryRouter initialEntries={['/study/42']}>
        <Routes>
          <Route path="/study/:id" element={<StudyMode />} />
        </Routes>
      </MemoryRouter>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText('Front 1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /spaced repetition off/i }));

    fireEvent.click(screen.getByText('Front 1'));
    expect(screen.getByRole('button', { name: /easy/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /easy/i }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.reviewCard).toHaveBeenCalledWith(1, 4);

    await act(async () => {
      vi.advanceTimersByTime(700);
      await Promise.resolve();
    });

    expect(screen.getByText('Front 2')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Front 2'));

    expect(screen.getByRole('button', { name: /easy/i })).toBeInTheDocument();
    expect(screen.queryByText('Session complete')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /forgot/i }));

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.reviewCard).toHaveBeenCalledWith(2, 1);

    await act(async () => {
      vi.advanceTimersByTime(700);
      await Promise.resolve();
    });

    expect(screen.getByText('Session complete')).toBeInTheDocument();
  });

  it('restores the last study session state for the same deck', async () => {
    window.localStorage.setItem('riven-study-session:42', JSON.stringify({
      currentIndex: 1,
      isShuffled: true,
      spacedRepetitionMode: true,
      cardsStudied: 3,
      cardsCorrect: 2,
      startedAt: new Date('2026-03-10T09:00:00.000Z').getTime(),
      cardOrder: ['2', '1'],
    }));

    render(
      <MemoryRouter initialEntries={['/study/42']}>
        <Routes>
          <Route path="/study/:id" element={<StudyMode />} />
        </Routes>
      </MemoryRouter>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getAllByText('Resumed session').length).toBeGreaterThan(0);
    expect(screen.getByText('You are back where you left off.')).toBeInTheDocument();
    expect(screen.getByText('Study Focus')).toBeInTheDocument();
    expect(screen.getByText('Session Phase')).toBeInTheDocument();
    expect(screen.getAllByText('Biology Midterm').length).toBeGreaterThan(0);
    expect(screen.getByText('Front 1')).toBeInTheDocument();
    expect(screen.getAllByText('3').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /spaced repetition on/i })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /start fresh/i }).length).toBeGreaterThan(0);
  });

  it('saves only active study time after resuming a session later', async () => {
    vi.setSystemTime(new Date('2026-03-10T10:00:00.000Z'));

    window.localStorage.setItem('riven-study-session:42', JSON.stringify({
      currentIndex: 1,
      isShuffled: true,
      spacedRepetitionMode: true,
      cardsStudied: 3,
      cardsCorrect: 2,
      activeDurationSeconds: 120,
      startedAt: new Date('2026-03-10T09:00:00.000Z').getTime(),
      cardOrder: ['2', '1'],
    }));

    const view = render(
      <MemoryRouter initialEntries={['/study/42']}>
        <Routes>
          <Route path="/study/:id" element={<StudyMode />} />
        </Routes>
      </MemoryRouter>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(30000);
      await Promise.resolve();
    });

    await act(async () => {
      view.unmount();
      await Promise.resolve();
    });

    expect(api.saveStudySitting).toHaveBeenCalledWith('42', expect.any(String), 3, 2, 150);
  });

  it('saves on pagehide (tab closed) and never counts those cards again on unmount', async () => {
    vi.setSystemTime(new Date('2026-03-10T10:00:00.000Z'));
    window.localStorage.setItem('riven-study-session:42', JSON.stringify({
      currentIndex: 1,
      isShuffled: false,
      spacedRepetitionMode: true,
      cardsStudied: 3,
      cardsCorrect: 2,
      activeDurationSeconds: 120,
      startedAt: new Date('2026-03-10T09:00:00.000Z').getTime(),
      cardOrder: ['1', '2'],
    }));
    const view = render(
      <MemoryRouter initialEntries={['/study/42']}>
        <Routes>
          <Route path="/study/:id" element={<StudyMode />} />
        </Routes>
      </MemoryRouter>
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(30000); await Promise.resolve(); });

    await act(async () => { window.dispatchEvent(new Event('pagehide')); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(1);
    expect(api.saveStudySitting).toHaveBeenCalledWith('42', expect.any(String), 3, 2, 150);

    await act(async () => { view.unmount(); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(1);
  });

  it('saves a run started with Start fresh after an earlier pagehide save', async () => {
    vi.setSystemTime(new Date('2026-03-10T10:00:00.000Z'));
    window.localStorage.setItem('riven-study-session:42', JSON.stringify({
      currentIndex: 1,
      isShuffled: false,
      spacedRepetitionMode: true,
      cardsStudied: 3,
      cardsCorrect: 2,
      activeDurationSeconds: 120,
      startedAt: new Date('2026-03-10T09:00:00.000Z').getTime(),
      cardOrder: ['1', '2'],
    }));
    const view = render(
      <MemoryRouter initialEntries={['/study/42']}>
        <Routes>
          <Route path="/study/:id" element={<StudyMode />} />
        </Routes>
      </MemoryRouter>
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { window.dispatchEvent(new Event('pagehide')); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(1);

    // The counters drop back to 0 and a new sitting (its own row) begins.
    fireEvent.click(screen.getAllByRole('button', { name: /start fresh/i })[0]);
    fireEvent.click(screen.getByRole('button', { name: /spaced repetition off/i }));
    fireEvent.click(screen.getByText('Front 1'));
    fireEvent.click(screen.getByRole('button', { name: /easy/i }));
    await act(async () => { await Promise.resolve(); });

    await act(async () => { view.unmount(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(2);
    expect(api.saveStudySitting).toHaveBeenLastCalledWith('42', expect.any(String), 1, 1, expect.any(Number));
    const [[, firstSitting], [, secondSitting]] = api.saveStudySitting.mock.calls;
    expect(secondSitting).not.toBe(firstSitting);
  });

  const renderStudy = () => render(
    <MemoryRouter initialEntries={['/study/42']}>
      <Routes>
        <Route path="/study/:id" element={<StudyMode />} />
      </Routes>
    </MemoryRouter>
  );
  const gradeEasy = async (front) => {
    fireEvent.click(screen.getByText(front));
    fireEvent.click(screen.getByRole('button', { name: /easy/i }));
    await act(async () => { await Promise.resolve(); });
    await act(async () => { vi.advanceTimersByTime(700); await Promise.resolve(); });
  };

  it('saves one sitting under one start time across tab hides', async () => {
    const view = renderStudy();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: /spaced repetition off/i }));
    await gradeEasy('Front 1');

    await act(async () => { window.dispatchEvent(new Event('pagehide')); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(1);
    const [[, startedAt]] = api.saveStudySitting.mock.calls;
    expect(api.saveStudySitting).toHaveBeenLastCalledWith('42', startedAt, 1, 1, expect.any(Number));
    // The resume snapshot carries the sitting, so a later visit keeps saving into its row.
    expect(JSON.parse(window.localStorage.getItem('riven-study-session:42')).sittingStartedAt).toBe(startedAt);

    await gradeEasy('Front 2');
    await act(async () => { view.unmount(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(2);
    expect(api.saveStudySitting).toHaveBeenLastCalledWith('42', startedAt, 2, 2, expect.any(Number));
  });

  const resumedSnapshot = {
    currentIndex: 0,
    isShuffled: false,
    spacedRepetitionMode: true,
    cardsStudied: 3,
    cardsCorrect: 2,
    activeDurationSeconds: 120,
    cardOrder: ['1', '2'],
    sittingStartedAt: '2026-03-10T09:00:00.000Z',
  };

  it('keeps saving a resumed sitting into the earlier visit\'s row', async () => {
    window.localStorage.setItem('riven-study-session:42', JSON.stringify(resumedSnapshot));
    const view = renderStudy();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    await gradeEasy('Front 1');
    await act(async () => { view.unmount(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(1);
    expect(api.saveStudySitting).toHaveBeenCalledWith('42', '2026-03-10T09:00:00.000Z', 4, 3, expect.any(Number));
  });

  it('saves nothing when a resumed sitting is opened but not studied', async () => {
    window.localStorage.setItem('riven-study-session:42', JSON.stringify(resumedSnapshot));
    const view = renderStudy();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { window.dispatchEvent(new Event('pagehide')); await Promise.resolve(); });
    await act(async () => { view.unmount(); await Promise.resolve(); });
    expect(api.saveStudySitting).not.toHaveBeenCalled();
    expect(streakMocks.incrementStreak).not.toHaveBeenCalled();
  });

  it('re-sends the totals after a failed save, even with no new cards', async () => {
    window.localStorage.setItem('riven-study-session:42', JSON.stringify(resumedSnapshot));
    api.saveStudySitting.mockRejectedValueOnce(new Error('offline'));
    const view = renderStudy();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await gradeEasy('Front 1');

    await act(async () => { window.dispatchEvent(new Event('pagehide')); await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { view.unmount(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledTimes(2);
    expect(api.saveStudySitting).toHaveBeenLastCalledWith('42', '2026-03-10T09:00:00.000Z', 4, 3, expect.any(Number));
  });

  it('saves the current sitting before Start fresh begins a new one', async () => {
    window.localStorage.setItem('riven-study-session:42', JSON.stringify(resumedSnapshot));
    renderStudy();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await gradeEasy('Front 1');

    fireEvent.click(screen.getAllByRole('button', { name: /start fresh/i })[0]);
    await act(async () => { await Promise.resolve(); });
    expect(api.saveStudySitting).toHaveBeenCalledWith('42', '2026-03-10T09:00:00.000Z', 4, 3, expect.any(Number));
  });
});
