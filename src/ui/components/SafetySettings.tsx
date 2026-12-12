import React, { useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';

import { getManDownEnabled, setManDownEnabled } from '../../services/engine';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

/** Man-down alarm switch (ADR-042). Stored natively; runs while you are online. */
export function SafetySettings() {
  const [enabled, setEnabled] = useState(() => getManDownEnabled());
  const [error, setError] = useState<string | null>(null);

  const toggle = (value: boolean) => {
    setEnabled(value);
    setError(null);
    void setManDownEnabled(value).then((res) => {
      if (!res.ok) {
        setEnabled(!value);
        setError('Could not save. Try again.');
      }
    });
  };

  return (
    <View style={styles.card} testID="safety-settings">
      <Text style={styles.title}>Safety</Text>
      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={styles.rowTitle}>Man-down alarm</Text>
          <Text style={styles.desc}>
            While you are online, a fall or 90 s without movement starts a 30 s alarm. If you do not
            tap {'"I\'m OK"'}, an SOS goes to your team.
          </Text>
        </View>
        <Switch
          accessibilityLabel="Man-down alarm"
          value={enabled}
          onValueChange={toggle}
          trackColor={{ false: colors.border, true: colors.accentCyanDim }}
          thumbColor={enabled ? colors.accentCyan : colors.textMuted}
          testID="safety-mandown-switch"
        />
      </View>
      <Text style={styles.desc}>
        Manual SOS: hold the SOS button on the Channels screen for 2 s.
      </Text>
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
  title: { ...typography.heading, color: colors.textPrimary, marginBottom: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.sm },
  rowText: { flex: 1, marginRight: spacing.sm },
  rowTitle: { ...typography.body, color: colors.textPrimary, fontWeight: '600' },
  desc: { ...typography.body, fontSize: 13, color: colors.textMuted },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
});
