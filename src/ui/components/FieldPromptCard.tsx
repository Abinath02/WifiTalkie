import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { theme } from '../theme';
import { CheckInButtons, OffDutyButton } from './CheckInButtons';
import { TripButtons } from './TripBoardCard';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** On the talk screen: a running roll call, or a check-in or return that is due (ADR-061, ADR-063). */
export function FieldPromptCard() {
  const actions = useFieldActions();
  const { prompt, error } = actions;
  if (prompt === null && error === null) return null;
  return (
    <View style={styles.card} testID="field-prompt">
      <Text style={styles.title}>
        {prompt?.kind === 'roll'
          ? `📋 Roll call from ${prompt.by}`
          : prompt?.kind === 'trip'
            ? `Are you back${prompt.place ? ` from ${prompt.place}` : ''}?`
            : 'Time to check in'}
      </Text>
      {prompt?.kind === 'trip' ? (
        <TripButtons actions={actions} compact />
      ) : (
        <CheckInButtons actions={actions} compact />
      )}
      {prompt?.kind === 'due' ? <OffDutyButton actions={actions} /> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  // Small, so that the talk button stays where the thumb expects it.
  card: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.warningAmber,
    borderWidth: 1,
    borderRadius: radii.lg,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    marginBottom: spacing.sm,
  },
  title: { ...typography.caption, color: colors.textPrimary, fontWeight: '700' },
  error: { ...typography.caption, color: colors.dangerSos, marginTop: spacing.xs },
});
