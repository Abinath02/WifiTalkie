import React, { useEffect, useState } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { createLogger } from '../../core/logger';
import {
  installDevVectorRoomKeys,
  runDevStartStopCycles,
  setupDevEngineIdentity,
} from '../../services/devNetHelpers';
import {
  pingEngine,
  subscribeToEngineEvents,
  type EngineEventPayload,
} from '../../services/engine';
import { linkService, roleLabel } from '../../services/link';
import { useEngineStore } from '../../state/useEngineStore';
import { EmptyState } from '../components/EmptyState';
import { LinkSyncPanel } from '../components/LinkSyncPanel';
import { theme } from '../theme';

const log = createLogger('ui/ChannelsScreen');
const DEV_DEFAULT_ROOM_ID = 1;

function formatEventLine(event: EngineEventPayload): string {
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
  return `error · ${event.code} · ${event.message}`;
}

function getEventTimestamp(event: EngineEventPayload): number {
  return event.type === 'ping_ack' ? event.timestampMs : event.tsMs;
}

export function ChannelsScreen() {
  const engineState = useEngineStore((s) => s.state);
  const sinceMs = useEngineStore((s) => s.sinceMs);
  const permissions = useEngineStore((s) => s.permissions);
  const batteryOptimizationIgnored = useEngineStore((s) => s.batteryOptimizationIgnored);
  const sdkInt = useEngineStore((s) => s.sdkInt);
  const events = useEngineStore((s) => s.events);
  const netSnapshot = useEngineStore((s) => s.netSnapshot);
  const linkState = useEngineStore((s) => s.linkState);
  const resourceSnapshot = useEngineStore((s) => s.resourceSnapshot);
  const floorLostCount = useEngineStore((s) => s.floorLostCount);
  const firstPeerLatencyMs = useEngineStore((s) => s.firstPeerLatencyMs);
  const devIdentity = useEngineStore((s) => s.devIdentity);
  const devKeyInfo = useEngineStore((s) => s.devKeyInfo);
  const busy = useEngineStore((s) => s.busy);
  const lastPingResult = useEngineStore((s) => s.lastPingResult);
  const lastEvent = useEngineStore((s) => s.lastEvent);
  const lastError = useEngineStore((s) => s.lastError);
  const lastStartReason = useEngineStore((s) => s.lastStartReason);
  const lastNetReason = useEngineStore((s) => s.lastNetReason);

  const setPingResult = useEngineStore((s) => s.setPingResult);
  const setLastError = useEngineStore((s) => s.setLastError);
  const setDevIdentity = useEngineStore((s) => s.setDevIdentity);
  const setDevKeyInfo = useEngineStore((s) => s.setDevKeyInfo);
  const setLinkState = useEngineStore((s) => s.setLinkState);
  const handleEngineEvent = useEngineStore((s) => s.handleEngineEvent);
  const refreshStatus = useEngineStore((s) => s.refreshStatus);
  const refreshNetSnapshot = useEngineStore((s) => s.refreshNetSnapshot);
  const refreshResourceSnapshot = useEngineStore((s) => s.refreshResourceSnapshot);
  const start = useEngineStore((s) => s.start);
  const stop = useEngineStore((s) => s.stop);
  const syncRealIdentity = useEngineStore((s) => s.syncRealIdentity);
  const startDiscovery = useEngineStore((s) => s.startDiscovery);
  const stopDiscovery = useEngineStore((s) => s.stopDiscovery);
  const connectPeer = useEngineStore((s) => s.connectPeer);
  const disconnectLink = useEngineStore((s) => s.disconnectLink);
  const sendHello = useEngineStore((s) => s.sendHello);
  const sendTestBatch = useEngineStore((s) => s.sendTestBatch);
  const devPttDown = useEngineStore((s) => s.devPttDown);
  const devPttUp = useEngineStore((s) => s.devPttUp);
  const devStartSyntheticVoice = useEngineStore((s) => s.devStartSyntheticVoice);
  const devStopSyntheticVoice = useEngineStore((s) => s.devStopSyntheticVoice);
  const devResetVoiceRxStats = useEngineStore((s) => s.devResetVoiceRxStats);
  const devSendFloorTest = useEngineStore((s) => s.devSendFloorTest);
  const requestRecordAudio = useEngineStore((s) => s.requestRecordAudio);
  const requestPostNotifications = useEngineStore((s) => s.requestPostNotifications);
  const requestNearbyWifiDevices = useEngineStore((s) => s.requestNearbyWifiDevices);
  const openBatterySettings = useEngineStore((s) => s.openBatterySettings);

  const [cycleReport, setCycleReport] = useState<string | null>(null);
  const [batchReport, setBatchReport] = useState<string | null>(null);
  const [priorityOverride, setPriorityOverride] = useState<number | null>(null);

  useEffect(() => {
    refreshStatus();
    const unsubLink = linkService.subscribeState((next) => {
      setLinkState(next);
    });
    const subscription = subscribeToEngineEvents((event) => {
      handleEngineEvent(event);
    });
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refreshStatus();
      }
    });

    return () => {
      unsubLink();
      subscription.remove();
      appStateSub.remove();
    };
  }, [handleEngineEvent, refreshStatus, setLinkState]);

  const handleTestEngine = () => {
    const result = pingEngine();
    if (result === null) {
      const message =
        'WtEngine native module is not available. Build and run with a development build on Android.';
      log.error('Test engine failed', { message });
      setLastError(message);
      return;
    }
    setPingResult(result);
  };

  const handleStartEngine = () => {
    void start();
  };

  const handleStopEngine = () => {
    void stop();
  };

  const handleRequestRecordAudio = () => {
    void requestRecordAudio();
  };

  const handleRequestPostNotifications = () => {
    void requestPostNotifications();
  };

  const handleRequestNearbyWifi = () => {
    void requestNearbyWifiDevices();
  };

  const handleOpenBatterySettings = () => {
    const opened = openBatterySettings();
    if (!opened) {
      setLastError('Could not open battery optimization settings');
    }
  };

  const handleSetupDevIdentity = () => {
    void setupDevEngineIdentity().then((res) => {
      if (res.ok) {
        setDevIdentity(res.identity);
        setLastError(null);
      } else {
        setLastError(`setLocalIdentity: ${res.reason}`);
      }
      refreshNetSnapshot();
    });
  };

  const handleLoadVectorKeys = () => {
    void installDevVectorRoomKeys(20).then((res) => {
      if (res.ok) {
        setDevKeyInfo({
          label: `vectors (${res.loadedCount} + crypto.json)`,
          fingerprintHex: res.fingerprintHex,
        });
        setLastError(null);
      } else {
        setLastError(`vectorKeys: ${res.reason ?? 'FAILED'}`);
      }
      refreshNetSnapshot();
    });
  };

  const handleStartDiscovery = () => {
    void startDiscovery();
  };

  const handleStopDiscovery = () => {
    void stopDiscovery();
  };

  const handleSyncRealIdentity = () => {
    void syncRealIdentity();
  };

  const handleDevPttDown = () => {
    void devPttDown(DEV_DEFAULT_ROOM_ID, priorityOverride ?? undefined);
  };

  const handleDevPttUp = () => {
    void devPttUp(DEV_DEFAULT_ROOM_ID);
  };

  const handlePttSynthStart = () => {
    void devPttDown(DEV_DEFAULT_ROOM_ID, priorityOverride ?? undefined).then((res) => {
      if (res.ok) {
        void devStartSyntheticVoice(DEV_DEFAULT_ROOM_ID);
      }
    });
  };

  const handlePttSynthStop = () => {
    void devStopSyntheticVoice(DEV_DEFAULT_ROOM_ID).then(() => {
      void devPttUp(DEV_DEFAULT_ROOM_ID);
    });
  };

  const handleCyclePriority = () => {
    setPriorityOverride((prev) => {
      if (prev === null) return 0;
      if (prev >= 3) return null;
      return prev + 1;
    });
  };

  const handleSendHelloFirstLink = () => {
    const target = linkState.links.find((l) => l.state === 'ESTABLISHED');
    if (!target) {
      setBatchReport('No ESTABLISHED link');
      return;
    }
    void sendHello(target.linkId).then((res) => {
      setBatchReport(res.ok ? `Sent hello on ${target.linkId}` : `Hello failed: ${res.reason}`);
    });
  };

  const handleSendBatchFirstLink = () => {
    const target = linkState.links.find((l) => l.state === 'ESTABLISHED');
    if (!target) {
      setBatchReport('No ESTABLISHED link');
      return;
    }
    setBatchReport('Sending 100 hellos + 4KB...');
    void sendTestBatch(target.linkId, 100).then((res) => {
      setBatchReport(
        res.ok
          ? `PASS: sent ${res.sent}/101 (100+4KB)`
          : `FAIL at #${res.failedAt}: ${res.reason ?? 'ERROR'}`
      );
    });
  };

  const handleResetVoiceStats = () => {
    void devResetVoiceRxStats();
  };

  const handleDevFloorTest = () => {
    void devSendFloorTest(DEV_DEFAULT_ROOM_ID, priorityOverride ?? 0, 250);
  };

  const handleRun10Cycles = () => {
    setCycleReport('Running 10x start/stop...');
    void runDevStartStopCycles(10).then((res) => {
      if (res.ok) {
        setCycleReport(`PASS: ${res.completed}/10 cycles clean`);
      } else {
        setCycleReport(`FAIL at #${res.failedAt}: ${res.reason ?? 'ERROR'}`);
      }
      refreshStatus();
    });
  };

  const handleRun30EngineCycles = () => {
    setCycleReport('Running 30x engine start/stop...');
    void runDevStartStopCycles(30).then((res) => {
      if (res.ok) {
        setCycleReport(`PASS: ${res.completed}/30 engine cycles clean`);
      } else {
        setCycleReport(`FAIL at #${res.failedAt}: ${res.reason ?? 'ERROR'}`);
      }
      refreshStatus();
      void refreshResourceSnapshot();
    });
  };

  const handleRun30LinkCycles = () => {
    const peer = netSnapshot.peers[0];
    if (!peer) {
      setCycleReport('No peer discovered for 30x link cycles');
      return;
    }
    const targetPeerId = peer.peerIdHex;
    setCycleReport('Running 30x link establish/teardown...');
    void (async () => {
      let completed = 0;
      for (let i = 0; i < 30; i += 1) {
        const current = linkService.getPublicState().links.find((l) => l.state === 'ESTABLISHED');
        if (current) {
          await disconnectLink(current.linkId);
          for (let w = 0; w < 40; w += 1) {
            if (linkService.getPublicState().links.length === 0) break;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        await connectPeer(targetPeerId);
        let established = false;
        for (let w = 0; w < 100; w += 1) {
          if (linkService.getPublicState().links.some((l) => l.state === 'ESTABLISHED')) {
            established = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!established) {
          setCycleReport(`FAIL link cycle #${i + 1}: timed out waiting for ESTABLISHED`);
          await refreshResourceSnapshot();
          return;
        }
        const openLink = linkService.getPublicState().links.find((l) => l.state === 'ESTABLISHED');
        if (openLink) {
          await disconnectLink(openLink.linkId);
          for (let w = 0; w < 40; w += 1) {
            if (linkService.getPublicState().links.length === 0) break;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        completed += 1;
      }
      setCycleReport(`PASS: ${completed}/30 link cycles clean`);
      await refreshResourceSnapshot();
    })();
  };

  const handleRefreshResources = () => {
    void refreshResourceSnapshot();
  };

  const dropEntries = Object.entries(netSnapshot.stats.rxDropped);

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      showsVerticalScrollIndicator={false}
    >
      <EmptyState
        icon="radio-outline"
        badgeLabel="Local Wi-Fi · Offline"
        title="No Active Channels"
        description="Push-to-talk voice channels over local Wi-Fi and hotspot will appear here once discovery and audio transport are enabled."
        accent="cyan"
      >
        {__DEV__ ? (
          <View style={styles.bridgeCard} testID="dev-engine-panel">
            <View style={styles.bridgeHeader}>
              <Text style={styles.bridgeTitle}>Native Engine Control (DEV)</Text>
              <Text style={styles.bridgeTag} testID="engine-state-value">
                {engineState}
              </Text>
            </View>
            <Text style={styles.bridgeSubtitle}>{`SDK ${sdkInt} · sinceMs ${sinceMs}`}</Text>

            <View style={styles.buttonRow}>
              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={handleStartEngine}
                style={({ pressed }) => [
                  styles.actionButton,
                  styles.startButton,
                  pressed && styles.testButtonPressed,
                ]}
                testID="engine-start-btn"
              >
                <Text style={styles.testButtonText}>Start</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={busy}
                onPress={handleStopEngine}
                style={({ pressed }) => [
                  styles.actionButton,
                  styles.stopButton,
                  pressed && styles.testButtonPressed,
                ]}
                testID="engine-stop-btn"
              >
                <Text style={styles.stopButtonText}>Stop</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                onPress={refreshStatus}
                style={({ pressed }) => [
                  styles.actionButton,
                  styles.secondaryButton,
                  pressed && styles.testButtonPressed,
                ]}
                testID="engine-refresh-btn"
              >
                <Text style={styles.secondaryButtonText}>Refresh</Text>
              </Pressable>
            </View>

            {lastStartReason !== null ? (
              <View style={[styles.resultBox, styles.errorBox]} testID="engine-start-reason">
                <Text style={styles.errorLabel}>START FAILURE REASON</Text>
                <Text style={styles.errorText}>{lastStartReason}</Text>
              </View>
            ) : null}

            {lastNetReason !== null ? (
              <View style={[styles.resultBox, styles.errorBox]} testID="engine-net-reason">
                <Text style={styles.errorLabel}>NET ACTION REASON</Text>
                <Text style={styles.errorText}>{lastNetReason}</Text>
              </View>
            ) : null}

            <View style={styles.sectionBox}>
              <Text style={styles.resultLabel}>PERMISSIONS &amp; POWER</Text>

              <View style={styles.permRow}>
                <View style={styles.permInfo}>
                  <Text style={styles.permName}>RECORD_AUDIO</Text>
                  <Text
                    style={permissions.recordAudio ? styles.permGranted : styles.permDenied}
                    testID="perm-record-audio-status"
                  >
                    {permissions.recordAudio ? 'GRANTED' : 'DENIED'}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleRequestRecordAudio}
                  style={({ pressed }) => [styles.smallButton, pressed && styles.testButtonPressed]}
                  testID="perm-record-audio-btn"
                >
                  <Text style={styles.smallButtonText}>Request</Text>
                </Pressable>
              </View>

              <View style={styles.permRow}>
                <View style={styles.permInfo}>
                  <Text style={styles.permName}>POST_NOTIFICATIONS</Text>
                  <Text
                    style={permissions.postNotifications ? styles.permGranted : styles.permDenied}
                    testID="perm-post-notifications-status"
                  >
                    {permissions.postNotifications ? 'GRANTED' : 'DENIED'}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleRequestPostNotifications}
                  style={({ pressed }) => [styles.smallButton, pressed && styles.testButtonPressed]}
                  testID="perm-post-notifications-btn"
                >
                  <Text style={styles.smallButtonText}>Request</Text>
                </Pressable>
              </View>

              <View style={styles.permRow}>
                <View style={styles.permInfo}>
                  <Text style={styles.permName}>NEARBY_WIFI_DEVICES</Text>
                  <Text
                    style={permissions.nearbyWifiDevices ? styles.permGranted : styles.permDenied}
                    testID="perm-nearby-wifi-status"
                  >
                    {permissions.nearbyWifiDevices ? 'GRANTED' : 'DENIED'}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleRequestNearbyWifi}
                  style={({ pressed }) => [styles.smallButton, pressed && styles.testButtonPressed]}
                  testID="perm-nearby-wifi-btn"
                >
                  <Text style={styles.smallButtonText}>Request</Text>
                </Pressable>
              </View>

              <View style={styles.permRow}>
                <View style={styles.permInfo}>
                  <Text style={styles.permName}>Battery Optimization</Text>
                  <Text
                    style={batteryOptimizationIgnored ? styles.permGranted : styles.permDenied}
                    testID="perm-battery-status"
                  >
                    {batteryOptimizationIgnored ? 'IGNORED' : 'OPTIMIZED'}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleOpenBatterySettings}
                  style={({ pressed }) => [styles.smallButton, pressed && styles.testButtonPressed]}
                  testID="open-battery-settings-btn"
                >
                  <Text style={styles.smallButtonText}>Open battery settings</Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.sectionBox} testID="dev-net-section">
              <Text style={styles.resultLabel}>LOCAL NETWORK &amp; DISCOVERY (DEV)</Text>
              <Text style={styles.eventMono} testID="net-binding-summary">
                {`ip=${netSnapshot.boundAddress ?? 'none'} udp=${netSnapshot.udpPort} tcp=${netSnapshot.tcpPort} disc=${netSnapshot.discoveryActive ? 'ON' : 'OFF'} inst=${netSnapshot.instanceName ?? '-'}`}
              </Text>
              <Text style={styles.eventMono} testID="net-id-summary">
                {linkState.identitySynced
                  ? `team=${linkState.teamFingerprint ?? '-'} role=${roleLabel(linkState.role)}(p${linkState.defaultPriority}) rkFp=${linkState.roomKeyFingerprintHex ?? '-'} peer=${linkState.localShortIdHex ?? '-'}`
                  : devIdentity
                    ? `devId=${devIdentity.shortIdHex} team=${devIdentity.teamIdHex.slice(0, 8)}`
                    : 'id=unset (create/join team in Settings)'}
              </Text>
              <Text style={styles.eventMono} testID="net-key-summary">
                {linkState.identitySynced
                  ? `fullPeer=${linkState.localPeerIdHex ?? '-'} rooms=${linkState.syncedRoomCount}`
                  : devKeyInfo
                    ? `key=${devKeyInfo.label} fp=${devKeyInfo.fingerprintHex}`
                    : 'key=none'}
              </Text>
              <Text style={styles.eventMono} testID="net-disc-timing">
                {`discFirstPeerMs=${firstPeerLatencyMs ?? '-'} floorLost=${floorLostCount} prioOvr=${priorityOverride === null ? 'role' : priorityOverride}`}
              </Text>
              <Text style={styles.eventMono} testID="net-link-metrics">
                {`links=${linkState.links.length} connEstMs=${linkState.lastConnectToEstablishedMs ?? '-'} hsCpuMs=${linkState.lastHandshakeCpuMs ?? '-'} txM=${linkState.totalTxMessages} rxM=${linkState.totalRxMessages} fail=${linkState.failedHandshakes}${linkState.lastFailureReason ? `(${linkState.lastFailureReason})` : ''}`}
              </Text>

              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleSyncRealIdentity}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-sync-id-btn"
                >
                  <Text style={styles.smallButtonText}>Sync Team ID</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleSetupDevIdentity}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-gen-id-btn"
                >
                  <Text style={styles.smallButtonText}>Gen Dev ID</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleLoadVectorKeys}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-vec-keys-btn"
                >
                  <Text style={styles.smallButtonText}>Vec Keys</Text>
                </Pressable>
              </View>

              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleStartDiscovery}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-disc-start-btn"
                >
                  <Text style={styles.smallButtonText}>Start Disc</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleStopDiscovery}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-disc-stop-btn"
                >
                  <Text style={styles.smallButtonText}>Stop Disc</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleRun10Cycles}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-cycles-btn"
                >
                  <Text style={styles.smallButtonText}>10x Cycles</Text>
                </Pressable>
              </View>

              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleSendHelloFirstLink}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-hello-btn"
                >
                  <Text style={styles.smallButtonText}>Send Hello</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleSendBatchFirstLink}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-batch-btn"
                >
                  <Text style={styles.smallButtonText}>Send 100+4KB</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleCyclePriority}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-prio-cycle-btn"
                >
                  <Text style={styles.smallButtonText}>
                    {`Prio: ${priorityOverride === null ? 'role' : priorityOverride}`}
                  </Text>
                </Pressable>
              </View>

              {batchReport !== null ? (
                <Text style={styles.eventMono} testID="dev-batch-report">
                  {batchReport}
                </Text>
              ) : null}

              {cycleReport !== null ? (
                <Text style={styles.eventMono} testID="dev-cycles-report">
                  {cycleReport}
                </Text>
              ) : null}

              <LinkSyncPanel />

              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={handlePttSynthStart}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-ptt-synth-start-btn"
                >
                  <Text style={styles.smallButtonText}>PTT+Voice ON</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handlePttSynthStop}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-ptt-synth-stop-btn"
                >
                  <Text style={styles.smallButtonText}>PTT+Voice OFF</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleResetVoiceStats}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-reset-rx-btn"
                >
                  <Text style={styles.smallButtonText}>Reset Rx</Text>
                </Pressable>
              </View>

              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleDevPttDown}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-ptt-down-btn"
                >
                  <Text style={styles.smallButtonText}>PTT Down</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleDevPttUp}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-ptt-up-btn"
                >
                  <Text style={styles.smallButtonText}>PTT Up</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleDevFloorTest}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-floor-test-btn"
                >
                  <Text style={styles.smallButtonText}>Floor Burst</Text>
                </Pressable>
              </View>

              <Text style={styles.eventMono} testID="net-stats-line">
                {`UDP rxOk=${netSnapshot.stats.rxOk} txF=${netSnapshot.stats.txFloorPackets} txV=${netSnapshot.stats.txVoicePackets} sent=${netSnapshot.stats.txDatagramsSent} err=${netSnapshot.stats.txSendErrors} wake=${netSnapshot.schedulerWakeups}`}
              </Text>
              <Text style={styles.eventMono} testID="net-drops-line">
                {dropEntries.length === 0
                  ? 'Drops: none'
                  : `Drops: ${dropEntries.map(([k, v]) => `${k}=${v}`).join(' ')}`}
              </Text>
              <Text style={styles.eventMono} testID="net-tcp-line">
                {`TCP act=${netSnapshot.tcpStats.activeLinks} hs=${netSnapshot.tcpStats.handshakeLinks} est=${netSnapshot.tcpStats.establishedLinks ?? 0} acc=${netSnapshot.tcpStats.acceptedTotal} out=${netSnapshot.tcpStats.outboundTotal ?? 0} dup=${netSnapshot.tcpStats.duplicateLinksClosed ?? 0} fatal=${netSnapshot.tcpStats.closedFatal} to=${netSnapshot.tcpStats.closedTimeout}`}
              </Text>

              <Text style={styles.eventMono} testID="net-voice-tx-line">
                {`VOICE TX: n=${netSnapshot.voiceTxStats?.framesSent ?? 0} mean=${(netSnapshot.voiceTxStats?.intervalMeanMs ?? 0).toFixed(1)} p95=${(netSnapshot.voiceTxStats?.intervalP95Ms ?? 0).toFixed(1)} max=${(netSnapshot.voiceTxStats?.intervalMaxMs ?? 0).toFixed(1)}ms late=${netSnapshot.voiceTxStats?.lateCount ?? 0}`}
              </Text>
              <Text style={styles.eventMono} testID="net-voice-rx-acct-line">
                {(() => {
                  const a = netSnapshot.voiceRxAccounting;
                  const drops = a ? Object.entries(a.dropsByReason) : [];
                  const dropStr =
                    drops.length === 0 ? 'none' : drops.map(([k, v]) => `${k}=${v}`).join(',');
                  return `VOICE RX ACCT: rx=${a?.framesReceived ?? 0} fwd=${a?.framesForwarded ?? 0} drops=${dropStr}`;
                })()}
              </Text>

              <View style={styles.buttonRow}>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleRefreshResources}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-res-snap-btn"
                >
                  <Text style={styles.smallButtonText}>Resource Snap</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleRun30EngineCycles}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-30-eng-cycles-btn"
                >
                  <Text style={styles.smallButtonText}>30x Eng</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={handleRun30LinkCycles}
                  style={({ pressed }) => [
                    styles.smallButton,
                    styles.flexBtn,
                    pressed && styles.testButtonPressed,
                  ]}
                  testID="dev-30-link-cycles-btn"
                >
                  <Text style={styles.smallButtonText}>30x Link</Text>
                </Pressable>
              </View>

              {resourceSnapshot !== null ? (
                <>
                  <Text style={styles.eventMono} testID="net-res-fd-line">
                    {`FDs(${resourceSnapshot.totalFds}): ${Object.entries(
                      resourceSnapshot.fdsByType
                    )
                      .map(([k, v]) => `${k}=${v}`)
                      .join(' ')}`}
                  </Text>
                  <Text style={styles.eventMono} testID="net-res-thr-line">
                    {`Threads(${resourceSnapshot.totalThreads}): ${Object.entries(
                      resourceSnapshot.threadsByPrefix
                    )
                      .map(([k, v]) => `${k}=${v}`)
                      .join(' ')}`}
                  </Text>
                </>
              ) : null}

              <Text
                style={styles.resultLabel}
              >{`VOICE RX STATS (${(netSnapshot.voiceRxStats ?? []).length})`}</Text>
              {(netSnapshot.voiceRxStats ?? []).length === 0 ? (
                <Text style={styles.eventTimestamp} testID="net-voice-rx-line">
                  No voice frames received
                </Text>
              ) : (
                (netSnapshot.voiceRxStats ?? []).map((v) => (
                  <Text
                    key={`vrx-${v.roomId}-${v.senderShortIdHex}`}
                    style={styles.eventMono}
                    testID="net-voice-rx-line"
                  >
                    {`r=${v.roomId} ${v.senderShortIdHex.slice(0, 8)} n=${v.framesReceived} gaps=${v.seqGaps} mean=${v.interArrivalMeanMs.toFixed(1)} p95=${v.interArrivalP95Ms.toFixed(1)} max=${v.interArrivalMaxMs.toFixed(1)}ms`}
                  </Text>
                ))
              )}

              <Text style={styles.resultLabel}>{`LINKS (${linkState.links.length})`}</Text>
              {linkState.links.length === 0 ? (
                <Text style={styles.eventTimestamp} testID="net-links-empty">
                  No active links
                </Text>
              ) : (
                linkState.links.map((l) => (
                  <View key={l.linkId} style={styles.permRow}>
                    <Text
                      style={[styles.eventMono, styles.flexBtn]}
                      testID={`link-row-${l.linkId}`}
                    >
                      {`${l.linkId} ${l.role} ${l.state} peer=${l.shortPeerIdHex ?? '-'} tx=${l.txMessages} rx=${l.rxMessages} lastB=${l.lastRxByteLen ?? '-'}`}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        void disconnectLink(l.linkId);
                      }}
                      style={({ pressed }) => [
                        styles.smallButton,
                        pressed && styles.testButtonPressed,
                      ]}
                    >
                      <Text style={styles.smallButtonText}>Disc</Text>
                    </Pressable>
                  </View>
                ))
              )}

              <Text style={styles.resultLabel}>{`FLOORS (${netSnapshot.floors.length})`}</Text>
              {netSnapshot.floors.length === 0 ? (
                <Text style={styles.eventTimestamp} testID="net-floor-row-empty">
                  All rooms IDLE
                </Text>
              ) : (
                netSnapshot.floors.map((f) => (
                  <Text
                    key={`floor-${f.roomId}`}
                    style={styles.eventMono}
                    testID={`floor-row-${f.roomId}`}
                  >
                    {`r=${f.roomId} ${f.status} holder=${f.holderShortIdHex ?? '-'} prio=${f.priority ?? '-'}`}
                  </Text>
                ))
              )}

              <Text style={styles.resultLabel}>{`PEERS (${netSnapshot.peers.length})`}</Text>
              {netSnapshot.peers.length === 0 ? (
                <Text style={styles.eventTimestamp} testID="net-peers-empty">
                  No discovered peers
                </Text>
              ) : (
                netSnapshot.peers.map((p) => (
                  <View key={p.peerIdHex} style={styles.permRow}>
                    <Text
                      style={[styles.eventMono, styles.flexBtn]}
                      testID={`peer-row-${p.shortIdHex}`}
                    >
                      {`${p.peerIdHex} ${p.ip}:${p.udpPort}${p.authenticated ? ' AUTH' : ''}${p.nsdPresent ? ' NSD' : ''}${p.linkOpen ? ' LINK' : ''}${p.shortIdCollision ? ' COL' : ''}`}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => {
                        void connectPeer(p.peerIdHex);
                      }}
                      style={({ pressed }) => [
                        styles.smallButton,
                        pressed && styles.testButtonPressed,
                      ]}
                    >
                      <Text style={styles.smallButtonText}>Conn</Text>
                    </Pressable>
                  </View>
                ))
              )}
            </View>

            <View style={styles.sectionBox} testID="engine-events-list">
              <Text style={styles.resultLabel}>{`RECENT EVENTS (${events.length}/20)`}</Text>
              {events.length === 0 ? (
                <Text style={styles.eventTimestamp}>No events yet</Text>
              ) : (
                events.map((ev, idx) => (
                  <Text key={`${ev.type}-${getEventTimestamp(ev)}-${idx}`} style={styles.eventMono}>
                    {`${formatEventLine(ev)} · ${getEventTimestamp(ev)}`}
                  </Text>
                ))
              )}
            </View>
          </View>
        ) : null}

        <View style={[styles.bridgeCard, styles.pingCardSpacer]}>
          <View style={styles.bridgeHeader}>
            <Text style={styles.bridgeTitle}>Native Engine Bridge Check</Text>
            <Text style={styles.bridgeTag}>TEMP</Text>
          </View>
          <Text style={styles.bridgeSubtitle}>
            Verifies Kotlin autolinking, synchronous ping(), and onEngineEvent delivery.
          </Text>

          <Pressable
            accessibilityRole="button"
            onPress={handleTestEngine}
            style={({ pressed }) => [styles.testButton, pressed && styles.testButtonPressed]}
          >
            <Text style={styles.testButtonText}>Test engine</Text>
          </Pressable>

          {lastPingResult !== null ? (
            <View style={styles.resultBox} testID="engine-ping-result">
              <Text style={styles.resultLabel}>PING RESULT</Text>
              <Text style={styles.resultValueSuccess}>{lastPingResult}</Text>
            </View>
          ) : null}

          {lastEvent !== null ? (
            <View style={styles.resultBox} testID="engine-event-result">
              <Text style={styles.resultLabel}>RECEIVED EVENT (onEngineEvent)</Text>
              <Text style={styles.eventMono}>{formatEventLine(lastEvent)}</Text>
              <Text style={styles.eventTimestamp}>{`ts: ${getEventTimestamp(lastEvent)}`}</Text>
            </View>
          ) : null}

          {lastError !== null ? (
            <View style={[styles.resultBox, styles.errorBox]} testID="engine-error-result">
              <Text style={styles.errorLabel}>ENGINE ERROR</Text>
              <Text style={styles.errorText}>{lastError}</Text>
            </View>
          ) : null}
        </View>
      </EmptyState>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  content: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingVertical: theme.spacing.md,
  },
  bridgeCard: {
    width: '100%',
    maxWidth: 380,
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.lg,
    padding: theme.spacing.md,
  },
  pingCardSpacer: {
    marginTop: theme.spacing.md,
  },
  bridgeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: theme.spacing.xxs,
  },
  bridgeTitle: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
  },
  bridgeTag: {
    ...theme.typography.mono,
    color: theme.colors.warningAmber,
    backgroundColor: theme.colors.warningAmberDim,
    paddingHorizontal: theme.spacing.xs,
    paddingVertical: 2,
    borderRadius: theme.radii.sm,
    overflow: 'hidden',
  },
  bridgeSubtitle: {
    ...theme.typography.caption,
    color: theme.colors.textSecondary,
    marginBottom: theme.spacing.md,
  },
  buttonRow: {
    flexDirection: 'row',
    gap: theme.spacing.xs,
  },
  flexBtn: {
    flex: 1,
    alignItems: 'center',
  },
  actionButton: {
    flex: 1,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.sm,
    paddingHorizontal: theme.spacing.sm,
    alignItems: 'center',
  },
  startButton: {
    backgroundColor: theme.colors.accentCyan,
  },
  stopButton: {
    backgroundColor: theme.colors.dangerSosDim,
    borderColor: theme.colors.dangerSos,
    borderWidth: 1,
  },
  stopButtonText: {
    ...theme.typography.heading,
    color: theme.colors.dangerSos,
  },
  secondaryButton: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
  },
  secondaryButtonText: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
    fontWeight: '600',
  },
  testButton: {
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.sm,
    paddingHorizontal: theme.spacing.md,
    alignItems: 'center',
  },
  testButtonPressed: {
    opacity: 0.85,
  },
  testButtonText: {
    ...theme.typography.heading,
    color: theme.colors.textInverse,
  },
  sectionBox: {
    marginTop: theme.spacing.sm,
    padding: theme.spacing.sm,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.md,
    borderColor: theme.colors.border,
    borderWidth: 1,
    gap: theme.spacing.xs,
  },
  permRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing.xs,
  },
  permInfo: {
    flex: 1,
  },
  permName: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
    fontSize: 11,
  },
  permGranted: {
    ...theme.typography.mono,
    color: theme.colors.accentEmerald,
    fontSize: 11,
  },
  permDenied: {
    ...theme.typography.mono,
    color: theme.colors.warningAmber,
    fontSize: 11,
  },
  smallButton: {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.xs,
    paddingVertical: 4,
  },
  smallButtonText: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    fontSize: 11,
    fontWeight: '600',
  },
  resultBox: {
    marginTop: theme.spacing.sm,
    padding: theme.spacing.sm,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.md,
    borderColor: theme.colors.border,
    borderWidth: 1,
  },
  errorBox: {
    borderColor: theme.colors.dangerSos,
    backgroundColor: theme.colors.dangerSosDim,
  },
  resultLabel: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    marginBottom: 4,
  },
  resultValueSuccess: {
    ...theme.typography.mono,
    color: theme.colors.accentEmerald,
    fontWeight: '700',
  },
  eventMono: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
    fontSize: 11,
  },
  eventTimestamp: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    marginTop: 4,
    fontSize: 11,
  },
  errorLabel: {
    ...theme.typography.mono,
    color: theme.colors.dangerSos,
    marginBottom: 4,
  },
  errorText: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
  },
});
