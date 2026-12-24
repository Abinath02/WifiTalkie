import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

/** A number with big buttons: easier than a keyboard with gloves. `steps` from small to large. */
export function Stepper(props: {
  label: string;
  value: number;
  unit?: string;
  min: number;
  max: number;
  steps: readonly number[];
  onChange: (value: number) => void;
  testID: string;
}) {
  const { label, value, unit = '', min, max, steps, onChange, testID } = props;
  const button = (delta: number) => {
    const next = Math.min(Math.max(value + delta, min), max);
    const text = `${delta < 0 ? '−' : '+'}${Math.abs(delta)}`;
    return (
      <Pressable
        key={delta}
        accessibilityRole="button"
        accessibilityLabel={`${label} ${text}`}
        disabled={next === value}
        onPress={() => onChange(next)}
        style={({ pressed }) => [styles.btn, (pressed || next === value) && styles.dim]}
        testID={`${testID}${delta < 0 ? '-minus-' : '-plus-'}${Math.abs(delta)}`}
      >
        <Text style={styles.btnText}>{text}</Text>
      </Pressable>
    );
  };
  return (
    <View style={styles.wrap}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.row}>
        {[...steps].reverse().map((s) => button(-s))}
        <Text
          style={styles.value}
          numberOfLines={1}
          adjustsFontSizeToFit
          testID={`${testID}-value`}
        >
          {`${value}${unit}`}
        </Text>
        {steps.map((s) => button(s))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { marginTop: spacing.sm },
  label: { ...typography.caption, color: colors.textMuted },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: spacing.xs },
  btn: {
    minWidth: 48,
    minHeight: 48,
    borderRadius: radii.md,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnText: { ...typography.heading, color: colors.textPrimary },
  dim: { opacity: 0.4 },
  value: { ...typography.title, color: colors.textPrimary, flex: 1, textAlign: 'center' },
});
