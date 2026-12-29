import { Client } from '@upstash/qstash';
import { z } from 'zod';
import { effectiveSessionIdForDayKey, restDayKey, type RestDays, type ScheduleOverrides } from '../restDays';
import {
  computeNextReminderFireAt,
  computeQStashHopTime,
  normalizeReminderConfig,
  type WorkoutReminderConfig,
} from '../workoutReminders';
import { readDocument } from './firebaseAdmin';
import {
  listPushSubscriptions,
  pushConfig,
  pushRedis,
  REMINDER_TTL,
  reminderKey,
  REMOVE_EXPIRED_SUBSCRIPTION,
  sendWorkoutReminderPush,
} from './webPush';

export const reminderScheduleRequestSchema = z.object({
  action: z.enum(['schedule', 'rearm', 'test']).default('schedule'),
  config: z.object({
    enabled: z.boolean(),
    time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
    mode: z.enum(['weeklyPlan', 'custom']),
    days: z.array(z.number().int().min(0).max(6)).max(7),
    skipIfWorkedOutToday: z.boolean(),
  }).optional(),
  timeZone: z.string().min(1).max(80).optional(),
  weeklyPlan: z.record(z.string(), z.string().nullable()).optional(),
});

export const reminderDeliverySchema = z.object({
  uid: z.string().min(1).max(128),
  revision: z.number().int().positive(),
  jobId: z.string().uuid(),
  fireAt: z.number().int().positive(),
  isRelay: z.boolean().default(false),
});

export type ReminderDelivery = z.infer<typeof reminderDeliverySchema>;

type StoredReminderHash = {
  enabled?: string;
  time?: string;
  mode?: string;
  days?: string;
  skipIfWorkedOutToday?: string;
  timeZone?: string;
  revision?: string;
  jobId?: string;
  nextFireAt?: string;
  lastSentDayKey?: string;
};

async function readReminderHash(
  redis: NonNullable<ReturnType<typeof pushRedis>>,
  key: string,
): Promise<StoredReminderHash> {
  // pushRedis() uses automaticDeserialization: false, so Upstash REST returns
  // HGETALL as a flat [field, value, ...] array rather than a plain object.
  const raw: unknown = await redis.hgetall(key);
  if (!raw) return {};
  if (Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (let i = 0; i + 1 < raw.length; i += 2) {
      out[String(raw[i])] = String(raw[i + 1]);
    }
    return out as StoredReminderHash;
  }
  if (typeof raw === 'object') return raw as StoredReminderHash;
  return {};
}

async function publishReminderJob(delivery: ReminderDelivery, scheduledAtMs: number) {
  const config = pushConfig();
  if (!config) throw new Error('Push is not configured.');
  const queue = new Client({
    token: process.env.QSTASH_TOKEN!,
    ...(process.env.QSTASH_URL ? { baseUrl: process.env.QSTASH_URL } : {}),
  });
  await queue.publishJSON({
    url: `${config.origin}/api/push/reminders/deliver`,
    body: delivery,
    notBefore: Math.ceil(scheduledAtMs / 1000),
    retries: 3,
    deduplicationId: delivery.jobId,
  });
}

function normalizeWeeklyPlan(raw: unknown): Record<number, string | null> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<number, string | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const idx = Number(k);
    if (Number.isInteger(idx) && idx >= 0 && idx <= 6) {
      out[idx] = typeof v === 'string' && v.trim() ? v : null;
    }
  }
  return out;
}

