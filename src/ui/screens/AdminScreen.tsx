import React, { useEffect, useMemo, useState } from 'react';
import { Ionicons } from '@expo/vector-icons';
import {
  Alert,
  BackHandler,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { normalizeUsername, suggestUsername } from '../../core/account';
import { FIELD_PROFILES, fieldProfile, type FieldId } from '../../core/fields';
import { MemberRole, type MemberRoleValue } from '../../core/identity';
import type { AccountRecord } from '../../services/accounts';
import { accountService } from '../../services/accountsInstance';
import { copyTextToClipboard } from '../../services/clipboard';
import { roleLabel } from '../../services/link';
import { useAccountStore } from '../../state/useAccountStore';
import { useEngineStore } from '../../state/useEngineStore';
import { useFieldStore } from '../../state/useFieldStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { useMembersStore } from '../../state/useMembersStore';
import {
  cardMessage,
  deriveAdminView,
  type AccountRow,
  type AccountStatus,
} from '../components/adminView';
import {
  Field,
  LinkButton,
  PasswordField,
  PrimaryButton,
  SegmentButton,
  SmallButton,
} from '../components/formParts';
import { KeyboardSpace } from '../components/KeyboardSpace';
import { QrCode } from '../components/QrCode';
import { useFieldActions } from '../components/useFieldActions';
import { monoFont, theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

/** A finished card. It lives only in this screen and is gone when the screen closes. */
interface Finished {
  card: string;
  password: string;
  record: AccountRecord;
  warning: string | null;
}

type Page =
  | { kind: 'list' }
  | { kind: 'form'; replaces: AccountRow | null }
  | { kind: 'card'; made: Finished };

/** The admin dashboard (ADR-062). Only the phone with the team's root key can make accounts. */
export function AdminScreen() {
  const isAdmin = useIdentityStore((s) => s.publicState?.status === 'admin');
  const { setAdminOpen, refreshAccounts } = useAccountStore.getState();
  const [page, setPage] = useState<Page>({ kind: 'list' });

  useEffect(() => {
    void refreshAccounts();
    void useMembersStore.getState().refresh();
  }, [refreshAccounts]);

  useEffect(() => {
    const back = () => {
      if (page.kind === 'list') setAdminOpen(false);
      else if (page.kind === 'form') setPage({ kind: 'list' });
      else leaveCard(() => setPage({ kind: 'list' }));
      return true;
    };
    const sub = BackHandler.addEventListener('hardwareBackPress', back);
    return () => sub.remove();
  }, [page, setAdminOpen]);

  const title = { list: 'Accounts', form: 'New account', card: 'Login card' }[page.kind];
  return (
    <SafeAreaView style={styles.root} testID="admin-screen">
      <View style={styles.top}>
        <Text style={styles.topTitle}>{title}</Text>
        {page.kind === 'card' ? null : (
          <Pressable
            accessibilityRole="button"
            hitSlop={12}
            onPress={() => (page.kind === 'list' ? setAdminOpen(false) : setPage({ kind: 'list' }))}
            testID="admin-close"
          >
            <Text style={styles.close}>{page.kind === 'list' ? 'Close' : 'Cancel'}</Text>
          </Pressable>
        )}
      </View>
      <KeyboardSpace>
        <ScrollView
          key={page.kind}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          automaticallyAdjustKeyboardInsets
        >
          {!isAdmin ? (
            <Text style={styles.text}>Only the team admin can make accounts.</Text>
          ) : page.kind === 'list' ? (
            <Accounts onForm={(replaces) => setPage({ kind: 'form', replaces })} />
          ) : page.kind === 'form' ? (
            <AccountForm
              replaces={page.replaces}
              onMade={(made) => setPage({ kind: 'card', made })}
            />
          ) : (
            <CardPage made={page.made} onDone={() => setPage({ kind: 'list' })} />
          )}
        </ScrollView>
      </KeyboardSpace>
    </SafeAreaView>
  );
}

function leaveCard(onLeave: () => void): void {
  Alert.alert(
    'Is the card with the member?',
    'The card and the password are not stored. When you close this page you can only make a new card.',
    [
      { text: 'Stay', style: 'cancel' },
      { text: 'Close', onPress: onLeave },
    ]
  );
}

function useNowSec(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const STATUS_COLOR: Record<AccountStatus, string> = {
  online: colors.accentEmerald,
  active: colors.textSecondary,
  waiting: colors.warningAmber,
  expired: colors.dangerSos,
};

function Accounts({ onForm }: { onForm: (replaces: AccountRow | null) => void }) {
  const accounts = useAccountStore((s) => s.accounts);
  const removeAccount = useAccountStore((s) => s.removeAccount);
  const members = useMembersStore((s) => s.members);
  const peers = useEngineStore((s) => s.netSnapshot.peers);
  const engineRunning = useEngineStore((s) => s.state === 'RUNNING');
  const teamName = useIdentityStore((s) => s.publicState?.teamName ?? 'the team');
  const { headcount } = useFieldActions();
  const nowSec = useNowSec();
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // The admin is not in this list, so not in its numbers either.
  const needHelp = headcount.rows.filter(
    (r) => !r.isSelf && (r.state === 'help' || r.state === 'missing' || r.state === 'late')
  ).length;

  const view = useMemo(
    () => deriveAdminView({ accounts, members, peers, engineRunning, needHelp, nowSec }),
    [accounts, members, peers, engineRunning, needHelp, nowSec]
  );

  const confirmRemove = (row: AccountRow) =>
    Alert.alert(
      `Remove ${row.name}?`,
      `They can no longer connect to ${teamName}. Every teammate learns this at the next contact, and the room key is replaced. This cannot be undone; to come back they need a new account.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: () => void removeAccount(row.peerIdHex).then(setError),
        },
      ]
    );

  const confirmNewCard = (row: AccountRow) =>
    Alert.alert(
      `New login card for ${row.name}?`,
      'Use this for a new phone, a forgotten password or another role. The old login ends when the new card is made, and messages on the old phone are not moved.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Continue', onPress: () => onForm(row) },
      ]
    );

  return (
    <View>
      <View style={styles.tiles}>
        {view.tiles.map((t) => (
          <View key={t.id} style={styles.tile} testID={`admin-tile-${t.id}`}>
            <Text style={[styles.tileValue, t.alert && { color: colors.warningAmber }]}>
              {t.value}
            </Text>
            <Text style={styles.meta}>{t.label}</Text>
          </View>
        ))}
      </View>
      <PrimaryButton label="Create account" onPress={() => onForm(null)} testID="admin-create" />
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {view.rows.length === 0 ? (
        <Text style={styles.empty}>
          Nobody yet. Make an account for each person: their phone scans the login card.
        </Text>
      ) : null}
      {view.rows.map((row) => (
        <View
          key={row.peerIdHex}
          style={styles.card}
          testID={`account-${row.username ?? row.peerIdHex.slice(0, 8)}`}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: open === row.peerIdHex }}
            onPress={() => setOpen(open === row.peerIdHex ? null : row.peerIdHex)}
            style={styles.rowHead}
          >
            <View style={styles.flex}>
              <Text style={styles.name}>{row.name}</Text>
              <Text style={styles.meta}>
                {row.username === null ? row.detail : `${row.username} · ${row.detail}`}
              </Text>
              <Text style={[styles.status, { color: STATUS_COLOR[row.status] }]}>
                {row.statusText}
              </Text>
            </View>
            <Ionicons
              name={open === row.peerIdHex ? 'chevron-up' : 'chevron-down'}
              size={22}
              color={colors.textMuted}
            />
          </Pressable>
          {open === row.peerIdHex ? (
            <View style={styles.actions}>
              <SmallButton
                label="New login card"
                onPress={() => confirmNewCard(row)}
                testID="account-row-card"
              />
              <SmallButton
                label="Remove"
                onPress={() => confirmRemove(row)}
                testID="account-row-remove"
              />
            </View>
          ) : null}
        </View>
      ))}
    </View>
  );
}

function AccountForm(props: { replaces: AccountRow | null; onMade: (made: Finished) => void }) {
  const { replaces, onMade } = props;
  const accounts = useAccountStore((s) => s.accounts);
  const own = useAccountStore((s) => s.own);
  const createAccount = useAccountStore((s) => s.createAccount);
  const teamField = useFieldStore((s) => s.setup?.fieldId ?? 'general');
  const old = accounts.find((a) => a.peerIdHex === replaces?.peerIdHex);

  const [name, setName] = useState(replaces?.name ?? '');
  const [typedUser, setTypedUser] = useState<string | null>(old?.username ?? null);
  const [field, setField] = useState<FieldId>(old?.field ?? teamField);
  const [role, setRole] = useState<MemberRoleValue>(
    replaces?.role === MemberRole.SUPERVISOR ? MemberRole.SUPERVISOR : MemberRole.MEMBER
  );
  const [password, setPassword] = useState(() => accountService.generatePassword());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const taken = new Set(accounts.filter((a) => a !== old).map((a) => a.username));
  if (own !== null) taken.add(own.username);
  // Until the admin types one, the username follows the name.
  const username = typedUser ?? (name.trim() === '' ? '' : suggestUsername(name, taken));
  const isTaken = taken.has(normalizeUsername(username) ?? '');

  const create = async () => {
    setBusy(true);
    setError(null);
    const res = await createAccount({
      name,
      username,
      password,
      field,
      role,
      replaces: replaces?.peerIdHex,
    }).catch(() => ({ ok: false as const, message: 'That did not work. Try again.' }));
    setBusy(false);
    if (res.ok) onMade({ ...res.value, password });
    else setError(res.message);
  };

  return (
    <View>
      {replaces !== null ? (
        <Text style={styles.text}>{`This replaces the login of ${replaces.name}.`}</Text>
      ) : null}
      <Field label="Name (shown to the team)" value={name} onChange={setName} testID="form-name" />
      <Field
        label="Username"
        value={username}
        onChange={setTypedUser}
        plain
        testID="form-username"
      />
      {isTaken ? <Text style={styles.error}>This username is taken.</Text> : null}

      <Text style={styles.label}>Field</Text>
      <View style={styles.chips}>
        {FIELD_PROFILES.map((p) => {
          const on = p.id === field;
          return (
            <Pressable
              key={p.id}
              accessibilityRole="button"
              accessibilityState={{ selected: on }}
              onPress={() => setField(p.id)}
              style={[
                styles.chip,
                on && { borderColor: p.accent.fg, backgroundColor: p.accent.dim },
              ]}
              testID={`form-field-${p.id}`}
            >
              <Ionicons
                name={p.icon as React.ComponentProps<typeof Ionicons>['name']}
                size={16}
                color={on ? p.accent.fg : colors.textMuted}
              />
              <Text style={[styles.chipText, on && { color: colors.textPrimary }]}>{p.name}</Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={styles.label}>Role</Text>
      <View style={styles.actions}>
        <SegmentButton
          label="Member"
          active={role === MemberRole.MEMBER}
          onPress={() => setRole(MemberRole.MEMBER)}
          testID="form-role-member"
        />
        <SegmentButton
          label="Supervisor"
          active={role === MemberRole.SUPERVISOR}
          onPress={() => setRole(MemberRole.SUPERVISOR)}
          testID="form-role-supervisor"
        />
      </View>
      <Text style={styles.hint}>
        A supervisor can also start a roll call and write the site info.
      </Text>

      <PasswordField
        label="Password"
        value={password}
        onChange={setPassword}
        shown
        testID="form-password"
      />
      <LinkButton
        label="Make another password"
        onPress={() => setPassword(accountService.generatePassword())}
        testID="form-password-new"
      />
      {error ? (
        <Text style={styles.error} testID="form-error">
          {error}
        </Text>
      ) : null}
      <PrimaryButton
        label={busy ? 'Making the card…' : 'Create account'}
        disabled={busy || name.trim() === '' || username.trim() === '' || isTaken}
        onPress={() => void create()}
        testID="form-create"
      />
    </View>
  );
}

function CardPage({ made, onDone }: { made: Finished; onDone: () => void }) {
  const { card, password, record, warning } = made;
  const teamName = useIdentityStore((s) => s.publicState?.teamName ?? 'your team');
  const [width, setWidth] = useState(0);
  const [copied, setCopied] = useState(false);
  const message = cardMessage(teamName, record.username, card);
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)}>
      <Text style={styles.name}>{record.name}</Text>
      <Text style={styles.meta}>
        {`${fieldProfile(record.field).name} · ${roleLabel(record.role)}`}
      </Text>
      {warning ? <Text style={styles.error}>{warning}</Text> : null}
      <View style={styles.card}>
        <Text style={styles.label}>Username</Text>
        <Text style={styles.secret} selectable testID="card-username">
          {record.username}
        </Text>
        <Text style={styles.label}>Password</Text>
        <Text style={styles.secret} selectable testID="card-password">
          {password}
        </Text>
      </View>
      <Text style={styles.text}>
        On the new phone: open WifiTalkie, tap Log in and scan this. The card works for 7 days.
      </Text>
      {width > 0 ? <QrCode text={card} size={Math.min(width, 460)} testID="card-qr" /> : null}
      <Text style={styles.code} numberOfLines={2} testID="card-text">
        {card}
      </Text>
      <View style={styles.actions}>
        <SmallButton
          label={copied ? 'Copied' : 'Copy card'}
          onPress={() => void copyTextToClipboard(message).then(() => setCopied(true))}
          testID="card-copy"
        />
        <SmallButton
          label="Share card"
          onPress={() => void Share.share({ message })}
          testID="card-share"
        />
      </View>
      <Text style={styles.hint}>
        Whoever has the card and the password can take this account. Tell the person the password
        yourself, or send it another way than the card. Use a card on one phone only.
      </Text>
      <PrimaryButton label="Done" onPress={() => leaveCard(onDone)} testID="card-done" />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
  flex: { flex: 1 },
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderBottomColor: colors.border,
    borderBottomWidth: 1,
  },
  topTitle: { ...typography.heading, color: colors.textPrimary },
  close: { ...typography.body, color: colors.accentCyan, fontWeight: '600' },
  content: { padding: spacing.md, paddingBottom: spacing.xxl },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm },
  tile: {
    flexGrow: 1,
    flexBasis: '45%',
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
  },
  tileValue: { ...typography.heading, fontSize: 26, lineHeight: 34, color: colors.textPrimary },
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  rowHead: { flexDirection: 'row', alignItems: 'center' },
  name: { ...typography.heading, color: colors.textPrimary },
  meta: { ...typography.caption, color: colors.textSecondary },
  status: { ...typography.caption, fontWeight: '700', marginTop: spacing.xxs },
  actions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.sm },
  text: { ...typography.body, color: colors.textSecondary, marginTop: spacing.sm },
  empty: { ...typography.body, color: colors.textSecondary, marginTop: spacing.lg },
  hint: { ...typography.body, fontSize: 13, color: colors.textMuted, marginTop: spacing.sm },
  error: { ...typography.body, fontSize: 14, color: colors.dangerSos, marginTop: spacing.sm },
  label: { ...typography.body, fontSize: 13, color: colors.textSecondary, marginTop: spacing.sm },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.xs, marginTop: spacing.xs },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  chipText: { ...typography.caption, color: colors.textSecondary },
  secret: { fontFamily: monoFont, fontSize: 20, color: colors.textPrimary },
  code: { fontFamily: monoFont, fontSize: 11, color: colors.textMuted, marginTop: spacing.sm },
});
