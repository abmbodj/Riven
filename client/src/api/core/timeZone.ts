// Time-zone helpers for the dashboard / weekly summary (RIV-025: moved from authApi.js).
// Pure functions over Intl; an unknown zone falls back to UTC.

export const normalizeWeeklySummaryTimeZone = (timeZone: unknown): string => {
  const normalized = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: normalized }).format(new Date());
    return normalized;
  } catch {
    return 'UTC';
  }
};

export const getDatePartsInTimeZone = (date: Date, timeZone: string) => {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(date);
  return {
    year: parts.find((part) => part.type === 'year')?.value || '1970',
    month: parts.find((part) => part.type === 'month')?.value || '01',
    day: parts.find((part) => part.type === 'day')?.value || '01',
  };
};

export const getTimeZoneDateKey = (date: Date, timeZone: string): string => {
  const parts = getDatePartsInTimeZone(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
};

export type WeeklyBreakdownDay = {
  date: string;
  day: string;
  cards: number;
  minutes: number;
  studied: boolean;
  is_today: boolean;
};

/** The last 7 days ending today in `timeZone`, oldest first, with zeroed counters. */
export const buildWeeklyBreakdownTemplate = (timeZone: string, now: Date = new Date()): WeeklyBreakdownDay[] => {
  const todayParts = getDatePartsInTimeZone(now, timeZone);
  const anchorDate = new Date(Date.UTC(Number(todayParts.year), Number(todayParts.month) - 1, Number(todayParts.day)));

  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(anchorDate);
    date.setUTCDate(anchorDate.getUTCDate() - (6 - index));
    return {
      date: date.toISOString().slice(0, 10),
      day: date.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
      cards: 0,
      minutes: 0,
      studied: false,
      is_today: index === 6,
    };
  });
};
