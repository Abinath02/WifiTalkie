import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  DANGER_WHAT_MAX,
  DANGER_WORDS,
  TRIP_PLACE_MAX,
  TRIP_WORDS,
  tripsAt,
  type DangerLevel,
} from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useFieldProfile } from '../../state/useFieldStore';
import { theme } from '../theme';
import { dangerAge, dangerBoardTitle } from './fieldView';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** What is dangerous now, and who is there (ADR-065). */
export function DangerCard() {
  const profile = useFieldProfile();
  const { hasTeam, canLead, dangers, board, nowSec, busy, error, run } = useFieldActions();
  const [open, setOpen] = useState(false);
  const [what, setWhat] = useState('');
  const [place, setPlace] = useState('');
  const [level, setLevel] = useState<DangerLevel>('care');
  /** The danger someone is about to close. */
  const [closing, setClosing] = useState<string | null>(null);

  if (!hasTeam) return null;

  const report = async () => {
    if (await run(() => fieldWatcher.reportDanger(what, place, level))) setOpen(false);
  };

  const close = (id: string) => {
    if (closing !== id) {
      setClosing(id);
      return;
    }
    setClosing(null);
    void run(() => fieldWatcher.endDanger(id));
  };

  const levelButton = (id: DangerLevel, label: string, color: string) => (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: level === id }}
      onPress={() => setLevel(id)}
      style={[styles.level, level === id && { backgroundColor: color, borderColor: color }]}
      testID={`danger-level-${id}`}
    >
      <Text style={[styles.levelText, level === id && styles.textOn]}>{label}</Text>
    </Pressable>
  );

  return (
    <View style={styles.card} testID="danger-card">
      <Text style={styles.title}>Dangers here</Text>
      <Text style={styles.text} testID="danger-summary">
        {dangerBoardTitle(dangers)}
      </Text>

      {dangers.map((d) => {
        const there = tripsAt(board.trips, d);
        const color = d.level === 'stop' ? colors.dangerSos : colors.warningAmber;
        return (
          <View key={`${d.peerIdHex}:${d.id}`} style={styles.row} testID={`danger-${d.id}`}>
            <View style={styles.flex}>
              <Text style={styles.name}>
                <Text style={{ color }}>{d.level === 'stop' ? '⛔ Keep out: ' : '⚠️ '}</Text>
                {d.what}
              </Text>
              <Text style={styles.meta}>
                {`${d.place || 'Whole site'} · ${d.isSelf ? 'you' : d.name}, ${dangerAge(d.at, nowSec)}`}
              </Text>
              {there.length > 0 ? (
                <Text style={[styles.meta, { color }]} testID={`danger-there-${d.id}`}>
                  {`There now: ${there
                    .map((t) => (t.people > 1 ? `${t.name} (${t.people} people)` : t.name))
                    .join(', ')}`}
                </Text>
              ) : null}
            </View>
            {canLead || d.isSelf ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  closing === d.id ? `Confirm: ${d.what} is over` : `${d.what} is over`
                }
                disabled={busy}
                hitSlop={8}
                onPress={() => close(d.id)}
                style={styles.close}
                testID={`danger-close-${d.id}`}
              >
                <Text
                  style={[styles.closeText, closing === d.id && { color: colors.warningAmber }]}
                >
                  {closing === d.id ? 'Sure? Tap again' : 'Is over'}
                </Text>
              </Pressable>
            ) : null}
          </View>
        );
      })}

      {open ? (
        <View>
          <Text style={styles.label}>What</Text>
          <View style={styles.chips}>
            {DANGER_WORDS[profile.id].map((w) => {
              const on = w === what;
              return (
                <Pressable
                  key={w}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  onPress={() => setWhat(w)}
                  style={[styles.chip, on && { backgroundColor: profile.accent.fg }]}
                >
                  <Text style={[styles.chipText, on && styles.textOn]}>{w}</Text>
                </Pressable>
              );
            })}
          </View>
          <TextInput
            style={styles.input}
            value={what}
            onChangeText={setWhat}
            maxLength={DANGER_WHAT_MAX}
            placeholder="Or in your own words"
            placeholderTextColor={colors.textMuted}
            testID="danger-what"
          />
          <Text style={styles.label}>Where (empty = whole site)</Text>
          <TextInput
            style={styles.input}
            value={place}
            onChangeText={setPlace}
            maxLength={TRIP_PLACE_MAX}
            placeholder={TRIP_WORDS[profile.id].placeHint}
            placeholderTextColor={colors.textMuted}
            testID="danger-place"
          />
          <View style={styles.buttons}>
            {levelButton('care', '⚠️ Take care', colors.warningAmber)}
            {levelButton('stop', '⛔ Keep out', colors.dangerSos)}
          </View>
          <View style={styles.buttons}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setOpen(false)}
              style={styles.cancel}
            >
              <Text style={styles.text}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy || what.trim() === ''}
              onPress={() => void report()}
              style={({ pressed }) => [
                styles.send,
                { backgroundColor: profile.accent.fg },
                (pressed || busy || what.trim() === '') && styles.pressed,
              ]}
              testID="danger-send"
            >
              <Text style={[styles.openText, styles.textOn]}>Warn the team</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setWhat('');
            setPlace('');
            setLevel('care');
            setOpen(true);
          }}
          style={({ pressed }) => [styles.open, pressed && styles.pressed]}
          testID="danger-open"
        >
          <Text style={styles.openText}>Report a danger</Text>
        </Pressable>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.note}>
        Only what teammates reported: an empty list does not mean that it is safe. The reporter or a
        leader can say that a danger is over.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
  },
  title: { ...typography.heading, color: colors.textPrimary },
  text: { ...typography.body, color: colors.textSecondary, marginTop: spacing.xxs },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: spacing.sm, gap: spacing.sm },
  name: { ...typography.body, color: colors.textPrimary },
  meta: { ...typography.caption, color: colors.textSecondary },
  close: { minHeight: 44, justifyContent: 'center' },
  closeText: { ...typography.caption, fontWeight: '700', color: colors.accentCyan },
  label: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xs },
  chip: {
    minHeight: 44,
    paddingHorizontal: spacing.md,
    borderRadius: radii.pill,
    backgroundColor: colors.surfaceElevated,
    justifyContent: 'center',
  },
  chipText: { ...typography.body, color: colors.textPrimary },
  textOn: { color: colors.textInverse, fontWeight: '700' },
  input: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    marginTop: spacing.xs,
  },
  buttons: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  level: {
    flex: 1,
    minHeight: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  levelText: { ...typography.body, color: colors.textPrimary },
  cancel: { padding: spacing.sm, justifyContent: 'center' },
  send: {
    flex: 1,
    minHeight: 52,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  open: {
    marginTop: spacing.md,
    minHeight: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surfaceElevated,
    alignItems: 'center',
    justifyContent: 'center',
  },
  openText: { ...typography.heading, color: colors.textPrimary },
  pressed: { opacity: 0.6 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  note: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
});
