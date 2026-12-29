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

test('deliverWorkoutReminder stays strictly within the hosted 10-subrequest budget with 6 devices', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey: rsaKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ecPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pubJwk = await crypto.subtle.exportKey('jwk', ecPair.publicKey);
  const privJwk = await crypto.subtle.exportKey('jwk', ecPair.privateKey);
  const rawPub = new Uint8Array(await crypto.subtle.exportKey('raw', ecPair.publicKey));
  const vapidPub = Buffer.from(rawPub).toString('base64url');
  const vapidPriv = privJwk.d!;
  assert.ok(pubJwk.x && vapidPriv);

  const clientEc = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const p256dh = Buffer.from(await crypto.subtle.exportKey('raw', clientEc.publicKey)).toString('base64url');
  const authSecret = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64url');

  const prevEnv = { ...process.env };
  const origFetch = globalThis.fetch;
  try {
    process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID = 'test-proj';
    process.env.FIREBASE_ADMIN_SERVICE_ACCOUNT = JSON.stringify({
      project_id: 'test-proj',
      client_email: 'svc@test-proj.iam.gserviceaccount.com',
      private_key: rsaKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    });
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.test.local';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';
    process.env.QSTASH_TOKEN = 'qstash-token';
    process.env.QSTASH_URL = 'https://qstash.test.local';
    process.env.QSTASH_CURRENT_SIGNING_KEY = 'sig1';
    process.env.QSTASH_NEXT_SIGNING_KEY = 'sig2';
    process.env.WEB_PUSH_ORIGIN = 'https://repday.expo.app';
    process.env.WEB_PUSH_PUBLIC_KEY = vapidPub;
    process.env.WEB_PUSH_PRIVATE_KEY = vapidPriv;
    process.env.WEB_PUSH_SUBJECT = 'mailto:test@example.com';

    const uid = 'user-budget-test';
    const jobId = '11111111-1111-4111-8111-111111111111';
    const revision = 1798550000000;
    const fireAt = Date.now() - 1000;

    // Simulate 6 push devices in Redis (including 4 older Apple devices + 2 newer devices).
    const sixDevices = Array.from({ length: 6 }, (_, i) => [
      `repday:push:${uid}:dev-${i}`,
      JSON.stringify({
        endpoint: `https://web.push.apple.com/token-${i}`,
        expirationTime: null,
        keys: { p256dh, auth: authSecret },
      }),
      1000000 + i * 1000000,
    ]);

    let calls = 0;
    const pushedEndpoints: string[] = [];
    let qstashPublished = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      if (calls > 10) throw new Error(`Too many subrequests (${calls}) by single Worker invocation.`);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

      if (url === 'https://redis.test.local') {
        const body = JSON.parse(String(init?.body || '[]')) as string[];
        const script = body[1] || '';
        if (script.includes('SCAN')) {
          return new Response(JSON.stringify({
            result: [
              [
                'enabled', '1',
                'time', '07:30',
                'mode', 'weeklyPlan',
                'days', '[0,1,2,3,4]',
                'skipIfWorkedOutToday', '1',
                'timeZone', 'Asia/Kolkata',
                'splitNames', JSON.stringify({ push: 'Push Day' }),
                'revision', String(revision),
                'jobId', jobId,
                'nextFireAt', String(fireAt),
                'lastSentDayKey', '',
              ],
              sixDevices,
            ],
          }));
        }
        return new Response(JSON.stringify({ result: 'OK' }));
      }
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'mock-token', expires_in: 3600 }));
      }
      if (url.startsWith('https://firestore.googleapis.com/')) {
        return new Response(JSON.stringify({
          name: `projects/test-proj/databases/(default)/documents/users/${uid}/settings/main`,
          fields: {
            timeZone: { stringValue: 'Asia/Kolkata' },
            remindersEnabled: { booleanValue: true },
            weeklyPlan: {
              mapValue: {
                fields: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [String(d), { stringValue: 'push' }])),
              },
            },
            workoutReminder: {
              mapValue: {
                fields: {
                  enabled: { booleanValue: true },
                  time: { stringValue: '07:30' },
                  mode: { stringValue: 'weeklyPlan' },
                  days: { arrayValue: { values: [0, 1, 2, 3, 4].map(d => ({ integerValue: String(d) })) } },
                  skipIfWorkedOutToday: { booleanValue: true },
                },
              },
            },
          },
        }));
      }
      if (url.startsWith('https://web.push.apple.com/')) {
        pushedEndpoints.push(url);
        return new Response('', { status: 201 });
      }
      if (url === 'https://qstash.test.local/v2/publish/https://repday.expo.app/api/push/reminders/deliver') {
        qstashPublished = true;
        return new Response(JSON.stringify({ messageId: 'msg_next' }), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const { deliverWorkoutReminder } = await import('../lib/server/workoutReminders');
    const result = await deliverWorkoutReminder({ uid, revision, jobId, fireAt, isRelay: false });
    assert.equal(result.status, 200);
    assert.equal(result.body, 'Sent');
    assert.equal(qstashPublished, true);
    // Must cap to the 3 newest devices (highest TTLs: token-5, token-4, token-3)
    assert.equal(pushedEndpoints.length, 3);
    assert.deepEqual(pushedEndpoints.sort(), [
      'https://web.push.apple.com/token-3',
      'https://web.push.apple.com/token-4',
      'https://web.push.apple.com/token-5',
    ]);
    // Cold start total: 1 Redis load + 1 OAuth + 1 Firestore + 3 pushes + 1 Redis finish + 1 QStash = 8 <= 10!
    assert.ok(calls <= 8, `Expected <= 8 subrequests on cold start, got ${calls}`);
  } finally {
    globalThis.fetch = origFetch;
    Object.keys(process.env).forEach(k => { if (!(k in prevEnv)) delete process.env[k]; });
    Object.assign(process.env, prevEnv);
  }
});