export async function scheduleWorkoutReminder(
  uid: string,
  input: {
    config: WorkoutReminderConfig;
    timeZone: string;
    weeklyPlan?: Record<string | number, string | null | undefined>;
    rearmOnlyIfMissing?: boolean;
  },
): Promise<{
  ok: true;
  enabled: boolean;
  nextFireAt: number | null;
  nextDayKey: string | null;
  rearmed?: boolean;
}> {
  const redis = pushRedis();
  if (!redis) throw new Error('Workout reminders are temporarily unavailable.');
  const key = reminderKey(uid);
  const existing = await readReminderHash(redis, key);
  const nowMs = Date.now();

  const normalized = normalizeReminderConfig(input.config, input.config.enabled);
  const previousRevision = Number(existing.revision || 0) || 0;

  if (input.rearmOnlyIfMissing) {
    const existingNext = Number(existing.nextFireAt || 0) || 0;
    const sameConfig =
      existing.enabled === (normalized.enabled ? '1' : '0') &&
      existing.time === normalized.time &&
      existing.mode === normalized.mode &&
      existing.days === JSON.stringify(normalized.days) &&
      existing.skipIfWorkedOutToday === (normalized.skipIfWorkedOutToday ? '1' : '0') &&
      existing.timeZone === input.timeZone;
    // Already armed cleanly in the future with the exact same settings — skip QStash publish!
    if (sameConfig && (!normalized.enabled || (existing.jobId && existingNext > nowMs))) {
      return {
        ok: true,
        enabled: normalized.enabled,
        nextFireAt: normalized.enabled ? existingNext : null,
        nextDayKey: null,
        rearmed: false,
      };
    }
  }

  const revision = Math.max(nowMs, previousRevision + 1);

  if (!normalized.enabled) {
    await redis.hset(key, {
      enabled: '0',
      time: normalized.time,
      mode: normalized.mode,
      days: JSON.stringify(normalized.days),
      skipIfWorkedOutToday: normalized.skipIfWorkedOutToday ? '1' : '0',
      timeZone: input.timeZone,
      revision: String(revision),
      jobId: '',
      nextFireAt: '0',
    });
    await redis.expire(key, REMINDER_TTL);
    return { ok: true, enabled: false, nextFireAt: null, nextDayKey: null, rearmed: true };
  }

  if (!pushConfig()) {
    throw new Error('Workout reminder notifications are not configured yet.');
  }

  const next = computeNextReminderFireAt({
    config: normalized,
    timeZone: input.timeZone,
    weeklyPlan: input.weeklyPlan ?? {},
    nowMs,
  });

  if (!next) {
    await redis.hset(key, {
      enabled: '0',
      revision: String(revision),
      jobId: '',
      nextFireAt: '0',
    });
    await redis.expire(key, REMINDER_TTL);
    return { ok: true, enabled: false, nextFireAt: null, nextDayKey: null, rearmed: true };
  }

  const hop = computeQStashHopTime(next.fireAt, nowMs);
  const jobId = crypto.randomUUID();
  await redis.hset(key, {
    enabled: '1',
    time: normalized.time,
    mode: normalized.mode,
    days: JSON.stringify(normalized.days),
    skipIfWorkedOutToday: normalized.skipIfWorkedOutToday ? '1' : '0',
    timeZone: input.timeZone,
    revision: String(revision),
    jobId,
    nextFireAt: String(next.fireAt),
    // Explicit user reschedules should fire at the newly chosen time even if an earlier reminder fired today.
    ...(!input.rearmOnlyIfMissing ? { lastSentDayKey: '' } : {}),
  });
  await redis.expire(key, REMINDER_TTL);

  await publishReminderJob(
    { uid, revision, jobId, fireAt: next.fireAt, isRelay: hop.isRelay },
    hop.scheduledAt,
  );

  return {
    ok: true,
    enabled: true,
    nextFireAt: next.fireAt,
    nextDayKey: next.dayKey,
    rearmed: true,
  };
}

