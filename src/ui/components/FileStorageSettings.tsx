import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import { fileStorage } from '../../services/linkSyncInstance';
import { KEEP_DAYS_CHOICES, type KeepDays, type StorageUsage } from '../../services/storage';
import { theme } from '../theme';
import { keepDaysLabel, storageUsageText } from './fileView';

const { colors, spacing, radii, typography } = theme;

/** How long photos and files from teammates stay on this phone (ADR-068). */
export function FileStorageSettings() {
  const [days, setDays] = useState<KeepDays | null>(null);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [d, u] = await Promise.all([
      fileStorage.keepDays().catch(() => null),
      fileStorage.usage(),
    ]);
    setDays(d);
    setUsage(u);
  }, []);

  useEffect(() => {
    void (async () => refresh())();
  }, [refresh]);

  const run = (action: () => Promise<boolean>, failed: string) => {
    setBusy(true);
    setError(null);
    void (async () => {
      const ok = await action().catch(() => false);
      await refresh();
      setBusy(false);
      if (!ok) setError(failed);
    })();
  };

  const choose = (next: KeepDays) => {
    if (next === days) return;
    const apply = () => run(() => fileStorage.setKeepDays(next), 'Could not save. Try again.');
    const shorter = next !== 0 && (days === null || days === 0 || next < days);
    if (!shorter) {
      apply();
      return;
    }
    Alert.alert(
      `Keep files for ${keepDaysLabel(next)}?`,
      'Older photos and files from teammates are deleted from this phone now.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete older', style: 'destructive', onPress: apply },
      ]
    );
  };

  const deleteAll = () => {
    Alert.alert(
      'Delete all photos and files?',
      'They are deleted from this phone, also the ones you sent. A file that no teammate has is gone for good. Messages stay.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete all',
          style: 'destructive',
          onPress: () => run(() => fileStorage.deleteAll(), 'Could not delete. Try again.'),
        },
      ]
    );
  };

  return (
    <View style={styles.card} testID="file-storage-settings">
      <Text style={styles.title}>Photos and files</Text>
      <Text style={styles.usage} testID="file-storage-usage">
        {usage === null ? 'Size not known' : storageUsageText(usage)}
      </Text>
      <Text style={styles.rowTitle}>Keep files from teammates for</Text>
      <View style={styles.chips}>
        {KEEP_DAYS_CHOICES.map((d) => {
          const on = d === days;
          return (
            <Pressable
              key={d}
              accessibilityRole="radio"
              accessibilityState={{ checked: on, disabled: busy }}
              disabled={busy}
              onPress={() => choose(d)}
              style={({ pressed }) => [styles.chip, on && styles.chipOn, pressed && styles.pressed]}
              testID={`file-storage-keep-${d}`}
            >
              <Text style={[styles.chipText, on && styles.chipTextOn]}>{keepDaysLabel(d)}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={styles.desc}>
        Older ones are deleted from this phone. The message stays; tap it to get the file again from
        a teammate who has it. Files you sent are kept.
      </Text>
      {usage !== null && usage.bytes > 0 ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={deleteAll}
          style={({ pressed }) => [styles.button, (pressed || busy) && styles.pressed]}
          testID="file-storage-delete-all"
        >
          <Ionicons name="trash-outline" size={18} color={colors.dangerSos} />
          <Text style={styles.buttonText}>Delete all</Text>
        </Pressable>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  title: { ...typography.heading, color: colors.textPrimary },
  usage: { ...typography.body, color: colors.textSecondary, marginBottom: spacing.sm },
  rowTitle: { ...typography.body, color: colors.textPrimary, fontWeight: '600' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginVertical: spacing.sm },
  chip: {
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  chipOn: { borderColor: colors.accentCyan, backgroundColor: colors.accentCyanDim },
  chipText: { ...typography.body, color: colors.textSecondary },
  chipTextOn: { color: colors.textPrimary, fontWeight: '600' },
  desc: { ...typography.body, fontSize: 13, color: colors.textMuted },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    alignSelf: 'flex-start',
    marginTop: spacing.sm,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.dangerSos,
  },
  buttonText: { ...typography.body, color: colors.dangerSos },
  pressed: { opacity: 0.7 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
});
