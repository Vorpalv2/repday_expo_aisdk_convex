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
  pushConfig,
  REMINDER_TTL,
  reminderKey,
  sendWorkoutReminderPush,
  subscriptionSchema,
} from './webPush';

const MAX_PUSH_DEVICES = 3;

export const reminderScheduleRequestSchema = z.object({
  action: z.enum(['schedule', 'rearm', 'test']).default('schedule'),
  deviceId: z.string().uuid().optional(),
  config: z.object({
    enabled: z.boolean(),
    time: z.string().regex(/^([01]\d|2[0-3]):([0-5]\d)$/),
    mode: z.enum(['weeklyPlan', 'custom']),
    days: z.array(z.number().int().min(0).max(6)).max(7),
    skipIfWorkedOutToday: z.boolean(),
  }).optional(),
  timeZone: z.string().min(1).max(80).optional(),
  weeklyPlan: z.record(z.string(), z.string().nullable()).optional(),
  splitNames: z.record(z.string(), z.string().max(120)).optional(),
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
  splitNames?: string;
  revision?: string;
  jobId?: string;
  nextFireAt?: string;
  lastSentDayKey?: string;
};

type DeviceRow = {
  key: string;
  raw: string;
  ttl: number;
  subscription: z.infer<typeof subscriptionSchema>;
};

// Direct single-subrequest Upstash REST call (no SDK retries or telemetry
// burning EAS Hosting's 10-subrequest per-invocation budget).
async function redisEval<T = unknown>(script: string, keys: string[], args: Array<string | number>): Promise<T> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) throw new Error('Workout reminders are temporarily unavailable.');
  const response = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(['EVAL', script, keys.length, ...keys, ...args.map(String)]),
    signal: AbortSignal.timeout(5000),
  });
  const data = (await response.json()) as { result?: T; error?: string };
  if (!response.ok || data.error) {
    throw new Error(data.error || 'Redis reminder operation failed.');
  }
  return data.result as T;
}

