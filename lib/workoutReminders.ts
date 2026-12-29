import { restDayKey, shiftDayKey, weekdayIndexForDayKey } from './restDays';

export type ReminderMode = 'weeklyPlan' | 'custom';

export type WorkoutReminderConfig = {
  enabled: boolean;
  /** 24-hour local time "HH:MM", e.g. "07:30" or "18:00" */
  time: string;
  /** 'weeklyPlan' follows scheduled split days; 'custom' uses explicit weekdays */
  mode: ReminderMode;
  /** 0 = Mon, 1 = Tue, ..., 6 = Sun */
  days: number[];
  /** Skip sending if a workout was already logged on that local day */
  skipIfWorkedOutToday: boolean;
};

export const DEFAULT_WORKOUT_REMINDER: WorkoutReminderConfig = {
  enabled: false,
  time: '07:30',
  mode: 'weeklyPlan',
  days: [0, 1, 2, 3, 4],
  skipIfWorkedOutToday: true,
};

export const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
export const WEEKDAY_LETTERS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'] as const;

/** Keep well under QStash free tier's 7-day max delay (604,800s), even across DST. */
export const MAX_QSTASH_HOP_MS = Math.floor(5.5 * 24 * 60 * 60 * 1000);

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseReminderTime(time: string): { hour: number; minute: number } {
  const match = TIME_RE.exec(time.trim());
  if (!match) return { hour: 7, minute: 30 };
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function formatTime24(hour: number, minute: number): string {
  const h = Math.max(0, Math.min(23, Math.floor(hour)));
  const m = Math.max(0, Math.min(59, Math.floor(minute)));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatReminderTime(time: string): string {
  const { hour, minute } = parseReminderTime(time);
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 || 12;
  return `${hour12}:${String(minute).padStart(2, '0')} ${suffix}`;
}

export function normalizeReminderDays(days: unknown): number[] {
  if (!Array.isArray(days)) return [...DEFAULT_WORKOUT_REMINDER.days];
  const valid = new Set<number>();
  for (const item of days) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 0 && n <= 6) valid.add(n);
  }
  return [...valid].sort((a, b) => a - b);
}

export function normalizeReminderConfig(
  raw: Partial<WorkoutReminderConfig> | null | undefined,
  fallbackEnabled = false,
): WorkoutReminderConfig {
  const time = typeof raw?.time === 'string' && TIME_RE.test(raw.time.trim())
    ? raw.time.trim()
    : DEFAULT_WORKOUT_REMINDER.time;
  const mode: ReminderMode = raw?.mode === 'custom' || raw?.mode === 'weeklyPlan'
    ? raw.mode
    : DEFAULT_WORKOUT_REMINDER.mode;
  const days = raw && Array.isArray(raw.days)
    ? normalizeReminderDays(raw.days)
    : [...DEFAULT_WORKOUT_REMINDER.days];
  const skipIfWorkedOutToday = typeof raw?.skipIfWorkedOutToday === 'boolean'
    ? raw.skipIfWorkedOutToday
    : DEFAULT_WORKOUT_REMINDER.skipIfWorkedOutToday;
  const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : fallbackEnabled;
  return { enabled, time, mode, days, skipIfWorkedOutToday };
}

export function activeReminderDays(
  config: WorkoutReminderConfig,
  weeklyPlan: Record<string | number, string | null | undefined> = {},
): number[] {
  if (config.mode === 'custom') {
    return normalizeReminderDays(config.days);
  }
  const scheduled: number[] = [];
  for (let day = 0; day < 7; day += 1) {
    const assigned = weeklyPlan[day] ?? weeklyPlan[String(day)];
    if (typeof assigned === 'string' && assigned.trim().length > 0) {
      scheduled.push(day);
    }
  }
  // If user has no weekly plan set yet, fall back to their custom days or every day
  // so enabling reminders still works cleanly.
  if (scheduled.length > 0) return scheduled;
  const fallback = normalizeReminderDays(config.days);
  return fallback.length > 0 ? fallback : [0, 1, 2, 3, 4, 5, 6];
}