export async function sendTestWorkoutReminder(uid: string): Promise<{ sent: number }> {
  if (!pushConfig()) throw new Error('Notifications are not configured yet.');
  const subscriptions = await listPushSubscriptions(uid);
  if (subscriptions.length === 0) {
    throw new Error('Enable notifications on this device first before testing.');
  }
  const redis = pushRedis()!;
  let sent = 0;
  let lastError: string | null = null;
  for (const item of subscriptions) {
    try {
      const response = await sendWorkoutReminderPush(item.subscription, {
        title: 'Workout reminders are ready',
        body: 'You’ll get a daily reminder here when it’s time to train.',
        dayKey: 'test',
        test: true,
      });
      if (response.status === 404 || response.status === 410) {
        await redis.eval(REMOVE_EXPIRED_SUBSCRIPTION, [item.key], [item.raw]);
        continue;
      }
      if (response.ok) {
        sent += 1;
      } else {
        lastError = `Push service rejected delivery (HTTP ${response.status})`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'Push delivery failed';
    }
  }
  if (sent === 0) {
    throw new Error(lastError || 'Notification subscription expired. Toggle reminders off and on again.');
  }
  return { sent };
}

export async function deliverWorkoutReminder(delivery: ReminderDelivery): Promise<{ status: number; body: string }> {
  const redis = pushRedis();
  if (!redis) return { status: 503, body: 'Unavailable' };

  const key = reminderKey(delivery.uid);
  const stored = await readReminderHash(redis, key);
  if (!stored.enabled || stored.enabled !== '1') return { status: 200, body: 'Disabled' };
  if (stored.jobId !== delivery.jobId || Number(stored.revision || 0) !== delivery.revision) {
    return { status: 200, body: 'Stale' };
  }

  const nowMs = Date.now();
  // Guard against genuinely early delivery (> 30s before scheduled hop/fire)
  if (!delivery.isRelay && delivery.fireAt > nowMs + 30_000) {
    return { status: 503, body: 'Early' };
  }

  // Read fresh user settings from Firestore (1 doc read per actual delivery).
  let settings: Record<string, any> | null = null;
  try {
    settings = await readDocument(`users/${delivery.uid}/settings/main`);
  } catch (error) {
    console.error('[workout-reminder] failed reading user settings', error instanceof Error ? error.message : 'unknown');
    return { status: 503, body: 'Settings read failed' };
  }

  // If user disabled reminders in Firestore or deleted account, clean up cleanly.
  const fsConfig = normalizeReminderConfig(
    settings?.workoutReminder,
    settings?.remindersEnabled === true,
  );
  if (!settings || !fsConfig.enabled) {
    await redis.hset(key, { enabled: '0', jobId: '', nextFireAt: '0' });
    return { status: 200, body: 'Disabled in settings' };
  }

  const timeZone = typeof settings.timeZone === 'string' && settings.timeZone ? settings.timeZone : (stored.timeZone || 'Asia/Kolkata');
  const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
  const restDays = (settings.restDays && typeof settings.restDays === 'object' ? settings.restDays : {}) as RestDays;
  const scheduleOverrides = (settings.scheduleOverrides && typeof settings.scheduleOverrides === 'object' ? settings.scheduleOverrides : {}) as ScheduleOverrides;

  // Relay hop (for 1-day/week schedules exceeding QStash's 7-day max delay):
  // just schedule the next hop/final delivery without sending a push yet.
  if (delivery.isRelay) {
    const next = computeNextReminderFireAt({
      config: fsConfig,
      timeZone,
      weeklyPlan,
      nowMs,
    });
    if (!next) {
      await redis.hset(key, { enabled: '0', jobId: '', nextFireAt: '0' });
      return { status: 200, body: 'No upcoming days' };
    }
    const hop = computeQStashHopTime(next.fireAt, nowMs);
    const nextJobId = crypto.randomUUID();
    await redis.hset(key, { jobId: nextJobId, nextFireAt: String(next.fireAt), timeZone });
    await redis.expire(key, REMINDER_TTL);
    await publishReminderJob(
      { uid: delivery.uid, revision: delivery.revision, jobId: nextJobId, fireAt: next.fireAt, isRelay: hop.isRelay },
      hop.scheduledAt,
    );
    return { status: 200, body: 'Relayed' };
  }

  const todayKey = restDayKey(nowMs, timeZone);
  const alreadySentToday = stored.lastSentDayKey === todayKey;
  const alreadyWorkedOutToday = fsConfig.skipIfWorkedOutToday && settings.lastWorkoutDayKey === todayKey;
  const todaySessionId = effectiveSessionIdForDayKey(todayKey, weeklyPlan, restDays, scheduleOverrides);
  const isRestToday = fsConfig.mode === 'weeklyPlan' && !todaySessionId;

  let sendResult = 'Sent';
  if (alreadySentToday) {
    sendResult = 'Already sent today';
  } else if (alreadyWorkedOutToday) {
    sendResult = 'Skipped (already worked out today)';
  } else if (isRestToday) {
    sendResult = 'Skipped (rest day)';
  } else {
    let splitName: string | null = null;
    if (todaySessionId) {
      try {
        const splitDoc = await readDocument(`users/${delivery.uid}/splits/${encodeURIComponent(todaySessionId)}`);
        if (typeof splitDoc?.data?.name === 'string' && splitDoc.data.name.trim()) {
          splitName = splitDoc.data.name.trim();
        }
      } catch {
        // Fallback to generic copy if split lookup fails
      }
    }

    const title = splitName ? `Time for ${splitName}` : 'Time to train';
    const body = splitName
      ? `Your ${splitName} session is on today’s plan. Open Repday to get started.`
      : 'Your workout reminder — open Repday to log today’s session.';

    const subscriptions = await listPushSubscriptions(delivery.uid);
    let sentCount = 0;
    for (const item of subscriptions) {
      try {
        const response = await sendWorkoutReminderPush(item.subscription, {
          title,
          body,
          dayKey: todayKey,
        });
        if (response.status === 404 || response.status === 410) {
          await redis.eval(REMOVE_EXPIRED_SUBSCRIPTION, [item.key], [item.raw]);
          continue;
        }
        if (response.ok) sentCount += 1;
      } catch (error) {
        console.error('[workout-reminder] push error', error instanceof Error ? error.message : 'unknown');
      }
    }
    if (sentCount > 0) {
      await redis.hset(key, { lastSentDayKey: todayKey });
    } else if (subscriptions.length === 0) {
      sendResult = 'No active push devices';
    } else {
      sendResult = 'Push delivery had no successes';
    }
  }

  // Always schedule the single next occurrence so the chain continues automatically.
  const nextBaseMs = Math.max(nowMs, delivery.fireAt) + 60_000;
  const next = computeNextReminderFireAt({
    config: fsConfig,
    timeZone,
    weeklyPlan,
    nowMs: nextBaseMs,
  });

  if (!next) {
    await redis.hset(key, { jobId: '', nextFireAt: '0' });
    return { status: 200, body: `${sendResult}; no further days` };
  }

  const hop = computeQStashHopTime(next.fireAt, nowMs);
  const nextJobId = crypto.randomUUID();
  // Re-verify revision hasn't changed while we were delivering so we don't clobber a newer edit!
  const latestRevision = Number((await redis.hget<string>(key, 'revision')) || 0);
  if (latestRevision !== delivery.revision) {
    return { status: 200, body: `${sendResult}; superseded` };
  }

  await redis.hset(key, {
    jobId: nextJobId,
    nextFireAt: String(next.fireAt),
    timeZone,
  });
  await redis.expire(key, REMINDER_TTL);
  try {
    await publishReminderJob(
      { uid: delivery.uid, revision: delivery.revision, jobId: nextJobId, fireAt: next.fireAt, isRelay: hop.isRelay },
      hop.scheduledAt,
    );
  } catch (error) {
    console.error('[workout-reminder] failed scheduling next hop', error instanceof Error ? error.message : 'unknown');
    // Reset jobId back to current delivery.jobId so QStash retries scheduling cleanly (lastSentDayKey prevents duplicate push!).
    await redis.hset(key, { jobId: delivery.jobId });
    return { status: 503, body: 'Next hop scheduling failed' };
  }

  return { status: 200, body: sendResult };
}
