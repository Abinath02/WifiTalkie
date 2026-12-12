import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { chatService } from '../../services/chat';
import type { LatencyStats, PublicLinkSyncState, PublicSyncRun } from '../../services/linkSync';
import { linkSyncService, startLinkServices } from '../../services/linkSyncInstance';
import { theme } from '../theme';

const ROOM_ID = 1;
const BURST_COUNT = 20;
const BURST_GAP_MS = 150;
const SLOW_COUNT = 5;
const SLOW_GAP_MS = 2_000;

function fmtLat(name: string, s: LatencyStats): string {
  if (s.count === 0) {
    return `${name} -`;
  }
  return `${name} n=${s.count} p50=${s.p50Ms} p95=${s.p95Ms} max=${s.maxMs}ms`;
}

function fmtRun(run: PublicSyncRun | null): string {
  if (run === null) {
    return 'none';
  }
  const dur = run.durationMs === null ? 'running' : `${run.durationMs}ms`;
  return (
    `#${run.syncId} ${run.outcome}${run.reason ? `(${run.reason})` : ''} ${dur} ` +
    `stored=${run.entriesStored} fTx=${run.framesTx} fRx=${run.framesRx} ` +
    `bTx=${run.bytesTx} bRx=${run.bytesRx}`
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Sends `count` chat messages `gapMs` apart after clearing this phone's latency window. */
async function sendSeries(count: number, gapMs: number): Promise<string> {
  linkSyncService.resetLatencyStats();
  let ok = 0;
  let firstErr: string | null = null;
  for (let i = 0; i < count; i += 1) {
    const res = await chatService.sendText(ROOM_ID, `lat-${Date.now()}-${i}`);
    if (res.ok) {
      ok += 1;
    } else if (firstErr === null) {
      firstErr = res.error.code;
    }
    await sleep(gapMs);
  }
  return `Chat x${count}/${gapMs}ms: sent=${ok}${firstErr ? ` err=${firstErr}` : ''}`;
}

/**
 * DEV panel for chat sync over the link (5c-2d): sync run results, live-push counters,
 * ACK latency, ping RTT, and the fire-at-T PTT contention trigger.
 */
export function LinkSyncPanel() {
  const [state, setState] = useState<PublicLinkSyncState>(() => linkSyncService.getPublicState());
  const [report, setReport] = useState<string | null>(null);

  useEffect(() => {
    startLinkServices();
    return linkSyncService.subscribe(setState);
  }, []);

  const first = state.links[0] ?? null;

  const onResync = async () => {
    if (!first) {
      setReport('No established link');
      return;
    }
    await linkSyncService.requestSync(first.linkId);
    setReport(`Resync requested (${first.role})`);
  };

  const onPing = async () => {
    if (!first) {
      setReport('No established link');
      return;
    }
    let lost = 0;
    for (let i = 0; i < 10; i += 1) {
      const rtt = await linkSyncService.ping(first.linkId);
      if (rtt === null) {
        lost += 1;
      }
    }
    setReport(`Ping x10 done, lost=${lost}`);
  };

  const onFire = async () => {
    if (!first) {
      setReport('No established link');
      return;
    }
    setReport('Fire@T: measuring RTT...');
    const res = await linkSyncService.fireAtT(first.linkId);
    setReport(res ? `Fire@T leader done rtt=${res.rttMs}ms late=${res.lateMs}ms` : 'Fire@T failed');
  };

  const onReset = async () => {
    linkSyncService.resetLatencyStats();
    setReport('Latency stats reset');
  };

  const onBurst = async () => setReport(await sendSeries(BURST_COUNT, BURST_GAP_MS));
  const onSlow = async () => setReport(await sendSeries(SLOW_COUNT, SLOW_GAP_MS));

  return (
    <View style={styles.box} testID="dev-linksync-section">
      <Text style={styles.title}>Chat sync over link</Text>
      <Text style={styles.mono} testID="dev-linksync-summary">
        {`links=${state.links.length} syncsOk=${state.totalSyncsCompleted} liveTx=${state.totalLiveTx} liveRx=${state.totalLiveRx}`}
      </Text>
      {state.links.map((l) => (
        <View key={l.linkId}>
          <Text style={styles.mono}>{`${l.linkId} ${l.role} peer=${l.shortPeerIdHex}`}</Text>
          <Text style={styles.mono}>{`cur: ${fmtRun(l.current)}`}</Text>
          <Text
            style={styles.mono}
            testID="dev-linksync-last"
          >{`last: ${fmtRun(l.lastFinished)} runs=${l.syncRunsStarted}`}</Text>
          <Text style={styles.mono}>
            {`live tx=${l.liveTx} rx=${l.liveRx} stored=${l.liveStored} rej=${l.liveRejected} sendFail=${l.liveSendFailures}`}
          </Text>
          <Text style={styles.mono} testID="dev-linksync-ack">
            {fmtLat('ack', l.ackRtt)}
          </Text>
          <Text style={styles.mono}>{fmtLat('ingest', l.ingestMs)}</Text>
          <Text style={styles.mono} testID="dev-linksync-ping">
            {fmtLat('ping', l.pingRtt)}
          </Text>
        </View>
      ))}
      {state.lastFire ? (
        <Text style={styles.mono} testID="dev-linksync-fire">
          {`fire ${state.lastFire.role} rtt=${state.lastFire.rttMs ?? '-'} delay=${state.lastFire.plannedDelayMs} late=${state.lastFire.lateMs ?? '-'} down=${state.lastFire.downResult ?? '-'} up=${state.lastFire.upResult ?? '-'}`}
        </Text>
      ) : null}
      {state.lastError ? <Text style={styles.mono}>{`err: ${state.lastError}`}</Text> : null}
      {report ? (
        <Text style={styles.mono} testID="dev-linksync-report">
          {report}
        </Text>
      ) : null}
      {[
        [
          { label: 'Resync', id: 'dev-linksync-resync-btn', fn: onResync },
          { label: 'Ping x10', id: 'dev-linksync-ping-btn', fn: onPing },
          { label: 'Fire@T', id: 'dev-linksync-fire-btn', fn: onFire },
        ],
        [
          { label: `Chat x${BURST_COUNT}`, id: 'dev-linksync-burst-btn', fn: onBurst },
          { label: `Chat x${SLOW_COUNT} slow`, id: 'dev-linksync-slow-btn', fn: onSlow },
          { label: 'Reset stats', id: 'dev-linksync-reset-btn', fn: onReset },
        ],
      ].map((row, idx) => (
        <View key={idx} style={styles.row}>
          {row.map((b) => (
            <Pressable
              key={b.id}
              accessibilityRole="button"
              onPress={() => void b.fn()}
              style={({ pressed }) => [styles.btn, pressed && styles.pressed]}
              testID={b.id}
            >
              <Text style={styles.btnText}>{b.label}</Text>
            </Pressable>
          ))}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  box: {
    marginTop: theme.spacing.sm,
    padding: theme.spacing.sm,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.md,
    borderColor: theme.colors.border,
    borderWidth: 1,
    gap: theme.spacing.xs,
  },
  title: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
    fontWeight: '600',
  },
  mono: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
    fontSize: 11,
  },
  row: {
    flexDirection: 'row',
    gap: theme.spacing.xs,
  },
  btn: {
    flex: 1,
    alignItems: 'center',
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.xs,
    paddingVertical: 4,
  },
  btnText: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    fontSize: 11,
    fontWeight: '600',
  },
  pressed: {
    opacity: 0.85,
  },
});
