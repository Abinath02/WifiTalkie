import React, { useState } from 'react';
import { Pressable, Share, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  AWAKE_TEXT,
  FIRST_AID_CARDS,
  HURT_LIMITS,
  HURT_WORDS,
  TRIP_PLACE_MAX,
  aidForCasualty,
  casualtyText,
  formatClock,
  handoverText,
  isCheckDue,
  isSerious,
  type Casualty,
  type HurtCheck,
  type HurtEnd,
} from '../../core/fields';
import { copyTextToClipboard } from '../../services/clipboard';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { theme } from '../theme';
import { hurtBoardTitle, hurtStateText } from './fieldView';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

const NO_CHECK: HurtCheck = { awake: null, breathing: null, seen: '', did: '' };
const AWAKE = ['A', 'C', 'V', 'P', 'U'] as const;
const BREATHING = [
  ['ok', 'Normally'],
  ['bad', 'Not normally'],
  ['none', 'Not breathing'],
] as const;
const WHEN = [
  [0, 'Just now'],
  [5, '5 min ago'],
  [15, '15 min ago'],
  [30, '30 min ago'],
  [60, '1 h ago'],
  [120, '2 h ago'],
] as const;

function Choice(props: { label: string; on: boolean; onPress: () => void; testID: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.on }}
      onPress={props.onPress}
      style={[styles.chip, props.on && styles.chipOn]}
      testID={props.testID}
    >
      <Text style={[styles.chipText, props.on && styles.textOn]}>{props.label}</Text>
    </Pressable>
  );
}

function Input(props: {
  value: string;
  onChange: (v: string) => void;
  max: number;
  hint: string;
  testID: string;
}) {
  return (
    <TextInput
      style={styles.input}
      value={props.value}
      onChangeText={props.onChange}
      maxLength={props.max}
      placeholder={props.hint}
      placeholderTextColor={colors.textMuted}
      testID={props.testID}
    />
  );
}

/** How the person is now, and what was done. A second tap takes an answer back. */
function CheckFields({ check, set }: { check: HurtCheck; set: (c: HurtCheck) => void }) {
  return (
    <>
      <Text style={styles.label}>Do they react? Speak to them first.</Text>
      <View style={styles.chips}>
        {AWAKE.map((a) => (
          <Choice
            key={a}
            label={AWAKE_TEXT[a]}
            on={check.awake === a}
            onPress={() => set({ ...check, awake: check.awake === a ? null : a })}
            testID={`hurt-awake-${a}`}
          />
        ))}
      </View>
      <Text style={styles.label}>Breathing</Text>
      <View style={styles.chips}>
        {BREATHING.map(([b, label]) => (
          <Choice
            key={b}
            label={label}
            on={check.breathing === b}
            onPress={() => set({ ...check, breathing: check.breathing === b ? null : b })}
            testID={`hurt-breathing-${b}`}
          />
        ))}
      </View>
      <Text style={styles.label}>What you see and what you did</Text>
      <Input
        value={check.seen}
        onChange={(seen) => set({ ...check, seen })}
        max={HURT_LIMITS.seen}
        hint="Pulse, breaths a minute, colour of the skin"
        testID="hurt-seen"
      />
      <Input
        value={check.did}
        onChange={(did) => set({ ...check, did })}
        max={HURT_LIMITS.did}
        hint="Pressed on the wound, kept warm"
        testID="hurt-did"
      />
    </>
  );
}

/**
 * Hurt people and the handover to the ambulance (ADR-070). With `onlyOpen` it shows nothing while
 * nobody is hurt.
 */
