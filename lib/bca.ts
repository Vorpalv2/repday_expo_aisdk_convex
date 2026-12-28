import { z } from 'zod';
import type { WorkoutRecord } from '../backend/contracts';

export const BCA_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const optionalNumber = (min: number, max: number) =>
  z.number().finite().min(min).max(max).optional();

export const bcaSegmentalLeanSchema = z
  .object({
    leftArmKg: optionalNumber(0.3, 30),
    rightArmKg: optionalNumber(0.3, 30),
    trunkKg: optionalNumber(5, 100),
    leftLegKg: optionalNumber(1, 50),
    rightLegKg: optionalNumber(1, 50),
  })
  .strict();

export const bcaMetricsSchema = z
  .object({
    weightKg: z.number().finite().min(20).max(350),
    skeletalMuscleMassKg: optionalNumber(5, 120),
    bodyFatMassKg: optionalNumber(1, 200),
    bodyFatPercent: optionalNumber(2, 75),
    bmi: optionalNumber(10, 80),
    bmrKcal: optionalNumber(500, 6000),
    visceralFatLevel: optionalNumber(1, 40),
    totalBodyWaterL: optionalNumber(10, 120),
    proteinKg: optionalNumber(2, 40),
    mineralKg: optionalNumber(0.5, 15),
    inBodyScore: optionalNumber(1, 120),
    segmentalLean: bcaSegmentalLeanSchema.optional(),
  })
  .strict();

export const bcaReportInputSchema = z.object({
  reportDate: z.string().regex(BCA_DATE_PATTERN, 'Use YYYY-MM-DD date format.'),
  machineBrand: z.string().trim().max(60).optional(),
  metrics: bcaMetricsSchema,
  notes: z.string().trim().max(500).optional(),
  source: z.enum(['scan', 'manual']),
});

export const bcaParseResponseSchema = z.object({
  reportDate: z.string().regex(BCA_DATE_PATTERN).optional(),
  machineBrand: z.string().trim().max(60).optional(),
  metrics: bcaMetricsSchema,
  lowConfidenceFields: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
});

export type BcaSegmentalLean = z.infer<typeof bcaSegmentalLeanSchema>;
export type BcaMetrics = z.infer<typeof bcaMetricsSchema>;
export type BcaReportInput = z.infer<typeof bcaReportInputSchema>;
export type BcaParseResult = z.infer<typeof bcaParseResponseSchema>;

export interface BcaReport {
  id: string;
  version: 1;
  reportDate: string;
  machineBrand?: string;
  metrics: BcaMetrics;
  notes?: string;
  source: 'scan' | 'manual';
  createdAt: number;
  updatedAt: number;
}

export const BCA_METRIC_KEYS = [
  'weightKg',
  'skeletalMuscleMassKg',
  'bodyFatMassKg',
  'bodyFatPercent',
  'bmi',
  'bmrKcal',
  'visceralFatLevel',
  'totalBodyWaterL',
  'proteinKg',
  'mineralKg',
  'inBodyScore',
] as const;

export type BcaScalarMetricKey = (typeof BCA_METRIC_KEYS)[number];

export interface BcaMetricMeta {
  key: BcaScalarMetricKey;
  label: string;
  shortLabel: string;
  unit: string;
  decimals: number;
  /** 'higher' = green when up (muscle, BMR, score), 'lower' = green when down (fat, visceral), 'neutral' = info blue */
  trendPreference: 'higher' | 'lower' | 'neutral';
}

export const BCA_METRIC_META: BcaMetricMeta[] = [
  { key: 'weightKg', label: 'Weight', shortLabel: 'Weight', unit: 'kg', decimals: 1, trendPreference: 'neutral' },
  { key: 'skeletalMuscleMassKg', label: 'Skeletal Muscle Mass', shortLabel: 'Muscle (SMM)', unit: 'kg', decimals: 1, trendPreference: 'higher' },
  { key: 'bodyFatPercent', label: 'Body Fat %', shortLabel: 'Body Fat', unit: '%', decimals: 1, trendPreference: 'lower' },
  { key: 'bodyFatMassKg', label: 'Body Fat Mass', shortLabel: 'Fat Mass', unit: 'kg', decimals: 1, trendPreference: 'lower' },
  { key: 'visceralFatLevel', label: 'Visceral Fat Level', shortLabel: 'Visceral Fat', unit: 'lvl', decimals: 0, trendPreference: 'lower' },
  { key: 'bmrKcal', label: 'Basal Metabolic Rate', shortLabel: 'BMR', unit: 'kcal', decimals: 0, trendPreference: 'higher' },
  { key: 'bmi', label: 'BMI', shortLabel: 'BMI', unit: '', decimals: 1, trendPreference: 'neutral' },
  { key: 'totalBodyWaterL', label: 'Total Body Water', shortLabel: 'Body Water', unit: 'L', decimals: 1, trendPreference: 'neutral' },
  { key: 'proteinKg', label: 'Protein', shortLabel: 'Protein', unit: 'kg', decimals: 1, trendPreference: 'higher' },
  { key: 'mineralKg', label: 'Minerals', shortLabel: 'Minerals', unit: 'kg', decimals: 2, trendPreference: 'neutral' },
  { key: 'inBodyScore', label: 'InBody / Fitness Score', shortLabel: 'Score', unit: '/100', decimals: 0, trendPreference: 'higher' },
];

