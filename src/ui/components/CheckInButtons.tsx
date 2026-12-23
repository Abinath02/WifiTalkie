import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { fieldWatcher } from '../../services/linkSyncInstance';
import { theme } from '../theme';
import type { FieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** "I'm OK" and "Need help" (ADR-061). */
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
        <Text style={styles.okText}>{"I'm OK"}</Text>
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

const styles = StyleSheet.create({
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
