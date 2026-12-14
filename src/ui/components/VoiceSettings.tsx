import React, { useEffect } from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';

import { useEngineStore } from '../../state/useEngineStore';
import { useVoiceStore } from '../../state/useVoiceStore';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

type Row = { key: 'noiseSuppression' | 'silenceTrim' | 'vox'; title: string; desc: string };

const ROWS: Row[] = [
  {
    key: 'noiseSuppression',
    title: 'Noise suppression',
    desc: 'A small neural network (RNNoise) removes wind, traffic and crowd noise from your voice before it is sent.',
  },
  {
    key: 'silenceTrim',
    title: 'Skip silence',
    desc: 'While you hold the talk button, pauses are not sent. Saves Wi-Fi airtime.',
  },
  {
    key: 'vox',
    title: 'Hands-free talk (VOX)',
    desc: 'Start speaking to talk on the selected channel; stop for 1.5 s to end. The microphone stays on while you are online and uses more battery.',
  },
];

/** Voice processing switches (ADR-047). Stored natively; applied at once when online. */
export function VoiceSettings() {
  const options = useVoiceStore((s) => s.options);
  const error = useVoiceStore((s) => s.error);
  const refresh = useVoiceStore((s) => s.refresh);
  const toggle = useVoiceStore((s) => s.toggle);
  const engineState = useEngineStore((s) => s.state);

  // The model loads when the engine starts: refresh so the note below is current.
  useEffect(() => {
    refresh();
    if (engineState !== 'RUNNING') return undefined;
    const timer = setTimeout(refresh, 1500);
    return () => clearTimeout(timer);
  }, [engineState, refresh]);

  const modelMissing =
    engineState === 'RUNNING' && options.noiseSuppression && !options.mlAvailable;

  return (
    <View style={styles.card} testID="voice-settings">
      <Text style={styles.title}>Voice</Text>
      {ROWS.map((row) => (
        <View key={row.key} style={styles.row}>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>{row.title}</Text>
            <Text style={styles.rowDesc}>{row.desc}</Text>
          </View>
          <Switch
            accessibilityLabel={row.title}
            value={options[row.key]}
            onValueChange={(v) => void toggle(row.key, v)}
            trackColor={{ false: colors.border, true: colors.accentCyanDim }}
            thumbColor={options[row.key] ? colors.accentCyan : colors.textMuted}
            testID={`voice-${row.key}`}
          />
        </View>
      ))}
      {modelMissing ? (
        <Text style={styles.note} testID="voice-model-missing">
          The noise model is not loaded on this phone; your voice is sent without it.
        </Text>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  title: {
    ...typography.heading,
    color: colors.textPrimary,
    marginBottom: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: spacing.sm,
    borderTopColor: colors.borderSubtle,
    borderTopWidth: 1,
  },
  rowText: {
    flex: 1,
    marginRight: spacing.sm,
  },
  rowTitle: {
    ...typography.body,
    color: colors.textPrimary,
    fontWeight: '600',
  },
  rowDesc: {
    ...typography.body,
    fontSize: 13,
    color: colors.textMuted,
  },
  note: {
    ...typography.body,
    fontSize: 13,
    color: colors.warningAmber,
    marginTop: spacing.xs,
  },
  error: {
    ...typography.body,
    fontSize: 13,
    color: colors.dangerSos,
    marginTop: spacing.xs,
  },
});