export const bcaId = () => `bca_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;

export function todayDateKey(now = Date.now(), timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', timeZone ? { timeZone } : undefined).format(now);
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

export function cleanOptionalMetrics(raw: Record<string, unknown>): BcaMetrics | null {
  const out: Record<string, unknown> = {};
  for (const key of BCA_METRIC_KEYS) {
    const val = raw[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      out[key] = Math.round(val * 100) / 100;
    }
  }
  if (raw.segmentalLean && typeof raw.segmentalLean === 'object' && !Array.isArray(raw.segmentalLean)) {
    const segRaw = raw.segmentalLean as Record<string, unknown>;
    const seg: Record<string, number> = {};
    for (const sk of ['leftArmKg', 'rightArmKg', 'trunkKg', 'leftLegKg', 'rightLegKg'] as const) {
      const sv = segRaw[sk];
      if (typeof sv === 'number' && Number.isFinite(sv)) {
        seg[sk] = Math.round(sv * 100) / 100;
      }
    }
    if (Object.keys(seg).length > 0) {
      out.segmentalLean = seg;
    }
  }
  const parsed = bcaMetricsSchema.safeParse(out);
  return parsed.success ? parsed.data : null;
}

export function encodeBcaReport(report: BcaReport): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    version: 1,
    reportDate: report.reportDate,
    metrics: report.metrics,
    source: report.source,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
  };
  if (report.machineBrand?.trim()) {
    payload.machineBrand = report.machineBrand.trim().slice(0, 60);
  }
  if (report.notes?.trim()) {
    payload.notes = report.notes.trim().slice(0, 500);
  }
  return payload;
}

export function decodeBcaReport(id: string, value: unknown): BcaReport | null {
  if (!id || !value || typeof value !== 'object') return null;
  const data = value as Record<string, unknown>;
  if (data.version !== 1) return null;
  if (typeof data.reportDate !== 'string' || !BCA_DATE_PATTERN.test(data.reportDate)) return null;
  if (data.source !== 'scan' && data.source !== 'manual') return null;
  if (typeof data.createdAt !== 'number' || !Number.isFinite(data.createdAt) || data.createdAt <= 0) return null;
  if (typeof data.updatedAt !== 'number' || !Number.isFinite(data.updatedAt) || data.updatedAt < data.createdAt) return null;
  if (!data.metrics || typeof data.metrics !== 'object') return null;

  const metrics = cleanOptionalMetrics(data.metrics as Record<string, unknown>);
  if (!metrics) return null;

  const machineBrand =
    typeof data.machineBrand === 'string' && data.machineBrand.trim()
      ? data.machineBrand.trim().slice(0, 60)
      : undefined;
  const notes =
    typeof data.notes === 'string' && data.notes.trim()
      ? data.notes.trim().slice(0, 500)
      : undefined;

  return {
    id,
    version: 1,
    reportDate: data.reportDate,
    ...(machineBrand ? { machineBrand } : {}),
    metrics,
    ...(notes ? { notes } : {}),
    source: data.source,
    createdAt: data.createdAt,
    updatedAt: data.updatedAt,
  };
}

export function sortBcaReportsNewestFirst(reports: BcaReport[]): BcaReport[] {
  return [...reports].sort((a, b) => {
    const byDate = b.reportDate.localeCompare(a.reportDate);
    if (byDate !== 0) return byDate;
    return b.createdAt - a.createdAt;
  });
}

export interface BcaMetricDelta {
  key: BcaScalarMetricKey;
  label: string;
  shortLabel: string;
  unit: string;
  older: number;
  newer: number;
  delta: number;
  trendPreference: 'higher' | 'lower' | 'neutral';
  sentiment: 'positive' | 'negative' | 'neutral';
}

export function daysBetweenDateKeys(olderDate: string, newerDate: string): number {
  const a = Date.parse(`${olderDate}T00:00:00Z`);
  const b = Date.parse(`${newerDate}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

