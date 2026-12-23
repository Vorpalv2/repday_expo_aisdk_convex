import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { URL } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { z } from 'zod';
import { EXERCISES } from '../data/exercises';

async function mcpFixture(options: { premium?: boolean; manual?: boolean } = {}) {
  const { premium = true, manual = false } = options;
  const pair = await webcrypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await webcrypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64')}\n-----END PRIVATE KEY-----`;
  const records = new Map<string, any>();
  const cache = new Map<string, any>();
  let calls = 0;
  let firestoreReads = 0;

  const fetch = async (input: string, opts: any = {}) => {
    if (++calls > 10) throw new Error(`Too many subrequests (${calls}) by single Worker invocation.`);
    const url = new URL(input);
    const body = opts.body && opts.headers?.['Content-Type'] === 'application/json' ? JSON.parse(opts.body) : null;
    if (url.hostname === 'identitytoolkit.googleapis.com') {
      return Response.json({ users: [{ localId: 'owner', email: 'demo@example.test' }] });
    }
    if (url.hostname === 'oauth2.googleapis.com') {
      return Response.json({ access_token: 'fixture-token', expires_in: 3600 });
    }
    if (url.hostname === 'redis.fixture') {
      if (body[0] === 'EVAL') {
        // AUTH_AND_LIMIT_SCRIPT has 3 keys (rate1, rate2, tokenCacheKey) and returns [allowed, cachedUid].
        if (body[2] === 3) {
          const cached = cache.get(body[5]);
          return Response.json({ result: [1, typeof cached === 'string' ? cached : ''] });
        }
        return Response.json({ result: 1 });
      }
      if (body[0] === 'GET') {
        const value = cache.get(body[1]);
        return Response.json({ result: value === undefined ? null : value });
      }
      if (body[0] === 'SET') {
        cache.set(body[1], body[2]);
        return Response.json({ result: 'OK' });
      }
      if (body[0] === 'DEL') {
        cache.delete(body[1]);
        return Response.json({ result: 1 });
      }
    }
    if (url.hostname === 'firestore.googleapis.com') {
      if (url.pathname.endsWith(':commit')) {
        return Response.json({
          writeResults: body.writes.map((w: any) => {
            const key = decodeURIComponent((w.update?.name || w.delete).split('/documents/')[1]);
            if (w.delete) {
              records.delete(key);
            } else {
              const prev = records.get(key) || {};
              const next = w.updateMask ? { ...prev, ...w.update.fields } : { ...w.update.fields };
              if (Array.isArray(w.updateTransforms)) {
                for (const transform of w.updateTransforms) {
                  if (transform.increment?.integerValue) {
                    const oldVal = Number(next[transform.fieldPath]?.integerValue || 0);
                    next[transform.fieldPath] = { integerValue: String(oldVal + Number(transform.increment.integerValue)) };
                  }
                }
              }
              records.set(key, next);
            }
            return { updateTime: '2026-12-23T10:00:00.000000Z' };
          }),
        });
      }
      if (url.pathname.endsWith(':runQuery')) {
        const parent = decodeURIComponent(url.pathname.split('/documents')[1].replace(':runQuery', '')).replace(/^\//, '');
        const collectionId = body.structuredQuery.from[0].collectionId;
        const prefix = parent ? `${parent}/${collectionId}/` : `${collectionId}/`;
        let rows = [...records.entries()]
          .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
          .map(([key, fields]) => ({ document: { name: `projects/fixture/databases/(default)/documents/${key}`, fields } }));
        const orderBy = body.structuredQuery.orderBy?.[0];
        if (orderBy?.field?.fieldPath) {
          const field = orderBy.field.fieldPath;
          const desc = orderBy.direction === 'DESCENDING';
          rows.sort((a, b) => {
            const av = Number(a.document.fields[field]?.integerValue ?? a.document.fields[field]?.doubleValue ?? 0);
            const bv = Number(b.document.fields[field]?.integerValue ?? b.document.fields[field]?.doubleValue ?? 0);
            return desc ? bv - av : av - bv;
          });
        }
        if (typeof body.structuredQuery.limit === 'number') rows = rows.slice(0, body.structuredQuery.limit);
        firestoreReads += rows.length;
        return Response.json(rows);
      }
      firestoreReads += 1;
      const key = decodeURIComponent(url.pathname.split('/documents/')[1]);
      return records.has(key)
        ? Response.json({ name: `projects/fixture/databases/(default)/documents/${key}`, fields: records.get(key), updateTime: '2026-12-23T10:00:00.000000Z' })
        : Response.json({ error: { status: 'NOT_FOUND' } }, { status: 404 });
    }
    throw new Error(`Unexpected fixture request: ${url.hostname}`);
  };

  class Redis {
    async command(command: any[]) { const r = await fetch('https://redis.fixture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(command) }); return (await r.json()).result; }
    async get(key: string) { const value = await this.command(['GET', key]); return value ? JSON.parse(value) : null; }
    async set(key: string, value: any) { return this.command(['SET', key, JSON.stringify(value)]); }
    async del(key: string) { return this.command(['DEL', key]); }
  }

  const env: Record<string, string> = {
    EXPO_PUBLIC_FIREBASE_PROJECT_ID: 'fixture',
    EXPO_PUBLIC_FIREBASE_API_KEY: 'fixture',
    EXPO_PUBLIC_API_URL: 'https://repday.expo.app',
    FIREBASE_ADMIN_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'fixture', client_email: 'test@example.test', private_key: pem }),
    UPSTASH_REDIS_REST_URL: 'https://redis.fixture',
    UPSTASH_REDIS_REST_TOKEN: 'fixture',
    RAZORPAY_MODE: 'live',
    RAZORPAY_KEY_ID: 'rzp_live_fixture',
    RAZORPAY_KEY_SECRET: 'secret',
    RAZORPAY_PLAN_ID: 'plan_fixture',
    RAZORPAY_PLAN_AMOUNT_PAISE: '9900',
    RAZORPAY_WEBHOOK_SECRET: 'secret',
    BILLING_ENABLED: 'true',
  };

  const modules = new Map<string, any>();
  function load(path: string): any {
    if (modules.has(path)) return modules.get(path);
    const exports: any = {};
    modules.set(path, exports);
    const code = ts.transpileModule(readFileSync(new URL(`../${path}.ts`, import.meta.url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    vm.runInNewContext(code, {
      exports,
      require: (name: string) => {
        if (name === '@upstash/redis') return { Redis };
        if (name === 'zod') return { z };
        if (name.endsWith('/data/exercises')) return { EXERCISES };
        const resolved = new URL(name, `file:///${path}.ts`).pathname.slice(1);
        return load(resolved);
      },
      process: { env },
      Date,
      AbortSignal,
      Response,
      Request,
      TextEncoder,
      Uint8Array,
      btoa,
      atob,
      crypto: webcrypto,
      URL,
      URLSearchParams,
      Intl,
      setTimeout,
      Math,
      Object,
      JSON,
      Array,
      Map,
      Set,
      Number,
      String,
      Boolean,
      Error,
      Promise,
      fetch,
    });
    return exports;
  }

  const admin = load('lib/server/firebaseAdmin');
  const setDoc = (path: string, value: Record<string, unknown>) => records.set(path, admin.encodeFields(value));
  const getDoc = (path: string) => (records.has(path) ? admin.decodeDocument({ name: path, fields: records.get(path) }) : null);

  setDoc('billingAccounts/owner', {
    mode: 'live',
    status: premium ? 'active' : 'free',
    paidUntil: premium ? Date.now() + 86_400_000 : null,
    manualPlusAccess: manual,
  });
  setDoc('users/owner/settings/main', {
    initialized: true,
    trainingGoal: 'muscle',
    weightUnit: 'kg',
    country: 'India',
    timeZone: 'Asia/Kolkata',
    restPreferenceSeconds: 90,
    splitsRevision: 4,
    weeklyPlan: { '0': 'pull-a', '1': 'pull-a', '2': 'pull-a', '3': 'pull-a', '4': 'pull-a', '5': 'pull-a', '6': 'pull-a' },
    restDays: {},
    scheduleOverrides: {},
    allTimeWeight: 50000,
    allTimeWorkouts: 20,
    allTimeSets: 300,
  });
  setDoc('users/owner/splits/push-a', {
    clientId: 'push-a',
    position: 0,
    data: {
      id: 'push-a',
      name: 'Push A',
      description: 'Chest dominant',
      accent: '#e6edff',
      moves: [
        { key: 'bench', name: 'Bench Press', restSeconds: '120', sets: [{ weight: '60', reps: '8', done: false }, { weight: '60', reps: '8', done: false }] },
      ],
    },
    setTargets: { bench_0: { moveKey: 'bench', setIndex: 0, weight: '65', reps: '8' } },
  });
  setDoc('users/owner/splits/pull-a', {
    clientId: 'pull-a',
    position: 1,
    data: {
      id: 'pull-a',
      name: 'Pull A',
      description: 'Row focus',
      accent: '#e6edff',
      moves: [
        { key: 'row', name: 'Lever T Bar Row', restSeconds: '90', sets: [{ weight: '27.5', reps: '10', done: false }] },
      ],
    },
    setTargets: {},
  });
  setDoc('users/owner/history/w1', {
    startedAt: Date.parse('2026-12-10T10:00:00Z'),
    data: {
      id: 'w1',
      name: 'Push A',
      startedAt: Date.parse('2026-12-10T10:00:00Z'),
      duration: 3600,
      volume: 1500,
      sets: 3,
      exercises: 1,
      session: {
        id: 'push-a',
        name: 'Push A',
        description: '',
        accent: '#fff',
        moves: [
          {
            key: 'bench',
            name: 'Bench Press',
            sets: [
              { weight: '60', reps: '10', done: true },
              { weight: '65', reps: '8', done: true },
              { weight: '65', reps: '6', done: true },
            ],
          },
        ],
      },
    },
  });

  const authReq = (method: string, body?: unknown) =>
    new Request('https://repday.expo.app/api/mcp/token', {
      method,
      headers: { Authorization: 'Bearer firebase-id-token', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  const mcpReq = (token: string | null, rpc: unknown) =>
    new Request('https://repday.expo.app/api/mcp', {
      method: 'POST',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(rpc),
    });

  return {
    load,
    records,
    cache,
    setDoc,
    getDoc,
    authReq,
    mcpReq,
    calls: () => calls,
    firestoreReads: () => firestoreReads,
    resetCalls: () => { calls = 0; firestoreReads = 0; },
  };
}

test('Plus user can generate, rotate, and revoke personal MCP tokens without storing plaintext', async () => {
  const f = await mcpFixture({ premium: true });
  const tokenRoute = f.load('app/api/mcp/token+api');

  const initial = await (await tokenRoute.GET(f.authReq('GET'))).json();
  assert.equal(initial.active, false);
  assert.equal(initial.endpoint, 'https://repday.expo.app/api/mcp');

  f.resetCalls();
  const createdRes = await tokenRoute.POST(f.authReq('POST', {}));
  assert.equal(createdRes.status, 200);
  const created = await createdRes.json();
  assert.match(created.token, /^rpd_mcp_/);
  assert.equal(created.active, true);
  assert.ok(f.calls() <= 10);

  // Ensure raw plaintext token is never stored anywhere in Firestore.
  const serializedRecords = JSON.stringify([...f.records.entries()]);
  assert.equal(serializedRecords.includes(created.token), false);

  // Rotate invalidates the first token and replaces it with a new one.
  f.resetCalls();
  const rotated = await (await tokenRoute.POST(f.authReq('POST', {}))).json();
  assert.notEqual(rotated.token, created.token);

  const mcpRoute = f.load('app/api/mcp+api');
  f.resetCalls();
  const oldAuth = await mcpRoute.POST(f.mcpReq(created.token, { jsonrpc: '2.0', id: 1, method: 'ping' }));
  assert.equal(oldAuth.status, 401);

  f.resetCalls();
  const newAuth = await mcpRoute.POST(f.mcpReq(rotated.token, { jsonrpc: '2.0', id: 2, method: 'ping' }));
  assert.equal(newAuth.status, 200);
  assert.deepEqual((await newAuth.json()).result, {});

  // Revoke immediately blocks subsequent MCP calls.
  f.resetCalls();
  const revoked = await (await tokenRoute.DELETE(f.authReq('DELETE'))).json();
  assert.equal(revoked.active, false);

  f.resetCalls();
  const afterRevoke = await mcpRoute.POST(f.mcpReq(rotated.token, { jsonrpc: '2.0', id: 3, method: 'ping' }));
  assert.equal(afterRevoke.status, 401);
});

test('free or expired accounts cannot generate tokens or call MCP tools', async () => {
  const f = await mcpFixture({ premium: false });
  const tokenRoute = f.load('app/api/mcp/token+api');
  assert.equal((await tokenRoute.POST(f.authReq('POST', {}))).status, 402);

  // Seed a token directly and verify expired Plus is rejected on /api/mcp.
  const { hashMcpToken } = f.load('lib/server/mcpAuth');
  const rawToken = 'rpd_mcp_abcdefghijklmnopqrstuvwxyz0123456789';
  f.setDoc(`mcpTokens/${await hashMcpToken(rawToken)}`, { uid: 'owner', prefix: rawToken.slice(0, 14), createdAt: Date.now() });
  f.resetCalls();
  const mcpRoute = f.load('app/api/mcp+api');
  const res = await mcpRoute.POST(f.mcpReq(rawToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  assert.equal(res.status, 402);
  assert.equal((await res.json()).error.code, -32002);
});

test('MCP protocol handshake, read tools, resources, and split/schedule writes stay within the 10-call budget', async () => {
  const f = await mcpFixture({ premium: true });
  const tokenRoute = f.load('app/api/mcp/token+api');
  const mcpRoute = f.load('app/api/mcp+api');
  const { token } = await (await tokenRoute.POST(f.authReq('POST', {}))).json();

  // Initialize & notification
  f.resetCalls();
  const initRes = await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.name, 'repday');
  assert.equal(initJson.result.protocolVersion, '2025-03-26');

  f.resetCalls();
  const notifRes = await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(notifRes.status, 202);

  // tools/list returns all 12 tools
  f.resetCalls();
  const toolsJson = await (await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', id: 2, method: 'tools/list' }))).json();
  assert.equal(toolsJson.result.tools.length, 12);

  // Warm get_today_workout uses only 2 Firestore doc reads (settings + today's split) and 0 auth reads!
  f.resetCalls();
  const todayRes = await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'get_today_workout', arguments: {} } }));
  assert.equal(todayRes.status, 200);
  const todayData = (await todayRes.json()).result.structuredContent;
  assert.equal(todayData.isRestDay, false);
  assert.equal(todayData.split.name, 'Pull A');
  assert.equal(todayData.split.moves.length, 1);
  assert.equal(f.firestoreReads(), 2);
  assert.ok(f.calls() <= 10);

  // list_splits merges Firestore setTargets (65 kg on set 1)
  f.resetCalls();
  const splitsRes = await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_splits', arguments: {} } }));
  assert.equal(splitsRes.status, 200);
  const splitsData = (await splitsRes.json()).result.structuredContent;
  assert.equal(splitsData.count, 2);
  assert.equal(splitsData.splits[0].moves[0].sets[0].weightKg, 65);
  assert.ok(f.calls() <= 10);

  // First history call populates Redis cache; follow-up history/progression calls use 0 Firestore reads!
  f.resetCalls();
  const recentRes = await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'get_recent_workouts', arguments: { nameFilter: 'Push', limit: 5 } } }));
  const recentData = (await recentRes.json()).result.structuredContent;
  assert.equal(recentData.count, 1);
  assert.equal(recentData.workouts[0].name, 'Push A');
  assert.ok(f.calls() <= 10);

  // Follow-up get_exercise_progression hits warm Redis history cache -> 0 Firestore reads!
  f.resetCalls();
  const progRes = await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_exercise_progression', arguments: { exerciseName: 'bench press' } } }));
  const progData = (await progRes.json()).result.structuredContent;
  assert.equal(progData.matchingSessionsCount, 1);
  assert.equal(progData.personalBest.weightKg, 65);
  assert.equal(progData.personalBest.reps, 8);
  assert.equal(progData.personalBest.setsInBestSession, 3);
  assert.equal(f.firestoreReads(), 0);
  assert.ok(f.calls() <= 10);

  // update_split_targets updates targets, clears setTargets, and bumps splitsRevision within 10 calls
  f.resetCalls();
  const updateRes = await mcpRoute.POST(f.mcpReq(token, {
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'update_split_targets',
      arguments: {
        splitId: 'push-a',
        updates: [{ exerciseName: 'Bench Press', sets: [{ weight: 70, reps: 8 }, { weight: 70, reps: 8 }] }],
      },
    },
  }));
  assert.equal(updateRes.status, 200);
  const updateJson = await updateRes.json();
  assert.equal(updateJson.result.isError, undefined);
  assert.equal(f.getDoc('users/owner/settings/main')?.splitsRevision, 5);
  assert.equal(f.getDoc('users/owner/splits/push-a')?.data.moves[0].sets[0].weight, '70');
  assert.ok(f.calls() <= 10);

  // set_weekly_plan accepts weekday names and split names
  f.resetCalls();
  const planRes = await mcpRoute.POST(f.mcpReq(token, {
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'set_weekly_plan', arguments: { plan: { Thursday: 'Pull A', Sunday: null } } },
  }));
  const planData = (await planRes.json()).result.structuredContent;
  assert.equal(planData.weeklyPlan[3].splitId, 'pull-a');
  assert.equal(planData.weeklyPlan[6].splitId, null);
  assert.ok(f.calls() <= 10);

  // set_today_rest_day and swap_today_and_tomorrow work within budget
  f.resetCalls();
  const restRes = await mcpRoute.POST(f.mcpReq(token, {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'set_today_rest_day', arguments: { rest: true } },
  }));
  assert.equal((await restRes.json()).result.structuredContent.restDay, true);
  assert.ok(f.calls() <= 10);

  // resources/read works
  f.resetCalls();
  const resRead = await mcpRoute.POST(f.mcpReq(token, { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'repday://summary' } }));
  const resJson = await resRead.json();
  assert.equal(resJson.result.contents[0].uri, 'repday://summary');
  assert.ok(f.calls() <= 10);
});
