import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkoutRecord } from '../backend/contracts';
import {
  cleanOptionalMetrics,
  compareBcaMetrics,
  decodeBcaReport,
  encodeBcaReport,
  formatBcaCoachContext,
  formatBcaDelta,
  formatBcaMetricValue,
  sortBcaReportsNewestFirst,
  summarizeWorkoutsInWindow,
  type BcaReport,
} from '../lib/bca';
import { buildCoachContext } from '../lib/coachConversation';

const sampleOlder: BcaReport = {
  id: 'bca_older',
  version: 1,
  reportDate: '2026-10-01',
  machineBrand: 'InBody 270',
  metrics: {
    weightKg: 76.4,
    skeletalMuscleMassKg: 34.2,
    bodyFatMassKg: 16.8,
    bodyFatPercent: 22.0,
    bmi: 24.4,
    bmrKcal: 1680,
    visceralFatLevel: 8,
    totalBodyWaterL: 43.2,
    proteinKg: 11.7,
    mineralKg: 4.12,
    inBodyScore: 76,
    segmentalLean: {
      leftArmKg: 3.1,
      rightArmKg: 3.2,
      trunkKg: 26.4,
      leftLegKg: 9.2,
      rightLegKg: 9.3,
    },
  },
  notes: 'Morning fasted scan',
  source: 'scan',
  createdAt: 1790812800000,
  updatedAt: 1790812800000,
};

const sampleNewer: BcaReport = {
  id: 'bca_newer',
  version: 1,
  reportDate: '2026-11-15',
  machineBrand: 'InBody 270',
  metrics: {
    weightKg: 75.2,
    skeletalMuscleMassKg: 35.4,
    bodyFatMassKg: 14.3,
    bodyFatPercent: 19.0,
    bmi: 24.0,
    bmrKcal: 1720,
    visceralFatLevel: 6,
    totalBodyWaterL: 44.5,
    proteinKg: 12.1,
    mineralKg: 4.18,
    inBodyScore: 81,
    segmentalLean: {
      leftArmKg: 3.3,
      rightArmKg: 3.4,
      trunkKg: 27.1,
      leftLegKg: 9.6,
      rightLegKg: 9.7,
    },
  },
  source: 'scan',
  createdAt: 1794700800000,
  updatedAt: 1794700800000,
};

test('encodeBcaReport and decodeBcaReport round-trip cleanly and reject invalid/PII fields', () => {
  const encoded = encodeBcaReport(sampleOlder);
  assert.equal(encoded.version, 1);
  assert.equal(encoded.reportDate, '2026-10-01');
  assert.equal(encoded.machineBrand, 'InBody 270');

  const decoded = decodeBcaReport('bca_older', encoded);
  assert.deepEqual(decoded, sampleOlder);

  // Rejects bad version, bad date, out-of-range weight, or inverted timestamps
  assert.equal(decodeBcaReport('x', { ...encoded, version: 2 }), null);
  assert.equal(decodeBcaReport('x', { ...encoded, reportDate: '10/01/2026' }), null);
  assert.equal(decodeBcaReport('x', { ...encoded, metrics: { weightKg: 5 } }), null);
  assert.equal(decodeBcaReport('x', { ...encoded, updatedAt: sampleOlder.createdAt - 10 }), null);

  // Strips unknown / PII keys in metrics rather than accepting them
  const cleaned = cleanOptionalMetrics({
    weightKg: 74.555,
    skeletalMuscleMassKg: 35.123,
    patientName: 'Should Be Stripped',
    phone: '9999999999',
  } as Record<string, unknown>);
  assert.deepEqual(cleaned, { weightKg: 74.56, skeletalMuscleMassKg: 35.12 });
});

