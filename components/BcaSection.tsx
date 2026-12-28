import React, { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { compareBcaReportsWithAI, parseBcaReportImage } from '../backend/ai';
import { deleteBcaReport, listBcaReports, saveBcaReport } from '../backend/firebase/bcaReports';
import type { TrainingGoal, WeightUnit, WorkoutRecord } from '../backend/contracts';
import {
  BCA_DATE_PATTERN,
  BCA_METRIC_META,
  bcaId,
  cleanOptionalMetrics,
  compareBcaMetrics,
  formatBcaDelta,
  formatBcaMetricValue,
  sortBcaReportsNewestFirst,
  summarizeWorkoutsInWindow,
  todayDateKey,
  type BcaReport,
  type BcaScalarMetricKey,
} from '../lib/bca';
import { pickWebImageFile, prepareBcaImageFile } from '../lib/bcaImagePrep';
import { coachBlocks } from '../lib/coachConversation';

export type BcaPalette = {
  bg: string;
  ink: string;
  muted: string;
  blue: string;
  surface: string;
  surfaceAlt: string;
  line: string;
  button: string;
  buttonText: string;
};

type FormDraft = {
  id: string;
  createdAt: number;
  source: 'scan' | 'manual';
  reportDate: string;
  machineBrand: string;
  notes: string;
  fields: Record<BcaScalarMetricKey, string>;
  segmental: {
    leftArmKg: string;
    rightArmKg: string;
    trunkKg: string;
    leftLegKg: string;
    rightLegKg: string;
  };
};

const EMPTY_FIELDS: Record<BcaScalarMetricKey, string> = {
  weightKg: '',
  skeletalMuscleMassKg: '',
  bodyFatMassKg: '',
  bodyFatPercent: '',
  bmi: '',
  bmrKcal: '',
  visceralFatLevel: '',
  totalBodyWaterL: '',
  proteinKg: '',
  mineralKg: '',
  inBodyScore: '',
};

const EMPTY_SEGMENTAL = {
  leftArmKg: '',
  rightArmKg: '',
  trunkKg: '',
  leftLegKg: '',
  rightLegKg: '',
};

const GOLD_BG = '#e8bd57';
const GOLD_INK = '#211b0e';
const POSITIVE_COLOR = '#16a34a';
const NEGATIVE_COLOR = '#d94e4e';
const AMBER_BORDER = '#f59e0b';
const AMBER_BG = 'rgba(245, 158, 11, 0.12)';

function reportToDraft(report: BcaReport): FormDraft {
  const fields = { ...EMPTY_FIELDS };
  for (const meta of BCA_METRIC_META) {
    const val = report.metrics[meta.key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      fields[meta.key] = String(val);
    }
  }
  const seg = report.metrics.segmentalLean;
  return {
    id: report.id,
    createdAt: report.createdAt,
    source: report.source,
    reportDate: report.reportDate,
    machineBrand: report.machineBrand || '',
    notes: report.notes || '',
    fields,
    segmental: {
      leftArmKg: typeof seg?.leftArmKg === 'number' ? String(seg.leftArmKg) : '',
      rightArmKg: typeof seg?.rightArmKg === 'number' ? String(seg.rightArmKg) : '',
      trunkKg: typeof seg?.trunkKg === 'number' ? String(seg.trunkKg) : '',
      leftLegKg: typeof seg?.leftLegKg === 'number' ? String(seg.leftLegKg) : '',
      rightLegKg: typeof seg?.rightLegKg === 'number' ? String(seg.rightLegKg) : '',
    },
  };
}

function emptyDraft(timeZone: string): FormDraft {
  return {
    id: bcaId(),
    createdAt: 0,
    source: 'manual',
    reportDate: todayDateKey(Date.now(), timeZone),
    machineBrand: '',
    notes: '',
    fields: { ...EMPTY_FIELDS },
    segmental: { ...EMPTY_SEGMENTAL },
  };
}

function parseOptionalFloat(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned) return undefined;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

function formatDateLabel(dateKey: string): string {
  const parsed = Date.parse(`${dateKey}T12:00:00Z`);
  if (!Number.isFinite(parsed)) return dateKey;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}

function InlineMarkdown({ text, color }: { text: string; color: string }) {
  return (
    <Text>
      {text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, index) => (
        <Text
          key={index}
          style={{
            color,
            fontWeight: part.startsWith('**') ? '800' : part.startsWith('`') ? '700' : undefined,
          }}
        >
          {part.startsWith('**')
            ? part.slice(2, -2)
            : part.startsWith('`')
              ? part.slice(1, -1)
              : part}
        </Text>
      ))}
    </Text>
  );
}

