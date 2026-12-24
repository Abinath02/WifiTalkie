import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  TRIP_MINUTES,
  TRIP_PEOPLE_MAX,
  TRIP_PLACE_MAX,
  TRIP_WORDS,
  dangerText,
  dangersAt,
  formatClock,
  isLate,
} from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useFieldProfile } from '../../state/useFieldStore';
import { theme } from '../theme';
import { formatDuration, tripBoardTitle, tripRowText } from './fieldView';
import { Stepper } from './Stepper';
import { useFieldActions, type FieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** "I'm back" and more time, for the own trip (ADR-063). */
export function TripButtons({ actions, compact }: { actions: FieldActions; compact?: boolean }) {
  const words = TRIP_WORDS[useFieldProfile().id];
  return (
    <View style={styles.buttons}>
      <Pressable
        accessibilityRole="button"
        disabled={actions.busy}
        onPress={() => void actions.run(() => fieldWatcher.endTrip())}
        style={({ pressed }) => [
          styles.btn,
          compact && styles.compact,
          styles.back,
          (pressed || actions.busy) && styles.pressed,
        ]}
        testID="trip-back"
      >
        <Text style={styles.backText}>{words.back}</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        disabled={actions.busy}
        onPress={() => void actions.run(() => fieldWatcher.extendTrip(30))}
        style={({ pressed }) => [
          styles.btn,
          compact && styles.compact,
          styles.more,
          (pressed || actions.busy) && styles.pressed,
        ]}
        testID="trip-more"
      >
        <Text style={styles.moreText}>30 min more</Text>
      </Pressable>
    </View>
  );
}

/** The in/out board: who is out, how many, and who is late (ADR-063). */
export function TripBoardCard() {
  const profile = useFieldProfile();
  const words = TRIP_WORDS[profile.id];
  const actions = useFieldActions();
  const { board, dangers, ownTrip, canLead, nowSec, busy, error, run } = actions;
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState('');
  const [people, setPeople] = useState(1);
  const [minutes, setMinutes] = useState(words.minutes);
  /** The trip a leader is about to close. */
  const [closing, setClosing] = useState<string | null>(null);

  if (!actions.hasTeam) return null;

  const here = open ? dangersAt(dangers, place) : [];

  const start = async () => {
    const backAt = Math.floor(Date.now() / 1000) + minutes * 60;
    if (await run(() => fieldWatcher.startTrip(place, people, backAt))) setOpen(false);
  };

  const close = (id: string) => {
    if (closing !== id) {
      setClosing(id);
      return;
    }
    setClosing(null);
    void run(() => fieldWatcher.endTrip(id));
  };

  return (
    <View style={styles.card} testID="trip-card">
      <Text style={styles.title}>{words.title}</Text>
      <Text
        style={[styles.text, board.late > 0 && { color: colors.warningAmber }]}
        testID="trip-summary"
      >
        {tripBoardTitle(board)}
      </Text>

      {board.trips.map((t) => (
        <View key={`${t.peerIdHex}:${t.id}`} style={styles.row} testID={`trip-${t.id}`}>
          <View style={styles.flex}>
            <Text style={styles.name} numberOfLines={2}>
              {`${t.name}${t.isSelf ? ' (you)' : ''}${t.place ? ` · ${t.place}` : ''}`}
            </Text>
            <Text style={[styles.state, isLate(t, nowSec) && { color: colors.warningAmber }]}>
              {tripRowText(t, nowSec)}
            </Text>
          </View>
          {canLead && !t.isSelf ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                closing === t.id ? `Confirm: ${t.name} is back` : `${t.name} is back`
              }
              disabled={busy}
              hitSlop={8}
              onPress={() => close(t.id)}
              style={styles.close}
              testID={`trip-close-${t.id}`}
            >
              <Text style={[styles.closeText, closing === t.id && { color: colors.warningAmber }]}>
                {closing === t.id ? 'Sure? Tap again' : 'Is back'}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ))}

      {ownTrip !== null ? (
        <TripButtons actions={actions} />
      ) : open ? (
        <View>
          <TextInput
            style={styles.input}
            value={place}
            onChangeText={setPlace}
            maxLength={TRIP_PLACE_MAX}
            placeholder={words.placeHint}
            placeholderTextColor={colors.textMuted}
            testID="trip-place"
          />
          {here.map((d) => (
            <Text
              key={`${d.peerIdHex}:${d.id}`}
              style={[styles.warn, d.level === 'stop' && { color: colors.dangerSos }]}
              testID={`trip-danger-${d.id}`}
            >
              {`${d.level === 'stop' ? '⛔ Keep out' : '⚠️ Danger'}: ${dangerText(d)}`}
            </Text>
          ))}
          <Stepper
            label="How many people, with you"
            value={people}
            min={1}
            max={TRIP_PEOPLE_MAX}
            steps={[1]}
            onChange={setPeople}
            testID="trip-people"
          />
          <Text style={styles.label}>How long</Text>
          <View style={styles.chips}>
            {TRIP_MINUTES.map((m) => {
              const on = m === minutes;
              return (
                <Pressable
                  key={m}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  onPress={() => setMinutes(m)}
                  style={[styles.chip, on && { backgroundColor: profile.accent.fg }]}
                  testID={`trip-min-${m}`}
                >
                  <Text style={[styles.chipText, on && styles.chipTextOn]}>
                    {formatDuration(m)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <Text style={styles.text} testID="trip-back-at">
            {`Back by ${formatClock(nowSec + minutes * 60, nowSec)}`}
          </Text>
          <View style={styles.buttons}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setOpen(false)}
              style={styles.cancel}
            >
              <Text style={styles.cancelText}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void start()}
              style={({ pressed }) => [
                styles.btn,
                { backgroundColor: profile.accent.fg },
                (pressed || busy) && styles.pressed,
              ]}
              testID="trip-start"
            >
              <Text style={styles.backText}>{words.go}</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            // Nothing left from the last trip: a wrong number of people would mislead a search.
            setPlace('');
            setPeople(1);
            setMinutes(words.minutes);
            setOpen(true);
          }}
          style={({ pressed }) => [styles.open, pressed && styles.pressed]}
          testID="trip-open"
        >
          <Text style={styles.openText}>{words.go}</Text>
        </Pressable>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.note}>
        The team gets it over Wi-Fi: send it before you leave the range. Your phone reminds you, and
        leaders get a notice 10 minutes after the time.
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
  state: { ...typography.caption, color: colors.accentEmerald },
  close: { minHeight: 44, justifyContent: 'center' },
  closeText: { ...typography.caption, fontWeight: '700', color: colors.accentCyan },
  buttons: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  btn: {
    flex: 1,
    minHeight: 52,
    borderRadius: radii.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  compact: { minHeight: 44 },
  back: { backgroundColor: colors.accentEmerald },
  backText: { ...typography.heading, color: colors.textInverse },
  more: { backgroundColor: colors.surfaceElevated, borderWidth: 1, borderColor: colors.border },
  moreText: { ...typography.heading, color: colors.textPrimary },
  cancel: { padding: spacing.sm, justifyContent: 'center' },
  cancelText: { ...typography.body, color: colors.textSecondary },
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
  input: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    marginTop: spacing.sm,
  },
  warn: { ...typography.body, color: colors.warningAmber, marginTop: spacing.xs },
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
  chipTextOn: { color: colors.textInverse, fontWeight: '700' },
  pressed: { opacity: 0.7 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  note: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
});
