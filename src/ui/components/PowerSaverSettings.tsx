import React, { useState } from 'react';
import { Platform, StyleSheet, Switch, Text, View } from 'react-native';

import { getPowerSaver, setPowerSaver } from '../../services/engine';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

/**
 * Battery saver switch (ADR-041). Stored natively; applies at once when online. It controls
 * Android's Wi-Fi lock; iOS manages Wi-Fi itself and gets no switch.
 */
export function PowerSaverSettings() {
  const [enabled, setEnabled] = useState(() => getPowerSaver());
  const [error, setError] = useState<string | null>(null);

  const toggle = (value: boolean) => {
    setEnabled(value);
    setError(null);
    void setPowerSaver(value).then((res) => {
      if (!res.ok) {
        setEnabled(!value);
        setError('Could not save. Try again.');
      }
    });
  };

  if (Platform.OS !== 'android') return null;

  return (
    <View style={styles.card} testID="power-saver-settings">
      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={styles.title}>Battery saver</Text>
          <Text style={styles.desc}>
            Lets Wi-Fi rest between packets. Uses less battery; incoming voice may start a moment
            later.
          </Text>
        </View>
        <Switch
          accessibilityLabel="Battery saver"
          value={enabled}
          onValueChange={toggle}
          trackColor={{ false: colors.border, true: colors.accentCyanDim }}
          thumbColor={enabled ? colors.accentCyan : colors.textMuted}
          testID="power-saver-switch"
        />
      </View>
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
  row: { flexDirection: 'row', alignItems: 'center' },
  rowText: { flex: 1, marginRight: spacing.sm },
  title: { ...typography.heading, color: colors.textPrimary },
  desc: { ...typography.body, fontSize: 13, color: colors.textMuted },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
});
