import React, { useEffect } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { createLogger } from '../../core/logger';
import {
  pingEngine,
  subscribeToEngineEvents,
  type EngineEventPayload,
} from '../../services/engine';
import { useEngineStore } from '../../state/useEngineStore';
import { EmptyState } from '../components/EmptyState';
import { theme } from '../theme';

const log = createLogger('ui/ChannelsScreen');

function formatEventLine(event: EngineEventPayload): string {
  if (event.type === 'ping_ack') {
    return `${event.type} · ${event.platform} · ${event.message}`;
  }
  if (event.type === 'state') {
    return event.reason ? `state · ${event.state} (${event.reason})` : `state · ${event.state}`;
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
  const busy = useEngineStore((s) => s.busy);
  const lastPingResult = useEngineStore((s) => s.lastPingResult);
  const lastEvent = useEngineStore((s) => s.lastEvent);
  const lastError = useEngineStore((s) => s.lastError);
  const lastStartReason = useEngineStore((s) => s.lastStartReason);

  const setPingResult = useEngineStore((s) => s.setPingResult);
  const setLastError = useEngineStore((s) => s.setLastError);
  const handleEngineEvent = useEngineStore((s) => s.handleEngineEvent);
  const refreshStatus = useEngineStore((s) => s.refreshStatus);
  const start = useEngineStore((s) => s.start);
  const stop = useEngineStore((s) => s.stop);
  const requestRecordAudio = useEngineStore((s) => s.requestRecordAudio);
  const requestPostNotifications = useEngineStore((s) => s.requestPostNotifications);
  const openBatterySettings = useEngineStore((s) => s.openBatterySettings);

  useEffect(() => {
    refreshStatus();
    const subscription = subscribeToEngineEvents((event) => {
      handleEngineEvent(event);
    });
    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        refreshStatus();
      }
    });

    return () => {
      subscription.remove();
      appStateSub.remove();
    };
  }, [handleEngineEvent, refreshStatus]);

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

  const handleOpenBatterySettings = () => {
    const opened = openBatterySettings();
    if (!opened) {
      setLastError('Could not open battery optimization settings');
    }
  };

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
