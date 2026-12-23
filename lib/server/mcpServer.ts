import { z } from 'zod';
import type { Move, Session, WorkoutRecord, WorkoutSettings } from '../../backend/contracts';
import { splitSessions, type SplitDocument } from '../../backend/firebase/splitCache';
import { EXERCISES, type Exercise } from '../../data/exercises';
import { computePersonalBests } from '../personalBests';
import {
  effectiveSessionIdForDayKey,
  isRestDay,
  restDayKey,
  shiftDayKey,
  swapAdjacentScheduleOverrides,
  type RestDays,
  type ScheduleOverrides,
} from '../restDays';
import { commitWrites, documentWrite, listDocuments, queryDocuments, readDocument, ServerError } from './firebaseAdmin';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = { name: 'repday', version: '1.0.0' };
const WEEK_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;
const KG_TO_LB = 2.2046226218;
const HISTORY_CACHE_SECONDS = 120;
const HISTORY_CACHE_LIMIT = 30;

type HistoryCachePayload = {
  timeZone: string;
  weightUnit: 'kg' | 'lb';
  records: WorkoutRecord[];
};

const historyCacheKey = (uid: string) => `repday:mcp:history:v1:${uid}`;

async function readHistoryCache(uid: string): Promise<HistoryCachePayload | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['GET', historyCacheKey(uid)]),
      signal: AbortSignal.timeout(2000),
    });
    const payload = await response.json() as { result?: string | null; error?: string };
    if (!response.ok || payload.error || typeof payload.result !== 'string') return null;
    const parsed = JSON.parse(payload.result) as HistoryCachePayload;
    if (!Array.isArray(parsed?.records)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeHistoryCache(uid: string, value: HistoryCachePayload): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['SET', historyCacheKey(uid), JSON.stringify(value), 'EX', HISTORY_CACHE_SECONDS]),
      signal: AbortSignal.timeout(2000),
    });
  } catch { /* Firestore remains authoritative if cache write fails. */ }
}

async function loadCachedHistory(uid: string, warmAuth: boolean): Promise<HistoryCachePayload> {
  if (warmAuth) {
    const hit = await readHistoryCache(uid);
    if (hit) return hit;
  }
  const [settings, records] = await Promise.all([loadSettings(uid), loadHistory(uid, HISTORY_CACHE_LIMIT)]);
  const payload: HistoryCachePayload = {
    timeZone: settings.timeZone || 'Asia/Kolkata',
    weightUnit: settings.weightUnit === 'lb' ? 'lb' : 'kg',
    records,
  };
  await writeHistoryCache(uid, payload);
  return payload;
}

export type JsonRpcRequest = {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcResponse = {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

const normalizeName = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function matchCatalogExercise(name: string): Exercise | undefined {
  const target = normalizeName(name);
  if (!target) return undefined;
  const exact = EXERCISES.find(item => normalizeName(item.name) === target);
  if (exact) return exact;
  return EXERCISES.find(item => {
    const candidate = normalizeName(item.name);
    return candidate.includes(target) || target.includes(candidate);
  });
}

function formatDateInZone(timestamp: number, timeZone: string) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }).format(timestamp);
  } catch {
    return new Date(timestamp).toISOString();
  }
}

function round(value: number, decimals = 1) {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function displayWeightNumber(kg: number, unit: 'kg' | 'lb') {
  return round(unit === 'lb' ? kg * KG_TO_LB : kg, 2);
}

function toStringWeight(value: number | string): string {
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || num < 0) throw new ServerError(400, `Invalid weight value: ${value}`);
  return String(Number(num.toFixed(3)));
}

function toStringReps(value: number | string): string {
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(num) || num < 0) throw new ServerError(400, `Invalid reps value: ${value}`);
  return String(Number(num.toFixed(2)));
}

async function loadSettings(uid: string): Promise<WorkoutSettings> {
  return (await readDocument(`users/${uid}/settings/main`)) ?? {};
}

async function loadSplitDocs(uid: string): Promise<SplitDocument[]> {
  const rows = await listDocuments(`users/${uid}`, 'splits');
  return rows.map(row => row.data as SplitDocument).sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

async function loadHistory(uid: string, limit: number): Promise<WorkoutRecord[]> {
  const rows = await queryDocuments(`users/${uid}`, 'history', {
    orderByField: 'startedAt',
    direction: 'DESCENDING',
    limit,
  });
  return rows
    .map(row => row.data?.data as WorkoutRecord | undefined)
    .filter((record): record is WorkoutRecord => Boolean(record && typeof record.startedAt === 'number' && record.session));
}

function normalizeWeeklyPlan(raw: unknown): Record<number, string | null> {
  if (!raw || typeof raw !== 'object') return {};
  const plan: Record<number, string | null> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const idx = Number(key);
    if (Number.isInteger(idx) && idx >= 0 && idx <= 6) {
      plan[idx] = typeof value === 'string' && value ? value : null;
    }
  }
  return plan;
}

function buildWeeklyScheduleSummary(plan: Record<number, string | null>, splitsById: Map<string, Session>) {
  return WEEK_DAYS.map((day, index) => {
    const splitId = Object.prototype.hasOwnProperty.call(plan, index) ? plan[index] : undefined;
    return {
      dayIndex: index,
      day,
      splitId: splitId ?? null,
      splitName: splitId ? splitsById.get(splitId)?.name ?? 'Unknown split' : splitId === null ? 'Rest day' : 'Unassigned',
    };
  });
}

