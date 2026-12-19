import React, { useEffect, useState } from 'react';
import {
  Alert,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';

import { MemberRole, type MemberRoleValue } from '../../core/identity';
import { copyTextToClipboard, readTextFromClipboard } from '../../services/clipboard';
import { roleLabel } from '../../services/link';
import { keyDistService } from '../../services/linkSyncInstance';
import { useIdentityStore } from '../../state/useIdentityStore';
import { useMembersStore } from '../../state/useMembersStore';
import { monoFont, theme } from '../theme';
import { describeChannelEpochs } from './channelsView';
import { QrCode } from './QrCode';
import { QrScanner } from './QrScanner';
import type { QrCodeKind } from './qrView';
import { deriveTeamStage, wrongCodeMessage } from './teamSetupView';

const { colors, spacing, radii, typography } = theme;

/**
 * User-facing team onboarding (ADR-034): create a team, or join one with the three-code
 * exchange (invite -> join request -> welcome). Codes hold public keys, signatures and
 * key grants sealed to the joining device, never a private key; the team fingerprint is
 * read out of band to make sure the invite is genuine.
 */
export function TeamSetupCard() {
  const publicState = useIdentityStore((s) => s.publicState);
  const loading = useIdentityStore((s) => s.loading);
  const storeError = useIdentityStore((s) => s.error);
  const refresh = useIdentityStore((s) => s.refresh);
  const clearError = useIdentityStore((s) => s.clearError);

  // A rotated room key can arrive at any time (ADR-036): keep the shown key epoch current.
  useEffect(() => keyDistService.subscribe(() => void refresh()), [refresh]);

  useEffect(() => {
    if (publicState === null) void refresh();
  }, [publicState, refresh]);

  const stage = deriveTeamStage(publicState);

  return (
    <View style={styles.card} testID="team-setup-card">
      <Text style={styles.title}>Team</Text>
      {stage === 'none' ? <NoTeam /> : null}
      {stage === 'joining' ? <Joining /> : null}
      {stage === 'admin' ? <AdminTeam /> : null}
      {stage === 'member' ? (
        <>
          <TeamInfo />
          <RestoreAdmin />
        </>
      ) : null}
      {storeError ? (
        <Pressable onPress={clearError} testID="team-error">
          <Text style={styles.error}>{storeError.message}</Text>
        </Pressable>
      ) : null}
      {loading ? <Text style={styles.muted}>Working…</Text> : null}
    </View>
  );
}

function NoTeam() {
  const [mode, setMode] = useState<'create' | 'join'>('join');
  return (
    <View>
      <Text style={styles.muted}>You are not in a team yet.</Text>
      <View style={styles.segment}>
        <SegmentButton
          label="Join a team"
          active={mode === 'join'}
          onPress={() => setMode('join')}
          testID="team-mode-join"
        />
        <SegmentButton
          label="Create a team"
          active={mode === 'create'}
          onPress={() => setMode('create')}
          testID="team-mode-create"
        />
      </View>
      {mode === 'create' ? <CreateTeam /> : <PasteInvite />}
    </View>
  );
}

function CreateTeam() {
  const createTeam = useIdentityStore((s) => s.createTeam);
  const loading = useIdentityStore((s) => s.loading);
  const [teamName, setTeamName] = useState('');
  const [yourName, setYourName] = useState('');
  const canCreate = teamName.trim().length > 0 && yourName.trim().length > 0 && !loading;

  const onCreate = async () => {
    if (await createTeam(teamName.trim(), yourName.trim())) {
      void useMembersStore.getState().refresh();
    }
  };

  return (
    <View>
      <Field label="Team name" value={teamName} onChange={setTeamName} testID="team-create-name" />
      <Field
        label="Your name (callsign)"
        value={yourName}
        onChange={setYourName}
        testID="team-create-callsign"
      />
      <PrimaryButton
        label="Create team"
        disabled={!canCreate}
        onPress={() => void onCreate()}
        testID="team-create-btn"
      />
      <Text style={styles.hint}>You become the team admin and can invite members.</Text>
    </View>
  );
}

function PasteInvite() {
  const parseInvite = useIdentityStore((s) => s.parseInvite);
  const confirmInvite = useIdentityStore((s) => s.confirmInvite);
  const pendingInvite = useIdentityStore((s) => s.pendingInvite);
  const loading = useIdentityStore((s) => s.loading);
  const [code, setCode] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const onCheck = () => {
    const wrong = wrongCodeMessage(code, 'invite');
    setLocalError(wrong);
    if (wrong === null) parseInvite(code.trim());
  };

  return (
    <View>
      <PasteField
        label="Invite code from your admin"
        value={code}
        onChange={setCode}
        scanKind="invite"
        testID="team-invite-input"
      />
      {localError ? <Text style={styles.error}>{localError}</Text> : null}
      {pendingInvite === null ? (
        <PrimaryButton
          label="Check invite"
          disabled={code.trim().length === 0}
          onPress={onCheck}
          testID="team-invite-check-btn"
        />
      ) : (
        <View style={styles.preview} testID="team-invite-preview">
          <Text style={styles.label}>Team</Text>
          <Text style={styles.value}>{pendingInvite.teamName}</Text>
          <Text style={styles.label}>Fingerprint</Text>
          <Text style={styles.mono} testID="team-invite-fingerprint">
            {pendingInvite.fingerprint}
          </Text>
          <Text style={styles.hint}>
            Ask your admin to read their fingerprint aloud. Join only if it matches exactly.
          </Text>
          <PrimaryButton
            label="Fingerprint matches, join"
            disabled={loading}
            onPress={() => void confirmInvite()}
            testID="team-invite-confirm-btn"
          />
        </View>
      )}
    </View>
  );
}

function Joining() {
  const publicState = useIdentityStore((s) => s.publicState);
  const createJoinRequest = useIdentityStore((s) => s.createJoinRequest);
  const acceptWelcome = useIdentityStore((s) => s.acceptWelcome);
  const requestText = useIdentityStore((s) => s.lastJoinRequestText);
  const loading = useIdentityStore((s) => s.loading);
  const [yourName, setYourName] = useState('');
  const [welcome, setWelcome] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [changeInvite, setChangeInvite] = useState(false);

  const onFinish = async () => {
    const wrong = wrongCodeMessage(welcome, 'welcome');
    setLocalError(wrong);
    if (wrong !== null) return;
    if (await acceptWelcome(welcome.trim())) {
      void useMembersStore.getState().refresh();
    }
  };

  if (changeInvite) {
    return (
      <View>
        <PasteInvite />
        <LinkButton label="Back" onPress={() => setChangeInvite(false)} />
      </View>
    );
  }

  return (
    <View>
      <Text style={styles.value}>{`Joining ${publicState?.teamName ?? 'team'}`}</Text>
      <Text style={styles.mono}>{publicState?.fingerprint ?? '-'}</Text>

      <Text style={styles.step}>1. Send a join request to your admin</Text>
      <Field
        label="Your name (callsign)"
        value={yourName}
        onChange={setYourName}
        testID="team-join-callsign"
      />
      <PrimaryButton
        label="Create join request"
        disabled={yourName.trim().length === 0 || loading}
        onPress={() => void createJoinRequest(yourName.trim())}
        testID="team-join-request-btn"
      />
      {requestText ? (
        <CodeBox label="Join request" code={requestText} testID="team-join-request-code" />
      ) : null}

      <Text style={styles.step}>2. Paste the welcome code your admin sends back</Text>
      <PasteField
        label="Welcome code"
        value={welcome}
        onChange={setWelcome}
        scanKind="welcome"
        testID="team-welcome-input"
      />
      {localError ? <Text style={styles.error}>{localError}</Text> : null}
      <PrimaryButton
        label="Finish joining"
        disabled={welcome.trim().length === 0 || loading}
        onPress={() => void onFinish()}
        testID="team-welcome-btn"
      />
      <LinkButton label="Use a different invite" onPress={() => setChangeInvite(true)} />
    </View>
  );
}

function AdminTeam() {
  const inviteText = useIdentityStore((s) => s.lastInviteText);
  const issueWelcome = useIdentityStore((s) => s.issueWelcome);
  const welcomeText = useIdentityStore((s) => s.lastWelcomeText);
  const loading = useIdentityStore((s) => s.loading);
  const [request, setRequest] = useState('');
  const [role, setRole] = useState<MemberRoleValue>(MemberRole.MEMBER);
  const [localError, setLocalError] = useState<string | null>(null);
  const [issuedFor, setIssuedFor] = useState<string | null>(null);
  const [rotating, setRotating] = useState(false);
  const [rotateNote, setRotateNote] = useState<string | null>(null);
  const [addingChannel, setAddingChannel] = useState(false);
  const [channelNote, setChannelNote] = useState<string | null>(null);

  const addChannel = async () => {
    setAddingChannel(true);
    const res = await keyDistService.addChannelNow();
    setAddingChannel(false);
    await useIdentityStore.getState().refresh();
    setChannelNote(
      res.ok
        ? `Channel ${res.value.roomId} added. Teammates get it as they connect.`
        : `Could not add a channel: ${res.error.message}`
    );
  };

  const rotate = async () => {
    setRotating(true);
    const res = await keyDistService.rotateNow();
    setRotating(false);
    await useIdentityStore.getState().refresh();
    setRotateNote(
      res.ok
        ? `New room key in use (epoch ${res.value.map((r) => r.keyEpoch).join(', ')}). Teammates get it as they connect.`
        : `Could not rotate: ${res.error.message}`
    );
  };

  const confirmRotate = () => {
    Alert.alert(
      'Rotate room key?',
      'Everyone gets a new key over the network. Teammates who are offline cannot hear new talk until they reconnect to someone who has it.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Rotate', onPress: () => void rotate() },
      ]
    );
  };

  const onIssue = async () => {
    const wrong = wrongCodeMessage(request, 'joinRequest');
    setLocalError(wrong);
    if (wrong !== null) return;
    if (await issueWelcome(request.trim(), role)) {
      setIssuedFor(request.trim());
      void useMembersStore.getState().refresh();
    }
  };

  return (
    <View>
      <TeamInfo />
      <Text style={styles.step}>Invite a member</Text>
      <Text style={styles.hint}>
        Send this invite. Read your fingerprint aloud so they can check it.
      </Text>
      {inviteText ? <CodeBox label="Invite" code={inviteText} testID="team-invite-code" /> : null}

      <Text style={styles.step}>Add a member</Text>
      <PasteField
        label="Their join request"
        scanKind="joinRequest"
        value={request}
        onChange={(v) => {
          setRequest(v);
          setIssuedFor(null);
        }}
        testID="team-request-input"
      />
      <View style={styles.segment}>
        <SegmentButton
          label="Member"
          active={role === MemberRole.MEMBER}
          onPress={() => setRole(MemberRole.MEMBER)}
          testID="team-role-member"
        />
        <SegmentButton
          label="Supervisor"
          active={role === MemberRole.SUPERVISOR}
          onPress={() => setRole(MemberRole.SUPERVISOR)}
          testID="team-role-supervisor"
        />
      </View>
      {localError ? <Text style={styles.error}>{localError}</Text> : null}
      <PrimaryButton
        label="Create welcome code"
        disabled={request.trim().length === 0 || loading}
        onPress={() => void onIssue()}
        testID="team-issue-welcome-btn"
      />
      {welcomeText && issuedFor === request.trim() ? (
        <CodeBox label="Welcome code (send back)" code={welcomeText} testID="team-welcome-code" />
      ) : null}

      <Text style={styles.step}>Channels</Text>
      <Text style={styles.hint}>
        Each channel has its own key. A phone hears and talks on the channel picked on the Talk
        screen.
      </Text>
      <PrimaryButton
        label={addingChannel ? 'Adding…' : 'Add channel'}
        disabled={addingChannel}
        onPress={() => void addChannel()}
        testID="team-add-channel-btn"
      />
      {channelNote ? (
        <Text style={styles.muted} testID="team-channel-note">
          {channelNote}
        </Text>
      ) : null}

      <AdminBackup />

      <Text style={styles.step}>Room key</Text>
      <Text style={styles.hint}>
        Rotate after removing a member or if a phone may have been lost. Removing a member rotates
        it for you.
      </Text>
      <PrimaryButton
        label={rotating ? 'Rotating…' : 'Rotate room key'}
        disabled={rotating}
        onPress={confirmRotate}
        testID="team-rotate-key-btn"
      />
      {rotateNote ? (
        <Text style={styles.muted} testID="team-rotate-note">
          {rotateNote}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Admin key backup (ADR-040): an encrypted copy of the team root key plus a one-time recovery
 * code. Either alone is useless; together they let a teammate's phone take over as admin.
 * The recovery code lives only in this component's state and is cleared on Done / unmount.
 */
function AdminBackup() {
  const exportBackup = useIdentityStore((s) => s.exportRootBackupRecoveryCode);
  const [backupText, setBackupText] = useState<string | null>(null);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setError(null);
    const res = await exportBackup();
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setBackupText(res.value.backupText);
    setRecoveryCode(res.value.recoveryCode);
  };

  const done = () => {
    setBackupText(null);
    setRecoveryCode(null);
  };

  return (
    <View>
      <Text style={styles.step}>Admin key backup</Text>
      <Text style={styles.hint}>
        If this phone is lost, a teammate&apos;s phone can become admin with the backup and its
        recovery code. Keep them in different places.
      </Text>
      {backupText === null ? (
        <PrimaryButton
          label="Create backup"
          onPress={() => void create()}
          testID="team-backup-create-btn"
        />
      ) : (
        <>
          <CodeBox label="Encrypted backup" code={backupText} testID="team-backup-code" />
          <View style={styles.codeBox} testID="team-backup-recovery">
            <Text style={styles.label}>Recovery code — write it down now</Text>
            <Text style={styles.recovery} selectable testID="team-backup-recovery-code">
              {recoveryCode}
            </Text>
            <Text style={styles.hint}>It is shown only once and is not stored on this phone.</Text>
          </View>
          <PrimaryButton label="Done" onPress={done} testID="team-backup-done-btn" />
        </>
      )}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

/** Member side (ADR-040): take over as admin with the admin's backup and recovery code. */
function RestoreAdmin() {
  const importBackup = useIdentityStore((s) => s.importRootBackupText);
  const [open, setOpen] = useState(false);
  const [backup, setBackup] = useState('');
  const [code, setCode] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  if (!open) {
    return <LinkButton label="Restore admin key from a backup" onPress={() => setOpen(true)} />;
  }

  const restore = async () => {
    const wrong = backup.trim().startsWith('WTB1:') ? null : 'That is not an admin key backup.';
    setLocalError(wrong);
    if (wrong !== null) return;
    if (await importBackup(backup.trim(), { kind: 'recoveryCode', code: code.trim() })) {
      setCode('');
      setBackup('');
      setOpen(false);
    }
  };

  return (
    <View>
      <Text style={styles.step}>Restore admin key</Text>
      <Text style={styles.hint}>
        Only for your own team: a backup from another team is refused.
      </Text>
      <PasteField
        label="Admin backup"
        value={backup}
        onChange={setBackup}
        scanKind="backup"
        testID="team-restore-backup-input"
      />
      <View style={styles.field}>
        <Text style={styles.label}>Recovery code</Text>
        <TextInput
          value={code}
          onChangeText={setCode}
          autoCapitalize="characters"
          autoCorrect={false}
          placeholder="XXXX-XXXX-…"
          placeholderTextColor={colors.textMuted}
          style={styles.input}
          testID="team-restore-code-input"
        />
      </View>
      {localError ? <Text style={styles.error}>{localError}</Text> : null}
      <PrimaryButton
        label="Restore admin key"
        disabled={backup.trim().length === 0 || code.trim().length === 0}
        onPress={() => void restore()}
        testID="team-restore-btn"
      />
    </View>
  );
}

function TeamInfo() {
  const publicState = useIdentityStore((s) => s.publicState);
  return (
    <View style={styles.preview} testID="team-info">
      <Text style={styles.value} testID="team-info-name">
        {publicState?.teamName ?? '-'}
      </Text>
      <Text
        style={styles.muted}
      >{`${publicState?.name ?? '-'} · ${roleLabel(publicState?.role ?? null)}`}</Text>
      <Text style={styles.label}>Fingerprint</Text>
      <Text style={styles.mono} testID="team-info-fingerprint">
        {publicState?.fingerprint ?? '-'}
      </Text>
      <Text style={styles.muted} testID="team-info-epoch">
        {describeChannelEpochs(publicState?.rooms ?? [])}
      </Text>
    </View>
  );
}

function CodeBox({ label, code, testID }: { label: string; code: string; testID: string }) {
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(true);
  const { width } = useWindowDimensions();
  // Card + box padding on both sides; a bigger QR is easier for the other camera to read.
  const qrSize = Math.min(width - spacing.md * 6, 420);
  return (
    <View style={styles.codeBox} testID={testID}>
      <Text style={styles.label}>{label}</Text>
      {showQr ? (
        <>
          <Text style={styles.hint}>Let the other phone scan this, or copy / share the text.</Text>
          <QrCode text={code} size={qrSize} testID={`${testID}-qr`} />
        </>
      ) : null}
      <Text style={styles.code} numberOfLines={3} selectable>
        {code}
      </Text>
      <View style={styles.row}>
        <SmallButton
          label={showQr ? 'Hide QR' : 'Show QR'}
          onPress={() => setShowQr((v) => !v)}
          testID={`${testID}-qr-toggle`}
        />
        <SmallButton
          label={copied ? 'Copied' : 'Copy'}
          onPress={() => void copyTextToClipboard(code).then(() => setCopied(true))}
          testID={`${testID}-copy`}
        />
        <SmallButton
          label="Share"
          onPress={() => void Share.share({ message: code })}
          testID={`${testID}-share`}
        />
      </View>
    </View>
  );
}

function PasteField(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  testID: string;
  /** Offers a QR scanner for this kind of code (ADR-040). */
  scanKind?: QrCodeKind;
}) {
  const [scanning, setScanning] = useState(false);
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{props.label}</Text>
      <View style={styles.row}>
        <TextInput
          value={props.value}
          onChangeText={props.onChange}
          placeholder="WT…"
          placeholderTextColor={colors.textMuted}
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.input, styles.flex]}
          testID={props.testID}
        />
        <SmallButton
          label="Paste"
          onPress={() => void readTextFromClipboard().then((t) => props.onChange(t.trim()))}
          testID={`${props.testID}-paste`}
        />
        {props.scanKind ? (
          <SmallButton
            label="Scan"
            onPress={() => setScanning(true)}
            testID={`${props.testID}-scan`}
          />
        ) : null}
      </View>
      {props.scanKind ? (
        <QrScanner
          visible={scanning}
          expected={props.scanKind}
          title={`Scan ${props.label.toLowerCase()}`}
          onScanned={props.onChange}
          onClose={() => setScanning(false)}
        />
      ) : null}
    </View>
  );
}

