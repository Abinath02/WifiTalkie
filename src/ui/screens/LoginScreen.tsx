import React, { useEffect, useState } from 'react';
import { Ionicons } from '@expo/vector-icons';
import { Alert, BackHandler, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAccountStore } from '../../state/useAccountStore';
import { useEngineStore } from '../../state/useEngineStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { findCard } from '../components/adminView';
import {
  Field,
  LinkButton,
  PasswordField,
  PasteField,
  PrimaryButton,
} from '../components/formParts';
import { KeyboardSpace } from '../components/KeyboardSpace';
import { SosPanel } from '../components/SosPanel';
import { useGoOnline } from '../components/useGoOnline';
import { theme } from '../theme';

import { FirstAidList } from './GuideScreen';

const { colors, spacing, radii, typography } = theme;

type Page = 'start' | 'unlock' | 'card' | 'create' | 'aid';

/**
 * The login page (ADR-062). A new phone opens the login card from its admin, or becomes an admin
 * by creating a team. After "Log out" it asks for the password; first aid and SOS stay in reach.
 */
export function LoginScreen() {
  const locked = useAccountStore((s) => s.locked);
  const inTeam = useIdentityStore((s) => s.publicState?.status ?? 'none') !== 'none';
  const refresh = useIdentityStore((s) => s.refresh);
  const enterAsGuest = useAccountStore((s) => s.enterAsGuest);
  const home: Page = locked ? 'unlock' : inTeam ? 'card' : 'start';
  const [chosen, setPage] = useState<Page | null>(null);
  const page = chosen ?? home;

  useEffect(() => void refresh(), [refresh]);

  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (page === home) {
        if (locked || !inTeam) return false;
        enterAsGuest();
        return true;
      }
      setPage(null);
      return true;
    });
    return () => sub.remove();
  }, [page, home, locked, inTeam, enterAsGuest]);

  return (
    <SafeAreaView style={styles.root} testID={`login-${page}`}>
      <KeyboardSpace>
        <ScrollView
          key={page}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          {page !== home || (inTeam && !locked) ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back"
              hitSlop={12}
              onPress={() => (page === home ? enterAsGuest() : setPage(null))}
              style={styles.back}
              testID="login-back"
            >
              <Ionicons name="chevron-back" size={26} color={colors.textPrimary} />
            </Pressable>
          ) : null}
          {page === 'start' ? <Start onPage={setPage} /> : null}
          {page === 'unlock' ? <Unlock onPage={setPage} /> : null}
          {page === 'card' ? <CardLogin inTeam={inTeam} /> : null}
          {page === 'create' ? <CreateTeam /> : null}
          {page === 'aid' ? <FirstAidList /> : null}
        </ScrollView>
      </KeyboardSpace>
    </SafeAreaView>
  );
}

function Head({ title, text }: { title: string; text: string }) {
  return (
    <View style={styles.head}>
      <View style={styles.badge}>
        <Ionicons name="radio" size={40} color={colors.accentCyan} />
      </View>
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.text}>{text}</Text>
    </View>
  );
}

function Start({ onPage }: { onPage: (page: Page) => void }) {
  const enterAsGuest = useAccountStore((s) => s.enterAsGuest);
  return (
    <View>
      <Head
        title="WifiTalkie"
        text="Talk, chat and call for help over Wi-Fi, without the internet."
      />
      <PrimaryButton label="Log in" onPress={() => onPage('card')} testID="login-open-card" />
      <Text style={styles.hint}>
        Your team admin makes your account and gives you a login card, a username and a password.
      </Text>
      <Pressable
        accessibilityRole="button"
        onPress={() => onPage('create')}
        style={({ pressed }) => [styles.second, pressed && styles.pressed]}
        testID="login-open-create"
      >
        <Text style={styles.secondTitle}>I am the admin: create a team</Text>
        <Text style={styles.hint}>You can then make accounts for everyone else.</Text>
      </Pressable>
      <LinkButton label="Look around without a team" onPress={enterAsGuest} testID="login-guest" />
      <LinkButton label="First aid" onPress={() => onPage('aid')} testID="login-first-aid" />
      <Text style={styles.hint}>
        Got an invite code instead of a login card? Look around, then open Settings.
      </Text>
    </View>
  );
}

/** Runs one login step; shows that it works and what went wrong. */
function useStep(): [boolean, string | null, (step: () => Promise<string | null>) => void] {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (step: () => Promise<string | null>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void step()
      .catch(() => 'That did not work. Try again.')
      .then((message) => {
        setError(message);
        setBusy(false);
      });
  };
  return [busy, error, run];
}

function Problem({ text }: { text: string | null }) {
  if (text === null) return null;
  return (
    <Text style={styles.error} accessibilityLiveRegion="polite" testID="login-error">
      {text}
    </Text>
  );
}