export function CasualtyCard({ onlyOpen = false }: { onlyOpen?: boolean }) {
  const { hasTeam, canLead, hurt, members, nowSec, busy, error, run } = useFieldActions();
  /** 'new', the id of the card that gets a check, or null. */
  const [form, setForm] = useState<string | null>(null);
  const [what, setWhat] = useState('');
  const [place, setPlace] = useState('');
  const [who, setWho] = useState('');
  const [injuries, setInjuries] = useState('');
  const [minutesAgo, setMinutesAgo] = useState(0);
  const [check, setCheck] = useState<HurtCheck>(NO_CHECK);
  const [handover, setHandover] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  /** The button that waits for its second tap: "<how>:<id>". */
  const [armed, setArmed] = useState<string | null>(null);

  if (!hasTeam || (onlyOpen && hurt.length === 0)) return null;
  const self = members.find((m) => m.isSelf)?.peerIdHex.toLowerCase() ?? '';

  const openForm = (id: string) => {
    setWhat('');
    setPlace('');
    setWho('');
    setInjuries('');
    setMinutesAgo(0);
    setCheck(NO_CHECK);
    setForm(id);
  };

  const send = async (id: string) => {
    const ok = await run(() =>
      id === 'new'
        ? fieldWatcher.reportHurt({ what, place, who, injuries, minutesAgo }, check)
        : fieldWatcher.checkHurt(id, check)
    );
    if (ok) setForm(null);
  };

  const formButtons = (id: string, label: string, ready: boolean) => (
    <View style={styles.buttons}>
      <Pressable accessibilityRole="button" onPress={() => setForm(null)} style={styles.cancel}>
        <Text style={styles.text}>Cancel</Text>
      </Pressable>
      <Pressable
        accessibilityRole="button"
        disabled={busy || !ready}
        onPress={() => void send(id)}
        style={({ pressed }) => [styles.send, (pressed || busy || !ready) && styles.pressed]}
        testID="hurt-send"
      >
        <Text style={[styles.buttonText, styles.textOn]}>{label}</Text>
      </Pressable>
    </View>
  );

  const small = (label: string, onPress: () => void, testID: string, warn = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={busy}
      hitSlop={4}
      onPress={onPress}
      style={styles.small}
      testID={testID}
    >
      <Text style={[styles.smallText, warn && { color: colors.warningAmber }]}>{label}</Text>
    </Pressable>
  );

  /** Two taps: the card goes away for the whole team. */
  const closeButton = (c: Casualty, how: HurtEnd, label: string) => {
    const key = `${how}:${c.id}`;
    const on = armed === key;
    return small(
      on ? 'Sure? Tap again' : label,
      () => {
        setArmed(on ? null : key);
        if (on) void run(() => fieldWatcher.closeHurt(c.id, how));
      },
      `hurt-${how}-${c.id}`,
      on
    );
  };

  return (
    <View style={styles.card} testID="hurt-card">
      <Text style={styles.title}>Hurt people</Text>
      <Text style={styles.text} testID="hurt-summary">
        {hurtBoardTitle(hurt)}
      </Text>

      {hurt.map((c) => {
        const aid = aidForCasualty(c);
        const warn = isSerious(c) || isCheckDue(c, nowSec);
        const text = handover === c.id ? handoverText(c, nowSec) : null;
        return (
          <View key={`${c.peerIdHex}:${c.id}`} style={styles.row} testID={`hurt-${c.id}`}>
            <Text style={styles.name}>{casualtyText(c)}</Text>
            <Text style={styles.meta}>
              {`${c.who ? `${c.who} · ` : ''}at ${formatClock(c.hurtAt, nowSec)} · card by ${c.isSelf ? 'you' : c.name}`}
            </Text>
            {c.injuries ? <Text style={styles.meta}>{`Injuries: ${c.injuries}`}</Text> : null}
            <Text style={[styles.state, warn && styles.warn]} testID={`hurt-state-${c.id}`}>
              {hurtStateText(c, nowSec)}
            </Text>
            {aid !== null ? (
              <Text style={styles.danger} testID={`hurt-aid-${c.id}`}>
                {`Now: First aid, “${FIRST_AID_CARDS.get(aid)?.title ?? aid}”`}
              </Text>
            ) : null}
            {form === c.id ? (
              <>
                <CheckFields check={check} set={setCheck} />
                {formButtons(c.id, 'Save the check', true)}
              </>
            ) : (
              <View style={styles.moves}>
                {small('Add a check', () => openForm(c.id), `hurt-check-${c.id}`)}
                {small(
                  text === null ? 'Handover' : 'Hide handover',
                  () => {
                    setCopied(false);
                    setHandover(text === null ? c.id : null);
                  },
                  `hurt-handover-${c.id}`
                )}
              </View>
            )}
            {form !== c.id && (canLead || c.helpers.includes(self)) ? (
              <View style={styles.closing}>
                <View style={styles.half}>{closeButton(c, 'handed', 'Ambulance has them')}</View>
                <View style={styles.half}>{closeButton(c, 'well', 'No more help needed')}</View>
              </View>
            ) : null}
            {text !== null ? (
              <>
                <Text style={styles.handover} selectable testID="hurt-handover-text">
                  {text}
                </Text>
                <View style={styles.moves}>
                  {small(
                    'Share',
                    () => void Share.share({ message: text }).catch(() => undefined),
                    'hurt-share'
                  )}
                  {small(
                    copied ? 'Copied' : 'Copy',
                    () =>
                      void copyTextToClipboard(text)
                        .then(() => setCopied(true))
                        .catch(() => undefined),
                    'hurt-copy'
                  )}
                </View>
              </>
            ) : null}
          </View>
        );
      })}

      {form === 'new' ? (
        <View style={styles.row}>
          <Text style={styles.label}>What happened</Text>
          <View style={styles.chips}>
            {HURT_WORDS.map((w) => (
              <Choice
                key={w}
                label={w}
                on={w === what}
                onPress={() => setWhat(w)}
                testID={`hurt-word-${w}`}
              />
            ))}
          </View>
          <Input
            value={what}
            onChange={setWhat}
            max={HURT_LIMITS.what}
            hint="Or in your own words"
            testID="hurt-what"
          />
          <Text style={styles.label}>When</Text>
          <View style={styles.chips}>
            {WHEN.map(([m, label]) => (
              <Choice
                key={m}
                label={label}
                on={m === minutesAgo}
                onPress={() => setMinutesAgo(m)}
                testID={`hurt-when-${m}`}
              />
            ))}
          </View>
          <CheckFields check={check} set={setCheck} />
          <Text style={styles.label}>Where, who, and what is hurt</Text>
          <Input
            value={place}
            onChange={setPlace}
            max={TRIP_PLACE_MAX}
            hint="Where they are"
            testID="hurt-place"
          />
          <Input
            value={who}
            onChange={setWho}
            max={HURT_LIMITS.who}
            hint="Man, about 40. No name here"
            testID="hurt-who"
          />
          <Input
            value={injuries}
            onChange={setInjuries}
            max={HURT_LIMITS.injuries}
            hint="Left leg, heavy bleeding"
            testID="hurt-injuries"
          />
          {formButtons('new', 'Tell the team', what.trim() !== '')}
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={() => openForm('new')}
          style={({ pressed }) => [styles.open, pressed && styles.pressed]}
          testID="hurt-open"
        >
          <Text style={styles.buttonText}>Someone is hurt</Text>
        </Pressable>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.note}>
        Help first, then write. This does not call an ambulance and raises no alarm: call the
        emergency number and use SOS. Check again at least every 15 minutes, sooner for children,
        older people and bad injuries. The whole team can read the card.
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
  name: { ...typography.body, color: colors.textPrimary, fontWeight: '700' },
  meta: { ...typography.caption, color: colors.textSecondary },
  state: { ...typography.body, color: colors.textPrimary },
  warn: { color: colors.warningAmber, fontWeight: '700' },
  danger: { ...typography.body, color: colors.dangerSos, fontWeight: '700' },
  handover: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    padding: spacing.sm,
    marginTop: spacing.xs,
  },
  moves: { flexDirection: 'row', flexWrap: 'wrap', columnGap: spacing.md },
  /** Fixed halves: the second tap must not land on the other button. */
  closing: { flexDirection: 'row', gap: spacing.md },
  half: { flex: 1 },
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
  chipOn: { backgroundColor: colors.accentCyan },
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
    backgroundColor: colors.accentCyan,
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
  buttonText: { ...typography.heading, color: colors.textPrimary },
  pressed: { opacity: 0.6 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  note: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
});
