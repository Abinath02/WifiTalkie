import React, { useState } from 'react';
import { Share, StyleSheet, Text, TextInput, View } from 'react-native';

import { REPORT_HOURS, REPORT_NOTE_MAX } from '../../core/fields';
import { copyTextToClipboard } from '../../services/clipboard';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { theme } from '../theme';
import { PrimaryButton, SegmentButton, SmallButton } from './formParts';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/** For leaders: what happened in the shift, to hand over to the next one (ADR-065). */
export function ShiftReportCard() {
  const { hasTeam, canLead, busy, error, run } = useFieldActions();
  const [hours, setHours] = useState(12);
  const [note, setNote] = useState('');
  const [report, setReport] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  if (!hasTeam || !canLead) return null;

  const make = () =>
    void run(async () => {
      setCopied(false);
      setReport(null);
      let text: string | null;
      try {
        text = await fieldWatcher.report(hours, note);
      } catch {
        return 'The messages could not be read. Try again.';
      }
      setReport(text);
      return text === null ? 'Join a team first.' : null;
    });

  return (
    <View style={styles.card} testID="report-card">
      <Text style={styles.title}>Shift report</Text>
      <Text style={styles.text}>
        Open dangers, who is still out, SOS, evacuations and calls for help, for the next shift.
      </Text>
      <View style={styles.row}>
        {REPORT_HOURS.map((h) => (
          <SegmentButton
            key={h}
            label={`Last ${h} h`}
            active={h === hours}
            onPress={() => setHours(h)}
            testID={`report-hours-${h}`}
          />
        ))}
      </View>
      <TextInput
        style={styles.input}
        value={note}
        onChangeText={setNote}
        maxLength={REPORT_NOTE_MAX}
        multiline
        placeholder="Notes for the next shift"
        placeholderTextColor={colors.textMuted}
        testID="report-note"
      />
      <PrimaryButton label="Make the report" disabled={busy} onPress={make} testID="report-make" />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {report !== null ? (
        <>
          <Text style={styles.report} selectable testID="report-text">
            {report}
          </Text>
          <View style={styles.row}>
            <SmallButton
              label="Share"
              onPress={() => void Share.share({ message: report }).catch(() => undefined)}
              testID="report-share"
            />
            <SmallButton
              label={copied ? 'Copied' : 'Copy'}
              onPress={() =>
                void copyTextToClipboard(report)
                  .then(() => setCopied(true))
                  .catch(() => undefined)
              }
              testID="report-copy"
            />
          </View>
          <Text style={styles.note}>
            It has names and places in it. Once shared, WifiTalkie does not protect it any more.
          </Text>
        </>
      ) : null}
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
  row: { flexDirection: 'row', gap: spacing.xs, marginTop: spacing.sm },
  input: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
    marginTop: spacing.sm,
    minHeight: 72,
    textAlignVertical: 'top',
  },
  report: {
    ...typography.caption,
    color: colors.textPrimary,
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    padding: spacing.sm,
    marginTop: spacing.sm,
  },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  note: { ...typography.caption, color: colors.textMuted, marginTop: spacing.sm },
});