async function getTrainingSummary(uid: string) {
  const [settings, splitDocs] = await Promise.all([loadSettings(uid), loadSplitDocs(uid)]);
  const splits = splitSessions(splitDocs) as Session[];
  const splitsById = new Map(splits.map(split => [split.id, split]));
  const timeZone = settings.timeZone || 'Asia/Kolkata';
  const unit = settings.weightUnit === 'lb' ? 'lb' : 'kg';
  const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
  const restDays = (settings.restDays ?? {}) as RestDays;
  const scheduleOverrides = (settings.scheduleOverrides ?? {}) as ScheduleOverrides;
  const now = Date.now();
  const todayKey = restDayKey(now, timeZone);
  const tomorrowKey = shiftDayKey(todayKey, 1);
  const todayRest = isRestDay(now, timeZone, weeklyPlan, restDays, scheduleOverrides);
  const todayScheduledId = effectiveSessionIdForDayKey(todayKey, weeklyPlan, restDays, scheduleOverrides) ?? null;
  const tomorrowScheduledId = effectiveSessionIdForDayKey(tomorrowKey, weeklyPlan, restDays, scheduleOverrides) ?? null;
  const todaySession = todayRest ? null : (todayScheduledId ? splitsById.get(todayScheduledId) ?? null : splits[0] ?? null);

  return {
    timeZone,
    country: settings.country ?? 'India',
    localDate: todayKey,
    trainingGoal: settings.trainingGoal ?? 'strength',
    weightUnit: unit,
    defaultRestSeconds: settings.restPreferenceSeconds ?? 90,
    liveSyncEnabled: settings.liveSyncEnabled !== false,
    splitCount: splits.length,
    today: {
      date: todayKey,
      isRestDay: todayRest,
      splitId: todaySession?.id ?? null,
      splitName: todayRest ? 'Rest day' : todaySession?.name ?? null,
      exerciseCount: todaySession?.moves.length ?? 0,
    },
    tomorrow: {
      date: tomorrowKey,
      isRestDay: tomorrowScheduledId === null,
      splitId: tomorrowScheduledId,
      splitName: tomorrowScheduledId ? splitsById.get(tomorrowScheduledId)?.name ?? null : 'Rest day',
    },
    weeklyPlan: buildWeeklyScheduleSummary(weeklyPlan, splitsById),
    aggregates: {
      note: 'All weight values in Repday storage are in kilograms; display equivalents use the account weightUnit.',
      allTime: {
        weightKg: Math.round(settings.allTimeWeight ?? 0),
        weightDisplay: displayWeightNumber(settings.allTimeWeight ?? 0, unit),
        unit,
        workouts: settings.allTimeWorkouts ?? 0,
        sets: settings.allTimeSets ?? 0,
      },
      currentWeek: {
        weekKey: settings.currentWeekKey ?? null,
        weightKg: Math.round(settings.currentWeekWeight ?? 0),
        weightDisplay: displayWeightNumber(settings.currentWeekWeight ?? 0, unit),
        unit,
        workouts: settings.currentWeekWorkouts ?? 0,
        sets: settings.currentWeekSets ?? 0,
      },
      currentMonth: {
        monthKey: settings.currentMonthKey ?? null,
        weightKg: Math.round(settings.currentMonthWeight ?? 0),
        weightDisplay: displayWeightNumber(settings.currentMonthWeight ?? 0, unit),
        unit,
        workouts: settings.currentMonthWorkouts ?? 0,
        sets: settings.currentMonthSets ?? 0,
      },
    },
  };
}

async function listSplitsTool(uid: string) {
  const [settings, splitDocs] = await Promise.all([loadSettings(uid), loadSplitDocs(uid)]);
  const splits = splitSessions(splitDocs) as Session[];
  const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
  const unit = settings.weightUnit === 'lb' ? 'lb' : 'kg';

  return {
    weightUnit: unit,
    count: splits.length,
    splits: splits.map(split => {
      const scheduledDays = WEEK_DAYS.filter((_, idx) => weeklyPlan[idx] === split.id);
      return {
        id: split.id,
        name: split.name,
        description: split.description ?? '',
        scheduledDays,
        exerciseCount: split.moves.length,
        totalSets: split.moves.reduce((sum, move) => sum + move.sets.length, 0),
        moves: split.moves.map(move => ({
          key: move.key,
          name: move.name,
          target: move.target ?? null,
          equipment: move.equipment ?? null,
          restSeconds: Number(move.restSeconds ?? settings.restPreferenceSeconds ?? 90),
          sets: move.sets.map((set, index) => ({
            setNumber: index + 1,
            weightKg: Number(set.weight) || 0,
            weightDisplay: displayWeightNumber(Number(set.weight) || 0, unit),
            reps: Number(set.reps) || 0,
          })),
        })),
      };
    }),
  };
}

