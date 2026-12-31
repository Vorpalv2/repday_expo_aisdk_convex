import { useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { getUnsyncedDayKeys, type OfflineQueueItem } from '../lib/offlineSyncQueue';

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
  isOnline: boolean;
  syncing: boolean;
  queue: OfflineQueueItem[];
  darkTheme: boolean;
  palette: Palette;
  onSyncNow: () => Promise<void>;
};

function formatDayShort(dayKey: string): string {
  try {
    return new Date(`${dayKey}T12:00:00Z`).toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    });
  } catch {
    return dayKey;
  }
}

function itemKindLabel(item: OfflineQueueItem): string {
  switch (item.type) {
    case 'upsertHistory':
      return 'Completed workout · not synced';
    case 'updateSplitTargets':
      return 'Updated set weights & reps · not synced';
    case 'appendSplitExercise':
      return 'Added exercise to split · not synced';
    case 'saveRestDay':
      return item.rest ? 'Rest day change · not synced' : 'Restored workout day · not synced';
    case 'saveScheduleOverrides':
      return 'Schedule swap · not synced';
  }
}

export function OfflineSyncBadge({ isOnline, syncing, queue, darkTheme, palette, onSyncNow }: Props) {
  const [open, setOpen] = useState(false);
  const unsyncedDays = useMemo(() => getUnsyncedDayKeys(queue), [queue]);

  if (isOnline && queue.length === 0 && !syncing) return null;

  const hasUnsynced = unsyncedDays.length > 0;
  const pillLabel = syncing
    ? 'Syncing…'
    : hasUnsynced
      ? unsyncedDays.length === 1
        ? `${formatDayShort(unsyncedDays[0])} not synced`
        : `${unsyncedDays.length} days not synced`
      : 'Offline mode';

  const pillBg = syncing
    ? palette.blue
    : hasUnsynced
      ? (darkTheme ? '#3a2a10' : '#fff3db')
      : palette.surfaceAlt;
  const pillBorder = syncing
    ? palette.blue
    : hasUnsynced
      ? (darkTheme ? '#8a621c' : '#f0c674')
      : palette.line;
  const pillText = syncing
    ? palette.buttonText
    : hasUnsynced
      ? (darkTheme ? '#ffd479' : '#9a5b00')
      : palette.muted;
  const dotColor = syncing
    ? palette.buttonText
    : hasUnsynced
      ? '#e58e00'
      : palette.muted;

  return (
    <>
      <View style={styles.bar}>
        <Pressable
          testID="offline-sync-badge"
          accessibilityRole="button"
          accessibilityLabel={pillLabel}
          onPress={() => setOpen(true)}
          style={[styles.pill, { backgroundColor: pillBg, borderColor: pillBorder }]}
        >
          {syncing ? (
            <ActivityIndicator size="small" color={pillText} style={{ transform: [{ scale: 0.72 }] }} />
          ) : (
            <View style={[styles.dot, { backgroundColor: dotColor }]} />
          )}
          <Text numberOfLines={1} style={[styles.pillText, { color: pillText }]}>
            {!isOnline && hasUnsynced ? `Offline · ${pillLabel}` : pillLabel}
          </Text>
        </Pressable>
      </View>

      <Modal transparent visible={open} animationType="fade" onRequestClose={() => setOpen(false)}>
        <View style={styles.backdrop}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close sync status"
            onPress={() => setOpen(false)}
            style={StyleSheet.absoluteFill}
          />
          <View
            accessibilityViewIsModal
            style={[styles.dialog, { backgroundColor: palette.surface, borderColor: palette.line }]}
          >
            <View style={styles.dialogHeader}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.dialogTitle, { color: palette.ink }]}>
                  {hasUnsynced ? 'Unsynced gym data' : 'Offline gym mode'}
                </Text>
                <View style={styles.statusRow}>
                  <View style={[styles.statusDot, { backgroundColor: isOnline ? '#2eae62' : '#e58e00' }]} />
                  <Text style={[styles.statusText, { color: palette.muted }]}>
                    {isOnline ? 'Internet connected' : 'No internet connection'}
                  </Text>
                </View>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => setOpen(false)}
                style={[styles.closeBtn, { backgroundColor: palette.surfaceAlt }]}
              >
                <Text style={[styles.closeGlyph, { color: palette.ink }]}>×</Text>
              </Pressable>
            </View>

            <Text style={[styles.description, { color: palette.muted }]}>
              {hasUnsynced
                ? 'Everything below is saved safely on this device. Repday will sync it automatically when you have a stable connection.'
                : 'Your splits and today’s workout are cached on this device. You can log sets and finish your session offline — it will sync automatically once you reconnect.'}
            </Text>

            {hasUnsynced && (
              <ScrollView style={styles.list} contentContainerStyle={{ gap: 8 }}>
                {queue.map(item => (
                  <View
                    key={item.id}
                    style={[styles.queueRow, { backgroundColor: palette.surfaceAlt, borderColor: palette.line }]}
                  >
                    <View style={[styles.dayBadge, { backgroundColor: darkTheme ? '#3a2a10' : '#fff3db' }]}>
                      <Text style={[styles.dayBadgeText, { color: darkTheme ? '#ffd479' : '#9a5b00' }]}>
                        {formatDayShort(item.dayKey)}
                      </Text>
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text numberOfLines={1} style={[styles.itemLabel, { color: palette.ink }]}>
                        {item.label}
                      </Text>
                      <Text numberOfLines={1} style={[styles.itemSub, { color: palette.muted }]}>
                        {itemKindLabel(item)}
                      </Text>
                    </View>
                  </View>
                ))}
              </ScrollView>
            )}

            {hasUnsynced && (
              <Pressable
                accessibilityRole="button"
                disabled={!isOnline || syncing}
                onPress={() => {
                  void onSyncNow().then(() => setOpen(false));
                }}
                style={[
                  styles.syncBtn,
                  {
                    backgroundColor: isOnline ? palette.blue : palette.surfaceAlt,
                    opacity: !isOnline || syncing ? 0.6 : 1,
                  },
                ]}
              >
                {syncing ? (
                  <ActivityIndicator size="small" color={palette.buttonText} />
                ) : (
                  <Text style={[styles.syncBtnText, { color: isOnline ? palette.buttonText : palette.muted }]}>
                    {isOnline ? 'Sync now' : 'Waiting for internet…'}
                  </Text>
                )}
              </Pressable>
            )}
          </View>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: 18,
    paddingTop: 4,
    paddingBottom: 2,
    zIndex: 40,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  pillText: {
    fontSize: 12,
    fontWeight: '800',
    letterSpacing: -0.1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  dialog: {
    width: '100%',
    maxWidth: 420,
    maxHeight: '80%',
    borderRadius: 24,
    borderWidth: 1,
    padding: 20,
    gap: 14,
  },
  dialogHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  dialogTitle: {
    fontSize: 19,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 4,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusText: {
    fontSize: 12,
    fontWeight: '700',
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeGlyph: {
    fontSize: 21,
    fontWeight: '700',
    lineHeight: 23,
  },
  description: {
    fontSize: 13,
    lineHeight: 19,
  },
  list: {
    maxHeight: 240,
  },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 11,
    borderRadius: 14,
    borderWidth: 1,
  },
  dayBadge: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 10,
  },
  dayBadgeText: {
    fontSize: 11,
    fontWeight: '800',
  },
  itemLabel: {
    fontSize: 14,
    fontWeight: '700',
  },
  itemSub: {
    fontSize: 12,
    marginTop: 2,
  },
  syncBtn: {
    minHeight: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  syncBtnText: {
    fontSize: 15,
    fontWeight: '800',
  },
});
