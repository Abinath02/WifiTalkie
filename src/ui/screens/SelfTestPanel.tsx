import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';

import { copyTextToClipboard } from '../../services/clipboard';
import {
  formatNativeCryptoReportText,
  runNativeCryptoSelfTest,
  type NativeCryptoSelfTestReport,
} from '../../services/nativeCryptoSelfTest';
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
  const [nativeRunning, setNativeRunning] = useState(false);
  const [nativeReport, setNativeReport] = useState<NativeCryptoSelfTestReport | null>(null);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [copiedNotice, setCopiedNotice] = useState<string | null>(null);

  // Visible 100ms ticking counter proving JS/UI stays responsive while a self-test is running.
  useEffect(() => {
    if (!running && !nativeRunning) {
      return undefined;
    }
    const id = setInterval(() => {
      tickRef.current += 1;
      setTicks(tickRef.current);
    }, 100);
    return () => clearInterval(id);
  }, [running, nativeRunning]);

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

  const handleRunNativeCrypto = async () => {
    setNativeRunning(true);
    setNativeError(null);
    setCopiedNotice(null);
    try {
      const res = await runNativeCryptoSelfTest();
      if (res.ok) {
        setNativeReport(res.report);
      } else {
        setNativeError(res.error);
      }
    } catch (err) {
      setNativeError(err instanceof Error ? err.message : String(err));
    } finally {
      setNativeRunning(false);
    }
  };

  const handleCopyNative = async () => {
    if (!nativeReport) {
      return;
    }
    await copyTextToClipboard(formatNativeCryptoReportText(nativeReport));
    setCopiedNotice('Native crypto report copied to clipboard.');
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

      {__DEV__ && (
        <View style={styles.buttonRow}>
          <Pressable
            accessibilityRole="button"
            disabled={nativeRunning}
            onPress={() => void handleRunNativeCrypto()}
            style={({ pressed }) => [
              styles.secondaryBtn,
              styles.nativeBtnFlex,
              nativeRunning && styles.btnDisabled,
              pressed && !nativeRunning && styles.btnPressed,
            ]}
            testID="run-native-crypto-btn"
          >
            <Text style={styles.secondaryBtnText}>
              {nativeRunning ? 'Running Native Crypto...' : 'Run Native Crypto (Conscrypt)'}
            </Text>
          </Pressable>
          {nativeReport !== null && (
            <Pressable
              accessibilityRole="button"
              onPress={() => void handleCopyNative()}
              style={({ pressed }) => [styles.secondaryBtn, pressed && styles.btnPressed]}
            >
              <Text style={styles.secondaryBtnText}>Copy Native</Text>
            </Pressable>
          )}
        </View>
      )}

      {nativeError !== null && (
        <Text style={styles.errorText} testID="native-crypto-error">
          Native Crypto Error: {nativeError}
        </Text>
      )}

      {nativeReport !== null && (
        <View style={styles.reportBox} testID="native-crypto-report">
          <Text
            style={[
              styles.summaryHeader,
              nativeReport.allPassed ? styles.passText : styles.failText,
            ]}
          >
            {nativeReport.allPassed ? 'NATIVE CRYPTO PASS' : 'NATIVE CRYPTO FAIL'} (
            {nativeReport.totalPassed}/{nativeReport.totalCases}) · SDK {nativeReport.sdkInt}
          </Text>
          <Text style={styles.monoLine}>AES/GCM: {nativeReport.aesGcmProvider}</Text>
          <Text style={styles.monoLine}>HmacSHA256: {nativeReport.hmacSha256Provider}</Text>
          <Text style={styles.detailLine}>
            Providers ({nativeReport.providers.length}): {nativeReport.providers.join(', ')}
          </Text>
          {nativeReport.groups.map((g) => (
            <Text
              key={g.group}
              style={[styles.monoLine, g.passed === g.total ? styles.passText : styles.failText]}
            >
              [{g.passed === g.total ? 'PASS' : 'FAIL'}] {g.group}: {g.passed}/{g.total}
            </Text>
          ))}
          {nativeReport.benchmarks && (
            <>
              <Text style={styles.sectionLabel}>NATIVE THROUGHPUT (DEV)</Text>
              <Text style={styles.monoLine}>
                VOICE 60B (20k): {nativeReport.benchmarks.voice60AvgMs.toFixed(4)} ms/pkt (
                {nativeReport.benchmarks.voice60TotalMs.toFixed(1)} ms)
              </Text>
              <Text style={styles.monoLine}>
                64 KiB (50x): seal {nativeReport.benchmarks.record64kSealAvgMs.toFixed(3)} ms · open{' '}
                {nativeReport.benchmarks.record64kOpenAvgMs.toFixed(3)} ms
              </Text>
              <Text style={styles.monoLine}>
                8 MiB bulk: seal {nativeReport.benchmarks.bulk8MiBSealMs.toFixed(1)} ms (
                {nativeReport.benchmarks.bulk8MiBSealMBps.toFixed(1)} MB/s) · open{' '}
                {nativeReport.benchmarks.bulk8MiBOpenMs.toFixed(1)} ms (
                {nativeReport.benchmarks.bulk8MiBOpenMBps.toFixed(1)} MB/s)
              </Text>
            </>
          )}
        </View>
      )}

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
  nativeBtnFlex: {
    flex: 1,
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
