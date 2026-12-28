import { z } from 'zod';
import type { Move, Session, WorkoutRecord, WorkoutSettings } from '../../backend/contracts';
import { splitSessions, type SplitDocument } from '../../backend/firebase/splitCache';
import { EXERCISES, type Exercise } from '../../data/exercises';
import { activityWeek } from '../activityWeek';
import {
  BCA_DATE_PATTERN,
  bcaId,
  cleanOptionalMetrics,
  compareBcaMetrics,
  decodeBcaReport,
  encodeBcaReport,
  sortBcaReportsNewestFirst,
  summarizeWorkoutsInWindow,
  type BcaReport,
} from '../bca';
import { computePersonalBests } from '../personalBests';
import {
  effectiveSessionIdForDayKey,
  isRestDay,
  restDayKey,
  shiftDayKey,
  swapAdjacentScheduleOverrides,
  weekdayIndexForDayKey,
  type RestDays,
  type ScheduleOverrides,
} from '../restDays';
import {
  commitWrites,
  conditionalDocumentWrite,
  documentDelete,
  documentWrite,
  listDocuments,
  queryDocuments,
  readDocument,
  ServerError,
} from './firebaseAdmin';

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

async function invalidateHistoryCache(uid: string): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return;
  try {
    await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['DEL', historyCacheKey(uid)]),
      signal: AbortSignal.timeout(2000),
    });
  } catch { /* History cache also expires automatically in 2 minutes. */ }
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

const todayWorkoutInput = z.object({
  dayOffset: z.number().int().min(-7).max(7).optional(),
});

