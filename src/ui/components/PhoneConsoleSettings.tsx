import React, { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { phoneConsoleService } from '../../services/phoneConsoleInstance';
import { usePhoneConsoleState } from '../../state/usePhoneConsole';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

const PROBLEMS: Record<string, string> = {
  NO_WIFI: 'Waiting for Wi-Fi…',
  ENGINE_NOT_RUNNING: 'Starts when the radio is on.',
  PORT_IN_USE: 'Port 7400 is in use on this phone.',
  UNAVAILABLE: 'Not available on this device.',
};

/**
 * Phone hub mode, console half (ADR-053): serve the hub web console from this phone, so a
 * laptop or tablet on this Wi-Fi can see the team, chat, map and talk without a laptop hub.
 * The PIN lives in this component only (never in app state or logs).
 */
export function PhoneConsoleSettings() {
  const st = usePhoneConsoleState();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read from native on render while running; the PIN is never put in app state.
  const info = useMemo(
    () => (st.running && st.ip ? phoneConsoleService.info() : null),
    [st.running, st.ip]
  );
  const pin = info?.pin ?? null;
  const fingerprint = info?.fingerprint ?? null;

  const turnOn = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await phoneConsoleService.enable();
      if (!res.ok && res.reason !== 'ENGINE_NOT_RUNNING' && res.reason !== 'NO_WIFI') {
        setError(PROBLEMS[res.reason] ?? 'Could not start the console.');
      }
    } catch {
      setError('Could not start the console.');
    } finally {
      setBusy(false);
    }
  };

  const turnOff = async () => {
    setBusy(true);
    setError(null);
    try {
      await phoneConsoleService.disable();
    } catch {
      setError('Could not stop the console.');
    } finally {
      setBusy(false);
    }
  };

  const status = !st.enabled
    ? null
    : st.running && st.ip
      ? `Serving on this Wi-Fi`
      : (PROBLEMS[st.problem ?? ''] ?? 'Starting…');

  return (
    <View style={styles.card} testID="console-settings">
      <Text style={styles.title}>Web console</Text>
      <Text style={styles.desc}>
        Open the team console from a laptop or tablet on this Wi-Fi: roster, chat, map, SOS and
        push-to-talk, served by this phone. Anyone on this Wi-Fi with the PIN can use it.
      </Text>
      {status ? (
        <Text
          style={[styles.status, st.running ? styles.ok : styles.waiting]}
          testID="console-status"
        >
          {status}
        </Text>
      ) : null}
      {st.running && st.ip ? (
        <View style={styles.box}>
          {st.httpsPort ? (
            <Text style={styles.url} selectable testID="console-url-https">
              {`https://${st.ip}:${st.httpsPort}/`}
            </Text>
          ) : null}
          <Text style={styles.urlAlt} selectable testID="console-url">
            {`http://${st.ip}:${st.httpPort}/ (no talking)`}
          </Text>
          {pin ? <Text style={styles.pin} testID="console-pin">{`PIN ${pin}`}</Text> : null}
          {fingerprint && st.httpsPort ? (
            <Text style={styles.fp} selectable>
              {`The browser warns once about this phone's certificate. Check it ends with ${fingerprint.slice(-14)}.`}
            </Text>
          ) : null}
        </View>
      ) : null}
      <View style={styles.buttons}>
        {st.enabled ? (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void turnOff()}
            style={({ pressed }) => [styles.secondary, pressed && styles.pressed]}
            testID="console-stop"
          >
            <Text style={styles.secondaryText}>Turn off</Text>
          </Pressable>
        ) : (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void turnOn()}
            style={({ pressed }) => [
              styles.primary,
              busy && styles.disabled,
              pressed && styles.pressed,
            ]}
            testID="console-start"
          >
            <Text style={styles.primaryText}>Serve console</Text>
          </Pressable>
        )}
      </View>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.lg,
    marginBottom: spacing.lg,
  },
  title: { ...typography.heading, color: colors.textPrimary },
  desc: { ...typography.body, fontSize: 13, color: colors.textMuted, marginTop: spacing.xxs },
  status: { ...typography.body, fontSize: 13, marginTop: spacing.sm },
  ok: { color: colors.accentEmerald },
  waiting: { color: colors.warningAmber },
  box: {
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.sm,
    padding: spacing.sm,
    marginTop: spacing.sm,
  },
  url: { ...typography.body, fontSize: 15, color: colors.textPrimary },
  urlAlt: { ...typography.body, fontSize: 12, color: colors.textMuted, marginTop: spacing.xxs },
  pin: { ...typography.heading, fontSize: 22, color: colors.accentCyan, marginTop: spacing.xs },
  fp: { ...typography.body, fontSize: 11, color: colors.textMuted, marginTop: spacing.xs },
  buttons: { flexDirection: 'row', gap: spacing.sm },
  primary: {
    flex: 1,
    backgroundColor: colors.accentCyan,
    borderRadius: radii.md,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  primaryText: { ...typography.heading, fontSize: 15, color: colors.textInverse },
  secondary: {
    flex: 1,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  secondaryText: { ...typography.heading, fontSize: 15, color: colors.textPrimary },
  disabled: { opacity: 0.4 },
  pressed: { opacity: 0.8 },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
});
