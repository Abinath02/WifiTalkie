import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  JOB_WHAT_MAX,
  JOB_WORDS,
  TRIP_PLACE_MAX,
  TRIP_WORDS,
  dangerText,
  keepOutAt,
  type Job,
  type JobMove,
} from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useFieldProfile } from '../../state/useFieldStore';
import { theme } from '../theme';
import { dangerAge, jobBoardTitle, jobStateText } from './fieldView';
import { useFieldActions, type FieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** "I do it", and "I cannot" for the person a leader chose. */
export function JobAnswer({ job, actions }: { job: Job; actions: FieldActions }) {
  const { busy, run } = actions;
  return (
    <View style={styles.buttons}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`I do it: ${job.what}`}
        disabled={busy}
        onPress={() => void run(() => fieldWatcher.moveJob(job.id, 'take'))}
        style={({ pressed }) => [styles.take, (pressed || busy) && styles.pressed]}
        testID={`job-take-${job.id}`}
      >
        <Text style={[styles.openText, styles.textOn]}>I do it</Text>
      </Pressable>
      {job.forPerson?.isSelf === true ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`I cannot do it: ${job.what}`}
          disabled={busy}
          onPress={() => void run(() => fieldWatcher.moveJob(job.id, 'drop'))}
          style={({ pressed }) => [styles.cannot, (pressed || busy) && styles.pressed]}
          testID={`job-cannot-${job.id}`}
        >
          <Text style={styles.openText}>I cannot</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** What needs doing and who is on it (ADR-067). */
export function JobCard() {
  const profile = useFieldProfile();
  const actions = useFieldActions();
  const { hasTeam, canLead, dangers, jobs, members, nowSec, busy, error, run } = actions;
  const [open, setOpen] = useState(false);
  const [what, setWhat] = useState('');
  const [place, setPlace] = useState('');
  const [urgent, setUrgent] = useState(false);
  const [forPeer, setForPeer] = useState<string | null>(null);
  /** The button that waits for its second tap: "<move>:<job id>". */
  const [armed, setArmed] = useState<string | null>(null);

  if (!hasTeam) return null;

  const ask = async () => {
    if (await run(() => fieldWatcher.askJob(what, place, urgent, forPeer))) setOpen(false);
  };

  /** Two taps: the whole team sees these. */
  const moveButton = (job: Job, move: JobMove, label: string) => {
    const key = `${move}:${job.id}`;
    const on = armed === key;
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${on ? 'Confirm: ' : ''}${label}: ${job.what}`}
        disabled={busy}
        hitSlop={4}
        onPress={() => {
          setArmed(on ? null : key);
          if (on) void run(() => fieldWatcher.moveJob(job.id, move));
        }}
        style={styles.small}
        testID={`job-${move}-${job.id}`}
      >
        <Text style={[styles.smallText, on && { color: colors.warningAmber }]}>
          {on ? 'Sure? Tap again' : label}
        </Text>
      </Pressable>
    );
  };

  const choice = (key: string, label: string, on: boolean, onPress: () => void) => (
    <Pressable
      key={key}
      accessibilityRole="button"
      accessibilityState={{ selected: on }}
      onPress={onPress}
      style={[styles.chip, on && { backgroundColor: profile.accent.fg }]}
      testID={`job-${key}`}
    >
      <Text style={[styles.chipText, on && styles.textOn]}>{label}</Text>
    </Pressable>
  );

  const formDangers = open ? keepOutAt(dangers, place) : [];

  return (
    <View style={styles.card} testID="job-card">
      <Text style={styles.title}>Jobs</Text>
      <Text style={styles.text} testID="job-summary">
        {jobBoardTitle(jobs)}
      </Text>

      {jobs.map((j) => {
        const mine = j.doers.some((d) => d.isSelf);
        const forMe = j.forPerson?.isSelf === true;
        const declined =
          j.forPerson?.isSelf === true && j.cannot.includes(j.forPerson.peerIdHex.toLowerCase());
        const keepOut = keepOutAt(dangers, j.place);
        return (
          <View key={`${j.peerIdHex}:${j.id}`} style={styles.row} testID={`job-${j.id}`}>
            <Text style={styles.name}>
              {j.urgent ? <Text style={{ color: colors.warningAmber }}>❗ Now: </Text> : null}
              {j.what}
            </Text>
            <Text style={styles.meta}>
              {`${j.place ? `${j.place} · ` : ''}asked by ${j.isSelf ? 'you' : j.name}, ${dangerAge(j.at, nowSec)}`}
            </Text>
            <Text style={[styles.meta, mine && styles.mine]} testID={`job-state-${j.id}`}>
              {jobStateText(j, true)}
            </Text>
            {keepOut.map((d) => (
              <Text key={`${d.peerIdHex}:${d.id}`} style={styles.danger}>
                {`⛔ Keep out: ${dangerText(d)}`}
              </Text>
            ))}
            {j.doers.length === 0 && !declined ? <JobAnswer job={j} actions={actions} /> : null}
            <View style={styles.moves}>
              {j.doers.length === 0 && declined ? moveButton(j, 'take', 'I can do it now') : null}
              {!mine && j.doers.length > 0 ? moveButton(j, 'take', 'I help') : null}
              {mine || forMe || j.isSelf || canLead ? moveButton(j, 'done', 'Done') : null}
              {mine ? moveButton(j, 'drop', 'Give it back') : null}
              {j.isSelf || canLead ? moveButton(j, 'cancel', 'Not needed') : null}
            </View>
          </View>
        );
      })}

      {open ? (
        <View>
          <Text style={styles.label}>What</Text>
          <View style={styles.chips}>
            {JOB_WORDS[profile.id].map((w) => choice(`word-${w}`, w, w === what, () => setWhat(w)))}
          </View>
          <TextInput
            style={styles.input}
            value={what}
            onChangeText={setWhat}
            maxLength={JOB_WHAT_MAX}
            placeholder="Or in your own words"
            placeholderTextColor={colors.textMuted}
            testID="job-what"
          />
          <Text style={styles.label}>Where (may be empty)</Text>
          <TextInput
            style={styles.input}
            value={place}
            onChangeText={setPlace}
            maxLength={TRIP_PLACE_MAX}
            placeholder={TRIP_WORDS[profile.id].placeHint}
            placeholderTextColor={colors.textMuted}
            testID="job-place"
          />
          {formDangers.map((d) => (
            <Text key={`${d.peerIdHex}:${d.id}`} style={styles.danger}>
              {`⛔ Keep out: ${dangerText(d)}`}
            </Text>
          ))}
          <Text style={styles.label}>When</Text>
          <View style={styles.chips}>
            {choice('later', 'When possible', !urgent, () => setUrgent(false))}
            {choice('now', '❗ Now', urgent, () => setUrgent(true))}
          </View>
          {canLead && members.some((m) => !m.isSelf) ? (
            <>
              <Text style={styles.label}>Who</Text>
              <View style={styles.chips}>
                {choice('for-anyone', 'Anyone', forPeer === null, () => setForPeer(null))}
                {members
                  .filter((m) => !m.isSelf)
                  .map((m) =>
                    choice(`for-${m.peerIdHex}`, m.name, forPeer === m.peerIdHex, () =>
                      setForPeer(m.peerIdHex)
                    )
                  )}
              </View>
            </>
          ) : null}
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
              onPress={() => void ask()}
              style={({ pressed }) => [
                styles.send,
                { backgroundColor: profile.accent.fg },
                (pressed || busy || what.trim() === '') && styles.pressed,
              ]}
              testID="job-send"
            >
              <Text style={[styles.openText, styles.textOn]}>Ask the team</Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            setWhat('');
            setPlace('');
            setUrgent(false);
            setForPeer(null);
            setOpen(true);
          }}
          style={({ pressed }) => [styles.open, pressed && styles.pressed]}
          testID="job-open"
        >
          <Text style={styles.openText}>Ask for something</Text>
        </Pressable>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <Text style={styles.note}>
        For work, not for emergencies: use SOS or “Need help” when someone is in danger.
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
  mine: { color: colors.accentEmerald, fontWeight: '700' },
  danger: { ...typography.caption, color: colors.dangerSos, fontWeight: '700' },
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
  take: {
    flex: 1,
    minHeight: 44,
    borderRadius: radii.md,
    backgroundColor: colors.accentEmerald,
    alignItems: 'center',
    justifyContent: 'center',
  },
  cannot: {
    flex: 1,
    minHeight: 44,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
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
