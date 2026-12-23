import React, { useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';

import { fieldProfile } from '../../core/fields';
import { roleLabel } from '../../services/link';
import { useAccountStore } from '../../state/useAccountStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { theme } from '../theme';
import { Field, LinkButton, PasswordField, PrimaryButton } from './formParts';

const { colors, spacing, radii, typography } = theme;

/** Settings: who is logged in here, the admin's accounts, password and log out (ADR-062). */
export function AccountCard() {
  const own = useAccountStore((s) => s.own);
  const publicState = useIdentityStore((s) => s.publicState);
  const { openLogin, logOut, setAdminOpen } = useAccountStore.getState();
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const status = publicState?.status ?? 'none';

  if (status === 'none') {
    return (
      <View style={styles.card} testID="account-card">
        <Text style={styles.title}>Account</Text>
        <Text style={styles.text}>You are not logged in.</Text>
        <PrimaryButton label="Log in" onPress={openLogin} testID="account-login" />
      </View>
    );
  }

  const confirmLogOut = () =>
    Alert.alert(
      'Log out?',
      'This phone goes offline: teammates cannot reach you, and alarms from them do not ring here. Your messages stay on the phone. You need your password to come back.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Log out', style: 'destructive', onPress: () => void logOut().then(setError) },
      ]
    );

  return (
    <View style={styles.card} testID="account-card">
      <Text style={styles.title}>Account</Text>
      <Text style={styles.name} testID="account-name">
        {publicState?.name ?? '-'}
      </Text>
      <Text style={styles.text}>
        {[
          own?.username,
          roleLabel(publicState?.role ?? null),
          own?.field ? fieldProfile(own.field).name : null,
        ]
          .filter(Boolean)
          .join(' · ')}
      </Text>
      {status === 'admin' ? (
        <PrimaryButton
          label="Accounts and new members"
          onPress={() => setAdminOpen(true)}
          testID="account-admin"
        />
      ) : null}
      {editing ? (
        <SetPassword first={own === null} onDone={() => setEditing(false)} />
      ) : (
        <LinkButton
          label={own === null ? 'Set a password for this phone' : 'Change password'}
          onPress={() => setEditing(true)}
          testID="account-password"
        />
      )}
      {own === null ? (
        <Text style={styles.hint}>
          With a password you can log out, e.g. to hand the phone over.
        </Text>
      ) : (
        <LinkButton label="Log out" onPress={confirmLogOut} testID="account-logout" />
      )}
      {status === 'admin' ? null : (
        <LinkButton label="Use a new login card" onPress={openLogin} testID="account-new-card" />
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

function SetPassword({ first, onDone }: { first: boolean; onDone: () => void }) {
  const own = useAccountStore((s) => s.own);
  const { setPassword, changePassword } = useAccountStore.getState();
  const [current, setCurrent] = useState('');
  const [username, setUsername] = useState(own?.username ?? '');
  const [password, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    const message = await (first
      ? setPassword(username, password)
      : changePassword(current, password));
    setBusy(false);
    setError(message);
    if (message === null) onDone();
  };

  return (
    <View>
      {first ? (
        <Field label="Username" value={username} onChange={setUsername} plain testID="set-user" />
      ) : (
        <PasswordField
          label="Current password"
          value={current}
          onChange={setCurrent}
          testID="set-current"
        />
      )}
      <PasswordField
        label="New password (at least 8 characters)"
        value={password}
        onChange={setValue}
        testID="set-password"
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <PrimaryButton
        label={busy ? 'Saving…' : 'Save password'}
        disabled={busy || password === '' || (first ? username.trim() : current) === ''}
        onPress={() => void save()}
        testID="set-password-btn"
      />
      <LinkButton label="Cancel" onPress={onDone} />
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
  },
  title: { ...typography.heading, color: colors.textPrimary, marginBottom: spacing.sm },
  name: { ...typography.heading, color: colors.textPrimary },
  text: { ...typography.body, color: colors.textSecondary },
  hint: { ...typography.body, fontSize: 13, color: colors.textMuted, marginTop: spacing.xs },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
});