async function getTodayWorkoutTool(uid: string, rawArgs: unknown = {}) {
  const { dayOffset = 0 } = todayWorkoutInput.parse(rawArgs ?? {});
  const settings = await loadSettings(uid);
  const timeZone = settings.timeZone || 'Asia/Kolkata';
  const unit = settings.weightUnit === 'lb' ? 'lb' : 'kg';
  const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
  const restDays = (settings.restDays ?? {}) as RestDays;
  const scheduleOverrides = (settings.scheduleOverrides ?? {}) as ScheduleOverrides;
  const now = Date.now();
  const todayKey = restDayKey(now, timeZone);
  const targetKey = dayOffset === 0 ? todayKey : shiftDayKey(todayKey, dayOffset);
  const dayName = WEEK_DAYS[weekdayIndexForDayKey(targetKey)];
  const effectiveId = effectiveSessionIdForDayKey(targetKey, weeklyPlan, restDays, scheduleOverrides);
  if (effectiveId === null) {
    return { date: targetKey, day: dayName, dayOffset, timeZone, weightUnit: unit, isRestDay: true, split: null };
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

  if (dayOffset === 0 && focusDraft?.session && focusDraft.day === new Date(now).toDateString()) {
    return { date: targetKey, day: dayName, dayOffset, timeZone, weightUnit: unit, isRestDay: false, split: formatSplit(focusDraft.session, true) };
  }

  const scheduledId = effectiveId ?? (dayOffset === 0 ? settings.selectedSessionId ?? null : null);
  if (!scheduledId) {
    return { date: targetKey, day: dayName, dayOffset, timeZone, weightUnit: unit, isRestDay: false, split: null, note: `No split is assigned for ${dayOffset === 0 ? 'today' : dayName}.` };
  }

  const rawSplit = (await readDocument(`users/${uid}/splits/${encodeURIComponent(scheduledId)}`)) as SplitDocument | null;
  if (!rawSplit?.data) {
    return { date: targetKey, day: dayName, dayOffset, timeZone, weightUnit: unit, isRestDay: false, split: null, note: `Scheduled split (${scheduledId}) was not found.` };
  }

  const merged = (splitSessions([rawSplit]) as Session[])[0];
  return { date: targetKey, day: dayName, dayOffset, timeZone, weightUnit: unit, isRestDay: false, split: formatSplit(merged, false) };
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

type ActiveMcpWorkout = {
  userId: string;
  id: string;
  splitId: string | null;
  startedAt: number;
  updatedAt: number;
  weightUnit: 'kg' | 'lb';
  timeZone: string;
  session: Session;
  originalSets: Record<string, Array<{ weight: string; reps: string }>>;
};

const activeWorkoutPath = (uid: string) => `users/${uid}/activeWorkouts/current`;

const compactName = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '');
const singularize = (token: string) => (token.length > 3 && token.endsWith('s') ? token.slice(0, -1) : token);

function findActiveMoveIndex(moves: Move[], moveKey?: string, exerciseName?: string): number {
  if (moveKey) {
    const byKey = moves.findIndex(move => move.key === moveKey);
    if (byKey >= 0) return byKey;
  }
  if (!exerciseName) return -1;
  const norm = normalizeName(exerciseName);
  const compact = singularize(compactName(exerciseName));
  if (!norm) return -1;

  const exact = moves.findIndex(move => normalizeName(move.name) === norm);
  if (exact >= 0) return exact;

  const sub = moves.findIndex(move => {
    const candidate = normalizeName(move.name);
    return candidate.includes(norm) || norm.includes(candidate);
  });
  if (sub >= 0) return sub;

  if (compact.length >= 3) {
    const compactMatch = moves.findIndex(move => compactName(move.name).includes(compact));
    if (compactMatch >= 0) return compactMatch;
  }

  const tokens = norm.split(' ').map(singularize).filter(token => token.length >= 2);
  if (tokens.length > 0) {
    const tokenMatch = moves.findIndex(move => {
      const candNorm = normalizeName(move.name);
      const candCompact = compactName(move.name);
      return tokens.every(token => candNorm.includes(token) || candCompact.includes(token));
    });
    if (tokenMatch >= 0) return tokenMatch;
  }

  return -1;
}

function formatActiveWorkout(active: ActiveMcpWorkout, extra: Record<string, unknown> = {}) {
  const unit = active.weightUnit === 'lb' ? 'lb' : 'kg';
  let completedSets = 0;
  let totalSets = 0;
  let completedExercises = 0;
  let volumeKg = 0;

  const exercises = active.session.moves.map(move => {
    const doneCount = move.sets.filter(set => set.done).length;
    completedSets += doneCount;
    totalSets += move.sets.length;
    if (doneCount > 0) completedExercises += 1;
    for (const set of move.sets) {
      if (set.done) volumeKg += (Number(set.weight) || 0) * (Number(set.reps) || 0);
    }
    return {
      key: move.key,
      name: move.name,
      target: move.target ?? null,
      equipment: move.equipment ?? null,
      completedSets: doneCount,
      totalSets: move.sets.length,
      allDone: move.sets.length > 0 && doneCount === move.sets.length,
      sets: move.sets.map((set, idx) => ({
        setNumber: idx + 1,
        weightKg: Number(set.weight) || 0,
        weightDisplay: displayWeightNumber(Number(set.weight) || 0, unit),
        reps: Number(set.reps) || 0,
        done: Boolean(set.done),
      })),
    };
  });

  const formattedExerciseList = exercises.map((exercise, index) => {
    const status = exercise.allDone ? '[x]' : exercise.completedSets > 0 ? `[${exercise.completedSets}/${exercise.totalSets}]` : '[ ]';
    const first = exercise.sets[0];
    const uniform = first && exercise.sets.every(set => set.weightDisplay === first.weightDisplay && set.reps === first.reps);
    const prescription = !exercise.sets.length
      ? 'No sets'
      : uniform
        ? `${exercise.sets.length} ${exercise.sets.length === 1 ? 'set' : 'sets'} × ${first.reps} reps @ ${first.weightDisplay} ${unit}`
        : `${exercise.sets.length} sets: ${exercise.sets.map(set => `${set.weightDisplay} ${unit} × ${set.reps}`).join(', ')}`;
    return `${index + 1}. ${status} ${exercise.name} — ${prescription}`;
  }).join('\n');

  return {
    active: true,
    workoutId: active.id,
    splitId: active.splitId,
    name: active.session.name,
    description: active.session.description ?? '',
    startedAt: new Date(active.startedAt).toISOString(),
    elapsedMinutes: Math.max(0, Math.round((Date.now() - active.startedAt) / 60000)),
    weightUnit: unit,
    timeZone: active.timeZone,
    completedSets,
    totalSets,
    completedExercises,
    totalExercises: active.session.moves.length,
    volumeKg: Math.round(volumeKg),
    volumeDisplay: displayWeightNumber(volumeKg, unit),
    formattedExerciseList,
    exercises,
    ...extra,
  };
}

const startWorkoutInput = z.object({
  splitId: z.string().min(1).max(200).optional(),
  dayOffset: z.number().int().min(-7).max(7).optional(),
  replaceExisting: z.boolean().optional(),
});

async function startWorkoutTool(uid: string, rawArgs: unknown, warmAuth: boolean) {
  const { splitId: requestedSplit, dayOffset = 0, replaceExisting = false } = startWorkoutInput.parse(rawArgs ?? {});
  const settings = await loadSettings(uid);
  const timeZone = settings.timeZone || 'Asia/Kolkata';
  const weightUnit: 'kg' | 'lb' = settings.weightUnit === 'lb' ? 'lb' : 'kg';
  const now = Date.now();

  let session: Session | null = null;
  let resolvedSplitId: string | null = null;

  if (requestedSplit) {
    const direct = (await readDocument(`users/${uid}/splits/${encodeURIComponent(requestedSplit)}`)) as SplitDocument | null;
    if (direct?.data) {
      session = (splitSessions([direct]) as Session[])[0];
      resolvedSplitId = session.id;
    } else if (warmAuth) {
      const allSplits = splitSessions(await loadSplitDocs(uid)) as Session[];
      const targetNorm = normalizeName(requestedSplit);
      const found = allSplits.find(item => item.id === requestedSplit || normalizeName(item.name) === targetNorm || normalizeName(item.name).includes(targetNorm));
      if (found) {
        session = found;
        resolvedSplitId = found.id;
      }
    }
    if (!session) throw new ServerError(404, `Split not found: ${requestedSplit}`);
  } else {
    const weeklyPlan = normalizeWeeklyPlan(settings.weeklyPlan);
    const restDays = (settings.restDays ?? {}) as RestDays;
    const scheduleOverrides = (settings.scheduleOverrides ?? {}) as ScheduleOverrides;
    const todayKey = restDayKey(now, timeZone);
    const targetKey = dayOffset === 0 ? todayKey : shiftDayKey(todayKey, dayOffset);
    const effectiveId = effectiveSessionIdForDayKey(targetKey, weeklyPlan, restDays, scheduleOverrides);
    if (effectiveId === null) {
      throw new ServerError(400, `${dayOffset === 0 ? 'Today' : targetKey} is scheduled as a rest day. Pass a splitId or dayOffset to start a specific workout anyway.`);
    }
    if (dayOffset === 0 && settings.focusDraft?.session && settings.focusDraft.day === new Date(now).toDateString()) {
      session = settings.focusDraft.session;
      resolvedSplitId = session.id;
    } else {
      const scheduledId = effectiveId ?? (dayOffset === 0 ? settings.selectedSessionId ?? null : null);
      if (!scheduledId) {
        throw new ServerError(404, 'No split is assigned for that day. Pass splitId to choose a split.');
      }
      const rawSplit = (await readDocument(`users/${uid}/splits/${encodeURIComponent(scheduledId)}`)) as SplitDocument | null;
      if (!rawSplit?.data) throw new ServerError(404, `Scheduled split (${scheduledId}) was not found.`);
      session = (splitSessions([rawSplit]) as Session[])[0];
      resolvedSplitId = session.id;
    }
  }

  const freshSession: Session = {
    ...session,
    moves: session.moves.map(move => ({
      ...move,
      sets: move.sets.map(set => ({
        weight: String(set.weight ?? '0'),
        reps: String(set.reps ?? '10'),
        done: false,
        addedDuringWorkout: false,
      })),
    })),
  };

  const originalSets: Record<string, Array<{ weight: string; reps: string }>> = {};
  for (const move of freshSession.moves) {
    originalSets[move.key] = move.sets.map(set => ({ weight: set.weight, reps: set.reps }));
  }

  const activeDoc: ActiveMcpWorkout = {
    userId: uid,
    id: String(now),
    splitId: resolvedSplitId,
    startedAt: now,
    updatedAt: now,
    weightUnit,
    timeZone,
    session: freshSession,
    originalSets,
  };

  try {
    const write = replaceExisting
      ? documentWrite(activeWorkoutPath(uid), activeDoc)
      : conditionalDocumentWrite(activeWorkoutPath(uid), activeDoc, null);
    await commitWrites([write]);
  } catch (error) {
    if (!replaceExisting && error instanceof ServerError && error.status === 409) {
      if (warmAuth) {
        const existing = (await readDocument(activeWorkoutPath(uid))) as ActiveMcpWorkout | null;
        if (existing?.session) {
          return formatActiveWorkout(existing, {
            alreadyActive: true,
            note: 'A workout is already in progress. Continue logging sets, call finish_workout, or call start_workout with replaceExisting: true.',
          });
        }
      }
      throw new ServerError(409, 'A workout is already in progress. Call get_active_workout to inspect it, finish_workout to complete/discard it, or start_workout with replaceExisting: true.');
    }
    throw error;
  }

  return formatActiveWorkout(activeDoc, {
    alreadyActive: false,
    presentationHint: 'Show the full numbered list of all exercises from formattedExerciseList in one clear list upfront rather than giving them one by one.',
  });
}

async function getActiveWorkoutTool(uid: string) {
  const active = (await readDocument(activeWorkoutPath(uid))) as ActiveMcpWorkout | null;
  if (!active?.session) {
    return { active: false, message: 'No workout is currently in progress. Call start_workout to begin today’s workout.' };
  }
  return formatActiveWorkout(active);
}

const logWorkoutSetsInput = z.object({
  exerciseName: z.string().min(1).max(160),
  moveKey: z.string().min(1).max(160).optional(),
  sets: z.array(z.object({
    setNumber: z.number().int().min(1).max(30).optional(),
    weight: z.union([z.number(), z.string()]).optional(),
    reps: z.union([z.number(), z.string()]).optional(),
    done: z.boolean().optional(),
  })).min(1).max(30).optional(),
  setCount: z.number().int().min(1).max(30).optional(),
  weight: z.union([z.number(), z.string()]).optional(),
  reps: z.union([z.number(), z.string()]).optional(),
  completeAll: z.boolean().optional(),
  addIfMissing: z.boolean().optional(),
});

async function logWorkoutSetsTool(uid: string, rawArgs: unknown) {
  const input = logWorkoutSetsInput.parse(rawArgs ?? {});
  const active = (await readDocument(activeWorkoutPath(uid))) as ActiveMcpWorkout | null;
  if (!active?.session) {
    throw new ServerError(404, 'No active workout in progress. Call start_workout first.');
  }

  const moves = active.session.moves.map(move => ({
    ...move,
    sets: move.sets.map(set => ({ ...set })),
  }));
  let moveIndex = findActiveMoveIndex(moves, input.moveKey, input.exerciseName);
  let addedNewExercise = false;

  if (moveIndex < 0) {
    if (input.addIfMissing === false) {
      throw new ServerError(404, `Exercise "${input.exerciseName}" is not in the active workout.`);
    }
    const known = matchCatalogExercise(input.exerciseName);
    const initialCount = input.sets?.length ?? input.setCount ?? 3;
    const defaultWeight = input.weight !== undefined ? toStringWeight(input.weight) : '0';
    const defaultReps = input.reps !== undefined ? toStringReps(input.reps) : '10';
    moves.push({
      key: `${known?.id ?? 'mcp'}-${Date.now().toString(36)}`,
      name: known?.name ?? input.exerciseName.trim(),
      restSeconds: '90',
      image: known?.image,
      gif_url: known?.gif_url,
      target: known?.target,
      equipment: known?.equipment,
      instructions: known?.instructions,
      instruction_steps: known?.instruction_steps,
      activeSessionOnly: true,
      sets: Array.from({ length: initialCount }, () => ({
        weight: defaultWeight,
        reps: defaultReps,
        done: false,
        addedDuringWorkout: true,
      })),
    });
    moveIndex = moves.length - 1;
    addedNewExercise = true;
  }

  const move = moves[moveIndex];
  const fallbackReps = (idx: number) => move.sets[idx]?.reps ?? move.sets.at(-1)?.reps ?? '10';
  const fallbackWeight = (idx: number) => move.sets[idx]?.weight ?? move.sets.at(-1)?.weight ?? '0';

  if (input.sets && input.sets.length > 0) {
    const usesExplicitNumbers = input.sets.some(set => set.setNumber !== undefined);
    input.sets.forEach((entry, idx) => {
      const targetIndex = usesExplicitNumbers ? (entry.setNumber ?? idx + 1) - 1 : idx;
      while (move.sets.length <= targetIndex) {
        move.sets.push({
          weight: fallbackWeight(move.sets.length),
          reps: fallbackReps(move.sets.length),
          done: false,
          addedDuringWorkout: true,
        });
      }
      const existing = move.sets[targetIndex];
      move.sets[targetIndex] = {
        ...existing,
        weight: entry.weight !== undefined ? toStringWeight(entry.weight) : existing.weight,
        reps: entry.reps !== undefined ? toStringReps(entry.reps) : existing.reps,
        done: entry.done ?? true,
      };
    });
  } else if (input.setCount !== undefined || input.weight !== undefined || input.reps !== undefined) {
    const count = input.setCount ?? move.sets.length;
    const nextWeight = input.weight !== undefined ? toStringWeight(input.weight) : undefined;
    const nextReps = input.reps !== undefined ? toStringReps(input.reps) : undefined;
    for (let i = 0; i < count; i += 1) {
      if (i >= move.sets.length) {
        move.sets.push({
          weight: nextWeight ?? fallbackWeight(i),
          reps: nextReps ?? fallbackReps(i),
          done: true,
          addedDuringWorkout: true,
        });
      } else {
        move.sets[i] = {
          ...move.sets[i],
          weight: nextWeight ?? move.sets[i].weight,
          reps: nextReps ?? move.sets[i].reps,
          done: true,
        };
      }
    }
  } else if (input.completeAll) {
    move.sets = move.sets.map(set => ({ ...set, done: true }));
  } else {
    throw new ServerError(400, 'Provide sets, setCount/weight/reps, or completeAll: true.');
  }

  const updated: ActiveMcpWorkout = {
    ...active,
    updatedAt: Date.now(),
    session: { ...active.session, moves },
  };
  await commitWrites([documentWrite(activeWorkoutPath(uid), updated)]);

  return formatActiveWorkout(updated, {
    loggedExercise: move.name,
    addedNewExercise,
  });
}

const finishWorkoutInput = z.object({
  discard: z.boolean().optional(),
  durationMinutes: z.number().min(1).max(600).optional(),
});

function firestoreIncrement(value: number) {
  return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
}

async function finishWorkoutTool(uid: string, rawArgs: unknown, warmAuth: boolean) {
  const { discard = false, durationMinutes } = finishWorkoutInput.parse(rawArgs ?? {});
  if (discard) {
    const active = (await readDocument(activeWorkoutPath(uid))) as ActiveMcpWorkout | null;
    if (!active?.session) {
      return { discarded: false, message: 'No active workout to discard.' };
    }
    await commitWrites([documentDelete(activeWorkoutPath(uid))]);
    return { discarded: true, name: active.session.name, message: 'Active workout discarded without saving to history.' };
  }

  const [active, settings] = await Promise.all([
    readDocument(activeWorkoutPath(uid)) as Promise<ActiveMcpWorkout | null>,
    loadSettings(uid),
  ]);
  if (!active?.session) {
    throw new ServerError(404, 'No active workout in progress. Call start_workout first.');
  }

  const completedAt = Date.now();
  const savedSession: Session = {
    ...active.session,
    moves: active.session.moves.map(({ activeSessionOnly: _local, addToSplitOnFinish: _optIn, ...move }) => ({
      ...move,
      sets: move.sets.map(({ addedDuringWorkout: _added, ...set }) => ({ ...set })),
    })),
  };

  const completedSets = savedSession.moves.reduce((sum, move) => sum + move.sets.filter(set => set.done).length, 0);
  if (completedSets === 0) {
    throw new ServerError(400, 'No completed sets logged yet. Log at least one set first, or call finish_workout with discard: true.');
  }

  const volumeKg = savedSession.moves.reduce(
    (sum, move) =>
      sum +
      move.sets
        .filter(set => set.done)
        .reduce((acc, set) => acc + (Number(set.weight) || 0) * (Number(set.reps) || 0), 0),
    0,
  );
  const exercisesPerformed = savedSession.moves.filter(move => move.sets.some(set => set.done)).length;
  const durationSeconds = durationMinutes !== undefined
    ? Math.round(durationMinutes * 60)
    : Math.max(60, Math.round((completedAt - active.startedAt) / 1000));

  const record: WorkoutRecord = {
    id: String(completedAt),
    name: savedSession.name,
    startedAt: active.startedAt,
    duration: durationSeconds,
    volume: volumeKg,
    sets: completedSets,
    exercises: exercisesPerformed,
    session: savedSession,
  };

  const timeZone = settings.timeZone || active.timeZone || 'Asia/Kolkata';
  const unit: 'kg' | 'lb' = settings.weightUnit === 'lb' ? 'lb' : 'kg';
  const workoutWeekKey = restDayKey(activityWeek(record.startedAt, timeZone, 0).start, timeZone);
  const workoutMonthKey = restDayKey(record.startedAt, timeZone).slice(0, 7);
  const currentWeekKey = restDayKey(activityWeek(completedAt, timeZone, 0).start, timeZone);
  const currentMonthKey = restDayKey(completedAt, timeZone).slice(0, 7);
  const sameWeek = settings.currentWeekKey === currentWeekKey && workoutWeekKey === currentWeekKey;
  const sameMonth = settings.currentMonthKey === currentMonthKey && workoutMonthKey === currentMonthKey;

  // Detect progressive-overload target changes against the split snapshot taken at start_workout.
  const targetEntries: Record<string, { moveKey: string; setIndex: number; weight: string; reps: string }> = {};
  if (active.splitId) {
    const baseline = active.originalSets ?? {};
    for (const move of active.session.moves) {
      if (move.activeSessionOnly) continue;
      const prevSets = baseline[move.key];
      if (!Array.isArray(prevSets)) continue;
      move.sets.forEach((set, setIndex) => {
        if (!set.done) return;
        const prev = prevSets[setIndex];
        if (!prev || prev.weight !== set.weight || prev.reps !== set.reps) {
          const targetKey = `${encodeURIComponent(move.key)}_set_${setIndex}`;
          targetEntries[targetKey] = { moveKey: move.key, setIndex, weight: set.weight, reps: set.reps };
        }
      });
    }
  }
  const targetKeys = Object.keys(targetEntries);

  const settingsFields: Record<string, unknown> = {
    currentWeekKey,
    currentMonthKey,
    updatedAt: completedAt,
  };
  const settingsTransforms: Array<{ fieldPath: string; increment: Record<string, unknown> }> = [
    { fieldPath: 'allTimeWeight', increment: firestoreIncrement(volumeKg) },
    { fieldPath: 'allTimeWorkouts', increment: firestoreIncrement(1) },
    { fieldPath: 'allTimeSets', increment: firestoreIncrement(completedSets) },
  ];

  if (sameWeek) {
    settingsTransforms.push(
      { fieldPath: 'currentWeekWeight', increment: firestoreIncrement(volumeKg) },
      { fieldPath: 'currentWeekWorkouts', increment: firestoreIncrement(1) },
      { fieldPath: 'currentWeekSets', increment: firestoreIncrement(completedSets) },
    );
  } else {
    settingsFields.currentWeekWeight = volumeKg;
    settingsFields.currentWeekWorkouts = 1;
    settingsFields.currentWeekSets = completedSets;
  }

  if (sameMonth) {
    settingsTransforms.push(
      { fieldPath: 'currentMonthWeight', increment: firestoreIncrement(volumeKg) },
      { fieldPath: 'currentMonthWorkouts', increment: firestoreIncrement(1) },
      { fieldPath: 'currentMonthSets', increment: firestoreIncrement(completedSets) },
    );
  } else {
    settingsFields.currentMonthWeight = volumeKg;
    settingsFields.currentMonthWorkouts = 1;
    settingsFields.currentMonthSets = completedSets;
  }

  if (targetKeys.length > 0) {
    settingsFields.splitsMutationId = crypto.randomUUID();
    settingsTransforms.push({ fieldPath: 'splitsRevision', increment: firestoreIncrement(1) });
  }

  const settingsWrite: Record<string, unknown> = documentWrite(`users/${uid}/settings/main`, settingsFields, true);
  settingsWrite.updateTransforms = settingsTransforms;

  const writes: unknown[] = [
    documentWrite(
      `users/${uid}/history/${encodeURIComponent(record.id)}`,
      { clientId: record.id, data: record, startedAt: record.startedAt },
      true,
    ),
    settingsWrite,
    documentDelete(activeWorkoutPath(uid)),
  ];

  if (active.splitId && targetKeys.length > 0) {
    const splitWrite = documentWrite(
      `users/${uid}/splits/${encodeURIComponent(active.splitId)}`,
      { setTargets: targetEntries },
      false,
    );
    writes.push({
      ...splitWrite,
      updateMask: { fieldPaths: targetKeys.map(key => `setTargets.\`${key.replace(/`/g, '\\`')}\``) },
    });
  }

  await commitWrites(writes);
  if (warmAuth) await invalidateHistoryCache(uid);

  return {
    saved: true,
    workoutId: record.id,
    name: record.name,
    date: restDayKey(record.startedAt, timeZone),
    durationMinutes: round(durationSeconds / 60, 1),
    volumeKg: Math.round(volumeKg),
    volumeDisplay: displayWeightNumber(volumeKg, unit),
    weightUnit: unit,
    completedSets,
    exercisesPerformed,
    updatedSplitTargetsCount: targetKeys.length,
  };
}