export function formatReminderSummary(
  config: WorkoutReminderConfig,
  weeklyPlan: Record<string | number, string | null | undefined> = {},
): string {
  if (!config.enabled) return 'Off';
  const timeLabel = formatReminderTime(config.time);
  if (config.mode === 'weeklyPlan') {
    const days = activeReminderDays(config, weeklyPlan);
    const hasPlan = Object.values(weeklyPlan).some(v => typeof v === 'string' && v.trim().length > 0);
    if (hasPlan) return `${timeLabel} · Split days (${days.length}/wk)`;
    return `${timeLabel} · Every day`;
  }
  const days = normalizeReminderDays(config.days);
  if (days.length === 7) return `${timeLabel} · Every day`;
  if (days.length === 5 && days.every((d, i) => d === i)) return `${timeLabel} · Weekdays`;
  if (days.length === 0) return `${timeLabel} · No days`;
  return `${timeLabel} · ${days.map(d => WEEKDAY_SHORT[d]).join(', ')}`;
}

function zonedDateParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(ms);
  const num = (type: string) => Number(parts.find(p => p.type === type)?.value ?? 0);
  const hour = num('hour') % 24;
  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour,
    minute: num('minute'),
    second: num('second'),
  };
}

/**
 * Convert a local wall-clock date ("YYYY-MM-DD") + hour + minute in `timeZone`
 * into an exact UTC epoch timestamp (ms), accounting for timezone offsets and DST.
 */
export function zonedLocalDateTimeToUtcMs(
  dayKey: string,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const [year, month, day] = dayKey.split('-').map(Number);
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i += 1) {
    const p = zonedDateParts(guess, timeZone);
    const actualAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export type NextReminderOccurrence = {
  fireAt: number;
  dayKey: string;
  weekday: number;
};

/**
 * Find the next UTC timestamp at which a workout reminder should fire.
 * Searches up to 8 days ahead in the user's local timezone.
 */
export function computeNextReminderFireAt({
  config,
  timeZone,
  weeklyPlan = {},
  nowMs = Date.now(),
  minLeadMs = 15_000,
}: {
  config: WorkoutReminderConfig;
  timeZone: string;
  weeklyPlan?: Record<string | number, string | null | undefined>;
  nowMs?: number;
  minLeadMs?: number;
}): NextReminderOccurrence | null {
  if (!config.enabled) return null;
  const days = activeReminderDays(config, weeklyPlan);
  if (days.length === 0) return null;
  const daySet = new Set(days);
  const { hour, minute } = parseReminderTime(config.time);
  const safeTimeZone = (() => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone }).format(nowMs);
      return timeZone;
    } catch {
      return 'Asia/Kolkata';
    }
  })();

  const todayKey = restDayKey(nowMs, safeTimeZone);
  for (let offset = 0; offset <= 8; offset += 1) {
    const candidateKey = offset === 0 ? todayKey : shiftDayKey(todayKey, offset);
    const weekday = weekdayIndexForDayKey(candidateKey);
    if (!daySet.has(weekday)) continue;
    const fireAt = zonedLocalDateTimeToUtcMs(candidateKey, hour, minute, safeTimeZone);
    if (fireAt > nowMs + minLeadMs) {
      return { fireAt, dayKey: candidateKey, weekday };
    }
  }
  return null;
}

/**
 * Compute the QStash `notBefore` timestamp. If the target is further than
 * 5.5 days away (e.g., 1 day/week across DST), returns an intermediate relay hop
 * so we stay safely inside QStash free tier's 7-day max delay.
 */
export function computeQStashHopTime(
  fireAt: number,
  nowMs = Date.now(),
): { scheduledAt: number; isRelay: boolean } {
  const delay = fireAt - nowMs;
  if (delay > MAX_QSTASH_HOP_MS) {
    return { scheduledAt: nowMs + MAX_QSTASH_HOP_MS, isRelay: true };
  }
  return { scheduledAt: fireAt, isRelay: false };
}

export function formatNextReminderPreview(
  occurrence: NextReminderOccurrence | null,
  timeZone: string,
  nowMs = Date.now(),
): string {
  if (!occurrence) return 'No upcoming reminder scheduled';
  const safeTimeZone = (() => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone }).format(nowMs);
      return timeZone;
    } catch {
      return 'Asia/Kolkata';
    }
  })();
  const todayKey = restDayKey(nowMs, safeTimeZone);
  const tomorrowKey = shiftDayKey(todayKey, 1);
  const timeText = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTimeZone,
    hour: 'numeric',
    minute: '2-digit',
  }).format(occurrence.fireAt);
  if (occurrence.dayKey === todayKey) return `Today at ${timeText}`;
  if (occurrence.dayKey === tomorrowKey) return `Tomorrow at ${timeText}`;
  const dayLabel = WEEKDAY_SHORT[occurrence.weekday];
  return `${dayLabel} at ${timeText}`;
}
