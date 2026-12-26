import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  casualtyText,
  dangerText,
  evacuationText,
  isSerious,
  jobText,
  keepOutAt,
} from '../../core/fields';
import { theme } from '../theme';
import { CheckInButtons, OffDutyButton } from './CheckInButtons';
import { dangersForSelf, headcountTitle, notOutText } from './fieldView';
import { JobAnswer } from './JobCard';
import { TripButtons } from './TripBoardCard';
import { useFieldActions } from './useFieldActions';

const { colors, spacing, radii, typography } = theme;

/**
 * On the talk screen: "everybody out" (ADR-071), someone who is badly hurt (ADR-070), a place to
 * keep out of (ADR-065), a running roll call, a check-in or return that is due (ADR-061, ADR-063),
 * or a job for this person (ADR-067).
 */
export function FieldPromptCard() {
  const actions = useFieldActions();
  const { prompt, error, roll } = actions;
  const out = actions.hasTeam && roll !== null && roll.out !== null ? roll : null;
  const keepOut = dangersForSelf(actions.dangers, actions.ownTrip);
  const hurt = actions.hurt.filter(isSerious);
  // One question at a time: the card must stay small.
  const job = prompt === null ? actions.askedJob : null;
  if (
    prompt === null &&
    out === null &&
    job === null &&
    error === null &&
    keepOut.length === 0 &&
    (hurt.length === 0 || !actions.hasTeam)
  )
    return null;
  const jobDangers = job === null ? [] : keepOutAt(actions.dangers, job.place);
  return (
    <View style={styles.card} testID="field-prompt">
      {out !== null ? (
        <>
          <Text style={styles.danger} numberOfLines={2} testID="field-out">
            {`🚨 Everybody out${evacuationText(out) === '' ? '' : `: ${evacuationText(out)}`}`}
          </Text>
          <Text style={styles.title} numberOfLines={3} testID="field-out-count">
            {[headcountTitle(actions.headcount, true, true), notOutText(actions.headcount)]
              .filter((t) => t !== '')
              .join(' · ')}
          </Text>
        </>
      ) : null}
      {hurt.length > 0 ? (
        <Text style={styles.danger} numberOfLines={2} testID="field-hurt">
          {`🩹 Badly hurt: ${casualtyText(hurt[0])}${hurt.length > 1 ? ` (and ${hurt.length - 1} more)` : ''}`}
        </Text>
      ) : null}
      {keepOut.length > 0 ? (
        <Text style={styles.danger} numberOfLines={2} testID="field-keep-out">
          {`⛔ Keep out: ${dangerText(keepOut[0])}${keepOut.length > 1 ? ` (and ${keepOut.length - 1} more)` : ''}`}
        </Text>
      ) : null}
      {job !== null ? (
        <>
          <Text style={styles.title} numberOfLines={2} testID="field-job">
            {`${job.urgent ? '❗ Now' : '🛠️ For you'}: ${jobText(job)} (${job.name})`}
          </Text>
          {jobDangers.length > 0 ? (
            <Text style={styles.danger} numberOfLines={2} testID="field-job-danger">
              {`⛔ Keep out: ${dangerText(jobDangers[0])}`}
            </Text>
          ) : null}
          <JobAnswer job={job} actions={actions} />
        </>
      ) : null}
      {prompt !== null || (error !== null && job === null) ? (
        <>
          <Text style={styles.title}>
            {prompt?.kind === 'roll'
              ? out !== null
                ? `From ${prompt.by}. Are you out?`
                : `📋 Roll call from ${prompt.by}`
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
