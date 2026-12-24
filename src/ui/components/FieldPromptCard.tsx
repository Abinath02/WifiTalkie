import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { dangerText } from '../../core/fields';
import { theme } from '../theme';
import { CheckInButtons, OffDutyButton } from './CheckInButtons';
import { dangersForSelf } from './fieldView';
import { TripButtons } from './TripBoardCard';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/**
 * On the talk screen: a place to keep out of (ADR-065), a running roll call, or a check-in or return
 * that is due (ADR-061, ADR-063).
 */
export function FieldPromptCard() {
  const actions = useFieldActions();
  const { prompt, error } = actions;
  const keepOut = dangersForSelf(actions.dangers, actions.ownTrip);
  if (prompt === null && error === null && keepOut.length === 0) return null;
  return (
    <View style={styles.card} testID="field-prompt">
      {keepOut.length > 0 ? (
        <Text style={styles.danger} numberOfLines={2} testID="field-keep-out">
          {`⛔ Keep out: ${dangerText(keepOut[0])}${keepOut.length > 1 ? ` (and ${keepOut.length - 1} more)` : ''}`}
        </Text>
      ) : null}
      {prompt !== null || error !== null ? (
        <>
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
        </>
      ) : null}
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
  danger: { ...typography.body, color: colors.dangerSos, fontWeight: '700' },
  error: { ...typography.caption, color: colors.dangerSos, marginTop: spacing.xs },
});
