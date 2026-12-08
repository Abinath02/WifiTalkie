import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';

import { copyTextToClipboard } from '../../services/clipboard';
import {
  formatSelfTestReportText,
  runOnDeviceSelfTest,
  type SelfTestReport,
} from '../../services/selfTest';
import { theme } from '../theme';

export function SelfTestPanel() {
  const [running, setRunning] = useState(false);
  const [includeSlow, setIncludeSlow] = useState(false);
  const [stage, setStage] = useState<string>('Idle');
  const [ticks, setTicks] = useState(0);
  const tickRef = useRef(0);
  const [report, setReport] = useState<SelfTestReport | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  // Visible 100ms ticking counter proving JS/UI stays responsive during async scrypt.
  useEffect(() => {
    const id = setInterval(() => {
      tickRef.current += 1;
      setTicks(tickRef.current);
    }, 100);
    return () => clearInterval(id);
  }, []);

  const handleRun = async () => {
    setRunning(true);
    setRunError(null);
    setCopiedNotice(null);
    try {
      const result = await runOnDeviceSelfTest({
        includeHeavyScrypt: includeSlow,
        onProgress: (nextStage) => setStage(nextStage),
        getTickCount: () => tickRef.current,
      });
      setReport(result);
      setStage(result.allPassed ? 'Completed (PASS)' : 'Completed (FAIL)');
    } catch (err) {
      setRunError(err instanceof Error ? err.message : String(err));
      setStage('Error');
    } finally {
      setRunning(false);
    }
  };

  const handleCopy = async () => {
    if (!report) {
      return;
    }
    await copyTextToClipboard(formatSelfTestReportText(report));
    setCopiedNotice('Self-test report copied to clipboard.');
  };

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <Text style={styles.title}>On-Device Crypto & Vector Self-Test</Text>
        <View style={styles.tickBadge}>
          <Text style={styles.tickText} testID="selftest-tick-counter">
            UI TICK: {ticks}
          </Text>
        </View>
      </View>

      <Text style={styles.subtitle}>
        Runs all crypto.json, packets.json, floor.json, and session.json vectors plus Hermes checks,
        live session handshake/channel, and fast benchmarks. Enable the switch below to include slow
        scrypt (log2N=14 & 15) benchmarks.
      </Text>

      <View style={styles.switchRow}>
        <Text style={styles.switchLabel}>Include slow benchmarks (scrypt ~35s)</Text>
        <Switch
          value={includeSlow}
          onValueChange={setIncludeSlow}
          disabled={running}
          trackColor={{ false: theme.colors.border, true: theme.colors.accentCyanDim }}
          thumbColor={includeSlow ? theme.colors.accentCyan : theme.colors.textMuted}
        />
      </View>

      <View style={styles.buttonRow}>
        <Pressable
          accessibilityRole="button"
          disabled={running}
          onPress={() => void handleRun()}
          style={({ pressed }) => [
            styles.primaryBtn,
            running && styles.btnDisabled,
            pressed && !running && styles.btnPressed,
          ]}
        >
          <Text style={styles.primaryBtnText}>
            {running ? 'Running Self-Test...' : 'Run Self-Test'}
          </Text>
        </Pressable>

        {report !== null && (
          <Pressable
            accessibilityRole="button"
            onPress={() => void handleCopy()}
            style={({ pressed }) => [styles.secondaryBtn, pressed && styles.btnPressed]}
          >
            <Text style={styles.secondaryBtnText}>Copy Report</Text>
          </Pressable>
        )}
      </View>

      <Text style={styles.stageText} testID="selftest-stage">
        Stage: {stage}
      </Text>

      {copiedNotice !== null && <Text style={styles.noticeText}>{copiedNotice}</Text>}
      {runError !== null && <Text style={styles.errorText}>Error: {runError}</Text>}

      {report !== null && (
        <View style={styles.reportBox} testID="selftest-report">
          <Text
            style={[styles.summaryHeader, report.allPassed ? styles.passText : styles.failText]}
          >
            {report.allPassed ? 'ALL CHECKS PASSED' : 'FAILURES DETECTED'} · {report.runtime} ·{' '}
            {report.devMode ? 'DEV' : 'RELEASE'}
          </Text>
          <Text style={styles.monoLine}>
            Total: {report.totalPassed} passed / {report.totalFailed} failed (
            {report.totalDurationMs.toFixed(0)} ms)
          </Text>

          <Text style={styles.sectionLabel}>GROUPS</Text>
          {report.groups.map((g) => (
            <View key={g.group} style={styles.groupBlock}>
              <Text style={[styles.monoLine, g.failed === 0 ? styles.passText : styles.failText]}>
                [{g.failed === 0 ? 'PASS' : 'FAIL'}] {g.group}: {g.passed}/{g.passed + g.failed}
              </Text>
              {g.items
                .filter((item) => !item.passed || g.group.includes('Hermes'))
                .map((item) => (
                  <Text
                    key={item.name}
                    style={[styles.detailLine, item.passed ? styles.mutedLine : styles.failText]}
                  >
                    • {item.passed ? 'OK' : 'FAIL'} {item.name}
                    {item.detail ? `: ${item.detail}` : ''}
                  </Text>
                ))}
            </View>
          ))}

          <Text style={styles.sectionLabel}>TIMINGS (ms)</Text>
          {report.timings.map((t) => (
            <Text key={t.label} style={styles.monoLine}>
              {t.label}: {t.ms.toFixed(2)} ms{t.note ? ` (${t.note})` : ''}
            </Text>
          ))}
          <Text style={styles.monoLine}>
            UI counter ticks during scrypt: {report.scryptCounterDelta}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.lg,
    padding: theme.spacing.md,
    gap: theme.spacing.sm,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing.xs,
  },
  title: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
    flex: 1,
  },
  tickBadge: {
    backgroundColor: theme.colors.accentCyanDim,
    borderColor: theme.colors.accentCyan,
    borderWidth: 1,
    borderRadius: theme.radii.pill,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 4,
  },
  tickText: {
    ...theme.typography.mono,
    color: theme.colors.accentCyan,
  },
  subtitle: {
    ...theme.typography.caption,
    color: theme.colors.textSecondary,
  },
  switchRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing.sm,
  },
  switchLabel: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
    flex: 1,
  },
  buttonRow: {
    flexDirection: 'row',
    gap: theme.spacing.xs,
  },
  primaryBtn: {
    flex: 1,
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.sm,
    paddingHorizontal: theme.spacing.md,
    alignItems: 'center',
  },
  secondaryBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.sm,
    paddingHorizontal: theme.spacing.md,
    alignItems: 'center',
  },
  btnDisabled: {
    opacity: 0.55,
  },
  btnPressed: {
    opacity: 0.8,
  },
  primaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.textInverse,
    fontWeight: '700',
  },
  secondaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
    fontWeight: '600',
  },
  stageText: {
    ...theme.typography.mono,
    color: theme.colors.textSecondary,
  },
  noticeText: {
    ...theme.typography.caption,
    color: theme.colors.accentEmerald,
  },
  errorText: {
    ...theme.typography.caption,
    color: theme.colors.dangerSos,
  },
  reportBox: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.borderSubtle,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    padding: theme.spacing.sm,
    gap: 4,
  },
  summaryHeader: {
    ...theme.typography.caption,
    fontWeight: '700',
  },
  sectionLabel: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    marginTop: theme.spacing.xs,
  },
  groupBlock: {
    gap: 2,
  },
  monoLine: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
  },
  detailLine: {
    ...theme.typography.mono,
    fontSize: 11,
    paddingLeft: 8,
  },
  mutedLine: {
    color: theme.colors.textSecondary,
  },
  passText: {
    color: theme.colors.accentEmerald,
  },
  failText: {
    color: theme.colors.dangerSos,
  },
});
