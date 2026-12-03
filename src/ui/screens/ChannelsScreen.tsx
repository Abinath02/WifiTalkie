import React, { useEffect } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { createLogger } from '../../core/logger';
import { pingEngine, subscribeToEngineEvents } from '../../services/engine';
import { useEngineStore } from '../../state/useEngineStore';
import { EmptyState } from '../components/EmptyState';
import { theme } from '../theme';

const log = createLogger('ui/ChannelsScreen');

export function ChannelsScreen() {
  const lastPingResult = useEngineStore((s) => s.lastPingResult);
  const lastEvent = useEngineStore((s) => s.lastEvent);
  const lastError = useEngineStore((s) => s.lastError);
  const setPingResult = useEngineStore((s) => s.setPingResult);
  const setLastEvent = useEngineStore((s) => s.setLastEvent);
  const setLastError = useEngineStore((s) => s.setLastError);

  useEffect(() => {
    const subscription = subscribeToEngineEvents((event) => {
      setLastEvent(event);
    });

    return () => {
      subscription.remove();
    };
  }, [setLastEvent]);

  const handleTestEngine = () => {
    try {
      const result = pingEngine();
      setPingResult(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown engine error';
      log.error('Test engine failed', { message });
      setLastError(message);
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
        <View style={styles.bridgeCard}>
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
              <Text style={styles.eventMono}>
                {`${lastEvent.type} · ${lastEvent.platform} · ${lastEvent.message}`}
              </Text>
              <Text style={styles.eventTimestamp}>{`ts: ${lastEvent.timestampMs}`}</Text>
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
  resultBox: {
    marginTop: theme.spacing.sm,
    padding: theme.spacing.sm,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.md,
    borderWidth: 1,
    borderColor: theme.colors.borderSubtle,
  },
  resultLabel: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    marginBottom: theme.spacing.xxs,
  },
  resultValueSuccess: {
    ...theme.typography.heading,
    color: theme.colors.accentEmerald,
  },
  eventMono: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
  },
  eventTimestamp: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
    marginTop: theme.spacing.xxs,
  },
  errorBox: {
    borderColor: theme.colors.dangerSos,
    backgroundColor: theme.colors.dangerSosDim,
  },
  errorLabel: {
    ...theme.typography.mono,
    color: theme.colors.dangerSos,
    marginBottom: theme.spacing.xxs,
  },
  errorText: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
  },
});