function CardLogin({ inTeam }: { inTeam: boolean }) {
  const loginWithCard = useAccountStore((s) => s.loginWithCard);
  const [card, setCard] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, error, run] = useStep();
  const ready = card !== '' && username.trim() !== '' && password !== '';

  const login = () => run(() => loginWithCard(card, username, password));
  const onLogin = () => {
    if (!inTeam) {
      login();
      return;
    }
    Alert.alert(
      'Replace the account on this phone?',
      'The team, messages and files of the account that is on this phone now are deleted from it.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Replace', style: 'destructive', onPress: login },
      ]
    );
  };

  return (
    <View>
      <Head title="Log in" text="Scan the login card on your admin's phone, or paste it." />
      <PasteField
        label="Login card"
        value={card}
        onChange={(text) => setCard(findCard(text))}
        scanKind="loginCard"
        testID="login-card"
      />
      <Field label="Username" value={username} onChange={setUsername} plain testID="login-user" />
      <PasswordField
        label="Password"
        value={password}
        onChange={setPassword}
        testID="login-password"
      />
      <Problem text={error} />
      <PrimaryButton
        label={busy ? 'Logging in…' : 'Log in'}
        disabled={!ready || busy}
        onPress={onLogin}
        testID="login-btn"
      />
      <Text style={styles.hint}>
        A card works for 7 days. Forgot the password? Ask your admin for a new card.
      </Text>
    </View>
  );
}

function CreateTeam() {
  const createTeam = useAccountStore((s) => s.createTeam);
  const [teamName, setTeamName] = useState('');
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, error, run] = useStep();
  const ready = [teamName, name, username].every((v) => v.trim() !== '') && password !== '';
  return (
    <View>
      <Head
        title="Create a team"
        text="This phone becomes the admin. Only the admin can make accounts."
      />
      <Field label="Team name" value={teamName} onChange={setTeamName} testID="create-team" />
      <Field label="Your name" value={name} onChange={setName} testID="create-name" />
      <Field label="Username" value={username} onChange={setUsername} plain testID="create-user" />
      <PasswordField
        label="Password (at least 8 characters)"
        value={password}
        onChange={setPassword}
        testID="create-password"
      />
      <Problem text={error} />
      <PrimaryButton
        label={busy ? 'Creating…' : 'Create team'}
        disabled={!ready || busy}
        onPress={() => run(() => createTeam({ teamName, name, username, password }))}
        testID="create-btn"
      />
      <Text style={styles.hint}>
        Keep the password. There is no server that could send you a new one. After this, make an
        admin key backup in Settings.
      </Text>
    </View>
  );
}

function Unlock({ onPage }: { onPage: (page: Page) => void }) {
  const own = useAccountStore((s) => s.own);
  const unlock = useAccountStore((s) => s.unlock);
  const isAdmin = useIdentityStore((s) => s.publicState?.status === 'admin');
  const teamName = useIdentityStore((s) => s.publicState?.teamName ?? null);
  const running = useEngineStore((s) => s.state === 'RUNNING');
  const { goOnline, error: onlineError } = useGoOnline();
  const [username, setUsername] = useState(own?.username ?? '');
  const [password, setPassword] = useState('');
  const [busy, error, run] = useStep();
  const submit = () => run(() => unlock(username, password));

  return (
    <View>
      <Head
        title="Log in"
        text={
          teamName === null ? 'This phone is logged out.' : `You are logged out of ${teamName}.`
        }
      />
      <Field label="Username" value={username} onChange={setUsername} plain testID="unlock-user" />
      <PasswordField
        label="Password"
        value={password}
        onChange={setPassword}
        onSubmit={submit}
        testID="unlock-password"
      />
      <Problem text={error} />
      <PrimaryButton
        label={busy ? 'Checking…' : 'Log in'}
        disabled={password === '' || busy}
        onPress={submit}
        testID="unlock-btn"
      />
      {isAdmin ? null : (
        <LinkButton
          label="Use a new login card"
          onPress={() => onPage('card')}
          testID="unlock-new-card"
        />
      )}
      <View style={styles.emergency}>
        <Text style={styles.secondTitle}>Emergency</Text>
        <Text style={styles.hint}>These work without logging in.</Text>
        {running ? (
          <>
            <SosPanel />
            <LinkButton
              label="Go offline"
              onPress={() => void useEngineStore.getState().stop()}
              testID="unlock-offline"
            />
          </>
        ) : (
          <PrimaryButton
            label="Go online to send an SOS"
            onPress={() => void goOnline()}
            testID="unlock-online"
          />
        )}
        <Problem text={onlineError} />
        <LinkButton label="First aid" onPress={() => onPage('aid')} testID="unlock-first-aid" />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  content: { flexGrow: 1, padding: spacing.lg, paddingBottom: spacing.xl },
  back: { alignSelf: 'flex-start', marginBottom: spacing.sm },
  head: { alignItems: 'center', marginVertical: spacing.lg, gap: spacing.sm },
  badge: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accentCyanDim,
  },
  title: {
    ...typography.heading,
    fontSize: 26,
    lineHeight: 34,
    color: colors.textPrimary,
    textAlign: 'center',
  },
  text: { ...typography.body, color: colors.textSecondary, textAlign: 'center' },
  hint: { ...typography.body, fontSize: 13, color: colors.textMuted, marginTop: spacing.xs },
  error: { ...typography.body, fontSize: 14, color: colors.dangerSos, marginTop: spacing.sm },
  second: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
    marginTop: spacing.lg,
  },
  secondTitle: { ...typography.heading, fontSize: 16, color: colors.textPrimary },
  pressed: { opacity: 0.8 },
  emergency: {
    borderTopColor: colors.border,
    borderTopWidth: 1,
    marginTop: spacing.xl,
    paddingTop: spacing.md,
  },
});
