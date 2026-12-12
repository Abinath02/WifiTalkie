import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { EngineEventPayload } from '../../services/engine';
import { useEngineStore } from '../../state/useEngineStore';
import { theme } from '../theme';

/**
 * Fast-changing engine diagnostics, split out of ChannelsScreen so that a native `stats` event
 * (<= 2/s) re-renders only these few lines instead of the whole DEV screen. On the A21s dev
 * build a full ChannelsScreen render blocked the JS thread for ~350 ms per stats event, which
 * delayed link messages and SQLite awaits (5c-2d profiling, ADR-026).
 */
export function NetStatsLines() {
  const stats = useEngineStore((s) => s.netSnapshot.stats);
  const wake = useEngineStore((s) => s.netSnapshot.schedulerWakeups);
  const tcp = useEngineStore((s) => s.netSnapshot.tcpStats);
  const vtx = useEngineStore((s) => s.netSnapshot.voiceTxStats);
  const acct = useEngineStore((s) => s.netSnapshot.voiceRxAccounting);
  const audio = useEngineStore((s) => s.netSnapshot.audio);

  const dropEntries = Object.entries(stats.rxDropped);
  const acctDrops = acct ? Object.entries(acct.dropsByReason) : [];
  const acctDropStr =
    acctDrops.length === 0 ? 'none' : acctDrops.map(([k, v]) => `${k}=${v}`).join(',');

  return (
    <>
      <Text style={styles.mono} testID="net-stats-line">
        {`UDP rxOk=${stats.rxOk} txF=${stats.txFloorPackets} txV=${stats.txVoicePackets} sent=${stats.txDatagramsSent} err=${stats.txSendErrors} wake=${wake}`}
      </Text>
      <Text style={styles.mono} testID="net-drops-line">
        {dropEntries.length === 0
          ? 'Drops: none'
          : `Drops: ${dropEntries.map(([k, v]) => `${k}=${v}`).join(' ')}`}
      </Text>
      <Text style={styles.mono} testID="net-tcp-line">
        {`TCP act=${tcp.activeLinks} hs=${tcp.handshakeLinks} est=${tcp.establishedLinks ?? 0} acc=${tcp.acceptedTotal} out=${tcp.outboundTotal ?? 0} dup=${tcp.duplicateLinksClosed ?? 0} fatal=${tcp.closedFatal} to=${tcp.closedTimeout}`}
      </Text>
      <Text style={styles.mono} testID="net-voice-tx-line">
        {`VOICE TX: n=${vtx?.framesSent ?? 0} mean=${(vtx?.intervalMeanMs ?? 0).toFixed(1)} p95=${(vtx?.intervalP95Ms ?? 0).toFixed(1)} max=${(vtx?.intervalMaxMs ?? 0).toFixed(1)}ms late=${vtx?.lateCount ?? 0}`}
      </Text>
      <Text style={styles.mono} testID="net-voice-rx-acct-line">
        {`VOICE RX ACCT: rx=${acct?.framesReceived ?? 0} fwd=${acct?.framesForwarded ?? 0} drops=${acctDropStr}`}
      </Text>
      <Text style={styles.mono} testID="net-audio-tx-line">
        {audio
          ? `AUDIO TX: ${audio.tx.active ? 'ON' : 'off'} b=${audio.tx.bursts} pcm=${audio.tx.frames} opus=${audio.tx.packets} avg=${audio.tx.avgPacketBytes.toFixed(0)}B maxPk=${audio.tx.peakDbfs.toFixed(0)}dB rdErr=${audio.tx.readErrors}`
          : 'AUDIO TX: idle'}
      </Text>
      <Text style={styles.mono} testID="net-audio-rx-line">
        {audio
          ? `AUDIO RX: ${audio.rx.active ? 'ON' : 'off'} b=${audio.rx.bursts} in=${audio.rx.received} play=${audio.rx.played} dec=${audio.rx.decoded} plc=${audio.rx.concealed} late=${audio.rx.lateDropped} rebuf=${audio.rx.rebuffers} trim=${audio.rx.trimmed ?? 0} decErr=${audio.rx.decodeErrors} maxPk=${audio.rx.peakDbfs.toFixed(0)}dB ${audio.rx.sampleRate}Hz`
          : 'AUDIO RX: idle'}
      </Text>
      {audio?.lastError ? (
        <Text
          style={styles.mono}
          testID="net-audio-err-line"
        >{`AUDIO ERR: ${audio.lastError}`}</Text>
      ) : null}
    </>
  );
}