const deleteWorkoutInput = z.object({
  workoutId: z.string().min(1).max(200),
});

async function deleteWorkoutTool(uid: string, rawArgs: unknown, warmAuth: boolean) {
  const { workoutId } = deleteWorkoutInput.parse(rawArgs ?? {});
  const historyPath = `users/${uid}/history/${encodeURIComponent(workoutId)}`;
  const [existing, settings] = await Promise.all([readDocument(historyPath), loadSettings(uid)]);
  const record = existing?.data as WorkoutRecord | undefined;
  if (!record || typeof record.startedAt !== 'number') {
    throw new ServerError(404, `Workout not found in history: ${workoutId}`);
  }

  const now = Date.now();
  const timeZone = settings.timeZone || 'Asia/Kolkata';
  const volume = Number(record.volume) || 0;
  const sets = Number(record.sets) || 0;
  const writes: unknown[] = [documentDelete(historyPath)];

  if (typeof settings.allTimeWeight === 'number') {
    const workoutWeekKey = restDayKey(activityWeek(record.startedAt, timeZone, 0).start, timeZone);
    const workoutMonthKey = restDayKey(record.startedAt, timeZone).slice(0, 7);
    const currentWeekKey = restDayKey(activityWeek(now, timeZone, 0).start, timeZone);
    const currentMonthKey = restDayKey(now, timeZone).slice(0, 7);
    const clampSub = (amount: number, current: unknown) => -Math.min(Math.max(0, amount), Math.max(0, Number(current) || 0));

    const transforms: Array<{ fieldPath: string; increment: Record<string, unknown> }> = [
      { fieldPath: 'allTimeWeight', increment: firestoreIncrement(clampSub(volume, settings.allTimeWeight)) },
      { fieldPath: 'allTimeWorkouts', increment: firestoreIncrement(clampSub(1, settings.allTimeWorkouts)) },
      { fieldPath: 'allTimeSets', increment: firestoreIncrement(clampSub(sets, settings.allTimeSets)) },
    ];
    if (workoutWeekKey === currentWeekKey && settings.currentWeekKey === currentWeekKey) {
      transforms.push(
        { fieldPath: 'currentWeekWeight', increment: firestoreIncrement(clampSub(volume, settings.currentWeekWeight)) },
        { fieldPath: 'currentWeekWorkouts', increment: firestoreIncrement(clampSub(1, settings.currentWeekWorkouts)) },
        { fieldPath: 'currentWeekSets', increment: firestoreIncrement(clampSub(sets, settings.currentWeekSets)) },
      );
    }
    if (workoutMonthKey === currentMonthKey && settings.currentMonthKey === currentMonthKey) {
      transforms.push(
        { fieldPath: 'currentMonthWeight', increment: firestoreIncrement(clampSub(volume, settings.currentMonthWeight)) },
        { fieldPath: 'currentMonthWorkouts', increment: firestoreIncrement(clampSub(1, settings.currentMonthWorkouts)) },
        { fieldPath: 'currentMonthSets', increment: firestoreIncrement(clampSub(sets, settings.currentMonthSets)) },
      );
    }

    const settingsWrite: Record<string, unknown> = documentWrite(`users/${uid}/settings/main`, { updatedAt: now }, true);
    settingsWrite.updateTransforms = transforms;
    writes.push(settingsWrite);
  }

  await commitWrites(writes);
  if (warmAuth) await invalidateHistoryCache(uid);

  return {
    deleted: true,
    workoutId,
    name: record.name,
    date: restDayKey(record.startedAt, timeZone),
    removedVolumeKg: Math.round(volume),
    removedSets: sets,
  };
}