async function getTodayWorkoutTool(uid: string) {
  const settings = await loadSettings(uid);
  const timeZone = settings.timeZone || 'Asia/Kolkata';
  const unit = settings.weightUnit === 'lb' ? 'lb' : 'kg';
  const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
  const restDays = (settings.restDays ?? {}) as RestDays;
  const scheduleOverrides = (settings.scheduleOverrides ?? {}) as ScheduleOverrides;
  const now = Date.now();
  const todayKey = restDayKey(now, timeZone);
  const todayRest = isRestDay(now, timeZone, weeklyPlan, restDays, scheduleOverrides);
  if (todayRest) {
    return { date: todayKey, timeZone, weightUnit: unit, isRestDay: true, split: null };
  }

  const focusDraft = settings.focusDraft;
  const formatSplit = (split: Session, isTodayOnlyDraft = false) => ({
    id: split.id,
    name: split.name,
    description: split.description ?? '',
    isTodayOnlyDraft,
    exerciseCount: split.moves.length,
    totalSets: split.moves.reduce((sum, move) => sum + move.sets.length, 0),
    moves: split.moves.map(move => ({
      key: move.key,
      name: move.name,
      target: move.target ?? null,
      equipment: move.equipment ?? null,
      restSeconds: Number(move.restSeconds ?? settings.restPreferenceSeconds ?? 90),
      sets: move.sets.map((set, index) => ({
        setNumber: index + 1,
        weightKg: Number(set.weight) || 0,
        weightDisplay: displayWeightNumber(Number(set.weight) || 0, unit),
        reps: Number(set.reps) || 0,
      })),
    })),
  });

  if (focusDraft?.session && focusDraft.day === new Date(now).toDateString()) {
    return { date: todayKey, timeZone, weightUnit: unit, isRestDay: false, split: formatSplit(focusDraft.session, true) };
  }

  const todayScheduledId = effectiveSessionIdForDayKey(todayKey, weeklyPlan, restDays, scheduleOverrides) ?? settings.selectedSessionId ?? null;
  if (!todayScheduledId) {
    return { date: todayKey, timeZone, weightUnit: unit, isRestDay: false, split: null, note: 'No split is assigned for today.' };
  }

  const rawSplit = (await readDocument(`users/${uid}/splits/${encodeURIComponent(todayScheduledId)}`)) as SplitDocument | null;
  if (!rawSplit?.data) {
    return { date: todayKey, timeZone, weightUnit: unit, isRestDay: false, split: null, note: `Scheduled split (${todayScheduledId}) was not found.` };
  }

  const merged = (splitSessions([rawSplit]) as Session[])[0];
  return { date: todayKey, timeZone, weightUnit: unit, isRestDay: false, split: formatSplit(merged, false) };
}

const recentWorkoutsInput = z.object({
  limit: z.number().int().min(1).max(30).optional(),
  nameFilter: z.string().min(1).max(120).optional(),
});

async function getRecentWorkoutsTool(uid: string, rawArgs: unknown, warmAuth: boolean) {
  const { limit = 7, nameFilter } = recentWorkoutsInput.parse(rawArgs ?? {});
  const { timeZone, weightUnit: unit, records: allRecords } = await loadCachedHistory(uid, warmAuth);
  const filterNorm = nameFilter?.trim().toLowerCase();
  const filtered = filterNorm
    ? allRecords.filter(record => record.name.toLowerCase().includes(filterNorm))
    : allRecords;
  const records = filtered.slice(0, limit);

  return {
    weightUnit: unit,
    timeZone,
    workoutsScanned: allRecords.length,
    count: records.length,
    workouts: records.map(record => ({
      id: record.id,
      name: record.name,
      startedAt: new Date(record.startedAt).toISOString(),
      localDate: formatDateInZone(record.startedAt, timeZone),
      durationMinutes: round(record.duration / 60, 1),
      volumeKg: Math.round(record.volume),
      volumeDisplay: displayWeightNumber(record.volume, unit),
      completedSets: record.sets,
      exercisesPerformed: record.exercises,
      moves: record.session.moves.map(move => ({
        name: move.name,
        sets: move.sets.map((set, idx) => ({
          setNumber: idx + 1,
          weightKg: Number(set.weight) || 0,
          reps: Number(set.reps) || 0,
          done: Boolean(set.done),
        })),
      })),
    })),
  };
}

const progressionInput = z.object({
  exerciseName: z.string().min(1).max(150),
  limit: z.number().int().min(1).max(30).optional(),
});

