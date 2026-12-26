import React, { useState } from 'react';
import {
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  DANGER_WHAT_MAX,
  DANGER_WORDS,
  SITE_LIMITS,
  unansweredEvacuation,
} from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useFieldProfile, useFieldStore } from '../../state/useFieldStore';
import { theme } from '../theme';
import { CheckInButtons } from './CheckInButtons';
import { telUrl } from './fieldView';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;
const HOLD_MS = 2_000;

/** Calls everybody out, like a fire alarm: anyone may, with a hold of two seconds (ADR-071). */
export function EvacuateCard() {
  const profile = useFieldProfile();
  const site = useFieldStore((s) => s.status.site?.site ?? null);
  const { hasTeam, roll, busy, error, run } = useFieldActions();
  const [open, setOpen] = useState(false);
  const [why, setWhy] = useState('');
  const [meet, setMeet] = useState('');
  const [holding, setHolding] = useState(false);
  const [fired, setFired] = useState(false);

  // While it runs, the headcount card shows who is out. The hold button stays until the finger
  // lifts: taking it away earlier swallows the next tap, which would be "I'm out".
  if (!holding && (!hasTeam || roll?.out)) {
    if (open) setOpen(false);
    return null;
  }

  const start = () => void run(() => fieldWatcher.startEvacuation(why, meet));

  return (
    <View style={styles.card} testID="evacuate-card">
      <Text style={styles.title}>Everybody out</Text>
      <Text style={styles.text}>
        Sounds an alarm on every phone in reach until its person answers, and counts who is out.
      </Text>
      {open ? (
        <>
          <Text style={styles.label}>Why (may be empty)</Text>
          <View style={styles.chips}>
            {['Fire', ...DANGER_WORDS[profile.id]].map((w) => (
              <Pressable
                key={w}
                accessibilityRole="button"
                accessibilityState={{ selected: w === why }}
                onPress={() => setWhy(w === why ? '' : w)}
                style={[styles.chip, w === why && styles.chipOn]}
                testID={`evacuate-word-${w}`}
              >
                <Text style={[styles.chipText, w === why && styles.textOn]}>{w}</Text>
              </Pressable>
            ))}
          </View>
          <TextInput
            style={styles.input}
            value={why}
            onChangeText={setWhy}
            maxLength={DANGER_WHAT_MAX}
            placeholder="Or in your own words"
            placeholderTextColor={colors.textMuted}
            testID="evacuate-why"
          />
          <Text style={styles.label}>Where to meet</Text>
          <TextInput
            style={styles.input}
            value={meet}
            onChangeText={setMeet}
            maxLength={SITE_LIMITS.meetingPoint}
            placeholder="A safe place that everybody knows"
            placeholderTextColor={colors.textMuted}
            testID="evacuate-meet"
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Hold for two seconds to call everybody out"
            disabled={busy && !holding}
            delayLongPress={HOLD_MS}
            onPressIn={() => setHolding(true)}
            onPressOut={() => {
              setHolding(false);
              setFired(false);
            }}
            onLongPress={() => {
              setFired(true);
              start();
            }}
            style={[styles.hold, holding && styles.holdOn, busy && styles.pressed]}
            testID="evacuate-hold"
          >
            <Text style={styles.holdText}>
              {busy
                ? 'Sending…'
                : fired
                  ? 'Let go'
                  : holding
                    ? 'Keep holding…'
                    : 'Hold 2 s: everybody out'}
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => setOpen(false)}
            style={styles.cancel}
            testID="evacuate-cancel"
          >
            <Text style={styles.text}>Cancel</Text>
          </Pressable>
        </>
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setWhy('');
            setMeet(site?.meetingPoint ?? '');
            setOpen(true);
          }}
          style={({ pressed }) => [styles.openBtn, pressed && styles.pressed]}
          testID="evacuate-open"
        >
          <Text style={styles.holdText}>Call everybody out</Text>
        </Pressable>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.note}>
        It reaches only phones in Wi-Fi reach with WifiTalkie online. It does not replace the alarm
        of the site, and it calls no fire brigade.
      </Text>
    </View>
  );
}

/** Over the whole app until this person answers (ADR-071). */
export function EvacuationAlert() {
  const actions = useFieldActions();
  const status = useFieldStore((s) => s.status);
  const [hidden, setHidden] = useState<string | null>(null);
  const roll = actions.hasTeam ? unansweredEvacuation(status, actions.members) : null;
  if (roll === null || roll.out === null || hidden === roll.id) return null;
  const { why, meet } = roll.out;
  const phone = status.site?.site.emergencyPhone ?? '';
  const url = telUrl(phone);
  const hide = () => {
    fieldWatcher.silence();
    setHidden(roll.id);
  };
  return (
    <Modal visible animationType="none" onRequestClose={hide} statusBarTranslucent>
      <ScrollView
        style={styles.alert}
        contentContainerStyle={styles.alertContent}
        testID="evacuation-alert"
      >
        <Text style={styles.big} accessibilityRole="header">
          🚨 EVERYBODY OUT
        </Text>
        {why ? <Text style={styles.why}>{why}</Text> : null}
        <Text style={styles.go}>{meet ? `Go to: ${meet}` : 'Leave now.'}</Text>
        <Text style={styles.alertText}>
          {`Called by ${roll.startedBy}. Leave first. Answer when you are out.`}
        </Text>
        <CheckInButtons actions={actions} />
        {actions.error ? <Text style={styles.alertText}>{actions.error}</Text> : null}
        {url !== null ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => void Linking.openURL(url).catch(() => undefined)}
            style={styles.alertBtn}
            testID="evacuation-call"
          >
            <Text style={styles.alertBtnText}>{`Call ${phone}`}</Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          onPress={hide}
          style={styles.alertBtn}
          testID="evacuation-hide"
        >
          <Text style={styles.alertBtnText}>Stop the sound, answer later</Text>
        </Pressable>
      </ScrollView>
    </Modal>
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
  hold: {
    marginTop: spacing.md,
    minHeight: 60,
    borderRadius: radii.md,
    borderWidth: 2,
    borderColor: colors.dangerSos,
    alignItems: 'center',
    justifyContent: 'center',
  },
  holdOn: { backgroundColor: colors.dangerSosDim },
  holdText: { ...typography.heading, color: colors.dangerSos },
  openBtn: {
    marginTop: spacing.md,
    minHeight: 48,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.dangerSos,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cancel: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.6 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  note: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
  alert: { flex: 1, backgroundColor: colors.background },
  alertContent: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: spacing.lg,
    borderWidth: 6,
    borderColor: colors.dangerSos,
  },
  big: { fontSize: 34, lineHeight: 42, fontWeight: '800', color: colors.dangerSos },
  why: {
    fontSize: 26,
    lineHeight: 34,
    fontWeight: '700',
    color: colors.textPrimary,
    marginTop: 12,
  },
  go: {
    fontSize: 24,
    lineHeight: 32,
    fontWeight: '700',
    color: colors.warningAmber,
    marginTop: 12,
  },
  alertText: { ...typography.body, color: colors.textPrimary, marginTop: spacing.md },
  alertBtn: {
    minHeight: 52,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: spacing.sm,
  },
  alertBtnText: { ...typography.body, fontWeight: '700', color: colors.accentCyan },
});
