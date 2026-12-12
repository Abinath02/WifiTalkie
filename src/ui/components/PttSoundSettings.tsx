import React, { useState } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';

import {
  getPttFeedbackOptions,
  setPttFeedbackOptions,
  type PttFeedbackOptions,
} from '../../services/engine';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

const ROWS: { key: keyof PttFeedbackOptions; title: string; desc: string }[] = [
  {
    key: 'tones',
    title: 'Talk tones',
    desc: 'Beep when you can talk, when you stop, and when the channel is busy or taken.',
  },
  {
    key: 'haptics',
    title: 'Vibration',
    desc: 'Short buzz when you can talk; double buzz when busy or interrupted.',
  },
  {
    key: 'overBeep',
    title: '"Over" beep',
    desc: 'Short beep after someone else finishes talking.',
  },
];

/** PTT cue switches (ADR-033). Stored natively; cues also play with the screen off. */
export function PttSoundSettings() {
  const [options, setOptions] = useState<PttFeedbackOptions>(() => getPttFeedbackOptions());
  const [error, setError] = useState<string | null>(null);

  const toggle = (key: keyof PttFeedbackOptions, value: boolean) => {
    const previous = options;
    setOptions({ ...options, [key]: value });
    setError(null);
    void setPttFeedbackOptions({ [key]: value }).then((saved) => {
      if (saved === null) {
        setOptions(previous);
        setError('Could not save. Try again.');
      } else {
        setOptions(saved);
      }
    });
  };

  return (
    <View style={styles.card} testID="ptt-sound-settings">
      <Text style={styles.title}>Push-to-talk sounds</Text>
      {ROWS.map((row) => (
        <View key={row.key} style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>{row.title}</Text>
            <Text style={styles.rowDesc}>{row.desc}</Text>
          </View>
          <Switch
            accessibilityLabel={row.title}
            value={options[row.key]}
            onValueChange={(v) => toggle(row.key, v)}
            trackColor={{ false: colors.border, true: colors.accentCyanDim }}
            thumbColor={options[row.key] ? colors.accentCyan : colors.textMuted}
            testID={`ptt-sound-${row.key}`}
          />
        </View>
      ))}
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
  title: {
    ...typography.heading,
    color: colors.textPrimary,
    marginBottom: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderTopColor: colors.borderSubtle,
    borderTopWidth: 1,
  },
  rowText: {
    flex: 1,
    marginRight: spacing.sm,
  },
  rowTitle: {
    ...typography.body,
    color: colors.textPrimary,
    fontWeight: '600',
  },
  rowDesc: {
    ...typography.body,
    fontSize: 13,
    color: colors.textMuted,
  },
  error: {
    ...typography.body,
    fontSize: 13,
    color: colors.dangerSos,
    marginTop: spacing.xs,
  },
});