async function getExerciseProgressionTool(uid: string, rawArgs: unknown, warmAuth: boolean) {
  const { exerciseName, limit = 20 } = progressionInput.parse(rawArgs ?? {});
  const { timeZone, weightUnit: unit, records: cachedRecords } = await loadCachedHistory(uid, warmAuth);
  const records = cachedRecords.slice(0, limit);
  const queryNorm = normalizeName(exerciseName);

  const sessions: Array<{
    workoutId: string;
    workoutName: string;
    date: string;
    startedAt: string;
    matchedExercise: string;
    topWeightKg: number;
    topWeightReps: number;
    completedSets: number;
    sessionVolumeKg: number;
    estimated1RmKg: number;
    sets: Array<{ weightKg: number; reps: number }>;
  }> = [];

  for (const record of [...records].reverse()) {
    const matchedMoves = record.session.moves.filter(move => {
      const moveNorm = normalizeName(move.name);
      return moveNorm === queryNorm || moveNorm.includes(queryNorm) || queryNorm.includes(moveNorm);
    });
    if (!matchedMoves.length) continue;

    const doneSets = matchedMoves.flatMap(move =>
      move.sets
        .filter(set => set.done)
        .map(set => ({ weightKg: Number(set.weight) || 0, reps: Number(set.reps) || 0 })),
    );
    if (!doneSets.length) continue;

    let top = doneSets[0];
    let best1Rm = 0;
    let volume = 0;
    for (const set of doneSets) {
      if (set.weightKg > top.weightKg || (set.weightKg === top.weightKg && set.reps > top.reps)) {
        top = set;
      }
      const est = set.reps > 1 ? set.weightKg * (1 + set.reps / 30) : set.weightKg;
      if (est > best1Rm) best1Rm = est;
      volume += set.weightKg * set.reps;
    }

    sessions.push({
      workoutId: record.id,
      workoutName: record.name,
      date: restDayKey(record.startedAt, timeZone),
      startedAt: new Date(record.startedAt).toISOString(),
      matchedExercise: matchedMoves[0].name,
      topWeightKg: top.weightKg,
      topWeightReps: top.reps,
      completedSets: doneSets.length,
      sessionVolumeKg: Math.round(volume),
      estimated1RmKg: round(best1Rm, 1),
      sets: doneSets,
    });
  }

  const allBests = computePersonalBests(records);
  const matchingBestEntry = [...allBests.entries()].find(([key]) => {
    const norm = normalizeName(key);
    return norm === queryNorm || norm.includes(queryNorm) || queryNorm.includes(norm);
  });

  return {
    query: exerciseName,
    weightUnit: unit,
    workoutsScanned: records.length,
    matchingSessionsCount: sessions.length,
    personalBest: matchingBestEntry
      ? {
          exerciseName: matchingBestEntry[0],
          weightKg: matchingBestEntry[1].weight,
          weightDisplay: displayWeightNumber(matchingBestEntry[1].weight, unit),
          reps: matchingBestEntry[1].reps,
          setsInBestSession: matchingBestEntry[1].sets,
          date: restDayKey(matchingBestEntry[1].startedAt, timeZone),
        }
      : null,
    sessions,
  };
}

const personalBestsInput = z.object({
  splitId: z.string().min(1).max(200).optional(),
  todayOnly: z.boolean().optional(),
  historyLimit: z.number().int().min(1).max(30).optional(),
});

async function getPersonalBestsTool(uid: string, rawArgs: unknown, warmAuth: boolean) {
  const { splitId, todayOnly = false, historyLimit = 20 } = personalBestsInput.parse(rawArgs ?? {});
  const historyPayload = await loadCachedHistory(uid, warmAuth);
  const records = historyPayload.records.slice(0, historyLimit);
  const timeZone = historyPayload.timeZone;
  const unit = historyPayload.weightUnit;
  const bests = computePersonalBests(records);

  if (splitId || todayOnly) {
    let targetSplit: Session | undefined;
    if (todayOnly && !splitId) {
      const today = await getTodayWorkoutTool(uid);
      if (!today.split) return { splitName: null, note: 'Rest day or no split scheduled today.', personalBests: [] };
      return {
        splitId: today.split.id,
        splitName: today.split.name,
        weightUnit: unit,
        workoutsScanned: records.length,
        personalBests: today.split.moves.map(move => {
          const best = bests.get(move.name.trim().toLowerCase());
          return {
            exerciseName: move.name,
            best: best
              ? {
                  weightKg: best.weight,
                  weightDisplay: displayWeightNumber(best.weight, unit),
                  reps: best.reps,
                  sets: best.sets,
                  date: restDayKey(best.startedAt, timeZone),
                }
              : null,
          };
        }),
      };
    }

    const splitDocs = await loadSplitDocs(uid);
    const splits = splitSessions(splitDocs) as Session[];
    targetSplit = splits.find(item => item.id === splitId || item.name.toLowerCase() === splitId!.toLowerCase());
    if (!targetSplit) throw new ServerError(404, `Split not found: ${splitId}`);

    return {
      splitId: targetSplit.id,
      splitName: targetSplit.name,
      weightUnit: unit,
      workoutsScanned: records.length,
      personalBests: targetSplit.moves.map(move => {
        const best = bests.get(move.name.trim().toLowerCase());
        return {
          exerciseName: move.name,
          best: best
            ? {
                weightKg: best.weight,
                weightDisplay: displayWeightNumber(best.weight, unit),
                reps: best.reps,
                sets: best.sets,
                date: restDayKey(best.startedAt, timeZone),
              }
            : null,
        };
      }),
    };
  }

  return {
    weightUnit: unit,
    workoutsScanned: records.length,
    count: bests.size,
    personalBests: [...bests.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, best]) => ({
        exerciseName: name,
        weightKg: best.weight,
        weightDisplay: displayWeightNumber(best.weight, unit),
        reps: best.reps,
        sets: best.sets,
        date: restDayKey(best.startedAt, timeZone),
      })),
  };
}

