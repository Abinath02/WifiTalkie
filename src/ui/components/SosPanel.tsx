import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { sosReasonLabel } from '../../core/sos';
import { cancelSos, triggerSos } from '../../services/linkSyncInstance';
import { useSosStore } from '../../state/useSosStore';
import { theme } from '../theme';
import { formatAgo, secondsLeft } from './sosView';

const { colors, spacing, radii, typography } = theme;
const HOLD_MS = 2_000;

/**
 * SOS on the Talk screen (ADR-042): team alerts, the man-down countdown, this phone's active
 * SOS, and a hold-to-send SOS button.
 */
export function SosPanel() {
  const alerts = useSosStore((s) => s.alerts);
  const own = useSosStore((s) => s.own);
  const prealarm = useSosStore((s) => s.prealarm);
  const sending = useSosStore((s) => s.sending);
  const lastError = useSosStore((s) => s.lastError);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [holding, setHolding] = useState(false);
  const [fired, setFired] = useState(false);

  const ticking = prealarm !== null || alerts.length > 0;
  useEffect(() => {
    if (!ticking) return undefined;
    const first = setTimeout(() => setNowMs(Date.now()), 0);
    const id = setInterval(() => setNowMs(Date.now()), prealarm !== null ? 1_000 : 30_000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [ticking, prealarm]);

  const nowSec = Math.floor(nowMs / 1000);

  return (
    <View testID="sos-panel">
      {alerts.map((a) => (
        <View
          key={a.authorPeerId}
          style={styles.alert}
          testID={`sos-alert-${a.authorPeerId.slice(0, 8)}`}
        >
          <Text style={styles.alertTitle}>
            {`🆘 ${a.authorName ?? a.authorPeerId.slice(0, 8)} needs help`}
          </Text>
          <Text style={styles.alertText}>
            {`${sosReasonLabel(a.reason)} · ${formatAgo(a.claimedAt, nowSec)}`}
          </Text>
        </View>
      ))}

      {prealarm !== null ? (
        <View style={styles.prealarm} testID="sos-prealarm">
          <Text style={styles.prealarmTitle}>Are you OK?</Text>
          <Text style={styles.prealarmText}>
            {`${prealarm.reason === 'fall' ? 'A fall was detected' : 'No movement detected'}. SOS will be sent in ${secondsLeft(prealarm.deadlineMs, nowMs)} s.`}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void cancelSos()}
            style={({ pressed }) => [styles.okBtn, pressed && styles.pressed]}
            testID="sos-im-ok"
          >
            <Text style={styles.okBtnText}>{"I'm OK"}</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Keep the hold button mounted until the finger lifts: swapping it out mid-press
          leaves a stale touch responder that swallows the next tap. */}
      {own !== null && !holding ? (
        <View style={styles.own} testID="sos-own-active">
          <Text style={styles.alertTitle}>Your SOS is active</Text>
          <Text style={styles.alertText}>
            {`${sosReasonLabel(own.reason)} · sent ${formatAgo(own.claimedAt, nowSec)}. Your talk has emergency priority.`}
          </Text>
          <Pressable
            accessibilityRole="button"
            disabled={sending}
            onPress={() => void cancelSos()}
            style={({ pressed }) => [styles.cancelBtn, pressed && styles.pressed]}
            testID="sos-cancel-btn"
          >
            <Text style={styles.cancelBtnText}>{"Cancel SOS — I'm OK"}</Text>
          </Pressable>
        </View>
      ) : prealarm === null ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Hold for two seconds to send SOS"
          disabled={sending && !holding}
          delayLongPress={HOLD_MS}
          onPressIn={() => setHolding(true)}
          onPressOut={() => {
            setHolding(false);
            setFired(false);
          }}
          onLongPress={() => {
            setFired(true);
            void triggerSos('manual');
          }}
          style={[styles.sosBtn, holding && styles.sosBtnHolding]}
          testID="sos-hold-btn"
        >
          <Text style={styles.sosBtnText}>
            {fired
              ? sending
                ? 'Sending SOS…'
                : 'SOS sent — release'
              : holding
                ? 'Keep holding…'
                : sending
                  ? 'Sending SOS…'
                  : 'Hold 2 s for SOS'}
          </Text>
        </Pressable>
      ) : null}

      {lastError ? <Text style={styles.error}>{lastError}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  alert: {
    backgroundColor: colors.dangerSosDim,
    borderColor: colors.dangerSos,
    borderWidth: 2,
    borderRadius: radii.lg,
    padding: spacing.md,
    marginBottom: spacing.sm,
  },
  own: {
    backgroundColor: colors.dangerSosDim,
    borderColor: colors.dangerSos,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  alertTitle: { ...typography.heading, color: colors.textPrimary },
  alertText: { ...typography.body, color: colors.textSecondary, marginTop: spacing.xxs },
  prealarm: {
    backgroundColor: colors.warningAmberDim,
    borderColor: colors.warningAmber,
    borderWidth: 2,
    borderRadius: radii.lg,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  prealarmTitle: { ...typography.heading, color: colors.warningAmber },
  prealarmText: { ...typography.body, color: colors.textPrimary, marginTop: spacing.xxs },
  okBtn: {
    marginTop: spacing.sm,
    backgroundColor: colors.warningAmber,
    borderRadius: radii.pill,
    paddingVertical: spacing.md,
    alignItems: 'center',
  },
  okBtnText: { ...typography.heading, color: colors.textInverse },
  cancelBtn: {
    marginTop: spacing.sm,
    borderColor: colors.textPrimary,
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingVertical: spacing.sm,
    alignItems: 'center',
  },
  cancelBtnText: { ...typography.body, color: colors.textPrimary, fontWeight: '700' },
  sosBtn: {
    borderColor: colors.dangerSos,
    borderWidth: 2,
    borderRadius: radii.pill,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginBottom: spacing.md,
  },
  sosBtnHolding: { backgroundColor: colors.dangerSosDim },
  sosBtnText: { ...typography.body, color: colors.dangerSos, fontWeight: '700' },
  pressed: { opacity: 0.8 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginBottom: spacing.sm },
});