test('compareBcaMetrics computes exact deltas, days apart, and positive/negative sentiment', () => {
  const { daysApart, deltas } = compareBcaMetrics(sampleOlder, sampleNewer);
  assert.equal(daysApart, 45);

  const byKey = new Map(deltas.map((d) => [d.key, d]));
  assert.equal(byKey.get('weightKg')?.delta, -1.2);
  assert.equal(byKey.get('weightKg')?.sentiment, 'neutral');

  assert.equal(byKey.get('skeletalMuscleMassKg')?.delta, 1.2);
  assert.equal(byKey.get('skeletalMuscleMassKg')?.sentiment, 'positive');

  assert.equal(byKey.get('bodyFatPercent')?.delta, -3.0);
  assert.equal(byKey.get('bodyFatPercent')?.sentiment, 'positive');

  assert.equal(byKey.get('visceralFatLevel')?.delta, -2);
  assert.equal(byKey.get('visceralFatLevel')?.sentiment, 'positive');

  assert.equal(byKey.get('inBodyScore')?.delta, 5);
  assert.equal(byKey.get('inBodyScore')?.sentiment, 'positive');

  // Reversed comparison flips muscle loss & fat gain to negative
  const reversed = compareBcaMetrics(sampleNewer, sampleOlder);
  const revByKey = new Map(reversed.deltas.map((d) => [d.key, d]));
  assert.equal(revByKey.get('skeletalMuscleMassKg')?.sentiment, 'negative');
  assert.equal(revByKey.get('bodyFatPercent')?.sentiment, 'negative');
});

test('summarizeWorkoutsInWindow filters workouts between two BCA dates and computes split breakdown', () => {
  const makeWorkout = (id: string, name: string, iso: string, volume: number, sets: number, duration: number): WorkoutRecord => ({
    id,
    name,
    startedAt: Date.parse(iso),
    duration,
    volume,
    sets,
    exercises: 5,
    session: { id: 's', name, description: '', accent: '#fff', moves: [] },
  });

  const history: WorkoutRecord[] = [
    makeWorkout('w0', 'Push A', '2026-09-25T08:00:00Z', 5000, 15, 3600), // before window
    makeWorkout('w1', 'Push A', '2026-10-05T08:00:00Z', 6200, 18, 3600),
    makeWorkout('w2', 'Pull A', '2026-10-12T08:00:00Z', 7100, 20, 4200),
    makeWorkout('w3', 'Push A', '2026-11-10T08:00:00Z', 6500, 18, 3000),
    makeWorkout('w4', 'Legs', '2026-11-20T08:00:00Z', 9000, 20, 3600), // after window
  ];

  const summary = summarizeWorkoutsInWindow(history, '2026-10-01', '2026-11-15', 'UTC');
  assert.equal(summary.workoutCount, 3);
  assert.equal(summary.totalSets, 56);
  assert.equal(summary.totalVolumeKg, 19800);
  assert.equal(summary.totalMinutes, 180);
  assert.deepEqual(summary.splitBreakdown, [
    { name: 'Push A', count: 2 },
    { name: 'Pull A', count: 1 },
  ]);
});

test('formatBcaCoachContext and buildCoachContext embed latest BCA snapshot and delta summary', () => {
  const sorted = sortBcaReportsNewestFirst([sampleOlder, sampleNewer]);
  assert.equal(sorted[0].id, 'bca_newer');

  const singleText = formatBcaCoachContext([sampleNewer]);
  assert.match(singleText, /2026-11-15/);
  assert.match(singleText, /75\.2 kg/);
  assert.match(singleText, /19\.0% body fat/);
  assert.match(singleText, /35\.4 kg SMM/);

  const multiText = formatBcaCoachContext([sampleOlder, sampleNewer]);
  assert.match(multiText, /Change since 2026-10-01 \(45d\)/);
  assert.match(multiText, /Muscle \(SMM\) \+1\.2 kg/);
  assert.match(multiText, /Body Fat -3\.0%/);

  const coachContext = buildCoachContext({
    focusPlan: null,
    history: [],
    bcaReports: [sampleOlder, sampleNewer],
    goal: 'muscle',
    unit: 'kg',
    timeZone: 'Asia/Kolkata',
    isRest: false,
    now: Date.parse('2026-11-16T08:00:00Z'),
  });
  assert.match(coachContext.text, /Latest BCA report \(2026-11-15, InBody 270\)/);
  assert.match(coachContext.text, /Change since 2026-10-01/);
});

test('formatBcaMetricValue and formatBcaDelta format units cleanly', () => {
  assert.equal(formatBcaMetricValue(75.2, { decimals: 1, unit: 'kg' }), '75.2 kg');
  assert.equal(formatBcaMetricValue(19, { decimals: 1, unit: '%' }), '19.0%');
  assert.equal(formatBcaMetricValue(81, { decimals: 0, unit: '/100' }), '81/100');
  assert.equal(formatBcaMetricValue(undefined, { decimals: 1, unit: 'kg' }), '—');
  assert.equal(formatBcaDelta(1.2, 1, 'kg'), '+1.2 kg');
  assert.equal(formatBcaDelta(-3, 1, '%'), '-3.0%');
});