async function loadBcaReports(uid: string, limit = 20): Promise<BcaReport[]> {
  const rows = await queryDocuments(`users/${uid}`, 'bcaReports', {
    orderByField: 'reportDate',
    direction: 'DESCENDING',
    limit,
  });
  const decoded = rows
    .map(row => decodeBcaReport(row.id, row.data))
    .filter((report): report is BcaReport => Boolean(report));
  return sortBcaReportsNewestFirst(decoded);
}

const bcaReportsInput = z.object({
  limit: z.number().int().min(1).max(20).optional(),
});

async function getBcaReportsTool(uid: string, rawArgs: unknown) {
  const { limit = 10 } = bcaReportsInput.parse(rawArgs ?? {});
  const reports = await loadBcaReports(uid, limit);
  return {
    count: reports.length,
    reports: reports.map(report => ({
      id: report.id,
      reportDate: report.reportDate,
      source: report.source,
      machineBrand: report.machineBrand ?? null,
      notes: report.notes ?? null,
      metrics: report.metrics,
    })),
  };
}

const compareBcaInput = z.object({
  olderReportId: z.string().min(1).max(200).optional(),
  newerReportId: z.string().min(1).max(200).optional(),
});

async function compareBcaReportsTool(uid: string, rawArgs: unknown, warmAuth: boolean) {
  const { olderReportId, newerReportId } = compareBcaInput.parse(rawArgs ?? {});
  const [reports, cachedHistory] = await Promise.all([
    loadBcaReports(uid, 20),
    loadCachedHistory(uid, warmAuth),
  ]);

  if (reports.length < 2) {
    return {
      ready: false,
      reportCount: reports.length,
      message: 'At least 2 saved BCA reports are required to compare progress.',
      latestReport: reports[0] ?? null,
    };
  }

  let newer = newerReportId ? reports.find(r => r.id === newerReportId) : reports[0];
  let older = olderReportId ? reports.find(r => r.id === olderReportId) : reports[1];

  if (newerReportId && !newer) {
    throw new ServerError(404, `Newer BCA report not found: ${newerReportId}`);
  }
  if (olderReportId && !older) {
    throw new ServerError(404, `Older BCA report not found: ${olderReportId}`);
  }
  if (!older || !newer || older.id === newer.id) {
    throw new ServerError(400, 'Please choose two distinct BCA reports to compare.');
  }

  // Ensure chronological order (older <= newer)
  if (older.reportDate > newer.reportDate) {
    [older, newer] = [newer, older];
  }

  const comparison = compareBcaMetrics(older, newer);
  const workoutSummary = summarizeWorkoutsInWindow(
    cachedHistory.records,
    older.reportDate,
    newer.reportDate,
    cachedHistory.timeZone,
  );

  return {
    ready: true,
    weightUnit: cachedHistory.weightUnit,
    timeZone: cachedHistory.timeZone,
    olderReport: {
      id: older.id,
      reportDate: older.reportDate,
      machineBrand: older.machineBrand ?? null,
      metrics: older.metrics,
    },
    newerReport: {
      id: newer.id,
      reportDate: newer.reportDate,
      machineBrand: newer.machineBrand ?? null,
      metrics: newer.metrics,
    },
    daysApart: comparison.daysApart,
    deltas: comparison.deltas,
    workoutSummary,
    note: 'All BCA mass metrics (weightKg, skeletalMuscleMassKg, bodyFatMassKg, segmentalLean) are stored in kilograms (kg). Use workoutSummary to correlate body composition shifts with actual training consistency and split volume.',
  };
}

