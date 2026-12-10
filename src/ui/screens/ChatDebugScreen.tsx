import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  formatAdapterProbesReport,
  runAdapterProbes,
  type AdapterProbesReport,
} from '../../services/adapterProbes';
import {
  formatBlobProbeReport,
  runBlobProbe,
  type BlobProbeReport,
} from '../../services/blobProbe';
import {
  formatChatBenchmarksReport,
  formatSendTextBenchmarkReport,
  runChatBenchmarks,
  runSendTextBenchmark,
  type ChatBenchmarksReport,
  type StandaloneSendTextReport,
} from '../../services/chatBenchmarks';
import { chatService } from '../../services/chat';
import { copyTextToClipboard } from '../../services/clipboard';
import { deleteExpoSqlDatabase, openExpoSqlDatabase } from '../../services/expoSql';
import { useChatStore } from '../../state/useChatStore';
import { theme } from '../theme';

interface ChatDebugScreenProps {
  onClose: () => void;
}

const UI_TICK_INTERVAL_MS = 100;

/**
 * __DEV__-only Chat & SQLite Persistence Debug Screen.
 * Shows room picker, keyset-paginated timeline, sendText, per-stream heads,
 * conflicts count, own-stream safety state, and on-device 6a/6b/6c benchmarks.
 */
