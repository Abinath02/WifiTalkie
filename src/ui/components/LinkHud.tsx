import React, { useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';

import { getWifiInfo, type EngineWifiInfo } from '../../services/engine';
import { useEngineStore } from '../../state/useEngineStore';
import { colors, radii, spacing, typography } from '../theme';
import {
  formatLoss,
  LossTracker,
  lossLevel,
  signalView,
  type LossLevel,
  type LossReading,
  type SignalLevel,
} from './hudView';

const WIFI_POLL_MS = 5_000;

const SIGNAL_COLOR: Record<SignalLevel, string> = {
  excellent: colors.accentEmerald,
  good: colors.accentEmerald,
  fair: colors.warningAmber,
  weak: colors.dangerSos,
  none: colors.textMuted,
};

const LOSS_COLOR: Record<LossLevel, string> = {
  good: colors.accentEmerald,
  fair: colors.warningAmber,
  bad: colors.dangerSos,
  unknown: colors.textMuted,
};

/**
 * Link HUD (ADR-043): Wi-Fi signal of this phone, recent voice loss and linked teammates.
 * Wi-Fi facts are read every 5 s while the app is in front; voice loss comes from the engine's
 * stats events.
 */
export function LinkHud() {
  const engineState = useEngineStore((s) => s.state);
  const voiceRxStats = useEngineStore((s) => s.netSnapshot.voiceRxStats);
  const linked = useEngineStore(
    (s) => s.netSnapshot.peers.filter((p) => p.authenticated && p.linkOpen !== false).length
  );
  const [wifi, setWifi] = useState<EngineWifiInfo>(() => getWifiInfo());
  const [loss, setLoss] = useState<LossReading>({ pct: null, frames: 0, live: false });
  const tracker = useRef(new LossTracker());
  const statsRef = useRef(voiceRxStats);
  useEffect(() => {
    statsRef.current = voiceRxStats;
  }, [voiceRxStats]);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = () => {
      setWifi(getWifiInfo());
      // Also ages the loss reading to "last talk" when the channel went quiet.
      setLoss(tracker.current.update(statsRef.current ?? [], Date.now()));
    };
    const startPolling = () => {
      if (timer !== null) return;
      tick();
      timer = setInterval(tick, WIFI_POLL_MS);
    };
    const stopPolling = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    if (AppState.currentState === 'active') startPolling();
    const sub = AppState.addEventListener('change', (s) =>
      s === 'active' ? startPolling() : stopPolling()
    );
    return () => {
      stopPolling();
      sub.remove();
    };
  }, []);

  useEffect(() => {
    if (voiceRxStats === undefined) return;
    setLoss(tracker.current.update(voiceRxStats, Date.now()));
  }, [voiceRxStats]);

  const online = engineState === 'RUNNING';
  useEffect(() => {
    if (!online) tracker.current.reset();
  }, [online]);

  const signal = signalView(wifi);
  const lossText = formatLoss(loss);
  const level = lossLevel(loss.pct);

  return (
    <View style={styles.row} testID="link-hud">
      <View style={styles.cellWide} accessibilityLabel={`Wi-Fi ${signal.label}`} testID="hud-wifi">
        <View style={styles.bars}>
          {[1, 2, 3, 4].map((n) => (
            <View
              key={n}
              style={[
                styles.bar,
                { height: 4 + n * 3 },
                {
                  backgroundColor: n <= signal.bars ? SIGNAL_COLOR[signal.level] : colors.border,
                },
              ]}
            />
          ))}
        </View>
        <View style={styles.cellText}>
          <Text style={styles.value} numberOfLines={1}>
            {signal.label}
          </Text>
          <Text style={styles.detail} numberOfLines={2} testID="hud-wifi-detail">
            {signal.detail ?? ' '}
          </Text>
        </View>
      </View>

      <View style={styles.cell} testID="hud-loss">
        <View
          style={[styles.dot, { backgroundColor: online ? LOSS_COLOR[level] : colors.border }]}
        />
        <View style={styles.cellText}>
          <Text style={styles.value} numberOfLines={1} testID="hud-loss-value">
            {online ? lossText.value : 'Offline'}
          </Text>
          <Text style={styles.detail} numberOfLines={1}>
            {lossText.caption}
          </Text>
        </View>
      </View>

      <View style={styles.cellSmall} testID="hud-linked">
        <Text style={styles.value} testID="hud-linked-value">
          {online ? linked : '–'}
        </Text>
        <Text style={styles.detail}>Linked</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.sm,
    gap: spacing.sm,
  },
  cell: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minWidth: 0,
  },
  cellWide: {
    flex: 1.7,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minWidth: 0,
  },
  cellSmall: {
    alignItems: 'center',
    minWidth: 48,
  },
  cellText: {
    flex: 1,
    minWidth: 0,
  },
  bars: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 2,
    height: 16,
  },
  bar: {
    width: 4,
    borderRadius: 1,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: radii.pill,
  },
  value: {
    ...typography.body,
    fontSize: 14,
    fontWeight: '600',
    color: colors.textPrimary,
  },
  detail: {
    ...typography.body,
    fontSize: 11,
    color: colors.textMuted,
  },
});