function parseFlatHash(raw: unknown): StoredReminderHash {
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

function parseDevices(raw: unknown, preferredDeviceKey?: string): DeviceRow[] {
  if (!Array.isArray(raw)) return [];
  const parsed: DeviceRow[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const key = String(row[0]);
    const subRaw = String(row[1]);
    const ttl = Number(row[2]) || 0;
    try {
      const subscription = subscriptionSchema.parse(JSON.parse(subRaw));
      parsed.push({ key, raw: subRaw, ttl, subscription });
    } catch {
      // Ignore malformed subscriptions
    }
  }
  // Prefer the requesting device first (for test alerts), then highest TTL (most recently active).
  parsed.sort((a, b) => {
    if (preferredDeviceKey) {
      if (a.key === preferredDeviceKey && b.key !== preferredDeviceKey) return -1;
      if (b.key === preferredDeviceKey && a.key !== preferredDeviceKey) return 1;
    }
    return b.ttl - a.ttl;
  });
  // Deduplicate by push endpoint URL and cap to keep within the 10-subrequest Worker budget.
  const seenEndpoints = new Set<string>();
  const unique: DeviceRow[] = [];
  for (const item of parsed) {
    if (seenEndpoints.has(item.subscription.endpoint)) continue;
    seenEndpoints.add(item.subscription.endpoint);
    unique.push(item);
    if (unique.length >= MAX_PUSH_DEVICES) break;
  }
  return unique;
}

const LOAD_REMINDER_AND_DEVICES_SCRIPT = `
local reminder = redis.call('HGETALL', KEYS[1])
local cursor = '0'
local devices = {}
repeat
  local res = redis.call('SCAN', cursor, 'MATCH', ARGV[1], 'COUNT', 100)
  cursor = res[1]
  for _, k in ipairs(res[2]) do
    local sub = redis.call('HGET', k, 'subscription')
    if sub then
      local ttl = redis.call('TTL', k)
      table.insert(devices, {k, sub, ttl})
    end
  end
until cursor == '0'
return {reminder, devices}
`;

const SAVE_REMINDER_SCRIPT = `
local k = KEYS[1]
local rearmOnly = ARGV[1] == '1'
local enabled = ARGV[2]
local time = ARGV[3]
local mode = ARGV[4]
local days = ARGV[5]
local skip = ARGV[6]
local tz = ARGV[7]
local splitNames = ARGV[8]
local nowMs = tonumber(ARGV[9])
local nextFireAt = ARGV[10]
local jobId = ARGV[11]
local ttl = tonumber(ARGV[12])
local clearLastSent = ARGV[13] == '1'

local prevRev = tonumber(redis.call('HGET', k, 'revision') or '0')
if rearmOnly then
  local curEnabled = redis.call('HGET', k, 'enabled') or '0'
  local curTime = redis.call('HGET', k, 'time') or ''
  local curMode = redis.call('HGET', k, 'mode') or ''
  local curDays = redis.call('HGET', k, 'days') or ''
  local curSkip = redis.call('HGET', k, 'skipIfWorkedOutToday') or ''
  local curTz = redis.call('HGET', k, 'timeZone') or ''
  local curSplitNames = redis.call('HGET', k, 'splitNames') or '{}'
  local curJob = redis.call('HGET', k, 'jobId') or ''
  local curNext = tonumber(redis.call('HGET', k, 'nextFireAt') or '0')
  if curEnabled == enabled and curTime == time and curMode == mode and curDays == days
     and curSkip == skip and curTz == tz and curSplitNames == splitNames
     and (enabled == '0' or (curJob ~= '' and curNext > nowMs)) then
    return {'SKIP', tostring(prevRev), tostring(curNext)}
  end
end

local rev = math.max(nowMs, prevRev + 1)
redis.call('HSET', k,
  'enabled', enabled,
  'time', time,
  'mode', mode,
  'days', days,
  'skipIfWorkedOutToday', skip,
  'timeZone', tz,
  'splitNames', splitNames,
  'revision', tostring(rev),
  'jobId', jobId,
  'nextFireAt', nextFireAt
)
if clearLastSent then
  redis.call('HSET', k, 'lastSentDayKey', '')
end
redis.call('EXPIRE', k, ttl)
return {'SAVED', tostring(rev), nextFireAt}
`;

// Atomically verify revision, record lastSentDayKey, prune expired push devices,
// and advance jobId/nextFireAt in ONE single Redis subrequest.
const FINISH_DELIVERY_SCRIPT = `
local k = KEYS[1]
local expectedRev = ARGV[1]
local newJobId = ARGV[2]
local newNextFireAt = ARGV[3]
local tz = ARGV[4]
local sentDayKey = ARGV[5]
local disableNow = ARGV[6] == '1'
local ttl = tonumber(ARGV[7])

for i = 8, #ARGV, 2 do
  local devKey = ARGV[i]
  local devSub = ARGV[i + 1]
  if devKey and devSub and redis.call('HGET', devKey, 'subscription') == devSub then
    redis.call('DEL', devKey)
  end
end

local curRev = redis.call('HGET', k, 'revision') or '0'
if curRev ~= expectedRev then
  return 'SUPERSEDED'
end

if sentDayKey ~= '' then
  redis.call('HSET', k, 'lastSentDayKey', sentDayKey)
end

if disableNow then
  redis.call('HSET', k, 'enabled', '0', 'jobId', '', 'nextFireAt', '0')
else
  redis.call('HSET', k, 'jobId', newJobId, 'nextFireAt', newNextFireAt, 'timeZone', tz)
end
redis.call('EXPIRE', k, ttl)
return 'OK'
`;

const RESTORE_JOB_SCRIPT = `
local k = KEYS[1]
if (redis.call('HGET', k, 'revision') or '0') == ARGV[1] then
  redis.call('HSET', k, 'jobId', ARGV[2])
end
return 1
`;

const PRUNE_DEVICES_SCRIPT = `
for i = 1, #ARGV, 2 do
  local devKey = ARGV[i]
  local devSub = ARGV[i + 1]
  if devKey and devSub and redis.call('HGET', devKey, 'subscription') == devSub then
    redis.call('DEL', devKey)
  end
end
return 1
`;

// Direct single-subrequest QStash REST publish (no SDK retries burning Worker budget).
async function publishReminderJob(delivery: ReminderDelivery, scheduledAtMs: number) {
  const config = pushConfig();
  if (!config) throw new Error('Push is not configured.');
  const baseUrl = (process.env.QSTASH_URL || 'https://qstash.upstash.io').replace(/\/+$/, '');
  const destination = `${config.origin}/api/push/reminders/deliver`;
  const response = await fetch(`${baseUrl}/v2/publish/${encodeURIComponent(destination)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.QSTASH_TOKEN!}`,
      'Content-Type': 'application/json',
      'Upstash-Not-Before': String(Math.ceil(scheduledAtMs / 1000)),
      'Upstash-Retries': '3',
      'Upstash-Deduplication-Id': delivery.jobId,
    },
    body: JSON.stringify(delivery),
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`QStash publish failed (${response.status}): ${errText.slice(0, 120)}`);
  }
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