export function compareBcaMetrics(older: BcaReport, newer: BcaReport): {
  daysApart: number;
  deltas: BcaMetricDelta[];
} {
  const deltas: BcaMetricDelta[] = [];
  for (const meta of BCA_METRIC_META) {
    const vOld = older.metrics[meta.key];
    const vNew = newer.metrics[meta.key];
    if (typeof vOld !== 'number' || typeof vNew !== 'number') continue;
    const rawDelta = vNew - vOld;
    const factor = Math.pow(10, meta.decimals);
    const delta = Math.round(rawDelta * factor) / factor;
    let sentiment: 'positive' | 'negative' | 'neutral' = 'neutral';
    if (Math.abs(delta) >= 1 / factor) {
      if (meta.trendPreference === 'higher') sentiment = delta > 0 ? 'positive' : 'negative';
      else if (meta.trendPreference === 'lower') sentiment = delta < 0 ? 'positive' : 'negative';
    }
    deltas.push({
      key: meta.key,
      label: meta.label,
      shortLabel: meta.shortLabel,
      unit: meta.unit,
      older: vOld,
      newer: vNew,
      delta,
      trendPreference: meta.trendPreference,
      sentiment,
    });
  }
  return {
    daysApart: daysBetweenDateKeys(older.reportDate, newer.reportDate),
    deltas,
  };
}

export interface BcaWorkoutWindowSummary {
  fromDate: string;
  toDate: string;
  workoutCount: number;
  totalSets: number;
  totalVolumeKg: number;
  totalMinutes: number;
  splitBreakdown: Array<{ name: string; count: number }>;
}

export function summarizeWorkoutsInWindow(
  history: WorkoutRecord[],
  fromDate: string,
  toDate: string,
  timeZone = 'UTC',
): BcaWorkoutWindowSummary {
  const [startDate, endDate] = fromDate <= toDate ? [fromDate, toDate] : [toDate, fromDate];
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone });
  const splitCounts = new Map<string, number>();

  let workoutCount = 0;
  let totalSets = 0;
  let totalVolumeKg = 0;
  let totalDurationSec = 0;

  for (const item of history) {
    let dayKey: string;
    try {
      dayKey = formatter.format(item.startedAt);
    } catch {
      dayKey = new Date(item.startedAt).toISOString().slice(0, 10);
    }
    if (dayKey < startDate || dayKey > endDate) continue;
    workoutCount += 1;
    totalSets += Math.max(0, Math.round(item.sets || 0));
    totalVolumeKg += Math.max(0, item.volume || 0);
    totalDurationSec += Math.max(0, item.duration || 0);
    const name = (item.name || 'Workout').trim().slice(0, 48);
    splitCounts.set(name, (splitCounts.get(name) || 0) + 1);
  }

  const splitBreakdown = [...splitCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 6);

  return {
    fromDate: startDate,
    toDate: endDate,
    workoutCount,
    totalSets,
    totalVolumeKg: Math.round(totalVolumeKg),
    totalMinutes: Math.round(totalDurationSec / 60),
    splitBreakdown,
  };
}

export function formatBcaMetricValue(
  value: number | undefined,
  meta: Pick<BcaMetricMeta, 'decimals' | 'unit'>,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const num = value.toFixed(meta.decimals);
  return meta.unit ? `${num}${meta.unit.startsWith('/') || meta.unit === '%' ? '' : ' '}${meta.unit}` : num;
}

export function formatBcaDelta(delta: number, decimals: number, unit: string): string {
  const sign = delta > 0 ? '+' : '';
  const num = delta.toFixed(decimals);
  return unit ? `${sign}${num}${unit.startsWith('/') || unit === '%' ? '' : ' '}${unit}` : `${sign}${num}`;
}

export function formatBcaCoachContext(reports: BcaReport[]): string {
  if (!reports.length) return '';
  const sorted = sortBcaReportsNewestFirst(reports);
  const latest = sorted[0];
  const parts: string[] = [`${latest.metrics.weightKg.toFixed(1)} kg`];
  if (typeof latest.metrics.bodyFatPercent === 'number') parts.push(`${latest.metrics.bodyFatPercent.toFixed(1)}% body fat`);
  if (typeof latest.metrics.skeletalMuscleMassKg === 'number') parts.push(`${latest.metrics.skeletalMuscleMassKg.toFixed(1)} kg SMM`);
  if (typeof latest.metrics.visceralFatLevel === 'number') parts.push(`visceral fat lvl ${latest.metrics.visceralFatLevel}`);
  if (typeof latest.metrics.bmrKcal === 'number') parts.push(`BMR ${Math.round(latest.metrics.bmrKcal)} kcal`);

  const lines = [`Latest BCA report (${latest.reportDate}${latest.machineBrand ? `, ${latest.machineBrand}` : ''}): ${parts.join(' · ')}`];

  if (sorted.length >= 2) {
    const prev = sorted[1];
    const { daysApart, deltas } = compareBcaMetrics(prev, latest);
    const keyDeltas = deltas
      .filter((d) => ['weightKg', 'skeletalMuscleMassKg', 'bodyFatPercent', 'bodyFatMassKg', 'visceralFatLevel'].includes(d.key))
      .map((d) => `${d.shortLabel} ${formatBcaDelta(d.delta, d.key === 'visceralFatLevel' ? 0 : 1, d.unit)}`);
    if (keyDeltas.length > 0) {
      lines.push(`Change since ${prev.reportDate} (${daysApart}d): ${keyDeltas.join(', ')}`);
    }
  }
  return lines.join('\n');
}