const searchExercisesInput = z.object({
  query: z.string().max(120).optional(),
  category: z.string().max(80).optional(),
  target: z.string().max(80).optional(),
  equipment: z.string().max(80).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

function searchExercisesTool(rawArgs: unknown) {
  const { query = '', category = '', target = '', equipment = '', limit = 20 } = searchExercisesInput.parse(rawArgs ?? {});
  const q = query.trim().toLowerCase();
  const cat = category.trim().toLowerCase();
  const tgt = target.trim().toLowerCase();
  const eq = equipment.trim().toLowerCase();

  const matches = EXERCISES.filter(exercise => {
    const haystack = `${exercise.name} ${exercise.category} ${exercise.target} ${exercise.equipment}`.toLowerCase();
    if (q && !haystack.includes(q)) return false;
    if (cat && !exercise.category.toLowerCase().includes(cat)) return false;
    if (tgt && !exercise.target.toLowerCase().includes(tgt)) return false;
    if (eq && !exercise.equipment.toLowerCase().includes(eq)) return false;
    return true;
  });

  return {
    totalCatalogMatches: matches.length,
    returned: Math.min(matches.length, limit),
    exercises: matches.slice(0, limit).map(exercise => ({
      id: exercise.id,
      name: exercise.name,
      category: exercise.category,
      target: exercise.target,
      equipment: exercise.equipment,
    })),
  };
}

const setInputSchema = z.object({
  weight: z.union([z.number(), z.string()]),
  reps: z.union([z.number(), z.string()]),
});

const upsertSplitInput = z.object({
  id: z.string().min(1).max(160).optional(),
  name: z.string().min(1).max(120),
  description: z.string().max(300).optional(),
  moves: z.array(z.object({
    key: z.string().min(1).max(160).optional(),
    name: z.string().min(1).max(160),
    restSeconds: z.number().int().min(0).max(600).optional(),
    target: z.string().max(100).optional(),
    equipment: z.string().max(100).optional(),
    sets: z.array(setInputSchema).min(1).max(30),
  })).min(1).max(40),
});

async function commitSplitWithRevision(uid: string, item: Session, position: number) {
  const now = Date.now();
  const splitWrite = documentWrite(
    `users/${uid}/splits/${encodeURIComponent(item.id)}`,
    { clientId: item.id, data: item, position, setTargets: {}, updatedAt: now },
    true,
  );
  const settingsWrite: Record<string, unknown> = documentWrite(
    `users/${uid}/settings/main`,
    { splitsMutationId: crypto.randomUUID(), updatedAt: now },
    true,
  );
  settingsWrite.updateTransforms = [{ fieldPath: 'splitsRevision', increment: { integerValue: '1' } }];
  await commitWrites([splitWrite, settingsWrite]);
}

async function upsertSplitTool(uid: string, rawArgs: unknown) {
  const input = upsertSplitInput.parse(rawArgs ?? {});
  const splitDocs = await loadSplitDocs(uid);
  const existing = input.id ? splitDocs.find(doc => doc.clientId === input.id) : undefined;
  const splitId = existing?.clientId ?? input.id ?? `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const position = existing ? existing.position : splitDocs.length;

  const moves: Move[] = input.moves.map((move, index) => {
    const known = matchCatalogExercise(move.name);
    const existingMove = existing?.data?.moves?.find((item: Move) => (move.key && item.key === move.key) || normalizeName(item.name) === normalizeName(move.name));
    return {
      key: move.key ?? existingMove?.key ?? `${known?.id ?? 'move'}-${Date.now().toString(36)}-${index}`,
      name: move.name.trim(),
      restSeconds: String(move.restSeconds ?? existingMove?.restSeconds ?? 90),
      image: existingMove?.image ?? known?.image,
      gif_url: existingMove?.gif_url ?? known?.gif_url,
      target: move.target ?? existingMove?.target ?? known?.target,
      equipment: move.equipment ?? existingMove?.equipment ?? known?.equipment,
      instructions: existingMove?.instructions ?? known?.instructions,
      instruction_steps: existingMove?.instruction_steps ?? known?.instruction_steps,
      sets: move.sets.map(set => ({
        weight: toStringWeight(set.weight),
        reps: toStringReps(set.reps),
        done: false,
      })),
    };
  });

  const item: Session = {
    id: splitId,
    name: input.name.trim(),
    description: input.description?.trim() ?? existing?.data?.description ?? 'Created via Repday MCP',
    accent: existing?.data?.accent ?? '#e6edff',
    moves,
  };

  await commitSplitWithRevision(uid, item, position);

  return {
    action: existing ? 'updated' : 'created',
    splitId,
    name: item.name,
    exerciseCount: moves.length,
    totalSets: moves.reduce((sum, move) => sum + move.sets.length, 0),
  };
}

const updateTargetsInput = z.object({
  splitId: z.string().min(1).max(200),
  updates: z.array(z.object({
    moveKey: z.string().min(1).max(160).optional(),
    exerciseName: z.string().min(1).max(160).optional(),
    restSeconds: z.number().int().min(0).max(600).optional(),
    sets: z.array(setInputSchema).min(1).max(30),
  })).min(1).max(40),
});

async function updateSplitTargetsTool(uid: string, rawArgs: unknown) {
  const input = updateTargetsInput.parse(rawArgs ?? {});
  const rawDoc = (await readDocument(`users/${uid}/splits/${encodeURIComponent(input.splitId)}`)) as SplitDocument | null;
  if (!rawDoc?.data) throw new ServerError(404, `Split not found: ${input.splitId}`);
  const merged = (splitSessions([rawDoc]) as Session[])[0];
  const updatedMoves: string[] = [];

  const nextMoves = merged.moves.map(move => {
    const patch = input.updates.find(
      item =>
        (item.moveKey && item.moveKey === move.key) ||
        (item.exerciseName && normalizeName(item.exerciseName) === normalizeName(move.name)),
    );
    if (!patch) return move;
    updatedMoves.push(move.name);
    return {
      ...move,
      ...(patch.restSeconds !== undefined ? { restSeconds: String(patch.restSeconds) } : {}),
      sets: patch.sets.map(set => ({
        weight: toStringWeight(set.weight),
        reps: toStringReps(set.reps),
        done: false,
      })),
    };
  });

  if (!updatedMoves.length) {
    throw new ServerError(400, 'None of the requested exercises matched moves in this split.');
  }

  await commitSplitWithRevision(uid, { ...merged, moves: nextMoves }, rawDoc.position ?? 0);

  return {
    splitId: merged.id,
    splitName: merged.name,
    updatedExercises: updatedMoves,
  };
}

const setWeeklyPlanInput = z.object({
  plan: z.record(z.string(), z.string().nullable()),
});

const DAY_ALIASES: Record<string, number> = {
  '0': 0, mon: 0, monday: 0,
  '1': 1, tue: 1, tuesday: 1,
  '2': 2, wed: 2, wednesday: 2,
  '3': 3, thu: 3, thursday: 3,
  '4': 4, fri: 4, friday: 4,
  '5': 5, sat: 5, saturday: 5,
  '6': 6, sun: 6, sunday: 6,
};

async function setWeeklyPlanTool(uid: string, rawArgs: unknown) {
  const { plan } = setWeeklyPlanInput.parse(rawArgs ?? {});
  const [settings, splitDocs] = await Promise.all([loadSettings(uid), loadSplitDocs(uid)]);
  const splits = splitSessions(splitDocs) as Session[];
  const splitsById = new Map(splits.map(split => [split.id, split]));
  const nextWeeklyPlan: Record<number, string | null> = { ...normalizeWeeklyPlan(settings.weeklyPlan) };

  let touched = 0;
  for (const [dayKey, value] of Object.entries(plan)) {
    const dayIndex = DAY_ALIASES[dayKey.trim().toLowerCase()];
    if (dayIndex === undefined) {
      throw new ServerError(400, `Invalid weekday key: ${dayKey}. Use Monday–Sunday or 0–6.`);
    }
    if (value === null || value.trim().toLowerCase() === 'rest') {
      nextWeeklyPlan[dayIndex] = null;
    } else {
      const found = splitsById.get(value) ?? splits.find(item => item.name.toLowerCase() === value.trim().toLowerCase());
      if (!found) throw new ServerError(404, `Split not found for ${WEEK_DAYS[dayIndex]}: ${value}`);
      nextWeeklyPlan[dayIndex] = found.id;
    }
    touched += 1;
  }

  if (touched === 0) throw new ServerError(400, 'Provide at least one weekday assignment.');

  await commitWrites([
    documentWrite(`users/${uid}/settings/main`, { weeklyPlan: nextWeeklyPlan, updatedAt: Date.now() }, true),
  ]);

  return {
    updatedDays: touched,
    weeklyPlan: buildWeeklyScheduleSummary(nextWeeklyPlan, splitsById),
  };
}

async function swapTodayAndTomorrowTool(uid: string) {
  const [settings, splitDocs] = await Promise.all([loadSettings(uid), loadSplitDocs(uid)]);
  const splits = splitSessions(splitDocs) as Session[];
  const splitsById = new Map(splits.map(split => [split.id, split]));
  const timeZone = settings.timeZone || 'Asia/Kolkata';
  const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
  const restDays = (settings.restDays ?? {}) as RestDays;
  const overrides = (settings.scheduleOverrides ?? {}) as ScheduleOverrides;
  const todayKey = restDayKey(Date.now(), timeZone);
  const tomorrowKey = shiftDayKey(todayKey, 1);

  const beforeToday = effectiveSessionIdForDayKey(todayKey, weeklyPlan, restDays, overrides) ?? null;
  const beforeTomorrow = effectiveSessionIdForDayKey(tomorrowKey, weeklyPlan, restDays, overrides) ?? null;
  if (beforeToday === beforeTomorrow) {
    return {
      swapped: false,
      note: 'Today and tomorrow already have the same scheduled assignment.',
      today: { date: todayKey, splitId: beforeToday, splitName: beforeToday ? splitsById.get(beforeToday)?.name ?? null : 'Rest day' },
      tomorrow: { date: tomorrowKey, splitId: beforeTomorrow, splitName: beforeTomorrow ? splitsById.get(beforeTomorrow)?.name ?? null : 'Rest day' },
    };
  }

  const nextOverrides = swapAdjacentScheduleOverrides(todayKey, weeklyPlan, restDays, overrides);
  await commitWrites([
    documentWrite(`users/${uid}/settings/main`, { scheduleOverrides: nextOverrides, updatedAt: Date.now() }, true),
  ]);

  const afterToday = effectiveSessionIdForDayKey(todayKey, weeklyPlan, restDays, nextOverrides) ?? null;
  const afterTomorrow = effectiveSessionIdForDayKey(tomorrowKey, weeklyPlan, restDays, nextOverrides) ?? null;

  return {
    swapped: true,
    today: { date: todayKey, splitId: afterToday, splitName: afterToday ? splitsById.get(afterToday)?.name ?? null : 'Rest day' },
    tomorrow: { date: tomorrowKey, splitId: afterTomorrow, splitName: afterTomorrow ? splitsById.get(afterTomorrow)?.name ?? null : 'Rest day' },
  };
}

const setTodayRestInput = z.object({
  rest: z.boolean(),
});

async function setTodayRestDayTool(uid: string, rawArgs: unknown) {
  const { rest } = setTodayRestInput.parse(rawArgs ?? {});
  const settings = await loadSettings(uid);
  const timeZone = settings.timeZone || 'Asia/Kolkata';
  const todayKey = restDayKey(Date.now(), timeZone);
  const nextRestDays: RestDays = { ...(settings.restDays ?? {}), [todayKey]: rest };
  const nextOverrides: ScheduleOverrides = { ...(settings.scheduleOverrides ?? {}) };
  delete nextOverrides[todayKey];

  await commitWrites([
    documentWrite(
      `users/${uid}/settings/main`,
      { restDays: nextRestDays, scheduleOverrides: nextOverrides, updatedAt: Date.now() },
      true,
    ),
  ]);

  return {
    date: todayKey,
    restDay: rest,
    message: rest ? 'Marked today as a rest day.' : 'Restored today’s recurring workout.',
  };
}

export const MCP_TOOLS = [
  {
    name: 'get_today_workout',
    description: 'Fastest way to check today’s scheduled workout (including rest days, swaps, or today-only edits) along with all of its exercises and target weights/reps.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_training_summary',
    description: 'Get the user’s Repday training overview: goal, weight unit, today’s and tomorrow’s scheduled workouts, weekly split schedule, and all-time/weekly/monthly lifting totals.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'list_splits',
    description: 'List all saved workout splits in Repday with their exercises, target weights (kg and display unit), reps, rest timers, and assigned weekdays.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_recent_workouts',
    description: 'Fetch recently completed workout sessions with dates, duration, volume, and per-set logs. Supports optional nameFilter (e.g. "Pull") to match specific splits.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Maximum number of matching recent workouts to return (default 7, max 30).' },
        nameFilter: { type: 'string', description: 'Optional case-insensitive substring to filter by workout name (e.g. "Pull", "Push A", "Legs").' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_exercise_progression',
    description: 'Analyze progression for a specific exercise across recent workouts, returning chronological top-set weights, reps, completed sets, volume, estimated 1RM, and personal best.',
    inputSchema: {
      type: 'object',
      required: ['exerciseName'],
      properties: {
        exerciseName: { type: 'string', description: 'Exercise name or partial match (e.g. "Bench Press", "Lat Pulldown").' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: 'Number of recent workouts to scan (default 20, max 30).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'get_personal_bests',
    description: 'Get personal best records (heaviest set weight, reps, total completed sets in that session, and date). Optionally scope to today’s split or a specific splitId.',
    inputSchema: {
      type: 'object',
      properties: {
        splitId: { type: 'string', description: 'Optional split ID or split name to filter personal bests to its exercises.' },
        todayOnly: { type: 'boolean', description: 'If true, return personal bests only for today’s scheduled split.' },
        historyLimit: { type: 'integer', minimum: 1, maximum: 30, description: 'Number of recent workouts to scan (default 20, max 30).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'search_exercises',
    description: 'Search Repday’s built-in exercise catalog by name, body part/category, target muscle, or equipment.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword (e.g. "row", "curl", "press").' },
        category: { type: 'string', description: 'Body part filter (e.g. "back", "chest", "upper legs").' },
        target: { type: 'string', description: 'Target muscle filter (e.g. "lats", "pectorals", "biceps").' },
        equipment: { type: 'string', description: 'Equipment filter (e.g. "dumbbell", "barbell", "cable").' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum matches to return (default 20).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'upsert_split',
    description: 'Create a new workout split or replace an existing split’s exercises and target sets. Weights must be provided in kilograms (kg). Automatically bumps Repday’s split revision so connected devices sync.',
    inputSchema: {
      type: 'object',
      required: ['name', 'moves'],
      properties: {
        id: { type: 'string', description: 'Existing split ID to update, or omit to create a new split.' },
        name: { type: 'string', description: 'Split title (e.g. "Push A (Chest Dominant)").' },
        description: { type: 'string', description: 'Optional short description of the split.' },
        moves: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['name', 'sets'],
            properties: {
              key: { type: 'string' },
              name: { type: 'string' },
              restSeconds: { type: 'integer', minimum: 0, maximum: 600 },
              target: { type: 'string' },
              equipment: { type: 'string' },
              sets: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  required: ['weight', 'reps'],
                  properties: {
                    weight: { type: ['number', 'string'], description: 'Target weight in kg.' },
                    reps: { type: ['number', 'string'], description: 'Target rep count.' },
                  },
                },
              },
            },
          },
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'update_split_targets',
    description: 'Update target weights (in kg), reps, or rest timers for specific exercises inside an existing split (e.g. applying progressive overload for next week).',
    inputSchema: {
      type: 'object',
      required: ['splitId', 'updates'],
      properties: {
        splitId: { type: 'string', description: 'ID of the split to update (from list_splits).' },
        updates: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['sets'],
            properties: {
              moveKey: { type: 'string', description: 'Exact move key from list_splits.' },
              exerciseName: { type: 'string', description: 'Exercise name if moveKey is omitted.' },
              restSeconds: { type: 'integer', minimum: 0, maximum: 600 },
              sets: {
                type: 'array',
                minItems: 1,
                items: {
                  type: 'object',
                  required: ['weight', 'reps'],
                  properties: {
                    weight: { type: ['number', 'string'], description: 'Target weight in kg.' },
                    reps: { type: ['number', 'string'], description: 'Target rep count.' },
                  },
                },
              },
            },
          },
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'set_weekly_plan',
    description: 'Assign workout splits or rest days (null) to weekdays (Monday–Sunday) in the recurring weekly schedule.',
    inputSchema: {
      type: 'object',
      required: ['plan'],
      properties: {
        plan: {
          type: 'object',
          description: 'Map of weekday names ("Monday".."Sunday" or "0".."6") to a splitId, split name, or null for a rest day.',
          additionalProperties: { type: ['string', 'null'] },
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'swap_today_and_tomorrow',
    description: 'Swap today’s and tomorrow’s scheduled workouts using date-specific overrides without altering the recurring weekly plan.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'set_today_rest_day',
    description: 'Mark today as a rest day (true) or restore today’s scheduled workout (false) without changing the recurring weekly plan.',
    inputSchema: {
      type: 'object',
      required: ['rest'],
      properties: { rest: { type: 'boolean', description: 'true to mark today as a rest day; false to restore today’s planned split.' } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
] as const;

export const MCP_RESOURCES = [
  {
    uri: 'repday://summary',
    name: 'Training Summary',
    description: 'Current Repday training overview, today’s schedule, weekly plan, and volume aggregates.',
    mimeType: 'application/json',
  },
  {
    uri: 'repday://splits',
    name: 'Workout Splits',
    description: 'All saved Repday workout splits and their target exercise prescriptions.',
    mimeType: 'application/json',
  },
] as const;

async function runTool(uid: string, name: string, args: unknown, warmAuth: boolean) {
  switch (name) {
    case 'get_today_workout': return getTodayWorkoutTool(uid);
    case 'get_training_summary': return getTrainingSummary(uid);
    case 'list_splits': return listSplitsTool(uid);
    case 'get_recent_workouts': return getRecentWorkoutsTool(uid, args, warmAuth);
    case 'get_exercise_progression': return getExerciseProgressionTool(uid, args, warmAuth);
    case 'get_personal_bests': return getPersonalBestsTool(uid, args, warmAuth);
    case 'search_exercises': return searchExercisesTool(args);
    case 'upsert_split': return upsertSplitTool(uid, args);
    case 'update_split_targets': return updateSplitTargetsTool(uid, args);
    case 'set_weekly_plan': return setWeeklyPlanTool(uid, args);
    case 'swap_today_and_tomorrow': return swapTodayAndTomorrowTool(uid);
    case 'set_today_rest_day': return setTodayRestDayTool(uid, args);
    default: throw new ServerError(404, `Unknown MCP tool: ${name}`);
  }
}

export async function handleMcpRpc(uid: string, rpc: JsonRpcRequest, options: { warmAuth?: boolean } = {}): Promise<JsonRpcResponse | null> {
  const id = rpc.id ?? null;
  const warmAuth = options.warmAuth ?? false;
  if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' } };
  }

  // Notifications have no id and expect no JSON-RPC response payload.
  if (rpc.method.startsWith('notifications/')) {
    return null;
  }

  try {
    switch (rpc.method) {
      case 'initialize': {
        const requested = typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : '';
        const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
          ? requested
          : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            serverInfo: SERVER_INFO,
            capabilities: {
              tools: { listChanged: false },
              resources: { listChanged: false },
            },
            instructions: 'Repday workout tracker MCP server. All stored weights are in kilograms (kg); check the user’s weightUnit when presenting values. Prefer get_today_workout for today’s split and exercises (only 2 reads) over list_splits, and use nameFilter on get_recent_workouts when filtering by split name.',
          },
        };
      }
      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      case 'tools/call': {
        const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
        if (!toolName) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name.' } };
        }
        try {
          const data = await runTool(uid, toolName, rpc.params?.arguments ?? {}, warmAuth);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
            },
          };
        } catch (error) {
          const message = error instanceof z.ZodError
            ? `Invalid arguments: ${error.issues.map(issue => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ')}`
            : error instanceof Error
              ? error.message
              : 'Tool execution failed.';
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: message }],
            },
          };
        }
      }
      case 'resources/list':
        return { jsonrpc: '2.0', id, result: { resources: MCP_RESOURCES } };
      case 'resources/read': {
        const uri = typeof rpc.params?.uri === 'string' ? rpc.params.uri : '';
        if (uri === 'repday://summary') {
          const data = await getTrainingSummary(uid);
          return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] } };
        }
        if (uri === 'repday://splits') {
          const data = await listSplitsTool(uid);
          return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] } };
        }
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
      }
      default:
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${rpc.method}` } };
    }
  } catch (error) {
    if (error instanceof ServerError) {
      return { jsonrpc: '2.0', id, error: { code: -32000, message: error.message } };
    }
    return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal server error.' } };
  }
}