export function BcaSection({
  uid,
  palette,
  history,
  onLoadHistoryRange,
  goal,
  unit,
  timeZone,
  hasPlusAccess,
  requirePlus,
  reports,
  synced,
  onSyncComplete,
  onMutateReports,
  onToast,
}: {
  uid: string;
  palette: BcaPalette;
  history: WorkoutRecord[];
  onLoadHistoryRange?: (start: number, end: number) => Promise<void>;
  goal: TrainingGoal;
  unit: WeightUnit;
  timeZone: string;
  hasPlusAccess: boolean;
  requirePlus: () => Promise<boolean>;
  reports: BcaReport[];
  synced: boolean;
  onSyncComplete: (fetched: BcaReport[]) => void;
  onMutateReports: (next: BcaReport[]) => void;
  onToast: (message: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');

  // Modal state
  const [reportsModalOpen, setReportsModalOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingExisting, setEditingExisting] = useState(false);
  const [draft, setDraft] = useState<FormDraft>(() => emptyDraft(timeZone));
  const [lowConfidence, setLowConfidence] = useState<string[]>([]);
  const [segmentalOpen, setSegmentalOpen] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');

  const [detailReport, setDetailReport] = useState<BcaReport | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [compareOpen, setCompareOpen] = useState(false);
  const [olderId, setOlderId] = useState('');
  const [newerId, setNewerId] = useState('');
  const [pickingSlot, setPickingSlot] = useState<'older' | 'newer' | null>(null);
  const [windowLoading, setWindowLoading] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState('');
  const [aiSummary, setAiSummary] = useState('');

  const sortedReports = useMemo(() => sortBcaReportsNewestFirst(reports), [reports]);
  const latest = sortedReports[0] ?? null;
  const previous = sortedReports[1] ?? null;

  const latestComparison = useMemo(
    () => (latest && previous ? compareBcaMetrics(previous, latest) : null),
    [latest, previous],
  );

  // On-demand Firestore fetch: only runs when user taps "Show saved reports" AND local cache is missing/stale
  const syncReportsIfNeeded = async (forceRefresh = false) => {
    if (loading) return;
    if (synced && !forceRefresh) return;
    setLoading(true);
    setLoadError('');
    try {
      const items = await listBcaReports(uid);
      onSyncComplete(items);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Could not load BCA reports.');
    } finally {
      setLoading(false);
    }
  };

  const openSavedReports = (forceRefresh = false) => {
    setReportsModalOpen(true);
    void syncReportsIfNeeded(forceRefresh);
  };

  const openNewManual = () => {
    setReportsModalOpen(false);
    setEditingExisting(false);
    setDraft(emptyDraft(timeZone));
    setLowConfidence([]);
    setSegmentalOpen(false);
    setFormError('');
    setEditorOpen(true);
  };

  const runPhotoScan = async (openModalIfClosed: boolean) => {
    if (!(await requirePlus())) return;
    if (openModalIfClosed) setReportsModalOpen(false);
    if (Platform.OS !== 'web') {
      onToast('Photo scanning is available on web. Enter your metrics manually here.');
      if (openModalIfClosed) {
        setEditingExisting(false);
        setDraft(emptyDraft(timeZone));
        setLowConfidence([]);
        setFormError('');
        setEditorOpen(true);
      }
      return;
    }

    const file = await pickWebImageFile();
    if (!file) return;

    if (openModalIfClosed) {
      setEditingExisting(false);
      setDraft(emptyDraft(timeZone));
      setLowConfidence([]);
      setFormError('');
      setEditorOpen(true);
    }

    setScanning(true);
    setFormError('');
    try {
      const prepared = await prepareBcaImageFile(file);
      const extracted = await parseBcaReportImage(prepared.dataUrl);

      const fields = { ...EMPTY_FIELDS };
      for (const meta of BCA_METRIC_META) {
        const val = extracted.metrics[meta.key];
        if (typeof val === 'number' && Number.isFinite(val)) {
          fields[meta.key] = String(val);
        }
      }
      const seg = extracted.metrics.segmentalLean;
      const hasSeg = Boolean(seg && Object.keys(seg).length > 0);
      setSegmentalOpen(hasSeg);
      setLowConfidence(extracted.lowConfidenceFields || []);
      setDraft((prev) => ({
        ...prev,
        source: 'scan',
        reportDate: extracted.reportDate || prev.reportDate || todayDateKey(Date.now(), timeZone),
        machineBrand: extracted.machineBrand || prev.machineBrand,
        fields,
        segmental: {
          leftArmKg: typeof seg?.leftArmKg === 'number' ? String(seg.leftArmKg) : '',
          rightArmKg: typeof seg?.rightArmKg === 'number' ? String(seg.rightArmKg) : '',
          trunkKg: typeof seg?.trunkKg === 'number' ? String(seg.trunkKg) : '',
          leftLegKg: typeof seg?.leftLegKg === 'number' ? String(seg.leftLegKg) : '',
          rightLegKg: typeof seg?.rightLegKg === 'number' ? String(seg.rightLegKg) : '',
        },
      }));
      onToast(
        extracted.lowConfidenceFields?.length
          ? 'Scan complete — verify highlighted fields before saving.'
          : 'Scan complete — review and save your digital report.',
      );
    } catch (err) {
      setFormError(
        err instanceof Error
          ? err.message
          : 'Could not scan that photo. You can still type the numbers below.',
      );
    } finally {
      setScanning(false);
    }
  };

  const openEditReport = (report: BcaReport) => {
    setDetailReport(null);
    setEditingExisting(true);
    setDraft(reportToDraft(report));
    setLowConfidence([]);
    setSegmentalOpen(Boolean(report.metrics.segmentalLean));
    setFormError('');
    setEditorOpen(true);
  };

  const handleSave = async () => {
    if (saving) return;

    const dateTrimmed = draft.reportDate.trim();
    if (!BCA_DATE_PATTERN.test(dateTrimmed)) {
      setFormError('Enter a valid report date in YYYY-MM-DD format (e.g. 2026-12-28).');
      return;
    }

    const rawMetrics: Record<string, unknown> = {};
    for (const meta of BCA_METRIC_META) {
      const parsedVal = parseOptionalFloat(draft.fields[meta.key]);
      if (parsedVal !== undefined) rawMetrics[meta.key] = parsedVal;
    }

    const segRaw: Record<string, number> = {};
    for (const key of ['leftArmKg', 'rightArmKg', 'trunkKg', 'leftLegKg', 'rightLegKg'] as const) {
      const val = parseOptionalFloat(draft.segmental[key]);
      if (val !== undefined) segRaw[key] = val;
    }
    if (Object.keys(segRaw).length > 0) {
      rawMetrics.segmentalLean = segRaw;
    }

    const cleaned = cleanOptionalMetrics(rawMetrics);
    if (!cleaned) {
      setFormError('Enter a valid weight (20–350 kg) and make sure optional values are realistic.');
      return;
    }

    setSaving(true);
    setFormError('');
    try {
      const now = Date.now();
      const toSave: BcaReport = {
        id: draft.id,
        version: 1,
        reportDate: dateTrimmed,
        ...(draft.machineBrand.trim() ? { machineBrand: draft.machineBrand.trim().slice(0, 60) } : {}),
        metrics: cleaned,
        ...(draft.notes.trim() ? { notes: draft.notes.trim().slice(0, 500) } : {}),
        source: draft.source,
        createdAt: draft.createdAt || now,
        updatedAt: now,
      };
      const saved = await saveBcaReport(uid, toSave);
      const next = sortBcaReportsNewestFirst([
        ...reports.filter((item) => item.id !== saved.id),
        saved,
      ]);
      onMutateReports(next);
      setEditorOpen(false);
      onToast(editingExisting ? 'BCA report updated.' : 'Digital BCA card saved.');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Could not save BCA report.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (reportId: string) => {
    if (deleting) return;
    setDeleting(true);
    try {
      await deleteBcaReport(uid, reportId);
      const next = reports.filter((item) => item.id !== reportId);
      onMutateReports(next);
      setConfirmDeleteId(null);
      setDetailReport(null);
      onToast('BCA report deleted.');
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete report.');
    } finally {
      setDeleting(false);
    }
  };

  const openCompare = (preferredNewer?: BcaReport) => {
    if (sortedReports.length < 2) return;
    const newest = preferredNewer ?? sortedReports[0];
    const olderCandidate =
      sortedReports.find((r) => r.id !== newest.id && r.reportDate <= newest.reportDate) ??
      sortedReports.find((r) => r.id !== newest.id)!;
    setReportsModalOpen(false);
    setDetailReport(null);
    setNewerId(newest.id);
    setOlderId(olderCandidate.id);
    setPickingSlot(null);
    setAiSummary('');
    setAiError('');
    setCompareOpen(true);
  };

  const selectedOlder = sortedReports.find((r) => r.id === olderId) ?? sortedReports[1] ?? null;
  const selectedNewer = sortedReports.find((r) => r.id === newerId) ?? sortedReports[0] ?? null;

  const activeCompare = useMemo(() => {
    if (!selectedOlder || !selectedNewer) return null;
    const [first, second] =
      selectedOlder.reportDate <= selectedNewer.reportDate
        ? [selectedOlder, selectedNewer]
        : [selectedNewer, selectedOlder];
    const comparison = compareBcaMetrics(first, second);
    const workouts = summarizeWorkoutsInWindow(history, first.reportDate, second.reportDate, timeZone);
    return { older: first, newer: second, ...comparison, workouts };
  }, [selectedOlder, selectedNewer, history, timeZone]);

  // Auto-load Firestore workouts spanning the selected BCA comparison window (cached per range).
  const compareFromDate = activeCompare?.older.reportDate ?? null;
  const compareToDate = activeCompare?.newer.reportDate ?? null;
  useEffect(() => {
    if (!compareOpen || !compareFromDate || !compareToDate || !onLoadHistoryRange) return;
    const startMs = Date.parse(`${compareFromDate}T00:00:00Z`) - 86_400_000;
    const endMs = Date.parse(`${compareToDate}T00:00:00Z`) + 2 * 86_400_000;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return;
    let alive = true;
    setWindowLoading(true);
    void onLoadHistoryRange(startMs, endMs)
      .catch(() => {})
      .finally(() => {
        if (alive) setWindowLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [compareOpen, compareFromDate, compareToDate, onLoadHistoryRange]);

  const runAiComparison = async () => {
    if (!activeCompare || aiBusy) return;
    if (!(await requirePlus())) return;
    setAiBusy(true);
    setAiError('');
    try {
      const result = await compareBcaReportsWithAI({
        olderReport: activeCompare.older,
        newerReport: activeCompare.newer,
        workoutSummary: activeCompare.workouts,
        goal,
      });
      setAiSummary(result.summary);
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Could not generate AI comparison.');
    } finally {
      setAiBusy(false);
    }
  };

  const deltaColor = (sentiment: 'positive' | 'negative' | 'neutral') =>
    sentiment === 'positive'
      ? POSITIVE_COLOR
      : sentiment === 'negative'
        ? NEGATIVE_COLOR
        : palette.blue;

  const isLowConfidence = (key: string) => lowConfidence.includes(key);

  const selectReportForSlot = (which: 'older' | 'newer', reportId: string) => {
    if (!activeCompare) return;
    const currentFromId = activeCompare.older.id;
    const currentToId = activeCompare.newer.id;

    if (which === 'older') {
      if (reportId === currentFromId) {
        setPickingSlot(null);
        return;
      }
      if (reportId === currentToId) {
        // Swap FROM and TO
        setOlderId(currentToId);
        setNewerId(currentFromId);
      } else {
        setOlderId(reportId);
        setNewerId(currentToId);
      }
    } else {
      if (reportId === currentToId) {
        setPickingSlot(null);
        return;
      }
      if (reportId === currentFromId) {
        setOlderId(currentToId);
        setNewerId(currentFromId);
      } else {
        setOlderId(currentFromId);
        setNewerId(reportId);
      }
    }
    setAiSummary('');
    setAiError('');
    setPickingSlot(null);
  };

  const convertWeightText = (kg: number) =>
    unit === 'lb' ? `${(kg * 2.20462).toFixed(1)} lb` : `${kg.toFixed(1)} kg`;

  return (
    <View style={{ marginTop: 10, marginBottom: 6 }}>
      {/* Compact Zero-Read Progress Card */}
      <View
        style={[
          styles.card,
          { backgroundColor: palette.surface, borderColor: palette.line },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={[styles.eyebrow, { color: palette.muted }]}>BODY COMPOSITION (BCA)</Text>
            <Text style={[styles.cardHeading, { color: palette.ink }]}>
              Digital BCA Reports
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Enter BCA report manually"
              onPress={() => openNewManual()}
              style={[styles.smallBtn, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}
            >
              <Text style={[styles.smallBtnText, { color: palette.ink }]}>Manual</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={hasPlusAccess ? 'Scan BCA report with AI' : 'AI photo scan, Repday Plus required'}
              onPress={() => void runPhotoScan(true)}
              style={[
                styles.smallBtn,
                hasPlusAccess
                  ? { backgroundColor: palette.button, borderColor: palette.button }
                  : { backgroundColor: GOLD_BG, borderColor: GOLD_BG },
              ]}
            >
              <Text
                style={[
                  styles.smallBtnText,
                  { color: hasPlusAccess ? palette.buttonText : GOLD_INK },
                ]}
              >
                {hasPlusAccess ? '+ Scan' : '+ Scan · PLUS'}
              </Text>
            </Pressable>
          </View>
        </View>

        <Text style={{ fontSize: 13, lineHeight: 19, color: palette.muted, marginTop: 8 }}>
          {synced && latest
            ? `${sortedReports.length} saved ${sortedReports.length === 1 ? 'report' : 'reports'} · Latest ${formatDateLabel(latest.reportDate)} (${convertWeightText(latest.metrics.weightKg)}${typeof latest.metrics.bodyFatPercent === 'number' ? ` · ${latest.metrics.bodyFatPercent.toFixed(1)}% BF` : ''})`
            : 'View your digital BCA cards, track muscle & fat shifts, and compare against your workouts.'}
        </Text>

        <View style={{ flexDirection: 'row', gap: 8, marginTop: 12 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Show saved BCA reports"
            onPress={() => openSavedReports(false)}
            style={[
              styles.secondaryAction,
              {
                backgroundColor: palette.surfaceAlt,
                borderColor: palette.line,
                flex: 1,
                flexDirection: 'row',
                gap: 6,
              },
            ]}
          >
            <Text style={[styles.secondaryActionText, { color: palette.ink }]}>
              {synced && sortedReports.length > 0
                ? `Show saved reports (${sortedReports.length})`
                : 'Show saved reports'}
            </Text>
            <Text style={{ fontSize: 14, fontWeight: '800', color: palette.blue }}>›</Text>
          </Pressable>
          {synced && sortedReports.length >= 2 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Compare two BCA reports"
              onPress={() => openCompare()}
              style={[
                styles.secondaryAction,
                {
                  backgroundColor: palette.surfaceAlt,
                  borderColor: palette.line,
                  paddingHorizontal: 14,
                },
              ]}
            >
              <Text style={[styles.secondaryActionText, { color: palette.blue }]}>Compare</Text>
            </Pressable>
          )}
        </View>
      </View>

      {/* ====================================================================
          MODAL 0: SAVED BCA REPORTS POPUP (LAZY-LOADED + REVISION CACHED)
         ==================================================================== */}
      <Modal
        visible={reportsModalOpen}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setReportsModalOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close saved BCA reports"
            onPress={() => setReportsModalOpen(false)}
            style={StyleSheet.absoluteFill}
          />
          <View
            accessibilityViewIsModal
            style={[
              styles.modalSheet,
              { backgroundColor: palette.surface, borderColor: palette.line },
            ]}
          >
            <View style={styles.modalHead}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.eyebrow, { color: palette.blue }]}>BODY COMPOSITION (BCA)</Text>
                <Text style={[styles.modalTitle, { color: palette.ink }]}>
                  {latest ? `Saved Reports (${sortedReports.length})` : 'Saved BCA Reports'}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Refresh saved BCA reports from cloud"
                  disabled={loading}
                  onPress={() => void syncReportsIfNeeded(true)}
                  style={[styles.closeBtn, { backgroundColor: palette.surfaceAlt, opacity: loading ? 0.5 : 1 }]}
                >
                  <Text style={{ fontSize: 16, fontWeight: '800', color: palette.blue }}>↻</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Close"
                  onPress={() => setReportsModalOpen(false)}
                  style={[styles.closeBtn, { backgroundColor: palette.surfaceAlt }]}
                >
                  <Text style={{ fontSize: 20, fontWeight: '700', color: palette.ink }}>×</Text>
                </Pressable>
              </View>
            </View>

            <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 12, paddingBottom: 14 }}>
              {loading && sortedReports.length === 0 ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 16 }}>
                  <ActivityIndicator size="small" color={palette.blue} />
                  <Text style={{ fontSize: 13, color: palette.muted }}>Loading saved BCA reports…</Text>
                </View>
              ) : loadError ? (
                <View style={{ gap: 10, paddingVertical: 8 }}>
                  <Text style={{ fontSize: 13, color: NEGATIVE_COLOR }}>{loadError}</Text>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => void syncReportsIfNeeded(true)}
                    style={[styles.secondaryAction, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}
                  >
                    <Text style={[styles.secondaryActionText, { color: palette.blue }]}>Retry</Text>
                  </Pressable>
                </View>
              ) : !latest ? (
                <View style={{ gap: 12, paddingVertical: 6 }}>
                  <Text style={{ fontSize: 13, lineHeight: 19, color: palette.muted }}>
                    No BCA reports saved yet. Turn gym InBody, Tanita, or Cult printouts into clean
                    digital cards and compare body composition shifts against your Repday workouts.
                  </Text>
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={hasPlusAccess ? 'Scan BCA photo with AI' : 'Scan BCA photo with AI, Repday Plus required'}
                      onPress={() => void runPhotoScan(true)}
                      style={[
                        styles.primaryAction,
                        {
                          backgroundColor: hasPlusAccess ? palette.button : GOLD_BG,
                          flex: 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.primaryActionText,
                          { color: hasPlusAccess ? palette.buttonText : GOLD_INK },
                        ]}
                      >
                        {hasPlusAccess ? 'Scan BCA photo' : 'Scan photo · PLUS'}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => openNewManual()}
                      style={[
                        styles.secondaryAction,
                        { backgroundColor: palette.surfaceAlt, borderColor: palette.line, flex: 1 },
                      ]}
                    >
                      <Text style={[styles.secondaryActionText, { color: palette.ink }]}>
                        Enter manually
                      </Text>
                    </Pressable>
                  </View>
                  <Text style={{ fontSize: 11, color: palette.muted }}>
                    Privacy first: raw photos are discarded after scanning—only your confirmed numbers are saved.
                  </Text>
                </View>
              ) : (
                <>
                  {/* 3 Hero Metrics */}
                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    {(
                      [
                        { key: 'weightKg', label: 'Weight' },
                        { key: 'skeletalMuscleMassKg', label: 'Muscle (SMM)' },
                        { key: 'bodyFatPercent', label: 'Body Fat' },
                      ] as const
                    ).map(({ key, label }) => {
                      const meta = BCA_METRIC_META.find((m) => m.key === key)!;
                      const val = latest.metrics[key];
                      const d = latestComparison?.deltas.find((x) => x.key === key);
                      const formattedVal =
                        key === 'weightKg' && typeof val === 'number'
                          ? convertWeightText(val)
                          : formatBcaMetricValue(val, meta);
                      return (
                        <View
                          key={key}
                          style={[
                            styles.metricBox,
                            { backgroundColor: palette.surfaceAlt, borderColor: palette.line },
                          ]}
                        >
                          <Text numberOfLines={1} style={[styles.metricLabel, { color: palette.muted }]}>
                            {label}
                          </Text>
                          <Text numberOfLines={1} style={[styles.metricValue, { color: palette.ink }]}>
                            {formattedVal}
                          </Text>
                          {d ? (
                            <Text
                              numberOfLines={1}
                              style={{
                                marginTop: 3,
                                fontSize: 11,
                                fontWeight: '800',
                                color: deltaColor(d.sentiment),
                                fontVariant: ['tabular-nums'],
                              }}
                            >
                              {formatBcaDelta(d.delta, meta.decimals, meta.unit)}
                            </Text>
                          ) : (
                            <Text numberOfLines={1} style={{ marginTop: 3, fontSize: 11, color: palette.muted }}>
                              {latest.machineBrand || (latest.source === 'scan' ? 'AI scan' : 'Manual')}
                            </Text>
                          )}
                        </View>
                      );
                    })}
                  </View>

                  {/* Saved Reports List */}
                  <View style={{ gap: 6 }}>
                    {sortedReports.map((item) => (
                      <Pressable
                        key={item.id}
                        accessibilityRole="button"
                        accessibilityLabel={`Open BCA report from ${item.reportDate}`}
                        onPress={() => {
                          setReportsModalOpen(false);
                          setConfirmDeleteId(null);
                          setDetailReport(item);
                        }}
                        style={[
                          styles.reportRow,
                          { backgroundColor: palette.surfaceAlt, borderColor: palette.line },
                        ]}
                      >
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: '800', color: palette.ink }}>
                            {formatDateLabel(item.reportDate)}
                            {item.machineBrand ? ` · ${item.machineBrand}` : ''}
                          </Text>
                          <Text numberOfLines={1} style={{ fontSize: 12, color: palette.muted, marginTop: 2 }}>
                            {convertWeightText(item.metrics.weightKg)}
                            {typeof item.metrics.bodyFatPercent === 'number'
                              ? ` · ${item.metrics.bodyFatPercent.toFixed(1)}% BF`
                              : ''}
                            {typeof item.metrics.skeletalMuscleMassKg === 'number'
                              ? ` · ${item.metrics.skeletalMuscleMassKg.toFixed(1)} kg SMM`
                              : ''}
                          </Text>
                        </View>
                        <Text style={{ fontSize: 18, fontWeight: '700', color: palette.muted }}>›</Text>
                      </Pressable>
                    ))}
                  </View>

                  <View style={{ flexDirection: 'row', gap: 8 }}>
                    {sortedReports.length >= 2 && (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => openCompare()}
                        style={[styles.primaryAction, { backgroundColor: palette.button, flex: 1 }]}
                      >
                        <Text style={[styles.primaryActionText, { color: palette.buttonText }]}>
                          Compare reports
                        </Text>
                      </Pressable>
                    )}
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => openNewManual()}
                      style={[
                        styles.secondaryAction,
                        { backgroundColor: palette.surfaceAlt, borderColor: palette.line, flex: 1 },
                      ]}
                    >
                      <Text style={[styles.secondaryActionText, { color: palette.ink }]}>
                        + Add manual
                      </Text>
                    </Pressable>
                  </View>
                </>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* ====================================================================
          MODAL 1: SCAN / MANUAL ENTRY & CONFIRMATION FORM
         ==================================================================== */}
      <Modal
        visible={editorOpen}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => !saving && !scanning && setEditorOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close BCA editor"
            onPress={() => !saving && !scanning && setEditorOpen(false)}
            style={StyleSheet.absoluteFill}
          />
          <View
            accessibilityViewIsModal
            style={[
              styles.modalSheet,
              { backgroundColor: palette.surface, borderColor: palette.line },
            ]}
          >
            <View style={styles.modalHead}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.eyebrow, { color: palette.blue }]}>
                  {editingExisting ? 'EDIT BCA REPORT' : 'NEW DIGITAL BCA CARD'}
                </Text>
                <Text style={[styles.modalTitle, { color: palette.ink }]}>
                  {scanning ? 'Reading your report…' : 'Confirm BCA metrics'}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                disabled={saving || scanning}
                onPress={() => setEditorOpen(false)}
                style={[styles.closeBtn, { backgroundColor: palette.surfaceAlt }]}
              >
                <Text style={{ fontSize: 20, fontWeight: '700', color: palette.ink }}>×</Text>
              </Pressable>
            </View>

            <ScrollView
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{ paddingBottom: 16, gap: 12 }}
            >
              {/* Rescan / Scan button */}
              {Platform.OS === 'web' && (
                <Pressable
                  accessibilityRole="button"
                  disabled={scanning || saving}
                  onPress={() => void runPhotoScan(false)}
                  style={[
                    styles.scanBanner,
                    hasPlusAccess
                      ? { backgroundColor: palette.surfaceAlt, borderColor: palette.line }
                      : { backgroundColor: GOLD_BG, borderColor: GOLD_BG },
                  ]}
                >
                  {scanning ? (
                    <ActivityIndicator size="small" color={palette.blue} />
                  ) : (
                    <Text
                      style={{
                        fontSize: 13,
                        fontWeight: '800',
                        color: hasPlusAccess ? palette.blue : GOLD_INK,
                      }}
                    >
                      {hasPlusAccess
                        ? draft.source === 'scan'
                          ? '↻ Scan another BCA photo'
                          : 'Scan BCA photo with AI'
                        : 'Scan BCA photo with AI · PLUS'}
                    </Text>
                  )}
                  <Text
                    style={{
                      fontSize: 11,
                      color: hasPlusAccess ? palette.muted : GOLD_INK,
                      opacity: hasPlusAccess ? 1 : 0.85,
                      marginTop: 3,
                    }}
                  >
                    {hasPlusAccess
                      ? 'Raw photo is discarded after reading — PII is never stored.'
                      : 'Upgrade to Repday Plus to auto-read BCA photos with AI, or type metrics below for free.'}
                  </Text>
                </Pressable>
              )}

              {lowConfidence.length > 0 && (
                <View
                  style={{
                    padding: 11,
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: AMBER_BORDER,
                    backgroundColor: AMBER_BG,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: '700', color: palette.ink }}>
                    Some blurry digits were flagged in amber — double-check them before saving.
                  </Text>
                </View>
              )}

              {!!formError && (
                <Text style={{ fontSize: 13, color: NEGATIVE_COLOR, fontWeight: '600' }}>
                  {formError}
                </Text>
              )}

              {/* Date & Machine */}
              <View style={{ flexDirection: 'row', gap: 10 }}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.inputLabel, { color: palette.muted }]}>
                    Report date (YYYY-MM-DD) *
                  </Text>
                  <TextInput
                    value={draft.reportDate}
                    onChangeText={(value) => setDraft((d) => ({ ...d, reportDate: value }))}
                    placeholder="2026-12-28"
                    placeholderTextColor={palette.muted}
                    style={[
                      styles.input,
                      {
                        color: palette.ink,
                        backgroundColor: palette.surfaceAlt,
                        borderColor: isLowConfidence('reportDate') ? AMBER_BORDER : palette.line,
                      },
                    ]}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.inputLabel, { color: palette.muted }]}>
                    Machine (optional)
                  </Text>
                  <TextInput
                    value={draft.machineBrand}
                    onChangeText={(value) => setDraft((d) => ({ ...d, machineBrand: value }))}
                    placeholder="InBody 270 / Tanita"
                    placeholderTextColor={palette.muted}
                    maxLength={60}
                    style={[
                      styles.input,
                      {
                        color: palette.ink,
                        backgroundColor: palette.surfaceAlt,
                        borderColor: palette.line,
                      },
                    ]}
                  />
                </View>
              </View>

              {/* Metric Inputs Grid */}
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
                {BCA_METRIC_META.map((meta) => {
                  const flagged = isLowConfidence(meta.key);
                  return (
                    <View key={meta.key} style={{ width: '48%' }}>
                      <Text numberOfLines={1} style={[styles.inputLabel, { color: palette.muted }]}>
                        {meta.shortLabel}
                        {meta.unit ? ` (${meta.unit})` : ''}
                        {meta.key === 'weightKg' ? ' *' : ''}
                        {flagged ? ' · Verify' : ''}
                      </Text>
                      <TextInput
                        value={draft.fields[meta.key]}
                        onChangeText={(value) =>
                          setDraft((d) => ({
                            ...d,
                            fields: { ...d.fields, [meta.key]: value },
                          }))
                        }
                        keyboardType="decimal-pad"
                        placeholder="—"
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          {
                            color: palette.ink,
                            backgroundColor: flagged ? AMBER_BG : palette.surfaceAlt,
                            borderColor: flagged ? AMBER_BORDER : palette.line,
                          },
                        ]}
                      />
                    </View>
                  );
                })}
              </View>

              {/* Optional Segmental Lean toggle */}
              <Pressable
                accessibilityRole="button"
                onPress={() => setSegmentalOpen((v) => !v)}
                style={{ paddingVertical: 4 }}
              >
                <Text style={{ fontSize: 13, fontWeight: '700', color: palette.blue }}>
                  {segmentalOpen ? '▾ Hide segmental lean mass' : '▸ Add segmental lean mass (arms / trunk / legs)'}
                </Text>
              </Pressable>

              {segmentalOpen && (
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
                  {(
                    [
                      ['leftArmKg', 'Left Arm (kg)'],
                      ['rightArmKg', 'Right Arm (kg)'],
                      ['trunkKg', 'Trunk (kg)'],
                      ['leftLegKg', 'Left Leg (kg)'],
                      ['rightLegKg', 'Right Leg (kg)'],
                    ] as const
                  ).map(([key, label]) => (
                    <View key={key} style={{ width: '48%' }}>
                      <Text style={[styles.inputLabel, { color: palette.muted }]}>{label}</Text>
                      <TextInput
                        value={draft.segmental[key]}
                        onChangeText={(value) =>
                          setDraft((d) => ({
                            ...d,
                            segmental: { ...d.segmental, [key]: value },
                          }))
                        }
                        keyboardType="decimal-pad"
                        placeholder="—"
                        placeholderTextColor={palette.muted}
                        style={[
                          styles.input,
                          {
                            color: palette.ink,
                            backgroundColor: palette.surfaceAlt,
                            borderColor: palette.line,
                          },
                        ]}
                      />
                    </View>
                  ))}
                </View>
              )}

              {/* Notes */}
              <View>
                <Text style={[styles.inputLabel, { color: palette.muted }]}>Notes (optional)</Text>
                <TextInput
                  value={draft.notes}
                  onChangeText={(value) => setDraft((d) => ({ ...d, notes: value }))}
                  placeholder="e.g. Fasted morning scan, end of 8-week cut"
                  placeholderTextColor={palette.muted}
                  multiline
                  maxLength={500}
                  style={[
                    styles.input,
                    {
                      minHeight: 62,
                      textAlignVertical: 'top',
                      color: palette.ink,
                      backgroundColor: palette.surfaceAlt,
                      borderColor: palette.line,
                    },
                  ]}
                />
              </View>
            </ScrollView>

            <View style={{ paddingTop: 12, borderTopWidth: 1, borderTopColor: palette.line }}>
              <Pressable
                accessibilityRole="button"
                disabled={saving || scanning}
                onPress={() => void handleSave()}
                style={[
                  styles.primaryAction,
                  {
                    backgroundColor: palette.button,
                    opacity: saving || scanning ? 0.65 : 1,
                  },
                ]}
              >
                {saving ? (
                  <ActivityIndicator size="small" color={palette.buttonText} />
                ) : (
                  <Text style={[styles.primaryActionText, { color: palette.buttonText }]}>
                    {editingExisting ? 'Save changes' : 'Save Digital BCA Card'}
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* ====================================================================
          MODAL 2: DIGITAL BCA REPORT CARD DETAIL
         ==================================================================== */}
      <Modal
        visible={!!detailReport}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setDetailReport(null)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close BCA report detail"
            onPress={() => setDetailReport(null)}
            style={StyleSheet.absoluteFill}
          />
          {detailReport && (
            <View
              accessibilityViewIsModal
              style={[
                styles.modalSheet,
                { backgroundColor: palette.surface, borderColor: palette.line },
              ]}
            >
              <View style={styles.modalHead}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.eyebrow, { color: palette.blue }]}>
                    DIGITAL BCA REPORT · {detailReport.source === 'scan' ? 'AI SCAN' : 'MANUAL'}
                  </Text>
                  <Text style={[styles.modalTitle, { color: palette.ink }]}>
                    {formatDateLabel(detailReport.reportDate)}
                  </Text>
                  {!!detailReport.machineBrand && (
                    <Text style={{ fontSize: 12, color: palette.muted, marginTop: 2 }}>
                      {detailReport.machineBrand}
                    </Text>
                  )}
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Close"
                  onPress={() => setDetailReport(null)}
                  style={[styles.closeBtn, { backgroundColor: palette.surfaceAlt }]}
                >
                  <Text style={{ fontSize: 20, fontWeight: '700', color: palette.ink }}>×</Text>
                </Pressable>
              </View>

              <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 12 }}>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                  {BCA_METRIC_META.filter(
                    (meta) => typeof detailReport.metrics[meta.key] === 'number',
                  ).map((meta) => {
                    const val = detailReport.metrics[meta.key]!;
                    const formatted =
                      meta.key === 'weightKg'
                        ? convertWeightText(val)
                        : formatBcaMetricValue(val, meta);
                    return (
                      <View
                        key={meta.key}
                        style={[
                          styles.detailMetricTile,
                          { backgroundColor: palette.surfaceAlt, borderColor: palette.line },
                        ]}
                      >
                        <Text style={[styles.metricLabel, { color: palette.muted }]}>
                          {meta.shortLabel}
                        </Text>
                        <Text style={[styles.detailMetricValue, { color: palette.ink }]}>
                          {formatted}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {detailReport.metrics.segmentalLean && (
                  <View
                    style={[
                      styles.subCard,
                      { backgroundColor: palette.surfaceAlt, borderColor: palette.line },
                    ]}
                  >
                    <Text style={[styles.eyebrow, { color: palette.muted, marginBottom: 8 }]}>
                      SEGMENTAL LEAN MASS
                    </Text>
                    {(
                      [
                        ['leftArmKg', 'Left arm'],
                        ['rightArmKg', 'Right arm'],
                        ['trunkKg', 'Trunk'],
                        ['leftLegKg', 'Left leg'],
                        ['rightLegKg', 'Right leg'],
                      ] as const
                    ).map(([k, label]) => {
                      const val = detailReport.metrics.segmentalLean?.[k];
                      if (typeof val !== 'number') return null;
                      return (
                        <View key={k} style={styles.segRow}>
                          <Text style={{ fontSize: 13, color: palette.muted }}>{label}</Text>
                          <Text style={{ fontSize: 14, fontWeight: '800', color: palette.ink }}>
                            {val.toFixed(2)} kg
                          </Text>
                        </View>
                      );
                    })}
                  </View>
                )}

                {!!detailReport.notes && (
                  <View
                    style={[
                      styles.subCard,
                      { backgroundColor: palette.surfaceAlt, borderColor: palette.line },
                    ]}
                  >
                    <Text style={[styles.eyebrow, { color: palette.muted, marginBottom: 4 }]}>
                      NOTES
                    </Text>
                    <Text style={{ fontSize: 13, lineHeight: 19, color: palette.ink }}>
                      {detailReport.notes}
                    </Text>
                  </View>
                )}

                <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
                  {sortedReports.length >= 2 && (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => openCompare(detailReport)}
                      style={[styles.primaryAction, { backgroundColor: palette.button, flex: 1 }]}
                    >
                      <Text style={[styles.primaryActionText, { color: palette.buttonText }]}>
                        Compare
                      </Text>
                    </Pressable>
                  )}
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => openEditReport(detailReport)}
                    style={[
                      styles.secondaryAction,
                      { backgroundColor: palette.surfaceAlt, borderColor: palette.line, flex: 1 },
                    ]}
                  >
                    <Text style={[styles.secondaryActionText, { color: palette.ink }]}>Edit</Text>
                  </Pressable>
                </View>

                {confirmDeleteId === detailReport.id ? (
                  <View style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                    <Pressable
                      accessibilityRole="button"
                      disabled={deleting}
                      onPress={() => void handleDelete(detailReport.id)}
                      style={[styles.primaryAction, { backgroundColor: NEGATIVE_COLOR, flex: 1 }]}
                    >
                      <Text style={[styles.primaryActionText, { color: '#fff' }]}>
                        {deleting ? 'Deleting…' : 'Confirm delete'}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setConfirmDeleteId(null)}
                      style={[
                        styles.secondaryAction,
                        { backgroundColor: palette.surfaceAlt, borderColor: palette.line },
                      ]}
                    >
                      <Text style={[styles.secondaryActionText, { color: palette.ink }]}>
                        Cancel
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => setConfirmDeleteId(detailReport.id)}
                    style={{ alignSelf: 'center', paddingVertical: 8 }}
                  >
                    <Text style={{ fontSize: 13, fontWeight: '700', color: NEGATIVE_COLOR }}>
                      Delete report
                    </Text>
                  </Pressable>
                )}
              </ScrollView>
            </View>
          )}
        </View>
      </Modal>

      {/* ====================================================================
          MODAL 3: COMPARE TWO BCA REPORTS + WORKOUT-CORRELATED AI ANALYSIS
         ==================================================================== */}
      <Modal
        visible={compareOpen}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => !aiBusy && setCompareOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close BCA comparison"
            onPress={() => !aiBusy && setCompareOpen(false)}
            style={StyleSheet.absoluteFill}
          />
          <View
            accessibilityViewIsModal
            style={[
              styles.modalSheet,
              { backgroundColor: palette.surface, borderColor: palette.line },
            ]}
          >
            <View style={styles.modalHead}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.eyebrow, { color: palette.blue }]}>BCA COMPARISON</Text>
                <Text style={[styles.modalTitle, { color: palette.ink }]}>
                  {activeCompare
                    ? `${activeCompare.daysApart} days of progress`
                    : 'Compare reports'}
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                disabled={aiBusy}
                onPress={() => setCompareOpen(false)}
                style={[styles.closeBtn, { backgroundColor: palette.surfaceAlt }]}
              >
                <Text style={{ fontSize: 20, fontWeight: '700', color: palette.ink }}>×</Text>
              </Pressable>
            </View>

            {activeCompare && (
              <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: 12, paddingBottom: 14 }}>
                {/* Report Picker Pills */}
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Choose baseline FROM report"
                    accessibilityState={{ expanded: pickingSlot === 'older' }}
                    onPress={() => setPickingSlot((cur) => (cur === 'older' ? null : 'older'))}
                    style={[
                      styles.pickerPill,
                      {
                        backgroundColor: palette.surfaceAlt,
                        borderColor: pickingSlot === 'older' ? palette.blue : palette.line,
                        borderWidth: pickingSlot === 'older' ? 1.5 : 1,
                      },
                    ]}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                      <Text style={{ fontSize: 10, fontWeight: '800', color: pickingSlot === 'older' ? palette.blue : palette.muted }}>
                        FROM
                      </Text>
                      <Text style={{ fontSize: 11, fontWeight: '800', color: pickingSlot === 'older' ? palette.blue : palette.muted }}>
                        {pickingSlot === 'older' ? '▴' : '▾'}
                      </Text>
                    </View>
                    <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: '800', color: palette.ink, marginTop: 2 }}>
                      {formatDateLabel(activeCompare.older.reportDate)}
                    </Text>
                  </Pressable>
                  <Text style={{ fontSize: 18, fontWeight: '800', color: palette.muted }}>→</Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Choose comparison TO report"
                    accessibilityState={{ expanded: pickingSlot === 'newer' }}
                    onPress={() => setPickingSlot((cur) => (cur === 'newer' ? null : 'newer'))}
                    style={[
                      styles.pickerPill,
                      {
                        backgroundColor: palette.surfaceAlt,
                        borderColor: pickingSlot === 'newer' ? palette.blue : palette.line,
                        borderWidth: pickingSlot === 'newer' ? 1.5 : 1,
                      },
                    ]}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                      <Text style={{ fontSize: 10, fontWeight: '800', color: pickingSlot === 'newer' ? palette.blue : palette.muted }}>
                        TO
                      </Text>
                      <Text style={{ fontSize: 11, fontWeight: '800', color: pickingSlot === 'newer' ? palette.blue : palette.muted }}>
                        {pickingSlot === 'newer' ? '▴' : '▾'}
                      </Text>
                    </View>
                    <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: '800', color: palette.ink, marginTop: 2 }}>
                      {formatDateLabel(activeCompare.newer.reportDate)}
                    </Text>
                  </Pressable>
                </View>

                {/* Manual Report Selector Dropdown */}
                {pickingSlot && (
                  <View
                    style={[
                      styles.subCard,
                      {
                        backgroundColor: palette.surface,
                        borderColor: palette.blue,
                        borderWidth: 1.5,
                        gap: 6,
                      },
                    ]}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}>
                      <Text style={{ fontSize: 11, fontWeight: '800', letterSpacing: 0.7, color: palette.blue }}>
                        {pickingSlot === 'older' ? 'CHOOSE FROM REPORT' : 'CHOOSE TO REPORT'}
                      </Text>
                      <Pressable
                        accessibilityRole="button"
                        onPress={() => setPickingSlot(null)}
                        hitSlop={8}
                      >
                        <Text style={{ fontSize: 12, fontWeight: '700', color: palette.muted }}>Done</Text>
                      </Pressable>
                    </View>
                    {sortedReports.map((report) => {
                      const isFrom = report.id === activeCompare.older.id;
                      const isTo = report.id === activeCompare.newer.id;
                      const isCurrentSlot =
                        (pickingSlot === 'older' && isFrom) || (pickingSlot === 'newer' && isTo);
                      const isOtherSlot =
                        (pickingSlot === 'older' && isTo) || (pickingSlot === 'newer' && isFrom);
                      return (
                        <Pressable
                          key={report.id}
                          accessibilityRole="button"
                          accessibilityState={{ selected: isCurrentSlot, disabled: isOtherSlot }}
                          disabled={isOtherSlot}
                          onPress={() => selectReportForSlot(pickingSlot, report.id)}
                          style={[
                            styles.reportRow,
                            {
                              backgroundColor: isCurrentSlot ? palette.surfaceAlt : 'transparent',
                              borderColor: isCurrentSlot ? palette.blue : palette.line,
                              opacity: isOtherSlot ? 0.55 : 1,
                            },
                          ]}
                        >
                          <View style={{ flex: 1, minWidth: 0 }}>
                            <Text numberOfLines={1} style={{ fontSize: 14, fontWeight: '800', color: palette.ink }}>
                              {formatDateLabel(report.reportDate)}
                              {report.machineBrand ? ` · ${report.machineBrand}` : ''}
                            </Text>
                            <Text numberOfLines={1} style={{ fontSize: 12, color: palette.muted, marginTop: 2 }}>
                              {convertWeightText(report.metrics.weightKg)}
                              {typeof report.metrics.bodyFatPercent === 'number'
                                ? ` · ${report.metrics.bodyFatPercent.toFixed(1)}% fat`
                                : ''}
                              {typeof report.metrics.skeletalMuscleMassKg === 'number'
                                ? ` · ${report.metrics.skeletalMuscleMassKg.toFixed(1)} kg SMM`
                                : ''}
                            </Text>
                          </View>
                          <Text
                            style={{
                              fontSize: 12,
                              fontWeight: '800',
                              color: isCurrentSlot ? palette.blue : palette.muted,
                            }}
                          >
                            {isCurrentSlot ? '✓ Selected' : isOtherSlot ? (isFrom ? 'Used in FROM' : 'Used in TO') : 'Select'}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                )}

                {/* Delta Table */}
                <View
                  style={[
                    styles.subCard,
                    { backgroundColor: palette.surfaceAlt, borderColor: palette.line, gap: 8 },
                  ]}
                >
                  {activeCompare.deltas.map((d) => {
                    const meta = BCA_METRIC_META.find((m) => m.key === d.key)!;
                    return (
                      <View key={d.key} style={styles.deltaRow}>
                        <Text style={{ flex: 1, fontSize: 13, fontWeight: '700', color: palette.ink }}>
                          {d.shortLabel}
                        </Text>
                        <Text
                          style={{
                            fontSize: 12,
                            color: palette.muted,
                            fontVariant: ['tabular-nums'],
                            marginRight: 10,
                          }}
                        >
                          {formatBcaMetricValue(d.older, meta)} → {formatBcaMetricValue(d.newer, meta)}
                        </Text>
                        <Text
                          style={{
                            minWidth: 66,
                            textAlign: 'right',
                            fontSize: 13,
                            fontWeight: '800',
                            color: deltaColor(d.sentiment),
                            fontVariant: ['tabular-nums'],
                          }}
                        >
                          {formatBcaDelta(d.delta, meta.decimals, meta.unit)}
                        </Text>
                      </View>
                    );
                  })}
                </View>

                {/* Workouts Logged Between Reports */}
                <View
                  style={[
                    styles.subCard,
                    { backgroundColor: palette.surfaceAlt, borderColor: palette.line },
                  ]}
                >
                  <Text style={[styles.eyebrow, { color: palette.muted, marginBottom: 4 }]}>
                    TRAINING IN THIS WINDOW
                  </Text>
                  {windowLoading ? (
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <ActivityIndicator size="small" color={palette.blue} />
                      <Text style={{ fontSize: 13, color: palette.muted }}>
                        Loading workouts from {formatDateLabel(activeCompare.older.reportDate)} to{' '}
                        {formatDateLabel(activeCompare.newer.reportDate)}…
                      </Text>
                    </View>
                  ) : activeCompare.workouts.workoutCount > 0 ? (
                    <Text style={{ fontSize: 13, lineHeight: 19, color: palette.ink }}>
                      <Text style={{ fontWeight: '800' }}>
                        {activeCompare.workouts.workoutCount} workouts
                      </Text>{' '}
                      · {activeCompare.workouts.totalSets} sets ·{' '}
                      <Text style={{ fontWeight: '800' }}>
                        {activeCompare.workouts.totalVolumeKg.toLocaleString()} kg
                      </Text>{' '}
                      lifted ({activeCompare.workouts.totalMinutes} min)
                    </Text>
                  ) : (
                    <Text style={{ fontSize: 13, color: palette.muted }}>
                      No completed workouts loaded between these two dates.
                    </Text>
                  )}
                </View>

                {/* AI Analysis CTA & Output */}
                <Pressable
                  accessibilityRole="button"
                  disabled={aiBusy || windowLoading}
                  onPress={() => void runAiComparison()}
                  style={[
                    styles.primaryAction,
                    { backgroundColor: GOLD_BG, opacity: aiBusy || windowLoading ? 0.7 : 1 },
                  ]}
                >
                  {aiBusy ? (
                    <ActivityIndicator size="small" color={GOLD_INK} />
                  ) : (
                    <Text style={[styles.primaryActionText, { color: GOLD_INK }]}>
                      {aiSummary ? '↻ Refresh AI comparison' : '✦ Analyze with AI Coach (Plus)'}
                    </Text>
                  )}
                </Pressable>

                {!!aiError && (
                  <Text style={{ fontSize: 13, color: NEGATIVE_COLOR, fontWeight: '600' }}>
                    {aiError}
                  </Text>
                )}

                {!!aiSummary && (
                  <View
                    style={[
                      styles.subCard,
                      { backgroundColor: palette.surfaceAlt, borderColor: palette.line, gap: 8 },
                    ]}
                  >
                    {coachBlocks(aiSummary).map((block, idx) => (
                      <View
                        key={idx}
                        style={{ flexDirection: 'row', paddingLeft: block.indent * 12, gap: 6 }}
                      >
                        {block.kind === 'bullet' ? (
                          <Text style={{ color: palette.blue, fontWeight: '800', lineHeight: 21 }}>
                            {block.marker}
                          </Text>
                        ) : null}
                        <Text
                          selectable
                          style={{
                            flex: 1,
                            color: palette.ink,
                            fontSize: block.kind === 'heading' ? 15 : 13,
                            lineHeight: 20,
                            fontWeight: block.kind === 'heading' ? '800' : '400',
                            marginTop: block.kind === 'heading' && idx > 0 ? 4 : 0,
                          }}
                        >
                          <InlineMarkdown text={block.text} color={palette.ink} />
                        </Text>
                      </View>
                    ))}
                  </View>
                )}

                <Text style={{ fontSize: 11, color: palette.muted, textAlign: 'center' }}>
                  For fitness tracking only, not medical advice.
                </Text>
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    borderRadius: 22,
    borderWidth: 1,
    padding: 15,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  eyebrow: {
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 0.8,
  },
  cardHeading: {
    fontSize: 17,
    fontWeight: '800',
    marginTop: 2,
  },
  smallBtn: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
    borderWidth: 1,
  },
  smallBtnText: {
    fontSize: 12,
    fontWeight: '800',
  },
  primaryAction: {
    minHeight: 44,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  primaryActionText: {
    fontSize: 14,
    fontWeight: '800',
  },
  secondaryAction: {
    minHeight: 44,
    borderRadius: 16,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  secondaryActionText: {
    fontSize: 14,
    fontWeight: '700',
  },
  metricBox: {
    flex: 1,
    minWidth: 0,
    borderRadius: 16,
    borderWidth: 1,
    padding: 10,
  },
  metricLabel: {
    fontSize: 11,
    fontWeight: '700',
  },
  metricValue: {
    fontSize: 16,
    fontWeight: '900',
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  reportRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 14,
    borderWidth: 1,
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'center',
    padding: 18,
  },
  modalSheet: {
    width: '100%',
    maxWidth: 460,
    maxHeight: '88%',
    alignSelf: 'center',
    borderRadius: 24,
    borderWidth: 1,
    padding: 20,
  },
  modalHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 14,
  },
  modalTitle: {
    fontSize: 21,
    fontWeight: '800',
    marginTop: 2,
  },
  closeBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scanBanner: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 13,
    alignItems: 'center',
  },
  inputLabel: {
    fontSize: 11,
    fontWeight: '700',
    marginBottom: 4,
  },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 14,
    fontWeight: '600',
  },
  detailMetricTile: {
    width: '48%',
    borderRadius: 14,
    borderWidth: 1,
    padding: 11,
  },
  detailMetricValue: {
    fontSize: 17,
    fontWeight: '900',
    marginTop: 4,
    fontVariant: ['tabular-nums'],
  },
  subCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 13,
  },
  segRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 4,
  },
  pickerPill: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    padding: 10,
  },
  deltaRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
});