export function ChatDebugScreen({ onClose }: ChatDebugScreenProps) {
  const {
    chatState,
    selectedRoomId,
    messages,
    nextCursor,
    loading,
    sending,
    error,
    refresh,
    selectRoom,
    loadOlder,
    sendText,
    overrideOwnStreamUnknown,
    clearError,
  } = useChatStore();

  const [draft, setDraft] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  // C1 BLOB probe state
  const [probeRunning, setProbeRunning] = useState(false);
  const [probeReport, setProbeReport] = useState<BlobProbeReport | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  // Adapter durability/rollback/concurrency/lifecycle probes (a/b/c)
  const [adapterProbeRunning, setAdapterProbeRunning] = useState(false);
  const [adapterProbeReport, setAdapterProbeReport] = useState<AdapterProbesReport | null>(null);
  const [adapterProbeError, setAdapterProbeError] = useState<string | null>(null);

  // On-device benchmark state + 100 ms UI tick counter
  const [benchRunning, setBenchRunning] = useState(false);
  const [benchStage, setBenchStage] = useState('Idle');
  const [benchReport, setBenchReport] = useState<ChatBenchmarksReport | null>(null);
  const [send6cReport, setSend6cReport] = useState<StandaloneSendTextReport | null>(null);
  const [benchError, setBenchError] = useState<string | null>(null);
  const [uiTicks, setUiTicks] = useState(0);
  const tickRef = useRef(0);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Live push / link sync can change the timeline at any time: coalesce refreshes to one per 250 ms.
  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | null = null;
    const unsub = chatService.subscribeTimeline(() => {
      if (pending !== null) {
        return;
      }
      pending = setTimeout(() => {
        pending = null;
        void refresh();
      }, 250);
    });
    return () => {
      unsub();
      if (pending !== null) {
        clearTimeout(pending);
      }
    };
  }, [refresh]);

  useEffect(() => {
    const id = setInterval(() => {
      tickRef.current += 1;
      setUiTicks(tickRef.current);
    }, UI_TICK_INTERVAL_MS);
    return () => clearInterval(id);
  }, []);

  const handleSend = async () => {
    setNotice(null);
    clearError();
    if (!draft.trim()) {
      return;
    }
    const ok = await sendText(draft.trim());
    if (ok) {
      setDraft('');
      setNotice('Message signed & persisted.');
    }
  };

  const handleOverride = async () => {
    setNotice(null);
    clearError();
    const ok = await overrideOwnStreamUnknown();
    if (ok) {
      setNotice('OWN_HEAD_UNKNOWN overridden — local send enabled.');
    }
  };

  const handleRunBlobProbe = async () => {
    setProbeRunning(true);
    setProbeError(null);
    setProbeReport(null);
    setNotice(null);
    try {
      const report = await runBlobProbe({
        openDatabase: openExpoSqlDatabase,
        deleteDatabase: deleteExpoSqlDatabase,
      });
      setProbeReport(report);
    } catch (err) {
      setProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setProbeRunning(false);
    }
  };

  const handleRunAdapterProbes = async () => {
    setAdapterProbeRunning(true);
    setAdapterProbeError(null);
    setAdapterProbeReport(null);
    setNotice(null);
    try {
      const report = await runAdapterProbes({
        openDatabase: openExpoSqlDatabase,
        deleteDatabase: deleteExpoSqlDatabase,
      });
      setAdapterProbeReport(report);
    } catch (err) {
      setAdapterProbeError(err instanceof Error ? err.message : String(err));
    } finally {
      setAdapterProbeRunning(false);
    }
  };

  const handleRunSend6cOnly = async () => {
    setBenchRunning(true);
    setBenchError(null);
    setSend6cReport(null);
    setNotice(null);
    try {
      const report = await runSendTextBenchmark({
        openDatabase: openExpoSqlDatabase,
        deleteDatabase: deleteExpoSqlDatabase,
        onProgress: (stage) => setBenchStage(stage),
      });
      setSend6cReport(report);
      setBenchStage('6c Completed');
    } catch (err) {
      setBenchError(err instanceof Error ? err.message : String(err));
      setBenchStage('6c Failed');
    } finally {
      setBenchRunning(false);
    }
  };

  const handleRunBenchmarks = async () => {
    setBenchRunning(true);
    setBenchError(null);
    setBenchReport(null);
    setNotice(null);
    try {
      const report = await runChatBenchmarks({
        openDatabase: openExpoSqlDatabase,
        deleteDatabase: deleteExpoSqlDatabase,
        onProgress: (stage) => setBenchStage(stage),
        getTickCount: () => tickRef.current,
        uiTickIntervalMs: UI_TICK_INTERVAL_MS,
      });
      setBenchReport(report);
      setBenchStage('Completed');
    } catch (err) {
      setBenchError(err instanceof Error ? err.message : String(err));
      setBenchStage('Failed');
    } finally {
      setBenchRunning(false);
    }
  };

  const handleCopyBench = async () => {
    if (!benchReport) {
      return;
    }
    await copyTextToClipboard(formatChatBenchmarksReport(benchReport));
    setNotice('Benchmark report copied to clipboard.');
  };

  const rooms = chatState && chatState.rooms.length > 0 ? chatState.rooms : [1];
  const ownStatus = chatState?.ownStreamStatus ?? 'NO_IDENTITY';

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Text style={styles.topTitle}>Chat & Persistence Debug (DEV)</Text>
        <Pressable
          accessibilityRole="button"
          onPress={onClose}
          style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
        >
          <Text style={styles.smallBtnText}>Close</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {notice !== null && <Text style={styles.notice}>{notice}</Text>}
        {error !== null && (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>
              [{error.code}] {error.message}
            </Text>
          </View>
        )}

        {/* 0. C1 BLOB Binding Probe */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.sectionTitle}>C1. SQLite BLOB Probe (0/1/32/4096)</Text>
            {probeReport !== null && (
              <Text style={probeReport.allPassed ? styles.okText : styles.errorText}>
                {probeReport.allPassed ? 'PASS' : 'FAIL'}
              </Text>
            )}
          </View>
          <Pressable
            accessibilityRole="button"
            disabled={probeRunning}
            onPress={() => void handleRunBlobProbe()}
            style={({ pressed }) => [
              styles.secondaryBtn,
              probeRunning && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.secondaryBtnText}>
              {probeRunning ? 'Running BLOB Probe...' : 'Run BLOB Probe (0/1/32/4096)'}
            </Text>
          </Pressable>
          {probeError !== null && <Text style={styles.errorText}>Error: {probeError}</Text>}
          {probeReport !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.mono} selectable>
                {formatBlobProbeReport(probeReport)}
              </Text>
            </View>
          )}
          <Pressable
            accessibilityRole="button"
            disabled={adapterProbeRunning}
            onPress={() => void handleRunAdapterProbes()}
            style={({ pressed }) => [
              styles.secondaryBtn,
              adapterProbeRunning && styles.disabled,
              pressed && styles.pressed,
            ]}
          >
            <Text style={styles.secondaryBtnText}>
              {adapterProbeRunning
                ? 'Running Adapter Probes...'
                : 'Run Adapter Probes (Rollback / Concurrency / Lifecycle)'}
            </Text>
          </Pressable>
          {adapterProbeError !== null && (
            <Text style={styles.errorText}>Error: {adapterProbeError}</Text>
          )}
          {adapterProbeReport !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.mono} selectable>
                {formatAdapterProbesReport(adapterProbeReport)}
              </Text>
            </View>
          )}
        </View>

        {/* 1. Own-Stream Safety & Summary */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.sectionTitle}>1. Persistence & Own-Stream State</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void refresh()}
              style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
            >
              <Text style={styles.smallBtnText}>Refresh</Text>
            </Pressable>
          </View>

          <Text style={styles.mono}>
            Own-stream:{' '}
            <Text
              style={
                ownStatus === 'READY'
                  ? styles.okText
                  : ownStatus === 'OWN_HEAD_UNKNOWN'
                    ? styles.warnText
                    : styles.mutedText
              }
            >
              {ownStatus}
            </Text>
          </Text>
          <Text style={styles.mono}>
            Members: {chatState?.memberCount ?? 0} | Revoked: {chatState?.revokedCount ?? 0} |
            Conflicts: {chatState?.conflictCount ?? 0}
          </Text>
          <Text style={styles.mono}>
            SQLite PRAGMAs:{' '}
            {chatState?.sqlitePragmas
              ? `synchronous=${chatState.sqlitePragmas.synchronous} (${chatState.sqlitePragmas.synchronousName}) | journal_mode=${chatState.sqlitePragmas.journalMode}`
              : 'not opened'}
          </Text>
          {chatState?.schemaError && (
            <Text style={styles.errorText}>Schema Error: {chatState.schemaError}</Text>
          )}
          {ownStatus === 'OWN_HEAD_UNKNOWN' && (
            <Pressable
              accessibilityRole="button"
              disabled={loading}
              onPress={() => void handleOverride()}
              style={({ pressed }) => [styles.warnBtn, pressed && styles.pressed]}
            >
              <Text style={styles.warnBtnText}>Override OWN_HEAD_UNKNOWN (May Equivocate)</Text>
            </Pressable>
          )}
        </View>

        {/* 2. Room Picker & Send */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>2. Room Picker & Send</Text>
          <View style={styles.chipRow}>
            {rooms.map((r) => (
              <Pressable
                key={r}
                accessibilityRole="button"
                onPress={() => void selectRoom(r)}
                style={[styles.chip, selectedRoomId === r && styles.chipActive]}
              >
                <Text style={[styles.chipText, selectedRoomId === r && styles.chipTextActive]}>
                  Room {r}
                </Text>
              </Pressable>
            ))}
          </View>

          <View style={styles.rowGap}>
            <TextInput
              style={[styles.input, styles.flex1]}
              placeholder={`Message for Room ${selectedRoomId}...`}
              placeholderTextColor={theme.colors.textMuted}
              value={draft}
              onChangeText={setDraft}
            />
            <Pressable
              accessibilityRole="button"
              disabled={sending || loading}
              onPress={() => void handleSend()}
              style={({ pressed }) => [
                styles.primaryBtn,
                (sending || loading) && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.primaryBtnText}>{sending ? '...' : 'Send'}</Text>
            </Pressable>
          </View>
        </View>

        {/* 3. Timeline (Keyset Pagination) */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>
            3. Timeline — Room {selectedRoomId} ({messages.length} loaded)
          </Text>
          {messages.length === 0 ? (
            <Text style={styles.mutedText}>No messages in this room yet.</Text>
          ) : (
            messages.map((m) => (
              <View key={`${m.authorPeerId}:${m.seq}`} style={styles.msgRow}>
                <Text style={styles.msgMeta}>
                  {m.authorName ?? m.authorPeerId.slice(0, 10)}
                  {m.isSelf ? ' (you)' : ''} · seq {m.seq} · t={m.claimedAt} · #
                  {m.entryHashPrefix.slice(0, 8)}
                </Text>
                <Text style={styles.msgText}>{m.text}</Text>
              </View>
            ))
          )}
          {nextCursor !== null && (
            <Pressable
              accessibilityRole="button"
              disabled={loading}
              onPress={() => void loadOlder()}
              style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.secondaryBtnText}>{loading ? 'Loading...' : 'Load Older'}</Text>
            </Pressable>
          )}
        </View>

        {/* 4. Per-Stream Heads */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>4. Streams ({chatState?.streams.length ?? 0})</Text>
          {!chatState || chatState.streams.length === 0 ? (
            <Text style={styles.mutedText}>No streams persisted yet.</Text>
          ) : (
            chatState.streams.map((s) => (
              <Text key={`${s.roomId}:${s.authorPeerId}`} style={styles.mono}>
                R{s.roomId} {s.authorName ?? s.authorPeerId.slice(0, 12)}: head={s.head} / maxSeq=
                {s.maxSeq} ({s.headHashPrefix.slice(0, 8)})
              </Text>
            ))
          )}
        </View>

        {/* 5. On-Device Measurements (6a / 6b / 6c) */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.sectionTitle}>5. On-Device Benchmarks (6a/6b/6c)</Text>
            <View style={styles.tickBadge}>
              <Text style={styles.tickText}>UI TICK: {uiTicks}</Text>
            </View>
          </View>
          <Text style={styles.mutedText}>
            Runs synthetic 2k late-join sync (3 authors), timeline(50) on 2k & 20k rows, and single
            + 50x sendText on temporary SQLite DBs (deleted afterwards).
          </Text>
          <View style={styles.rowGap}>
            <Pressable
              accessibilityRole="button"
              disabled={benchRunning}
              onPress={() => void handleRunBenchmarks()}
              style={({ pressed }) => [
                styles.primaryBtn,
                styles.flex1,
                benchRunning && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.primaryBtnText}>
                {benchRunning ? 'Running...' : 'Run Benchmarks (6a/6b/6c)'}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={benchRunning}
              onPress={() => void handleRunSend6cOnly()}
              style={({ pressed }) => [
                styles.secondaryBtn,
                benchRunning && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.secondaryBtnText}>
                {benchRunning ? 'Running...' : 'Run 6c Only'}
              </Text>
            </Pressable>
            {benchReport !== null && (
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleCopyBench()}
                style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
              >
                <Text style={styles.secondaryBtnText}>Copy</Text>
              </Pressable>
            )}
          </View>
          <Text style={styles.mono}>Stage: {benchStage}</Text>
          {benchError !== null && <Text style={styles.errorText}>Error: {benchError}</Text>}
          {send6cReport !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.mono} selectable>
                {formatSendTextBenchmarkReport(send6cReport)}
              </Text>
            </View>
          )}
          {benchReport !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.mono} selectable>
                {formatChatBenchmarksReport(benchReport)}
              </Text>
            </View>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: theme.colors.surface,
    borderBottomColor: theme.colors.border,
    borderBottomWidth: 1,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  topTitle: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
  },
  scroll: {
    padding: theme.spacing.md,
    gap: theme.spacing.md,
  },
  card: {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.lg,
    padding: theme.spacing.md,
    gap: theme.spacing.sm,
  },
  sectionTitle: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
    fontSize: 15,
  },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing.xs,
  },
  rowGap: {
    flexDirection: 'row',
    gap: theme.spacing.xs,
    alignItems: 'center',
  },
  flex1: {
    flex: 1,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: theme.spacing.xs,
  },
  chip: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.pill,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 6,
  },
  chipActive: {
    backgroundColor: theme.colors.accentCyanDim,
    borderColor: theme.colors.accentCyan,
  },
  chipText: {
    ...theme.typography.mono,
    color: theme.colors.textSecondary,
  },
  chipTextActive: {
    color: theme.colors.accentCyan,
    fontWeight: '700',
  },
  input: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 8,
    color: theme.colors.textPrimary,
  },
  primaryBtn: {
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.md,
    paddingVertical: 10,
    paddingHorizontal: theme.spacing.md,
    alignItems: 'center',
  },
  primaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.textInverse,
    fontWeight: '700',
  },
  secondaryBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingVertical: 10,
    paddingHorizontal: theme.spacing.md,
    alignItems: 'center',
  },
  secondaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
    fontWeight: '600',
  },
  warnBtn: {
    backgroundColor: theme.colors.warningAmberDim,
    borderColor: theme.colors.warningAmber,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingVertical: 8,
    paddingHorizontal: theme.spacing.sm,
    alignItems: 'center',
  },
  warnBtnText: {
    ...theme.typography.caption,
    color: theme.colors.warningAmber,
    fontWeight: '700',
  },
  smallBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 6,
  },
  smallBtnText: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    fontWeight: '700',
  },
  pressed: {
    opacity: 0.78,
  },
  disabled: {
    opacity: 0.55,
  },
  mono: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
    fontSize: 12,
  },
  mutedText: {
    ...theme.typography.caption,
    color: theme.colors.textSecondary,
  },
  okText: {
    color: theme.colors.accentEmerald,
    fontWeight: '700',
  },
  warnText: {
    color: theme.colors.warningAmber,
    fontWeight: '700',
  },
  notice: {
    ...theme.typography.caption,
    color: theme.colors.accentEmerald,
  },
  errorBox: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.dangerSos,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    padding: theme.spacing.sm,
  },
  errorText: {
    ...theme.typography.caption,
    color: theme.colors.dangerSos,
  },
  msgRow: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.borderSubtle,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    padding: theme.spacing.sm,
    gap: 2,
  },
  msgMeta: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    fontSize: 11,
  },
  msgText: {
    ...theme.typography.body,
    color: theme.colors.textPrimary,
  },
  tickBadge: {
    backgroundColor: theme.colors.accentCyanDim,
    borderColor: theme.colors.accentCyan,
    borderWidth: 1,
    borderRadius: theme.radii.pill,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 3,
  },
  tickText: {
    ...theme.typography.mono,
    color: theme.colors.accentCyan,
    fontSize: 11,
  },
  outputBox: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.borderSubtle,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    padding: theme.spacing.sm,
  },
});
