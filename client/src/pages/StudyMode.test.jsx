import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StudyMode from './StudyMode.jsx';

vi.mock('../api', () => ({
  api: {
    getDeck: vi.fn(),
    getHeartsStatus: vi.fn(),
    reviewCard: vi.fn(),
    saveStudySession: vi.fn(),
    updateStudySession: vi.fn(),
    decrementHeart: vi.fn(),
    practiceRefill: vi.fn(),
  },
}));

vi.mock('../hooks/useStreakContext', () => ({
  useStreakContext: () => ({
    incrementStreak: vi.fn(),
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
    api.saveStudySession.mockResolvedValue({ id: 501 });
    api.updateStudySession.mockResolvedValue({ id: 501 });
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

    expect(api.saveStudySession).toHaveBeenCalledWith('42', 3, 2, 150, 'study');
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

    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(api.saveStudySession).toHaveBeenCalledTimes(1);
    expect(api.saveStudySession).toHaveBeenCalledWith('42', 3, 2, 150, 'study');

    await act(async () => { view.unmount(); await Promise.resolve(); });
    expect(api.saveStudySession).toHaveBeenCalledTimes(1);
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
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(api.saveStudySession).toHaveBeenCalledTimes(1);

    // The counters drop back to 0; the save baseline has to drop with them, or this run's
    // first 3 cards would be swallowed by the earlier save.
    fireEvent.click(screen.getAllByRole('button', { name: /start fresh/i })[0]);
    fireEvent.click(screen.getByRole('button', { name: /spaced repetition off/i }));
    fireEvent.click(screen.getByText('Front 1'));
    fireEvent.click(screen.getByRole('button', { name: /easy/i }));
    await act(async () => { await Promise.resolve(); });

    await act(async () => { view.unmount(); await Promise.resolve(); });
    expect(api.saveStudySession).toHaveBeenCalledTimes(2);
    expect(api.saveStudySession).toHaveBeenLastCalledWith('42', 1, 1, expect.any(Number), 'study');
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

  it('keeps one study_sessions row per sitting across tab hides', async () => {
    const view = renderStudy();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    fireEvent.click(screen.getByRole('button', { name: /spaced repetition off/i }));
    await gradeEasy('Front 1');

    await act(async () => { window.dispatchEvent(new Event('pagehide')); await Promise.resolve(); });
    expect(api.saveStudySession).toHaveBeenCalledTimes(1);
    expect(api.saveStudySession).toHaveBeenLastCalledWith('42', 1, 1, expect.any(Number), 'study');
    // The resume snapshot remembers the row, so a later visit keeps updating it.
    expect(JSON.parse(window.localStorage.getItem('riven-study-session:42')).studySessionId).toBe(501);

    await gradeEasy('Front 2');
    await act(async () => { view.unmount(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.saveStudySession).toHaveBeenCalledTimes(1);
    expect(api.updateStudySession).toHaveBeenCalledWith(501, '42', 2, 2, expect.any(Number));
  });

  it('updates the saved row when resuming a sitting an earlier visit already saved', async () => {
    window.localStorage.setItem('riven-study-session:42', JSON.stringify({
      currentIndex: 0,
      isShuffled: false,
      spacedRepetitionMode: true,
      cardsStudied: 3,
      cardsCorrect: 2,
      activeDurationSeconds: 120,
      cardOrder: ['1', '2'],
      studySessionId: 99,
    }));
    const view = renderStudy();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Nothing new yet: the earlier visit already saved these 3 cards.
    await act(async () => { window.dispatchEvent(new Event('pagehide')); await Promise.resolve(); });
    expect(api.saveStudySession).not.toHaveBeenCalled();
    expect(api.updateStudySession).not.toHaveBeenCalled();

    await gradeEasy('Front 1');
    await act(async () => { view.unmount(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.saveStudySession).not.toHaveBeenCalled();
    expect(api.updateStudySession).toHaveBeenCalledWith(99, '42', 4, 3, expect.any(Number));
  });
});
