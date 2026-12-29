import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activeReminderDays,
  computeNextReminderFireAt,
  computeQStashHopTime,
  DEFAULT_WORKOUT_REMINDER,
  formatNextReminderPreview,
  formatReminderSummary,
  formatReminderTime,
  MAX_QSTASH_HOP_MS,
  normalizeReminderConfig,
  zonedLocalDateTimeToUtcMs,
  type WorkoutReminderConfig,
} from '../lib/workoutReminders';

test('zonedLocalDateTimeToUtcMs converts Asia/Kolkata (+05:30) wall clock to exact UTC', () => {
  const utcMs = zonedLocalDateTimeToUtcMs('2026-12-30', 7, 30, 'Asia/Kolkata');
  // 07:30 IST = 02:00 UTC
  assert.equal(new Date(utcMs).toISOString(), '2026-12-30T02:00:00.000Z');
});

test('zonedLocalDateTimeToUtcMs handles America/New_York DST offset differences', () => {
  // Winter (EST = UTC-5): 07:00 EST = 12:00 UTC
  const winter = zonedLocalDateTimeToUtcMs('2026-01-15', 7, 0, 'America/New_York');
  assert.equal(new Date(winter).toISOString(), '2026-01-15T12:00:00.000Z');
  // Summer (EDT = UTC-4): 07:00 EDT = 11:00 UTC
  const summer = zonedLocalDateTimeToUtcMs('2026-07-15', 7, 0, 'America/New_York');
  assert.equal(new Date(summer).toISOString(), '2026-07-15T11:00:00.000Z');
});

test('computeNextReminderFireAt schedules later today if time has not passed', () => {
  // 2026-12-29 is Tuesday (weekday index 1). 10:00 IST = 04:30 UTC.
  const nowMs = Date.parse('2026-12-29T04:30:00.000Z');
  const config: WorkoutReminderConfig = {
    enabled: true,
    time: '18:30',
    mode: 'custom',
    days: [1], // Tue only
    skipIfWorkedOutToday: true,
  };
  const next = computeNextReminderFireAt({ config, timeZone: 'Asia/Kolkata', nowMs });
  assert.ok(next);
  assert.equal(next.dayKey, '2026-12-29');
  assert.equal(next.weekday, 1);
  // 18:30 IST = 13:00 UTC
  assert.equal(new Date(next.fireAt).toISOString(), '2026-12-29T13:00:00.000Z');
});

test('computeNextReminderFireAt skips today once past the time (or within 15s lead buffer)', () => {
  // 2026-12-29 (Tue) 18:29:50 IST = 12:59:50 UTC (10s before 18:30 IST -> skips to next week!)
  const nowMs = Date.parse('2026-12-29T12:59:50.000Z');
  const config: WorkoutReminderConfig = {
    enabled: true,
    time: '18:30',
    mode: 'custom',
    days: [1], // Tue only
    skipIfWorkedOutToday: true,
  };
  const next = computeNextReminderFireAt({ config, timeZone: 'Asia/Kolkata', nowMs });
  assert.ok(next);
  assert.equal(next.dayKey, '2027-01-05');
  assert.equal(next.weekday, 1);
  assert.equal(new Date(next.fireAt).toISOString(), '2027-01-05T13:00:00.000Z');
});

test('weeklyPlan mode follows only scheduled split days and skips rest days', () => {
  // 2026-12-29 is Tue (1). Weekly plan has splits on Mon (0) and Thu (3) only.
  const nowMs = Date.parse('2026-12-29T05:00:00.000Z'); // Tue 10:30 IST
  const config: WorkoutReminderConfig = {
    enabled: true,
    time: '07:30',
    mode: 'weeklyPlan',
    days: [0, 1, 2, 3, 4],
    skipIfWorkedOutToday: true,
  };
  const weeklyPlan = { 0: 'push', 1: null, 2: null, 3: 'pull', 4: null, 5: null, 6: null };
  assert.deepEqual(activeReminderDays(config, weeklyPlan), [0, 3]);
  const next = computeNextReminderFireAt({ config, timeZone: 'Asia/Kolkata', weeklyPlan, nowMs });
  assert.ok(next);
  // Thu 2026-12-31
  assert.equal(next.dayKey, '2026-12-31');
  assert.equal(next.weekday, 3);
  assert.equal(new Date(next.fireAt).toISOString(), '2026-12-31T02:00:00.000Z');
});

test('computeQStashHopTime inserts a 5.5-day relay hop when target is 7 days away', () => {
  const nowMs = Date.parse('2026-12-29T13:00:00.000Z');
  const sevenDaysLater = nowMs + 7 * 24 * 60 * 60 * 1000;
  const hop = computeQStashHopTime(sevenDaysLater, nowMs);
  assert.equal(hop.isRelay, true);
  assert.equal(hop.scheduledAt, nowMs + MAX_QSTASH_HOP_MS);

  const twoDaysLater = nowMs + 2 * 24 * 60 * 60 * 1000;
  const direct = computeQStashHopTime(twoDaysLater, nowMs);
  assert.equal(direct.isRelay, false);
  assert.equal(direct.scheduledAt, twoDaysLater);
});

test('formatReminderTime, formatReminderSummary, and preview formatting', () => {
  assert.equal(formatReminderTime('00:05'), '12:05 AM');
  assert.equal(formatReminderTime('07:30'), '7:30 AM');
  assert.equal(formatReminderTime('12:00'), '12:00 PM');
  assert.equal(formatReminderTime('19:45'), '7:45 PM');

  assert.equal(formatReminderSummary(DEFAULT_WORKOUT_REMINDER, {}), 'Off');
  assert.equal(
    formatReminderSummary(
      { enabled: true, time: '07:30', mode: 'weeklyPlan', days: [0, 1, 2], skipIfWorkedOutToday: true },
      { 0: 'push', 2: 'pull', 4: 'legs' },
    ),
    '7:30 AM · Split days (3/wk)',
  );
  assert.equal(
    formatReminderSummary({ enabled: true, time: '18:00', mode: 'custom', days: [0, 2, 4], skipIfWorkedOutToday: true }),
    '6:00 PM · Mon, Wed, Fri',
  );

  const normalized = normalizeReminderConfig({ time: 'bad', days: [9, 2, 2, -1, 0] }, true);
  assert.equal(normalized.enabled, true);
  assert.equal(normalized.time, '07:30');
  assert.deepEqual(normalized.days, [0, 2]);

  const nowMs = Date.parse('2026-12-29T04:30:00.000Z');
  const preview = formatNextReminderPreview(
    { fireAt: Date.parse('2026-12-30T02:00:00.000Z'), dayKey: '2026-12-30', weekday: 2 },
    'Asia/Kolkata',
    nowMs,
  );
  assert.equal(preview, 'Tomorrow at 7:30 AM');
});
