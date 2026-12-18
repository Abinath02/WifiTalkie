import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { linkService } from '../../services/link';
import { phoneHubService } from '../../services/linkSyncInstance';
import { usePhoneHubState } from '../../state/usePhoneHub';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

/**
 * Phone hub mode (ADR-052): paste a laptop hub's bridge code to link this site to that hub's
 * site over the internet. Teammates here then reach the other site through this phone.
 */
export function HubBridgeSettings() {
  const hub = usePhoneHubState();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await phoneHubService.saveCode(
        text,
        linkService.getPublicState().localPeerIdHex ?? null
      );
      if (res.ok) {
        setText('');
      } else {
        setError(
          res.reason === 'OWN_CODE'
            ? "That is this phone's own code."
            : 'Not a bridge code. It looks like <64 letters/digits>@host:port.'
        );
      }
    } catch {
      setError('Could not save. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setBusy(true);
    setError(null);
    try {
      await phoneHubService.clearCode();
    } catch {
      setError('Could not turn it off. Try again.');
    } finally {
      setBusy(false);
    }
  };

  const target = hub.code ? hub.code.slice(hub.code.indexOf('@') + 1) : null;
  const status = !hub.code
    ? null
    : hub.connected
      ? `Linked to hub ${hub.hubPeerIdHex?.slice(0, 8)} at ${target} · ${hub.remoteOnline.length} online there`
      : `Connecting to ${target}…`;

  return (
    <View style={styles.card} testID="hub-bridge-settings">
      <Text style={styles.title}>Hub bridge</Text>
      <Text style={styles.desc}>
        Link this site to a hub at another site over the internet. Paste the hub&apos;s bridge code.
        This phone then carries chat, SOS and push-to-talk between the sites, using mobile data if
        this Wi-Fi has no internet. Keep it charging.
      </Text>
      {status ? (
        <Text
          style={[styles.status, hub.connected ? styles.ok : styles.waiting]}
          testID="hub-bridge-status"
        >
          {status}
        </Text>
      ) : null}
      <TextInput
        style={styles.input}
        value={text}
        onChangeText={setText}
        placeholder={hub.code ? 'Paste a new code to replace it' : 'Bridge code'}
        placeholderTextColor={colors.textMuted}
        autoCapitalize="none"
        autoCorrect={false}
        accessibilityLabel="Bridge code"
        testID="hub-bridge-input"
      />
      <View style={styles.buttons}>
        <Pressable
          accessibilityRole="button"
          disabled={busy || text.trim() === ''}
          onPress={() => void save()}
          style={({ pressed }) => [
            styles.primary,
            (busy || text.trim() === '') && styles.disabled,
            pressed && styles.pressed,
          ]}
          testID="hub-bridge-save"
        >
          <Text style={styles.primaryText}>Link</Text>
        </Pressable>
        {hub.code ? (
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void clear()}
            style={({ pressed }) => [styles.secondary, pressed && styles.pressed]}
            testID="hub-bridge-clear"
          >
            <Text style={styles.secondaryText}>Turn off</Text>
          </Pressable>
        ) : null}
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
  input: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    marginTop: spacing.sm,
  },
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
