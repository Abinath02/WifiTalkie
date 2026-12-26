import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  SUPPLY_LIMITS,
  SUPPLY_WORDS,
  TRIP_PLACE_MAX,
  TRIP_WORDS,
  moreJob,
  type Supply,
  type SupplyLevel,
} from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useFieldProfile } from '../../state/useFieldStore';
import { theme } from '../theme';
import { SUPPLY_LEVEL_TEXT, jobStateText, supplyBoardTitle, supplyRowText } from './fieldView';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** More than this many wait behind "Show all". The ones that run low come first. */
const SHOWN = 6;
const LEVELS: readonly SupplyLevel[] = ['ok', 'low', 'out'];
const LEVEL_COLOR: Record<SupplyLevel, string> = {
  ok: colors.accentEmerald,
  low: colors.warningAmber,
  out: colors.dangerSos,
};

/** What the team has, where, and what runs low (ADR-074). */
export function SupplyCard() {
  const profile = useFieldProfile();
  const { hasTeam, jobs, supplies, nowSec, busy, error, run } = useFieldActions();
  /** The form: closed, for a new item, or for the item with this id. */
  const [form, setForm] = useState<{ id: string | null } | null>(null);
  const [what, setWhat] = useState('');
  const [place, setPlace] = useState('');
  const [amount, setAmount] = useState('');
  const [level, setLevel] = useState<SupplyLevel>('ok');
  const [all, setAll] = useState(false);
  const [armed, setArmed] = useState(false);

  if (!hasTeam) return null;

  const openForm = (s: Supply | null) => {
    setWhat(s?.what ?? '');
    setPlace(s?.place ?? '');
    setAmount(s?.amount ?? '');
    setLevel(s?.level ?? 'ok');
    setArmed(false);
    setForm({ id: s?.id ?? null });
  };
  const save = async () => {
    const id = form?.id ?? null;
    if (await run(() => fieldWatcher.saveSupply(id, { what, place, amount, level }))) setForm(null);
  };
  const remove = async (id: string) => {
    if (!armed) return setArmed(true);
    setArmed(false);
    if (await run(() => fieldWatcher.removeSupply(id))) setForm(null);
  };

  const small = (label: string, spoken: string, testID: string, onPress: () => void) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={spoken}
      disabled={busy}
      hitSlop={4}
      onPress={onPress}
      style={styles.small}
      testID={testID}
    >
      <Text style={styles.smallText}>{label}</Text>
    </Pressable>
  );
  const chip = (key: string, label: string, on: boolean, color: string, onPress: () => void) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      onPress={onPress}
      style={[styles.chip, on && { backgroundColor: color }]}
      testID={`supply-${key}`}
    >
      <Text style={[styles.chipText, on && styles.textOn]}>{label}</Text>
    </Pressable>
  );

  const editing = form?.id ?? null;
  const shown = all ? supplies : supplies.slice(0, SHOWN);
  /** The form opens below its item. Without one (new, or taken off meanwhile) it is at the end. */
  const editedRow = shown.some((s) => s.id === editing);
  const fields = (
    <View>
      <Text style={styles.label}>What</Text>
      {editing === null ? (
        <View style={styles.chips}>
          {SUPPLY_WORDS[profile.id].map((w) =>
            chip(`word-${w}`, w, w === what, profile.accent.fg, () => setWhat(w))
          )}
        </View>
      ) : null}
      <TextInput
        style={styles.input}
        value={what}
        onChangeText={setWhat}
        maxLength={SUPPLY_LIMITS.what}
        placeholder="Or in your own words"
        placeholderTextColor={colors.textMuted}
        testID="supply-what"
      />
      <Text style={styles.label}>Where (may be empty)</Text>
      <TextInput
        style={styles.input}
        value={place}
        onChangeText={setPlace}
        maxLength={TRIP_PLACE_MAX}
        placeholder={TRIP_WORDS[profile.id].placeHint}
        placeholderTextColor={colors.textMuted}
        testID="supply-place"
      />
      <Text style={styles.label}>How much is left</Text>
      <View style={styles.chips}>
        {LEVELS.map((l) =>
          chip(`level-${l}`, SUPPLY_LEVEL_TEXT[l], level === l, LEVEL_COLOR[l], () => setLevel(l))
        )}
      </View>
      {level !== 'out' ? (
        <TextInput
          style={styles.input}
          value={amount}
          onChangeText={setAmount}
          maxLength={SUPPLY_LIMITS.amount}
          placeholder="Amount, like 20 l or 3 boxes (may be empty)"
          placeholderTextColor={colors.textMuted}
          testID="supply-amount"
        />
      ) : null}
      <View style={styles.buttons}>
        <Pressable
          accessibilityRole="button"
          onPress={() => setForm(null)}
          style={styles.cancel}
          testID="supply-cancel"
        >
          <Text style={styles.text}>Cancel</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy || what.trim() === ''}
          onPress={() => void save()}
          style={({ pressed }) => [
            styles.send,
            { backgroundColor: profile.accent.fg },
            (pressed || busy || what.trim() === '') && styles.pressed,
          ]}
          testID="supply-send"
        >
          <Text style={[styles.openText, styles.textOn]}>Tell the team</Text>
        </Pressable>
      </View>
      {editing !== null ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy}
          onPress={() => void remove(editing)}
          style={styles.small}
          testID="supply-remove"
        >
          <Text style={[styles.smallText, armed && { color: colors.warningAmber }]}>
            {armed ? 'Sure? Tap again' : 'Take it off the list'}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );

  return (
    <View style={styles.card} testID="supply-card">
      <Text style={styles.title}>Supplies</Text>
      <Text style={styles.text} testID="supply-summary">
        {supplyBoardTitle(supplies)}
      </Text>

      {shown.map((s) => {
        const job = moreJob(jobs, s);
        return (
          <View key={s.id} style={styles.row} testID={`supply-row-${s.id}`}>
            <Text style={styles.name}>
              <Text
                style={{ color: LEVEL_COLOR[s.level] }}
              >{`${SUPPLY_LEVEL_TEXT[s.level]}: `}</Text>
              {`${s.what}${s.amount ? `, ${s.amount}` : ''}`}
            </Text>
            <Text style={styles.meta}>{supplyRowText(s, nowSec, true)}</Text>
            {job !== undefined ? (
              <Text style={styles.meta} testID={`supply-job-${s.id}`}>
                {`Asked for more. ${jobStateText(job, true)}`}
              </Text>
            ) : null}
            <View style={styles.moves}>
              {small('Update', `Update: ${s.what}`, `supply-edit-${s.id}`, () => openForm(s))}
              {s.level !== 'ok' && job === undefined
                ? small(
                    'Ask for more',
                    `Ask for more: ${s.what}`,
                    `supply-ask-${s.id}`,
                    () => void run(() => fieldWatcher.askForSupply(s.id))
                  )
                : null}
            </View>
            {editing === s.id ? fields : null}
          </View>
        );
      })}
      {supplies.length > SHOWN
        ? small(
            all ? 'Show less' : `Show all ${supplies.length}`,
            all ? 'Show fewer supplies' : `Show all ${supplies.length} supplies`,
            'supply-all',
            () => setAll(!all)
          )
        : null}

      {form !== null ? (
        editedRow ? null : (
          fields
        )
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={() => openForm(null)}
          style={({ pressed }) => [styles.open, pressed && styles.pressed]}
          testID="supply-open"
        >
          <Text style={styles.openText}>Add something</Text>
        </Pressable>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.note}>
        Only what teammates wrote down. Look yourself before you rely on it.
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
  row: {
    marginTop: spacing.sm,
    paddingTop: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  name: { ...typography.body, color: colors.textPrimary },
  meta: { ...typography.caption, color: colors.textSecondary },
  moves: { flexDirection: 'row', flexWrap: 'wrap', columnGap: spacing.md },
  small: { minHeight: 44, justifyContent: 'center' },
  smallText: { ...typography.caption, fontWeight: '700', color: colors.accentCyan },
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