function sanitizeSplitNames(raw?: Record<string, string>): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const out: Record<string, string> = {};
  let count = 0;
  for (const [id, name] of Object.entries(raw)) {
    if (count >= 40) break;
    if (typeof name === 'string' && name.trim()) {
      out[id] = name.trim().slice(0, 80);
      count += 1;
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
    splitNames?: Record<string, string>;
    rearmOnlyIfMissing?: boolean;
  },
): Promise<{
  ok: true;
  enabled: boolean;
  nextFireAt: number | null;
  nextDayKey: string | null;
  rearmed?: boolean;
}> {
  const key = reminderKey(uid);
  const nowMs = Date.now();
  const normalized = normalizeReminderConfig(input.config, input.config.enabled);
  const splitNamesJson = JSON.stringify(sanitizeSplitNames(input.splitNames));

  if (!normalized.enabled) {
    await redisEval(SAVE_REMINDER_SCRIPT, [key], [
      input.rearmOnlyIfMissing ? '1' : '0',
      '0',
      normalized.time,
      normalized.mode,
      JSON.stringify(normalized.days),
      normalized.skipIfWorkedOutToday ? '1' : '0',
      input.timeZone,
      splitNamesJson,
      nowMs,
      '0',
      '',
      REMINDER_TTL,
      '0',
    ]);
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
    await redisEval(SAVE_REMINDER_SCRIPT, [key], [
      input.rearmOnlyIfMissing ? '1' : '0',
      '0',
      normalized.time,
      normalized.mode,
      JSON.stringify(normalized.days),
      normalized.skipIfWorkedOutToday ? '1' : '0',
      input.timeZone,
      splitNamesJson,
      nowMs,
      '0',
      '',
      REMINDER_TTL,
      '0',
    ]);
    return { ok: true, enabled: false, nextFireAt: null, nextDayKey: null, rearmed: true };
  }

  const hop = computeQStashHopTime(next.fireAt, nowMs);
  const jobId = crypto.randomUUID();
  const saveResult = await redisEval<[string, string, string]>(SAVE_REMINDER_SCRIPT, [key], [
    input.rearmOnlyIfMissing ? '1' : '0',
    '1',
    normalized.time,
    normalized.mode,
    JSON.stringify(normalized.days),
    normalized.skipIfWorkedOutToday ? '1' : '0',
    input.timeZone,
    splitNamesJson,
    nowMs,
    String(next.fireAt),
    jobId,
    REMINDER_TTL,
    input.rearmOnlyIfMissing ? '0' : '1',
  ]);

  if (saveResult?.[0] === 'SKIP') {
    const existingNext = Number(saveResult[2] || 0) || null;
    return { ok: true, enabled: true, nextFireAt: existingNext, nextDayKey: null, rearmed: false };
  }

  const revision = Number(saveResult?.[1] || nowMs);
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

export async function sendTestWorkoutReminder(uid: string, deviceId?: string): Promise<{ sent: number }> {
  if (!pushConfig()) throw new Error('Notifications are not configured yet.');
  const preferredKey = deviceId ? `repday:push:${uid}:${deviceId}` : undefined;
  const loaded = await redisEval<[unknown, unknown]>(LOAD_REMINDER_AND_DEVICES_SCRIPT, [reminderKey(uid)], [`repday:push:${uid}:*`]);
  const subscriptions = parseDevices(loaded?.[1], preferredKey);
  if (subscriptions.length === 0) {
    throw new Error('Enable notifications on this device first before testing.');
  }

  const expiredArgs: string[] = [];
  let sent = 0;
  let lastError: string | null = null;
  const results = await Promise.allSettled(
    subscriptions.map(async item => {
      const response = await sendWorkoutReminderPush(item.subscription, {
        title: 'Workout reminders are ready',
        body: 'You’ll get a daily reminder here when it’s time to train.',
        dayKey: 'test',
        test: true,
      });
      return { item, response };
    }),
  );

  for (const result of results) {
    if (result.status === 'rejected') {
      lastError = result.reason instanceof Error ? result.reason.message : 'Push delivery failed';
      continue;
    }
    const { item, response } = result.value;
    if (response.status === 404 || response.status === 410) {
      expiredArgs.push(item.key, item.raw);
      continue;
    }
    if (response.ok) {
      sent += 1;
    } else {
      lastError = `Push service rejected delivery (HTTP ${response.status})`;
    }
  }

  if (expiredArgs.length > 0) {
    await redisEval(PRUNE_DEVICES_SCRIPT, [], expiredArgs).catch(() => {});
  }

  if (sent === 0) {
    throw new Error(lastError || 'Notification subscription expired. Toggle reminders off and on again.');
  }
  return { sent };
}

export async function deliverWorkoutReminder(delivery: ReminderDelivery): Promise<{ status: number; body: string }> {
  const key = reminderKey(delivery.uid);
  // Subrequest 1: Load reminder hash + active push subscriptions in ONE Redis Lua call.
  const loaded = await redisEval<[unknown, unknown]>(
    LOAD_REMINDER_AND_DEVICES_SCRIPT,
    [key],
    [`repday:push:${delivery.uid}:*`],
  );
  const stored = parseFlatHash(loaded?.[0]);
  if (!stored.enabled || stored.enabled !== '1') return { status: 200, body: 'Disabled' };
  if (stored.jobId !== delivery.jobId || Number(stored.revision || 0) !== delivery.revision) {
    return { status: 200, body: 'Stale' };
  }

  const nowMs = Date.now();
  // Guard against genuinely early delivery (> 30s before scheduled fire)
  if (!delivery.isRelay && delivery.fireAt > nowMs + 30_000) {
    return { status: 503, body: 'Early' };
  }

  // Subrequests 2-3: Read fresh user settings from Firestore (OAuth token + 1 doc read).
  let settings: Record<string, any> | null = null;
  try {
    settings = await readDocument(`users/${delivery.uid}/settings/main`);
  } catch (error) {
    console.error('[workout-reminder] failed reading user settings', error instanceof Error ? error.message : 'unknown');
    return { status: 503, body: 'Settings read failed' };
  }

  const fsConfig = normalizeReminderConfig(
    settings?.workoutReminder,
    settings?.remindersEnabled === true,
  );
  if (!settings || !fsConfig.enabled) {
    await redisEval(FINISH_DELIVERY_SCRIPT, [key], [
      String(delivery.revision), '', '0', stored.timeZone || 'Asia/Kolkata', '', '1', REMINDER_TTL,
    ]).catch(() => {});
    return { status: 200, body: 'Disabled in settings' };
  }

  const timeZone = typeof settings.timeZone === 'string' && settings.timeZone ? settings.timeZone : (stored.timeZone || 'Asia/Kolkata');
  const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
  const restDays = (settings.restDays && typeof settings.restDays === 'object' ? settings.restDays : {}) as RestDays;
  const scheduleOverrides = (settings.scheduleOverrides && typeof settings.scheduleOverrides === 'object' ? settings.scheduleOverrides : {}) as ScheduleOverrides;

  // Relay hop (for 1-day/week schedules exceeding QStash's 7-day max delay):
  if (delivery.isRelay) {
    const next = computeNextReminderFireAt({ config: fsConfig, timeZone, weeklyPlan, nowMs });
    if (!next) {
      await redisEval(FINISH_DELIVERY_SCRIPT, [key], [
        String(delivery.revision), '', '0', timeZone, '', '1', REMINDER_TTL,
      ]);
      return { status: 200, body: 'No upcoming days' };
    }
    const hop = computeQStashHopTime(next.fireAt, nowMs);
    const nextJobId = crypto.randomUUID();
    const finishState = await redisEval<string>(FINISH_DELIVERY_SCRIPT, [key], [
      String(delivery.revision), nextJobId, String(next.fireAt), timeZone, '', '0', REMINDER_TTL,
    ]);
    if (finishState === 'SUPERSEDED') return { status: 200, body: 'Superseded' };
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

  let splitNamesMap: Record<string, string> = {};
  try {
    if (stored.splitNames) splitNamesMap = JSON.parse(stored.splitNames);
  } catch {
    splitNamesMap = {};
  }

  const expiredArgs: string[] = [];
  let sentCount = 0;
  let sendResult = 'Sent';

  if (alreadySentToday) {
    sendResult = 'Already sent today';
  } else if (alreadyWorkedOutToday) {
    sendResult = 'Skipped (already worked out today)';
  } else if (isRestToday) {
    sendResult = 'Skipped (rest day)';
  } else {
    const splitName = todaySessionId && typeof splitNamesMap[todaySessionId] === 'string' && splitNamesMap[todaySessionId].trim()
      ? splitNamesMap[todaySessionId].trim()
      : null;
    const title = splitName ? `Time for ${splitName}` : 'Time to train';
    const body = splitName
      ? `Your ${splitName} session is on today’s plan. Open Repday to get started.`
      : 'Your workout reminder — open Repday to log today’s session.';

    // Subrequests 4-6 (at most 3 parallel fetches): Send Web Push to top 3 active devices.
    const subscriptions = parseDevices(loaded?.[1]);
    if (subscriptions.length === 0) {
      sendResult = 'No active push devices';
    } else {
      const results = await Promise.allSettled(
        subscriptions.map(async item => {
          const response = await sendWorkoutReminderPush(item.subscription, {
            title,
            body,
            dayKey: todayKey,
          });
          return { item, response };
        }),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          console.error('[workout-reminder] push error', result.reason instanceof Error ? result.reason.message : 'unknown');
          continue;
        }
        const { item, response } = result.value;
        if (response.status === 404 || response.status === 410) {
          expiredArgs.push(item.key, item.raw);
          continue;
        }
        if (response.ok) sentCount += 1;
      }
      if (sentCount === 0) sendResult = 'Push delivery had no successes';
    }
  }

  // Schedule the single next occurrence starting after today's fire time.
  const nextBaseMs = Math.max(nowMs, delivery.fireAt) + 60_000;
  const next = computeNextReminderFireAt({
    config: fsConfig,
    timeZone,
    weeklyPlan,
    nowMs: nextBaseMs,
  });

  const nextJobId = next ? crypto.randomUUID() : '';
  const nextFireAtStr = next ? String(next.fireAt) : '0';

  // Subrequest 7: Atomically prune expired devices, save lastSentDayKey, and advance jobId/nextFireAt.
  const finishState = await redisEval<string>(FINISH_DELIVERY_SCRIPT, [key], [
    String(delivery.revision),
    nextJobId,
    nextFireAtStr,
    timeZone,
    sentCount > 0 ? todayKey : '',
    '0',
    REMINDER_TTL,
    ...expiredArgs,
  ]);

  if (finishState === 'SUPERSEDED' || !next) {
    return { status: 200, body: `${sendResult}${!next ? '; no further days' : '; superseded'}` };
  }

  // Subrequest 8: Queue single next QStash delivery.
  const hop = computeQStashHopTime(next.fireAt, nowMs);
  try {
    await publishReminderJob(
      { uid: delivery.uid, revision: delivery.revision, jobId: nextJobId, fireAt: next.fireAt, isRelay: hop.isRelay },
      hop.scheduledAt,
    );
  } catch (error) {
    console.error('[workout-reminder] failed scheduling next hop', error instanceof Error ? error.message : 'unknown');
    // Restore previous jobId so QStash retries scheduling cleanly (lastSentDayKey prevents duplicate push!).
    await redisEval(RESTORE_JOB_SCRIPT, [key], [String(delivery.revision), delivery.jobId]).catch(() => {});
    return { status: 503, body: 'Next hop scheduling failed' };
  }

  return { status: 200, body: sendResult };
}
