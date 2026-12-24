import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { HeadcountState } from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useFieldStore } from '../../state/useFieldStore';
import { theme } from '../theme';
import { CheckInButtons, OffDutyButton } from './CheckInButtons';
import { headcountRowText, headcountTitle } from './fieldView';
import { formatAgo } from './sosView';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

const STATE_COLOR: Record<HeadcountState, string> = {
  ok: colors.accentEmerald,
  help: colors.dangerSos,
  missing: colors.warningAmber,
  late: colors.warningAmber,
  none: colors.textMuted,
  off: colors.textMuted,
};

/** Who is safe: check-ins, and a roll call that a leader starts (ADR-061). */
export function HeadcountCard() {
  const actions = useFieldActions();
  const roll = useFieldStore((s) => s.status.roll);
  const { headcount, canLead, busy, nowSec, error, run } = actions;

  if (!actions.hasTeam) {
    return (
      <View style={styles.card} testID="headcount-card">
        <Text style={styles.title}>Headcount</Text>
        <Text style={styles.text}>
          Create or join a team in Settings. Then everyone can check in here.
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.card} testID="headcount-card">
      <Text style={styles.title}>{roll !== null ? 'Roll call' : 'Headcount'}</Text>
      <Text style={styles.text} testID="headcount-summary">
        {headcountTitle(headcount, roll !== null)}
        {roll !== null
          ? ` · started ${formatAgo(roll.startedAt, nowSec)} by ${roll.startedBy}`
          : ''}
      </Text>
      <CheckInButtons actions={actions} />
      <OffDutyButton actions={actions} />
      {headcount.rows.map((r) => (
        <View key={r.peerIdHex} style={styles.row} testID={`headcount-${r.peerIdHex.slice(0, 8)}`}>
          <View style={[styles.dot, { backgroundColor: STATE_COLOR[r.state] }]} />
          <Text style={styles.name} numberOfLines={1}>
            {r.isSelf ? `${r.name} (you)` : r.name}
          </Text>
          <Text style={[styles.state, { color: STATE_COLOR[r.state] }]}>
            {headcountRowText(r, nowSec)}
          </Text>
        </View>
      ))}
      {canLead ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() =>
            void run(() =>
              roll !== null ? fieldWatcher.endRollCall() : fieldWatcher.startRollCall()
            )
          }
          style={({ pressed }) => [styles.lead, (pressed || busy) && styles.pressed]}
          testID="headcount-roll"
        >
          <Text style={styles.leadText}>{roll !== null ? 'End roll call' : 'Start roll call'}</Text>
        </Pressable>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.note}>
        Only phones that were in Wi-Fi range have answered. For an SOS alarm use the SOS button.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
  },
  title: { ...typography.heading, color: colors.textPrimary },
  text: { ...typography.body, color: colors.textSecondary, marginTop: spacing.xxs },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.sm, gap: spacing.xs },
  dot: { width: 10, height: 10, borderRadius: radii.pill },
  name: { ...typography.body, color: colors.textPrimary, flex: 1 },
  state: { ...typography.caption },
  lead: {
    marginTop: spacing.md,
    minHeight: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  leadText: { ...typography.heading, color: colors.textPrimary },
  pressed: { opacity: 0.7 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  note: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
});
