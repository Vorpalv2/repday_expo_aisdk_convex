import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Move, WorkoutRecord, WorkoutSettings } from '../backend/contracts';

export type OfflineSplitTarget = {
  moveKey: string;
  setIndex: number;
  weight: string;
  reps: string;
};

export type OfflineQueueItem =
  | {
      id: string;
      type: 'upsertHistory';
      dayKey: string;
      label: string;
      createdAt: number;
      record: WorkoutRecord;
    }
  | {
      id: string;
      type: 'updateSplitTargets';
      dayKey: string;
      label: string;
      createdAt: number;
      splitId: string;
      targets: OfflineSplitTarget[];
    }
  | {
      id: string;
      type: 'appendSplitExercise';
      dayKey: string;
      label: string;
      createdAt: number;
      splitId: string;
      move: Move;
    }
  | {
      id: string;
      type: 'saveRestDay';
      dayKey: string;
      label: string;
      createdAt: number;
      rest: boolean;
    }
  | {
      id: string;
      type: 'saveScheduleOverrides';
      dayKey: string;
      label: string;
      createdAt: number;
      scheduleOverrides: Record<string, string | null>;
    };

export const offlineQueueKey = (uid: string) => `repday.offlineQueue.v1.${uid}`;
export const offlineSettingsKey = (uid: string) => `repday.settingsCache.v1.${uid}`;

export function enqueueOfflineItem(queue: OfflineQueueItem[], item: OfflineQueueItem): OfflineQueueItem[] {
  if (item.type === 'saveRestDay') {
    return [...queue.filter(q => !(q.type === 'saveRestDay' && q.dayKey === item.dayKey)), item];
  }
  if (item.type === 'saveScheduleOverrides') {
    return [...queue.filter(q => q.type !== 'saveScheduleOverrides'), item];
  }
  if (item.type === 'upsertHistory') {
    return [...queue.filter(q => !(q.type === 'upsertHistory' && q.record.id === item.record.id)), item];
  }
  if (item.type === 'updateSplitTargets') {
    const existing = queue.find(q => q.type === 'updateSplitTargets' && q.splitId === item.splitId) as
      | Extract<OfflineQueueItem, { type: 'updateSplitTargets' }>
      | undefined;
    if (!existing) return [...queue, item];
    const mergedMap = new Map<string, OfflineSplitTarget>();
    for (const t of existing.targets) mergedMap.set(`${t.moveKey}:${t.setIndex}`, t);
    for (const t of item.targets) mergedMap.set(`${t.moveKey}:${t.setIndex}`, t);
    const merged: OfflineQueueItem = {
      ...item,
      targets: [...mergedMap.values()],
    };
    return [...queue.filter(q => q !== existing), merged];
  }
  return [...queue.filter(q => q.id !== item.id), item];
}

export function removeOfflineItem(queue: OfflineQueueItem[], id: string): OfflineQueueItem[] {
  return queue.filter(item => item.id !== id);
}

export function getUnsyncedDayKeys(queue: OfflineQueueItem[]): string[] {
  return [...new Set(queue.map(item => item.dayKey).filter(Boolean))].sort((a, b) => (a < b ? 1 : -1));
}

export function getUnsyncedRecordIds(queue: OfflineQueueItem[]): Set<string> {
  const ids = new Set<string>();
  for (const item of queue) {
    if (item.type === 'upsertHistory') ids.add(item.record.id);
  }
  return ids;
}

export function getQueuedHistoryRecords(queue: OfflineQueueItem[]): WorkoutRecord[] {
  const out: WorkoutRecord[] = [];
  for (const item of queue) {
    if (item.type === 'upsertHistory') out.push(item.record);
  }
  return out;
}

export type OfflineFlushHandlers = {
  upsertHistory: (record: WorkoutRecord) => Promise<unknown>;
  updateSplitTargets: (splitId: string, targets: OfflineSplitTarget[]) => Promise<unknown>;
  appendSplitExercise: (splitId: string, move: Move) => Promise<unknown>;
  saveRestDay: (dayKey: string, rest: boolean) => Promise<unknown>;
  saveScheduleOverrides: (scheduleOverrides: Record<string, string | null>) => Promise<unknown>;
};

export type OfflineFlushResult = {
  remaining: OfflineQueueItem[];
  syncedCount: number;
  failedCount: number;
  lastError: string | null;
};

/**
 * Replays queued offline writes in order. Each confirmed write is removed
 * immediately so partial progress is preserved if the network drops mid-sync.
 */
export async function flushOfflineQueue(
  queue: OfflineQueueItem[],
  handlers: OfflineFlushHandlers,
  onProgress?: (remaining: OfflineQueueItem[]) => void,
): Promise<OfflineFlushResult> {
  let remaining = [...queue];
  let syncedCount = 0;
  let failedCount = 0;
  let lastError: string | null = null;

  for (const item of queue) {
    try {
      if (item.type === 'upsertHistory') {
        await handlers.upsertHistory(item.record);
      } else if (item.type === 'updateSplitTargets') {
        await handlers.updateSplitTargets(item.splitId, item.targets);
      } else if (item.type === 'appendSplitExercise') {
        await handlers.appendSplitExercise(item.splitId, item.move);
      } else if (item.type === 'saveRestDay') {
        await handlers.saveRestDay(item.dayKey, item.rest);
      } else if (item.type === 'saveScheduleOverrides') {
        await handlers.saveScheduleOverrides(item.scheduleOverrides);
      }
      remaining = remaining.filter(q => q.id !== item.id);
      syncedCount += 1;
      onProgress?.(remaining);
    } catch (error) {
      failedCount += 1;
      lastError = error instanceof Error ? error.message : 'Sync failed';
    }
  }

  return { remaining, syncedCount, failedCount, lastError };
}

export async function loadOfflineQueue(uid: string): Promise<OfflineQueueItem[]> {
  try {
    const raw = await AsyncStorage.getItem(offlineQueueKey(uid));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is OfflineQueueItem =>
        Boolean(item && typeof item.id === 'string' && typeof item.type === 'string' && typeof item.dayKey === 'string'),
    );
  } catch {
    return [];
  }
}

export async function saveOfflineQueue(uid: string, queue: OfflineQueueItem[]): Promise<void> {
  try {
    if (queue.length === 0) {
      await AsyncStorage.removeItem(offlineQueueKey(uid));
    } else {
      await AsyncStorage.setItem(offlineQueueKey(uid), JSON.stringify(queue));
    }
  } catch {
    // Storage quota or transient error; queue remains in memory for retry
  }
}

export async function saveOfflineSettingsSnapshot(uid: string, settings: WorkoutSettings): Promise<void> {
  try {
    await AsyncStorage.setItem(offlineSettingsKey(uid), JSON.stringify({ ...settings, userId: uid }));
  } catch {
    // Best-effort cache write
  }
}

export async function loadOfflineSettingsSnapshot(uid: string): Promise<WorkoutSettings | null> {
  try {
    const raw = await AsyncStorage.getItem(offlineSettingsKey(uid));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || parsed.userId !== uid) return null;
    return parsed as WorkoutSettings;
  } catch {
    return null;
  }
}

export async function clearOfflineUserCache(uid: string): Promise<void> {
  try {
    await AsyncStorage.multiRemove([offlineQueueKey(uid), offlineSettingsKey(uid)]);
  } catch {
    // Best-effort cleanup
  }
}