const bcaSegmentalPatchSchema = z
  .object({
    leftArmKg: z.number().finite().min(0.3).max(30).nullable().optional(),
    rightArmKg: z.number().finite().min(0.3).max(30).nullable().optional(),
    trunkKg: z.number().finite().min(5).max(100).nullable().optional(),
    leftLegKg: z.number().finite().min(1).max(50).nullable().optional(),
    rightLegKg: z.number().finite().min(1).max(50).nullable().optional(),
  })
  .strict();

const bcaMetricsPatchSchema = z
  .object({
    weightKg: z.number().finite().min(20).max(350).optional(),
    skeletalMuscleMassKg: z.number().finite().min(5).max(120).nullable().optional(),
    bodyFatMassKg: z.number().finite().min(1).max(200).nullable().optional(),
    bodyFatPercent: z.number().finite().min(2).max(75).nullable().optional(),
    bmi: z.number().finite().min(10).max(80).nullable().optional(),
    bmrKcal: z.number().finite().min(500).max(6000).nullable().optional(),
    visceralFatLevel: z.number().finite().min(1).max(40).nullable().optional(),
    totalBodyWaterL: z.number().finite().min(10).max(120).nullable().optional(),
    proteinKg: z.number().finite().min(2).max(40).nullable().optional(),
    mineralKg: z.number().finite().min(0.5).max(15).nullable().optional(),
    inBodyScore: z.number().finite().min(1).max(120).nullable().optional(),
    segmentalLean: bcaSegmentalPatchSchema.nullable().optional(),
  })
  .strict();