export function VoiceRxStatsList() {
  const list = useEngineStore((s) => s.netSnapshot.voiceRxStats) ?? [];
  return (
    <>
      <Text style={styles.label}>{`VOICE RX STATS (${list.length})`}</Text>
      {list.length === 0 ? (
        <Text style={styles.muted} testID="net-voice-rx-line">
          No voice frames received
        </Text>
      ) : (
        list.map((v) => (
          <Text
            key={`vrx-${v.roomId}-${v.senderShortIdHex}`}
            style={styles.mono}
            testID="net-voice-rx-line"
          >
            {`r=${v.roomId} ${v.senderShortIdHex.slice(0, 8)} n=${v.framesReceived} gaps=${v.seqGaps} mean=${v.interArrivalMeanMs.toFixed(1)} p95=${v.interArrivalP95Ms.toFixed(1)} max=${v.interArrivalMaxMs.toFixed(1)}ms`}
          </Text>
        ))
      )}
    </>
  );
}

export function formatEventLine(event: EngineEventPayload): string {
  if (event.type === 'ping_ack') {
    return `${event.type} · ${event.platform} · ${event.message}`;
  }
  if (event.type === 'state') {
    return event.reason ? `state · ${event.state} (${event.reason})` : `state · ${event.state}`;
  }
  if (event.type === 'peers') {
    return `peers · count=${event.peers.length}`;
  }
  if (event.type === 'floor') {
    const tag = event.event && event.event !== 'state' ? ` [${event.event}]` : '';
    return `floor · r=${event.roomId} ${event.status}${tag}${event.holderShortIdHex ? ` (${event.holderShortIdHex.slice(0, 8)})` : ''}`;
  }
  if (event.type === 'stats') {
    return `stats · rxOk=${event.stats.rxOk} tcp=${event.tcpStats.activeLinks} wake=${event.schedulerWakeups}`;
  }
  if (event.type === 'tcp_link') {
    return `tcp · ${event.action} ${event.linkId}${event.reason ? ` (${event.reason})` : ''}`;
  }
  if (event.type === 'linkOpened') {
    return `linkOpened · ${event.linkId} ${event.role}`;
  }
  if (event.type === 'linkHandshakeFrame') {
    return `linkHS · ${event.linkId} ${event.frameHex.length / 2}B`;
  }
  if (event.type === 'linkEstablished') {
    return `linkEst · ${event.linkId}${event.peerIdHex ? ` (${event.peerIdHex.slice(0, 8)})` : ''}`;
  }
  if (event.type === 'linkMessage') {
    return `linkMsg · ${event.linkId} ${event.messageHex.length / 2}B`;
  }
  if (event.type === 'linkClosed') {
    return `linkClosed · ${event.linkId} (${event.reason})`;
  }
  if (event.type === 'networkChanged') {
    return `net · ${event.available ? 'up' : 'down'}${event.boundAddress ? ` (${event.boundAddress})` : ''}`;
  }
  if (event.type === 'safety') {
    return `safety · ${event.state} (${event.reason})`;
  }
  return `error · ${event.code} · ${event.message}`;
}

export function getEventTimestamp(event: EngineEventPayload): number {
  return event.type === 'ping_ack' ? event.timestampMs : event.tsMs;
}

export function EngineEventsList() {
  const events = useEngineStore((s) => s.events);
  return (
    <View style={styles.box} testID="engine-events-list">
      <Text style={styles.label}>{`RECENT EVENTS (${events.length}/20)`}</Text>
      {events.length === 0 ? (
        <Text style={styles.muted}>No events yet</Text>
      ) : (
        events.map((ev, idx) => (
          <Text key={`${ev.type}-${getEventTimestamp(ev)}-${idx}`} style={styles.mono}>
            {`${formatEventLine(ev)} · ${getEventTimestamp(ev)}`}
          </Text>
        ))
      )}
    </View>
  );
}

export function LastEventBox() {
  const lastEvent = useEngineStore((s) => s.lastEvent);
  if (lastEvent === null) {
    return null;
  }
  return (
    <View style={styles.resultBox} testID="engine-event-result">
      <Text style={styles.label}>RECEIVED EVENT (onEngineEvent)</Text>
      <Text style={styles.mono}>{formatEventLine(lastEvent)}</Text>
      <Text style={styles.muted}>{`ts: ${getEventTimestamp(lastEvent)}`}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  mono: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
    fontSize: 11,
  },
  muted: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    marginTop: 4,
    fontSize: 11,
  },
  label: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    marginBottom: 4,
  },
  box: {
    marginTop: theme.spacing.sm,
    padding: theme.spacing.sm,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.md,
    borderColor: theme.colors.border,
    borderWidth: 1,
    gap: theme.spacing.xs,
  },
  resultBox: {
    marginTop: theme.spacing.sm,
    padding: theme.spacing.sm,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.md,
    borderColor: theme.colors.border,
    borderWidth: 1,
  },
});
