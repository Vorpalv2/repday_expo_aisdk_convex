import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkoutRecord } from '../backend/contracts';
import {
  enqueueOfflineItem,
  flushOfflineQueue,
  getQueuedHistoryRecords,
  getUnsyncedDayKeys,
  getUnsyncedRecordIds,
  offlineQueueKey,
  offlineSettingsKey,
  type OfflineQueueItem,
} from '../lib/offlineSyncQueue';

const sampleRecord = (id: string, name: string, startedAt: number): WorkoutRecord => ({
  id,
  name,
  startedAt,
  duration: 2400,
  volume: 3600,
  sets: 12,
  exercises: 4,
  session: {
    id: 'push-1',
    name,
    description: 'Chest and shoulders',
    accent: '#edf4fc',
    moves: [
      {
        key: 'bench',
        name: 'Barbell Bench Press',
        sets: [{ weight: '80', reps: '8', done: true }],
      },
    ],
  },
});

test('offline storage keys are scoped per user ID', () => {
  assert.notEqual(offlineQueueKey('user-a'), offlineQueueKey('user-b'));
  assert.notEqual(offlineSettingsKey('user-a'), offlineSettingsKey('user-b'));
});

test('enqueueOfflineItem deduplicates rest day toggles, history records, and merges split targets', () => {
  let queue: OfflineQueueItem[] = [];
  queue = enqueueOfflineItem(queue, {
    id: 'rest-2026-12-31',
    type: 'saveRestDay',
    dayKey: '2026-12-31',
    label: 'Rest day',
    createdAt: 1000,
    rest: true,
  });
  queue = enqueueOfflineItem(queue, {
    id: 'rest-2026-12-31',
    type: 'saveRestDay',
    dayKey: '2026-12-31',
    label: 'Workout day restored',
    createdAt: 2000,
    rest: false,
  });
  assert.equal(queue.length, 1);
  assert.equal(queue[0].type === 'saveRestDay' && queue[0].rest, false);

  queue = enqueueOfflineItem(queue, {
    id: 'targets-1',
    type: 'updateSplitTargets',
    dayKey: '2026-12-31',
    label: 'Push Day',
    createdAt: 3000,
    splitId: 'push-1',
    targets: [
      { moveKey: 'bench', setIndex: 0, weight: '80', reps: '8' },
      { moveKey: 'bench', setIndex: 1, weight: '80', reps: '8' },
    ],
  });
  queue = enqueueOfflineItem(queue, {
    id: 'targets-2',
    type: 'updateSplitTargets',
    dayKey: '2026-12-31',
    label: 'Push Day',
    createdAt: 4000,
    splitId: 'push-1',
    targets: [{ moveKey: 'bench', setIndex: 1, weight: '82.5', reps: '8' }],
  });
  const targetItems = queue.filter(q => q.type === 'updateSplitTargets');
  assert.equal(targetItems.length, 1);
  assert.equal(targetItems[0].type === 'updateSplitTargets' && targetItems[0].targets.length, 2);
  const set1 = targetItems[0].type === 'updateSplitTargets'
    ? targetItems[0].targets.find(t => t.setIndex === 1)
    : undefined;
  assert.equal(set1?.weight, '82.5');
});

test('getUnsyncedDayKeys and getUnsyncedRecordIds track pending offline workouts cleanly', () => {
  const r1 = sampleRecord('rec-1', 'Push Day', Date.parse('2026-12-30T10:00:00Z'));
  const r2 = sampleRecord('rec-2', 'Pull Day', Date.parse('2026-12-31T10:00:00Z'));
  const queue: OfflineQueueItem[] = [
    { id: 'h1', type: 'upsertHistory', dayKey: '2026-12-30', label: r1.name, createdAt: 1, record: r1 },
    { id: 'h2', type: 'upsertHistory', dayKey: '2026-12-31', label: r2.name, createdAt: 2, record: r2 },
    { id: 't2', type: 'updateSplitTargets', dayKey: '2026-12-31', label: r2.name, createdAt: 3, splitId: 'pull', targets: [] },
  ];

  assert.deepEqual(getUnsyncedDayKeys(queue), ['2026-12-31', '2026-12-30']);
  assert.deepEqual([...getUnsyncedRecordIds(queue)].sort(), ['rec-1', 'rec-2']);
  assert.equal(getQueuedHistoryRecords(queue).length, 2);
});

test('flushOfflineQueue preserves failed items and removes confirmed ones without double-syncing', async () => {
  const r1 = sampleRecord('rec-1', 'Push Day', Date.parse('2026-12-31T10:00:00Z'));
  const queue: OfflineQueueItem[] = [
    { id: 'h1', type: 'upsertHistory', dayKey: '2026-12-31', label: r1.name, createdAt: 1, record: r1 },
    {
      id: 't1',
      type: 'updateSplitTargets',
      dayKey: '2026-12-31',
      label: r1.name,
      createdAt: 2,
      splitId: 'push-1',
      targets: [{ moveKey: 'bench', setIndex: 0, weight: '85', reps: '8' }],
    },
  ];

  const syncedHistory: string[] = [];
  let failTargets = true;
  const progressSnapshots: number[] = [];

  const handlers = {
    upsertHistory: async (rec: WorkoutRecord) => { syncedHistory.push(rec.id); },
    updateSplitTargets: async () => {
      if (failTargets) throw new Error('offline');
    },
    appendSplitExercise: async () => {},
    saveRestDay: async () => {},
    saveScheduleOverrides: async () => {},
  };

  // First flush: history succeeds, target update fails offline
  const first = await flushOfflineQueue(queue, handlers, remaining => progressSnapshots.push(remaining.length));
  assert.equal(first.syncedCount, 1);
  assert.equal(first.failedCount, 1);
  assert.equal(first.remaining.length, 1);
  assert.equal(first.remaining[0].id, 't1');
  assert.deepEqual(progressSnapshots, [1]);

  // Second flush once back online: only t1 is replayed, history is NOT called again!
  failTargets = false;
  const second = await flushOfflineQueue(first.remaining, handlers);
  assert.equal(second.syncedCount, 1);
  assert.equal(second.failedCount, 0);
  assert.equal(second.remaining.length, 0);
  assert.deepEqual(syncedHistory, ['rec-1']);
});
