import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  activeReminderDays,
  computeNextReminderFireAt,
  formatNextReminderPreview,
  formatReminderTime,
  formatTime24,
  normalizeReminderConfig,
  parseReminderTime,
  WEEKDAY_LETTERS,
  WEEKDAY_SHORT,
  type WorkoutReminderConfig,
} from '../lib/workoutReminders';

type Palette = {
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

type Props = {
  value: WorkoutReminderConfig;
  timeZone: string;
  weeklyPlan: Record<number, string | null>;
  sessions: Array<{ id: string; name: string }>;
  unsupportedReason: string;
  hasPushSubscription: boolean;
  saving: boolean;
  testing: boolean;
  palette: Palette;
  onClose: () => void;
  onSave: (next: WorkoutReminderConfig) => Promise<void>;
  onSendTest: () => Promise<void>;
};

const QUICK_TIMES = [
  { label: '6:00 AM', value: '06:00' },
  { label: '7:00 AM', value: '07:00' },
  { label: '7:30 AM', value: '07:30' },
  { label: '8:00 AM', value: '08:00' },
  { label: '5:30 PM', value: '17:30' },
  { label: '6:00 PM', value: '18:00' },
  { label: '7:00 PM', value: '19:00' },
  { label: '8:00 PM', value: '20:00' },
];

export function WorkoutReminderModal({
  value,
  timeZone,
  weeklyPlan,
  sessions,
  unsupportedReason,
  hasPushSubscription,
  saving,
  testing,
  palette,
  onClose,
  onSave,
  onSendTest,
}: Props) {
  const [draft, setDraft] = useState<WorkoutReminderConfig>(() => normalizeReminderConfig(value, value.enabled));
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    setDraft(normalizeReminderConfig(value, value.enabled));
    setLocalError('');
  }, [value]);

  const { hour, minute } = parseReminderTime(draft.time);
  const isPm = hour >= 12;
  const hour12 = hour % 12 || 12;

  const setHourMinute = (nextHour24: number, nextMinute: number) => {
    const h = ((nextHour24 % 24) + 24) % 24;
    const m = ((nextMinute % 60) + 60) % 60;
    setDraft(current => ({ ...current, time: formatTime24(h, m) }));
  };

  const stepHour = (delta: number) => {
    setHourMinute(hour + delta, minute);
  };

  const stepMinute = (delta: number) => {
    const total = hour * 60 + minute + delta;
    const wrapped = ((total % 1440) + 1440) % 1440;
    setHourMinute(Math.floor(wrapped / 60), wrapped % 60);
  };

  const togglePeriod = (nextPm: boolean) => {
    if (nextPm === isPm) return;
    setHourMinute(nextPm ? hour + 12 : hour - 12, minute);
  };

  const toggleDay = (dayIndex: number) => {
    setDraft(current => {
      const exists = current.days.includes(dayIndex);
      const nextDays = exists
        ? current.days.filter(d => d !== dayIndex)
        : [...current.days, dayIndex].sort((a, b) => a - b);
      return { ...current, days: nextDays };
    });
    setLocalError('');
  };

  const scheduledPlanDays = useMemo(() => {
    const out: Array<{ day: number; name: string }> = [];
    for (let day = 0; day < 7; day += 1) {
      const id = weeklyPlan[day];
      if (!id) continue;
      const splitName = sessions.find(s => s.id === id)?.name ?? 'Workout';
      out.push({ day, name: splitName });
    }
    return out;
  }, [weeklyPlan, sessions]);

  const nextOccurrence = useMemo(
    () => computeNextReminderFireAt({ config: draft, timeZone, weeklyPlan }),
    [draft, timeZone, weeklyPlan],
  );

  const nextPreview = useMemo(
    () => formatNextReminderPreview(nextOccurrence, timeZone),
    [nextOccurrence, timeZone],
  );

  const activeDays = useMemo(() => activeReminderDays(draft, weeklyPlan), [draft, weeklyPlan]);

  const handleSave = async () => {
    setLocalError('');
    if (draft.enabled && draft.mode === 'custom' && draft.days.length === 0) {
      setLocalError('Pick at least one weekday for your reminder.');
      return;
    }
    if (draft.enabled && Platform.OS === 'web' && unsupportedReason) {
      setLocalError(unsupportedReason);
      return;
    }
    await onSave(draft);
  };

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: palette.bg }]}>
      <View style={[styles.header, { borderBottomColor: palette.line }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Close workout reminders"
          onPress={onClose}
          style={[styles.closeBtn, { backgroundColor: palette.surfaceAlt }]}
        >
          <Text style={[styles.closeIcon, { color: palette.ink }]}>‹</Text>
        </Pressable>
        <Text style={[styles.headerTitle, { color: palette.ink }]}>Workout reminders</Text>
        <View style={{ width: 40 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {/* Master Enable Toggle */}
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: draft.enabled }}
          onPress={() => {
            setLocalError('');
            setDraft(current => ({ ...current, enabled: !current.enabled }));
          }}
          style={[styles.card, { backgroundColor: palette.surface, borderColor: palette.line }]}
        >
          <View style={styles.rowBetween}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={[styles.cardTitle, { color: palette.ink }]}>Daily workout reminder</Text>
              <Text style={[styles.cardSub, { color: palette.muted }]}>
                {draft.enabled
                  ? 'Sends one notification at your chosen time on training days.'
                  : 'Get a nudge when it’s time to start your workout.'}
              </Text>
            </View>
            <View
              style={[
                styles.switchTrack,
                { backgroundColor: draft.enabled ? palette.blue : palette.line },
              ]}
            >
              <View
                style={[
                  styles.switchThumb,
                  {
                    backgroundColor: draft.enabled ? palette.buttonText : palette.surface,
                    alignSelf: draft.enabled ? 'flex-end' : 'flex-start',
                  },
                ]}
              />
            </View>
          </View>
          {Platform.OS === 'web' && !!unsupportedReason && (
            <View style={[styles.noticeBox, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}>
              <Text style={[styles.noticeText, { color: palette.muted }]}>{unsupportedReason}</Text>
            </View>
          )}
        </Pressable>

        {/* Time Picker */}
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.line, opacity: draft.enabled ? 1 : 0.55 },
          ]}
        >
          <View style={styles.rowBetween}>
            <Text style={[styles.sectionLabel, { color: palette.muted }]}>REMINDER TIME</Text>
            <Text style={[styles.tzBadge, { color: palette.muted }]}>{timeZone}</Text>
          </View>

          <View style={styles.timeReadoutRow}>
            <Text style={[styles.bigTime, { color: palette.ink }]}>{formatReminderTime(draft.time)}</Text>
            <View style={[styles.periodSwitch, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: !isPm }}
                onPress={() => togglePeriod(false)}
                style={[styles.periodBtn, !isPm && { backgroundColor: palette.blue }]}
              >
                <Text style={[styles.periodText, { color: !isPm ? palette.buttonText : palette.ink }]}>AM</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: isPm }}
                onPress={() => togglePeriod(true)}
                style={[styles.periodBtn, isPm && { backgroundColor: palette.blue }]}
              >
                <Text style={[styles.periodText, { color: isPm ? palette.buttonText : palette.ink }]}>PM</Text>
              </Pressable>
            </View>
          </View>

          {/* Hour & Minute Steppers */}
          <View style={styles.stepperGrid}>
            <View style={[styles.stepperBox, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}>
              <Text style={[styles.stepperLabel, { color: palette.muted }]}>HOUR</Text>
              <View style={styles.stepperControls}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Decrease hour"
                  onPress={() => stepHour(-1)}
                  style={[styles.stepBtn, { backgroundColor: palette.surface, borderColor: palette.line }]}
                >
                  <Text style={[styles.stepBtnText, { color: palette.ink }]}>−</Text>
                </Pressable>
                <Text style={[styles.stepperValue, { color: palette.ink }]}>{hour12}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Increase hour"
                  onPress={() => stepHour(1)}
                  style={[styles.stepBtn, { backgroundColor: palette.surface, borderColor: palette.line }]}
                >
                  <Text style={[styles.stepBtnText, { color: palette.ink }]}>+</Text>
                </Pressable>
              </View>
            </View>

            <View style={[styles.stepperBox, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}>
              <Text style={[styles.stepperLabel, { color: palette.muted }]}>MINUTE</Text>
              <View style={styles.stepperControls}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Decrease minute by 5"
                  onPress={() => stepMinute(-5)}
                  style={[styles.stepBtnSmall, { backgroundColor: palette.surface, borderColor: palette.line }]}
                >
                  <Text style={[styles.stepBtnSmallText, { color: palette.muted }]}>−5</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Decrease minute by 1"
                  onPress={() => stepMinute(-1)}
                  style={[styles.stepBtn, { backgroundColor: palette.surface, borderColor: palette.line }]}
                >
                  <Text style={[styles.stepBtnText, { color: palette.ink }]}>−</Text>
                </Pressable>
                <Text style={[styles.stepperValue, { color: palette.ink }]}>{String(minute).padStart(2, '0')}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Increase minute by 1"
                  onPress={() => stepMinute(1)}
                  style={[styles.stepBtn, { backgroundColor: palette.surface, borderColor: palette.line }]}
                >
                  <Text style={[styles.stepBtnText, { color: palette.ink }]}>+</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Increase minute by 5"
                  onPress={() => stepMinute(5)}
                  style={[styles.stepBtnSmall, { backgroundColor: palette.surface, borderColor: palette.line }]}
                >
                  <Text style={[styles.stepBtnSmallText, { color: palette.muted }]}>+5</Text>
                </Pressable>
              </View>
            </View>
          </View>

          {/* Quick time presets */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.presetRow}>
            {QUICK_TIMES.map(preset => {
              const active = draft.time === preset.value;
              return (
                <Pressable
                  key={preset.value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setDraft(current => ({ ...current, time: preset.value }))}
                  style={[
                    styles.presetChip,
                    {
                      backgroundColor: active ? palette.blue : palette.surfaceAlt,
                      borderColor: active ? palette.blue : palette.line,
                    },
                  ]}
                >
                  <Text style={[styles.presetChipText, { color: active ? palette.buttonText : palette.ink }]}>
                    {preset.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>

        {/* Days Selector */}
        <View
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.line, opacity: draft.enabled ? 1 : 0.55 },
          ]}
        >
          <Text style={[styles.sectionLabel, { color: palette.muted }]}>WHICH DAYS</Text>
          <View style={[styles.modeRow, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: draft.mode === 'weeklyPlan' }}
              onPress={() => {
                setLocalError('');
                setDraft(current => ({ ...current, mode: 'weeklyPlan' }));
              }}
              style={[styles.modeBtn, draft.mode === 'weeklyPlan' && { backgroundColor: palette.blue }]}
            >
              <Text
                style={[
                  styles.modeBtnText,
                  { color: draft.mode === 'weeklyPlan' ? palette.buttonText : palette.ink },
                ]}
              >
                Match Weekly Plan
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: draft.mode === 'custom' }}
              onPress={() => {
                setLocalError('');
                setDraft(current => ({ ...current, mode: 'custom' }));
              }}
              style={[styles.modeBtn, draft.mode === 'custom' && { backgroundColor: palette.blue }]}
            >
              <Text
                style={[
                  styles.modeBtnText,
                  { color: draft.mode === 'custom' ? palette.buttonText : palette.ink },
                ]}
              >
                Custom days
              </Text>
            </Pressable>
          </View>

          {draft.mode === 'weeklyPlan' ? (
            <View style={{ marginTop: 12, gap: 8 }}>
              <Text style={[styles.cardSub, { color: palette.muted }]}>
                Reminds you only on your scheduled split days with the split name, and automatically skips rest days.
              </Text>
              <View style={styles.dayPillsRow}>
                {WEEKDAY_LETTERS.map((letter, idx) => {
                  const active = activeDays.includes(idx);
                  return (
                    <View
                      key={WEEKDAY_SHORT[idx]}
                      style={[
                        styles.dayPill,
                        {
                          backgroundColor: active ? palette.blue : palette.surfaceAlt,
                          borderColor: active ? palette.blue : palette.line,
                        },
                      ]}
                    >
                      <Text style={[styles.dayPillText, { color: active ? palette.buttonText : palette.muted }]}>
                        {letter}
                      </Text>
                    </View>
                  );
                })}
              </View>
              {scheduledPlanDays.length > 0 ? (
                <Text style={[styles.smallMeta, { color: palette.muted }]}>
                  Scheduled: {scheduledPlanDays.map(item => `${WEEKDAY_SHORT[item.day]} (${item.name})`).join(' · ')}
                </Text>
              ) : (
                <Text style={[styles.smallMeta, { color: palette.muted }]}>
                  No weekly split days assigned yet — reminders will use your fallback days until you set a Weekly Plan.
                </Text>
              )}
            </View>
          ) : (
            <View style={{ marginTop: 12, gap: 10 }}>
              <View style={styles.dayPillsRow}>
                {WEEKDAY_LETTERS.map((letter, idx) => {
                  const active = draft.days.includes(idx);
                  return (
                    <Pressable
                      key={WEEKDAY_SHORT[idx]}
                      accessibilityRole="button"
                      accessibilityLabel={WEEKDAY_SHORT[idx]}
                      accessibilityState={{ selected: active }}
                      onPress={() => toggleDay(idx)}
                      style={[
                        styles.dayPill,
                        {
                          backgroundColor: active ? palette.blue : palette.surfaceAlt,
                          borderColor: active ? palette.blue : palette.line,
                        },
                      ]}
                    >
                      <Text style={[styles.dayPillText, { color: active ? palette.buttonText : palette.ink }]}>
                        {letter}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDraft(current => ({ ...current, days: [0, 1, 2, 3, 4] }))}
                  style={[styles.quickDayChip, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}
                >
                  <Text style={[styles.quickDayChipText, { color: palette.ink }]}>Weekdays</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setDraft(current => ({ ...current, days: [0, 1, 2, 3, 4, 5, 6] }))}
                  style={[styles.quickDayChip, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}
                >
                  <Text style={[styles.quickDayChipText, { color: palette.ink }]}>Every day</Text>
                </Pressable>
              </View>
            </View>
          )}
        </View>

        {/* Smart Skip Toggle */}
        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: draft.skipIfWorkedOutToday }}
          onPress={() =>
            setDraft(current => ({ ...current, skipIfWorkedOutToday: !current.skipIfWorkedOutToday }))
          }
          style={[
            styles.card,
            { backgroundColor: palette.surface, borderColor: palette.line, opacity: draft.enabled ? 1 : 0.55 },
          ]}
        >
          <View style={styles.rowBetween}>
            <View style={{ flex: 1, paddingRight: 12 }}>
              <Text style={[styles.cardTitle, { color: palette.ink }]}>Skip if I already worked out</Text>
              <Text style={[styles.cardSub, { color: palette.muted }]}>
                Won’t nudge you if you’ve already logged a session earlier that day.
              </Text>
            </View>
            <View
              style={[
                styles.switchTrack,
                { backgroundColor: draft.skipIfWorkedOutToday ? palette.blue : palette.line },
              ]}
            >
              <View
                style={[
                  styles.switchThumb,
                  {
                    backgroundColor: draft.skipIfWorkedOutToday ? palette.buttonText : palette.surface,
                    alignSelf: draft.skipIfWorkedOutToday ? 'flex-end' : 'flex-start',
                  },
                ]}
              />
            </View>
          </View>
        </Pressable>

        {/* Next Reminder Preview */}
        {draft.enabled && (
          <View style={[styles.previewBanner, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}>
            <Text style={[styles.previewLabel, { color: palette.blue }]}>NEXT REMINDER</Text>
            <Text style={[styles.previewValue, { color: palette.ink }]}>{nextPreview}</Text>
          </View>
        )}

        {!!localError && <Text style={styles.errorText}>{localError}</Text>}

        {value.enabled && hasPushSubscription && Platform.OS === 'web' && (
          <Pressable
            accessibilityRole="button"
            disabled={testing || saving}
            onPress={() => void onSendTest()}
            style={[
              styles.secondaryBtn,
              { borderColor: palette.line, backgroundColor: palette.surface, opacity: testing || saving ? 0.6 : 1 },
            ]}
          >
            {testing ? (
              <ActivityIndicator size="small" color={palette.blue} />
            ) : (
              <Text style={[styles.secondaryBtnText, { color: palette.blue }]}>Send test reminder</Text>
            )}
          </Pressable>
        )}
      </ScrollView>

      <View style={[styles.footer, { borderTopColor: palette.line, backgroundColor: palette.bg }]}>
        <Pressable
          accessibilityRole="button"
          disabled={saving}
          onPress={() => void handleSave()}
          style={[styles.primaryBtn, { backgroundColor: palette.button, opacity: saving ? 0.65 : 1 }]}
        >
          {saving ? (
            <ActivityIndicator size="small" color={palette.buttonText} />
          ) : (
            <Text style={[styles.primaryBtnText, { color: palette.buttonText }]}>
              {draft.enabled ? 'Save reminder' : 'Turn off reminders'}
            </Text>
          )}
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  closeBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeIcon: { fontSize: 26, lineHeight: 28, fontWeight: '600', marginTop: -2 },
  headerTitle: { fontSize: 18, fontWeight: '800', letterSpacing: -0.3 },
  content: { padding: 18, gap: 14, paddingBottom: 32 },
  card: {
    borderRadius: 20,
    borderWidth: 1,
    padding: 16,
  },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  cardTitle: { fontSize: 16, fontWeight: '800' },
  cardSub: { fontSize: 13, lineHeight: 18, marginTop: 3 },
  sectionLabel: { fontSize: 11, fontWeight: '800', letterSpacing: 0.8 },
  tzBadge: { fontSize: 12, fontWeight: '600' },
  switchTrack: { width: 48, height: 28, borderRadius: 15, padding: 3, justifyContent: 'center' },
  switchThumb: { width: 22, height: 22, borderRadius: 11 },
  noticeBox: { marginTop: 12, borderRadius: 12, borderWidth: 1, padding: 10 },
  noticeText: { fontSize: 12, lineHeight: 17 },
  timeReadoutRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 12,
    marginBottom: 14,
  },
  bigTime: { fontSize: 34, fontWeight: '900', letterSpacing: -0.8 },
  periodSwitch: { flexDirection: 'row', borderRadius: 14, borderWidth: 1, padding: 3, gap: 3 },
  periodBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 11 },
  periodText: { fontSize: 13, fontWeight: '800' },
  stepperGrid: { flexDirection: 'row', gap: 10 },
  stepperBox: {
    flex: 1,
    borderRadius: 14,
    borderWidth: 1,
    padding: 10,
    alignItems: 'center',
    gap: 8,
  },
  stepperLabel: { fontSize: 10, fontWeight: '800', letterSpacing: 0.7 },
  stepperControls: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  stepBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnText: { fontSize: 18, fontWeight: '800', lineHeight: 20 },
  stepBtnSmall: {
    paddingHorizontal: 7,
    height: 30,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepBtnSmallText: { fontSize: 11, fontWeight: '800' },
  stepperValue: { fontSize: 18, fontWeight: '900', minWidth: 26, textAlign: 'center' },
  presetRow: { gap: 8, paddingTop: 12 },
  presetChip: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
    borderWidth: 1,
  },
  presetChipText: { fontSize: 12, fontWeight: '700' },
  modeRow: {
    flexDirection: 'row',
    borderRadius: 14,
    borderWidth: 1,
    padding: 3,
    gap: 4,
    marginTop: 10,
  },
  modeBtn: { flex: 1, paddingVertical: 10, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  modeBtnText: { fontSize: 13, fontWeight: '800' },
  dayPillsRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 6, marginTop: 4 },
  dayPill: {
    flex: 1,
    aspectRatio: 1,
    maxWidth: 44,
    borderRadius: 22,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  dayPillText: { fontSize: 13, fontWeight: '800' },
  quickDayChip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 12, borderWidth: 1 },
  quickDayChipText: { fontSize: 12, fontWeight: '700' },
  smallMeta: { fontSize: 12, lineHeight: 17 },
  previewBanner: {
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  previewLabel: { fontSize: 11, fontWeight: '800', letterSpacing: 0.7 },
  previewValue: { fontSize: 14, fontWeight: '800' },
  errorText: { fontSize: 13, fontWeight: '700', color: '#d94e4e', paddingHorizontal: 4 },
  secondaryBtn: {
    minHeight: 48,
    borderRadius: 24,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryBtnText: { fontSize: 14, fontWeight: '800' },
  footer: { paddingHorizontal: 18, paddingTop: 12, paddingBottom: 16, borderTopWidth: 1 },
  primaryBtn: { minHeight: 54, borderRadius: 27, alignItems: 'center', justifyContent: 'center' },
  primaryBtnText: { fontSize: 16, fontWeight: '800' },
});