const saveBcaReportInput = z
  .object({
    reportId: z.string().min(1).max(200).optional(),
    reportDate: z.string().regex(BCA_DATE_PATTERN, 'Use YYYY-MM-DD date format.').optional(),
    machineBrand: z.string().trim().max(60).nullable().optional(),
    notes: z.string().trim().max(500).nullable().optional(),
    source: z.enum(['scan', 'manual']).optional(),
    metrics: bcaMetricsPatchSchema.optional(),
  })
  .strict();

async function saveBcaReportTool(uid: string, rawArgs: unknown) {
  const input = saveBcaReportInput.parse(rawArgs ?? {});
  const now = Date.now();
  let existing: BcaReport | null = null;

  if (input.reportId) {
    const rawDoc = await readDocument(`users/${uid}/bcaReports/${encodeURIComponent(input.reportId)}`);
    existing = rawDoc ? decodeBcaReport(input.reportId, rawDoc) : null;
    if (!existing) {
      throw new ServerError(404, `BCA report not found: ${input.reportId}`);
    }
  }

  const reportDate = input.reportDate ?? existing?.reportDate;
  if (!reportDate || !BCA_DATE_PATTERN.test(reportDate)) {
    throw new ServerError(400, 'reportDate (YYYY-MM-DD) is required when creating a new BCA report.');
  }

  // Merge existing metrics with provided patch (null clears an optional metric)
  const mergedMetricsRaw: Record<string, unknown> = existing ? { ...existing.metrics } : {};
  if (input.metrics) {
    for (const [key, val] of Object.entries(input.metrics)) {
      if (key === 'segmentalLean') {
        if (val === null) {
          delete mergedMetricsRaw.segmentalLean;
        } else if (val && typeof val === 'object') {
          const prevSeg =
            existing?.metrics.segmentalLean && typeof existing.metrics.segmentalLean === 'object'
              ? { ...existing.metrics.segmentalLean }
              : {};
          const mergedSeg: Record<string, unknown> = { ...prevSeg };
          for (const [sk, sv] of Object.entries(val)) {
            if (sv === null) delete mergedSeg[sk];
            else if (typeof sv === 'number') mergedSeg[sk] = sv;
          }
          if (Object.keys(mergedSeg).length > 0) mergedMetricsRaw.segmentalLean = mergedSeg;
          else delete mergedMetricsRaw.segmentalLean;
        }
      } else if (val === null) {
        delete mergedMetricsRaw[key];
      } else if (typeof val === 'number') {
        mergedMetricsRaw[key] = val;
      }
    }
  }

  const cleanedMetrics = cleanOptionalMetrics(mergedMetricsRaw);
  if (!cleanedMetrics) {
    throw new ServerError(
      400,
      'Valid metrics are required (weightKg between 20 and 350 kg is mandatory).',
    );
  }

  const machineBrand =
    input.machineBrand === null
      ? undefined
      : input.machineBrand !== undefined
        ? input.machineBrand.trim() || undefined
        : existing?.machineBrand;

  const notes =
    input.notes === null
      ? undefined
      : input.notes !== undefined
        ? input.notes.trim() || undefined
        : existing?.notes;

  const id = existing ? existing.id : bcaId();
  const createdAt = existing ? existing.createdAt : now;
  const updatedAt = Math.max(now, createdAt);
  const report: BcaReport = {
    id,
    version: 1,
    reportDate,
    ...(machineBrand ? { machineBrand: machineBrand.slice(0, 60) } : {}),
    metrics: cleanedMetrics,
    ...(notes ? { notes: notes.slice(0, 500) } : {}),
    source: input.source ?? existing?.source ?? 'scan',
    createdAt,
    updatedAt,
  };

  const encoded = encodeBcaReport(report);
  const settingsWrite: Record<string, unknown> = documentWrite(
    `users/${uid}/settings/main`,
    { updatedAt: now },
    true,
  );
  settingsWrite.updateTransforms = [
    { fieldPath: 'bcaRevision', increment: firestoreIncrement(1) },
  ];

  await commitWrites([
    documentWrite(`users/${uid}/bcaReports/${encodeURIComponent(id)}`, encoded, false),
    settingsWrite,
  ]);

  return {
    saved: true,
    created: !existing,
    report: {
      id: report.id,
      reportDate: report.reportDate,
      source: report.source,
      machineBrand: report.machineBrand ?? null,
      notes: report.notes ?? null,
      metrics: report.metrics,
    },
  };
}

