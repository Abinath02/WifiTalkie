import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { fieldWatcher } from '../../services/linkSyncInstance';
import { theme } from '../theme';
import type { FieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** "I'm OK" and "Need help" (ADR-061); while everybody must get out, "I'm out" (ADR-071). */
export function CheckInButtons({ actions, compact }: { actions: FieldActions; compact?: boolean }) {
  return (
    <View style={styles.row}>
      <Pressable
        accessibilityRole="button"
        disabled={actions.busy}
        onPress={() => void actions.run(() => fieldWatcher.checkIn('ok'))}
        style={({ pressed }) => [
          styles.btn,
          compact && styles.compact,
          styles.ok,
          (pressed || actions.busy) && styles.pressed,
        ]}
        testID="checkin-ok"
      >
        <Text style={styles.okText}>{actions.roll?.out ? "I'm out" : "I'm OK"}</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        disabled={actions.busy}
        onPress={() => void actions.run(() => fieldWatcher.checkIn('help'))}
        style={({ pressed }) => [
          styles.btn,
          compact && styles.compact,
          styles.help,
          (pressed || actions.busy) && styles.pressed,
        ]}
        testID="checkin-help"
      >
        <Text style={styles.helpText}>Need help</Text>
      </Pressable>
    </View>
  );
}

/** Ends the check-in reminders until the next "I'm OK" (ADR-064). */
export function OffDutyButton({ actions }: { actions: FieldActions }) {
  if (!actions.canLeave) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint="No check-in reminders until you tap I'm OK again"
      disabled={actions.busy}
      onPress={() => void actions.run(() => fieldWatcher.checkIn('off'))}
      style={({ pressed }) => [styles.off, (pressed || actions.busy) && styles.pressed]}
      testID="checkin-off"
    >
      <Text style={styles.offText}>Off duty: stop the reminders</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  off: { minHeight: 44, justifyContent: 'center', alignItems: 'center' },
  offText: { ...typography.caption, fontWeight: '700', color: colors.textSecondary },
  compact: { minHeight: 44 },
  row: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  btn: {
    flex: 1,
    minHeight: 52,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  ok: { backgroundColor: colors.accentEmerald },
  okText: { ...typography.heading, color: colors.textInverse },
  help: {
    backgroundColor: colors.warningAmberDim,
    borderWidth: 1,
    borderColor: colors.warningAmber,
  },
  helpText: { ...typography.heading, color: colors.warningAmber },
  pressed: { opacity: 0.7 },
});