function Field(props: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  testID: string;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{props.label}</Text>
      <TextInput
        value={props.value}
        onChangeText={props.onChange}
        maxLength={32}
        placeholderTextColor={colors.textMuted}
        style={styles.input}
        testID={props.testID}
      />
    </View>
  );
}

function PrimaryButton(props: {
  label: string;
  disabled?: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.primary,
        props.disabled && styles.disabled,
        pressed && styles.pressed,
      ]}
      testID={props.testID}
    >
      <Text style={styles.primaryText}>{props.label}</Text>
    </Pressable>
  );
}

function SmallButton(props: { label: string; onPress: () => void; testID: string }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => [styles.small, pressed && styles.pressed]}
      testID={props.testID}
    >
      <Text style={styles.smallText}>{props.label}</Text>
    </Pressable>
  );
}

function SegmentButton(props: {
  label: string;
  active: boolean;
  onPress: () => void;
  testID: string;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      style={[styles.segmentBtn, props.active && styles.segmentActive]}
      testID={props.testID}
    >
      <Text style={[styles.segmentText, props.active && styles.segmentTextActive]}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function LinkButton(props: { label: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={props.onPress} style={styles.link}>
      <Text style={styles.linkText}>{props.label}</Text>
    </Pressable>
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
  title: { ...typography.heading, color: colors.textPrimary, marginBottom: spacing.sm },
  step: { ...typography.heading, fontSize: 15, color: colors.textPrimary, marginTop: spacing.lg },
  label: { ...typography.body, fontSize: 13, color: colors.textSecondary, marginTop: spacing.xs },
  value: { ...typography.heading, color: colors.textPrimary },
  muted: { ...typography.body, color: colors.textSecondary },
  hint: { ...typography.body, fontSize: 13, color: colors.textMuted, marginTop: spacing.xs },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  mono: { fontFamily: monoFont, fontSize: 14, color: colors.accentCyan, marginTop: spacing.xxs },
  code: {
    fontFamily: monoFont,
    fontSize: 12,
    color: colors.textSecondary,
    marginTop: spacing.xxs,
  },
  preview: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  recovery: {
    fontFamily: monoFont,
    fontSize: 20,
    letterSpacing: 1,
    color: colors.textPrimary,
    marginTop: spacing.xs,
  },
  codeBox: {
    backgroundColor: colors.surfaceElevated,
    borderRadius: radii.md,
    padding: spacing.md,
    marginTop: spacing.sm,
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: spacing.xs, marginTop: spacing.xs },
  flex: { flex: 1 },
  field: { marginTop: spacing.xs },
  input: {
    ...typography.body,
    color: colors.textPrimary,
    backgroundColor: colors.background,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
    marginTop: spacing.xxs,
  },
  primary: {
    backgroundColor: colors.accentCyan,
    borderRadius: radii.md,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  primaryText: { ...typography.heading, fontSize: 15, color: colors.textInverse },
  disabled: { opacity: 0.4 },
  pressed: { opacity: 0.8 },
  small: {
    borderColor: colors.accentCyan,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  smallText: { color: colors.accentCyan, fontWeight: '600' },
  segment: { flexDirection: 'row', gap: spacing.xs, marginTop: spacing.sm },
  segmentBtn: {
    flex: 1,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingVertical: spacing.xs,
    alignItems: 'center',
  },
  segmentActive: { borderColor: colors.accentCyan, backgroundColor: colors.accentCyanDim },
  segmentText: { color: colors.textSecondary, fontWeight: '600' },
  segmentTextActive: { color: colors.textPrimary },
  link: { marginTop: spacing.md, alignSelf: 'flex-start' },
  linkText: { color: colors.accentCyan, textDecorationLine: 'underline' },
});