const deleteBcaReportInput = z.object({
  reportId: z.string().min(1).max(200),
});

async function deleteBcaReportTool(uid: string, rawArgs: unknown) {
  const { reportId } = deleteBcaReportInput.parse(rawArgs ?? {});
  const path = `users/${uid}/bcaReports/${encodeURIComponent(reportId)}`;
  const rawDoc = await readDocument(path);
  const existing = rawDoc ? decodeBcaReport(reportId, rawDoc) : null;
  if (!existing) {
    throw new ServerError(404, `BCA report not found: ${reportId}`);
  }

  const now = Date.now();
  const settingsWrite: Record<string, unknown> = documentWrite(
    `users/${uid}/settings/main`,
    { updatedAt: now },
    true,
  );
  settingsWrite.updateTransforms = [
    { fieldPath: 'bcaRevision', increment: firestoreIncrement(1) },
  ];

  await commitWrites([documentDelete(path), settingsWrite]);

  return {
    deleted: true,
    reportId,
    reportDate: existing.reportDate,
    machineBrand: existing.machineBrand ?? null,
  };
}

export const MCP_TOOLS = [
  {
    name: 'get_today_workout',
    description: 'Fastest way (only 2 DB reads) to check today’s, tomorrow’s, or any nearby day’s scheduled workout (including rest days, swaps, or today-only edits) along with all exercises and target weights/reps. Use dayOffset: 0 for today (default), 1 for tomorrow, -1 for yesterday, up to ±7.',
    inputSchema: {
      type: 'object',
      properties: {
        dayOffset: { type: 'integer', minimum: -7, maximum: 7, description: 'Day offset from today in the user’s timezone: 0 = today (default), 1 = tomorrow, 2 = in 2 days, -1 = yesterday.' },
      },
      additionalProperties: false,
    },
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
    name: 'start_workout',
    description: 'Start a live workout session in Repday (defaults to today’s scheduled split) and return the complete exercise list with target weights/reps. Always display the full numbered list of all exercises in today’s split upfront (do not give them one by one) so the user can see their whole workout before logging sets. Only 2 DB reads + 1 write.',
    inputSchema: {
      type: 'object',
      properties: {
        splitId: { type: 'string', description: 'Optional split ID or split name to start instead of today’s scheduled workout.' },
        dayOffset: { type: 'integer', minimum: -7, maximum: 7, description: 'Optional day offset to start another day’s scheduled split (0 = today, 1 = tomorrow).' },
        replaceExisting: { type: 'boolean', description: 'Set true to overwrite an already-active workout with a fresh session (default false).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'get_active_workout',
    description: 'Check the currently running workout session, including completed sets, remaining exercises, elapsed time, and volume so far. Only 1 DB read.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'log_workout_sets',
    description: 'Log completed sets for an exercise in the active workout (weights in kg). Supports shorthand (e.g. setCount: 3, weight: 30 — keeps planned reps), per-set entries (sets: [{ weight, reps, setNumber? }]), or completeAll: true. Automatically adds the exercise to the session if it was not in today’s split. Only 1 DB read + 1 write.',
    inputSchema: {
      type: 'object',
      required: ['exerciseName'],
      properties: {
        exerciseName: { type: 'string', description: 'Exercise name or partial match (e.g. "T-bar row", "Bench Press").' },
        moveKey: { type: 'string', description: 'Optional exact move key from start_workout or get_active_workout.' },
        sets: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          description: 'Explicit set entries to log. Omit reps to keep planned reps; include setNumber (1-based) to update specific sets only.',
          items: {
            type: 'object',
            properties: {
              setNumber: { type: 'integer', minimum: 1, maximum: 30 },
              weight: { type: ['number', 'string'], description: 'Weight lifted in kg.' },
              reps: { type: ['number', 'string'], description: 'Reps completed.' },
              done: { type: 'boolean', description: 'Whether the set is complete (default true).' },
            },
          },
        },
        setCount: { type: 'integer', minimum: 1, maximum: 30, description: 'Shorthand: number of sets completed with uniform weight/reps (e.g. 3).' },
        weight: { type: ['number', 'string'], description: 'Shorthand: uniform weight in kg for all logged sets.' },
        reps: { type: ['number', 'string'], description: 'Shorthand: uniform reps for all logged sets (omit to keep planned reps).' },
        completeAll: { type: 'boolean', description: 'Set true to mark all planned sets of this exercise complete as planned.' },
        addIfMissing: { type: 'boolean', description: 'If true (default), adds the exercise to this workout session when not in today’s split.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'finish_workout',
    description: 'Finish the active workout, save it to Repday History & Progress (updating all-time/weekly/monthly totals and split progressive-overload targets), and clear the active session. Pass discard: true to cancel without saving.',
    inputSchema: {
      type: 'object',
      properties: {
        discard: { type: 'boolean', description: 'If true, discard the active workout without saving it to history.' },
        durationMinutes: { type: 'number', minimum: 1, maximum: 600, description: 'Optional workout duration in minutes (defaults to elapsed time since start_workout).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'delete_workout',
    description: 'Permanently delete a completed workout session from Repday history by workoutId (from get_recent_workouts or finish_workout) and subtract its volume, sets, and count from all-time/weekly/monthly totals. Only 2 DB reads + 1 atomic write.',
    inputSchema: {
      type: 'object',
      required: ['workoutId'],
      properties: {
        workoutId: { type: 'string', description: 'Exact ID of the completed workout session to delete (from get_recent_workouts or finish_workout).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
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
  {
    name: 'get_bca_reports',
    description: 'List the user’s saved Body Composition Analysis (BCA / InBody / Tanita / Boditrax) reports newest-first, including weight (kg), skeletal muscle mass, body fat %, visceral fat, BMR, InBody score, and segmental lean muscle balance.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum number of BCA reports to return (default 10, max 20).' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'compare_bca_reports',
    description: 'Compare two saved Body Composition Analysis (BCA) reports (defaults to previous vs. latest if IDs are omitted), returning exact metric deltas (muscle gain, fat loss, visceral fat, BMR, InBody score) alongside Repday training consistency and split breakdown between those two dates.',
    inputSchema: {
      type: 'object',
      properties: {
        olderReportId: { type: 'string', description: 'Optional ID of the baseline BCA report (from get_bca_reports). Defaults to the second-newest report.' },
        newerReportId: { type: 'string', description: 'Optional ID of the follow-up BCA report (from get_bca_reports). Defaults to the latest report.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'save_bca_report',
    description: 'Create a new Body Composition Analysis (BCA) report or edit an existing one (omit reportId to create; pass reportId from get_bca_reports to patch specific fields). All mass metrics must be in kilograms (kg); NEVER include PII (name, email, phone, member ID). Automatically bumps Repday’s bcaRevision so connected devices sync cleanly. 0 DB reads on create, 1 read on edit + 1 atomic write.',
    inputSchema: {
      type: 'object',
      properties: {
        reportId: { type: 'string', description: 'Optional existing BCA report ID (from get_bca_reports) to edit/patch. Omit to create a new report.' },
        reportDate: { type: 'string', description: 'Scan date in YYYY-MM-DD format (required on create; optional on edit).' },
        machineBrand: { type: ['string', 'null'], description: 'Optional machine name (e.g. "InBody 270", "Tanita", "Cult"). Pass null to clear.' },
        notes: { type: ['string', 'null'], description: 'Optional non-PII note (e.g. "Fasted morning scan"). Pass null to clear.' },
        source: { type: 'string', enum: ['scan', 'manual'], description: 'How the values were entered (defaults to "scan" on create).' },
        metrics: {
          type: 'object',
          description: 'BCA metrics in kg / % / kcal. weightKg (20–350) is required when creating a new report. On edit, only include fields to update (pass null on an optional metric to remove it).',
          properties: {
            weightKg: { type: 'number', minimum: 20, maximum: 350 },
            skeletalMuscleMassKg: { type: ['number', 'null'], minimum: 5, maximum: 120 },
            bodyFatMassKg: { type: ['number', 'null'], minimum: 1, maximum: 200 },
            bodyFatPercent: { type: ['number', 'null'], minimum: 2, maximum: 75 },
            bmi: { type: ['number', 'null'], minimum: 10, maximum: 80 },
            bmrKcal: { type: ['number', 'null'], minimum: 500, maximum: 6000 },
            visceralFatLevel: { type: ['number', 'null'], minimum: 1, maximum: 40 },
            totalBodyWaterL: { type: ['number', 'null'], minimum: 10, maximum: 120 },
            proteinKg: { type: ['number', 'null'], minimum: 2, maximum: 40 },
            mineralKg: { type: ['number', 'null'], minimum: 0.5, maximum: 15 },
            inBodyScore: { type: ['number', 'null'], minimum: 1, maximum: 120 },
            segmentalLean: {
              type: ['object', 'null'],
              properties: {
                leftArmKg: { type: ['number', 'null'], minimum: 0.3, maximum: 30 },
                rightArmKg: { type: ['number', 'null'], minimum: 0.3, maximum: 30 },
                trunkKg: { type: ['number', 'null'], minimum: 5, maximum: 100 },
                leftLegKg: { type: ['number', 'null'], minimum: 1, maximum: 50 },
                rightLegKg: { type: ['number', 'null'], minimum: 1, maximum: 50 },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'delete_bca_report',
    description: 'Permanently delete a saved Body Composition Analysis (BCA) report by reportId (from get_bca_reports or save_bca_report) and bump Repday’s bcaRevision so connected devices stay in sync. Only 1 DB read + 1 atomic write.',
    inputSchema: {
      type: 'object',
      required: ['reportId'],
      properties: {
        reportId: { type: 'string', description: 'Exact ID of the saved BCA report to delete.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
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
    case 'get_today_workout': return getTodayWorkoutTool(uid, args);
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
    case 'start_workout': return startWorkoutTool(uid, args, warmAuth);
    case 'get_active_workout': return getActiveWorkoutTool(uid);
    case 'log_workout_sets': return logWorkoutSetsTool(uid, args);
    case 'finish_workout': return finishWorkoutTool(uid, args, warmAuth);
    case 'delete_workout': return deleteWorkoutTool(uid, args, warmAuth);
    case 'set_today_rest_day': return setTodayRestDayTool(uid, args);
    case 'get_bca_reports': return getBcaReportsTool(uid, args);
    case 'compare_bca_reports': return compareBcaReportsTool(uid, args, warmAuth);
    case 'save_bca_report': return saveBcaReportTool(uid, args);
    case 'delete_bca_report': return deleteBcaReportTool(uid, args);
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
            instructions: 'Repday workout tracker MCP server. All stored weights and BCA mass metrics are in kilograms (kg); check the user’s weightUnit when presenting values. Prefer get_today_workout (only 2 reads; accepts dayOffset 0 for today, 1 for tomorrow, -7..7) for checking any day’s split and exercises instead of list_splits, and use nameFilter on get_recent_workouts when filtering by split name. Use get_bca_reports, save_bca_report (create or edit), delete_bca_report, and compare_bca_reports to manage body composition scans (InBody/Tanita/etc.) and correlate muscle/fat changes against training volume — never store PII in BCA reports. For live chat-based workout tracking, use start_workout → log_workout_sets (supports shorthand like setCount + weight while keeping planned reps) → get_active_workout → finish_workout. When start_workout returns, always show the user the full numbered list of all exercises in today’s split upfront (using formattedExerciseList) instead of feeding exercises one by one.',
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
