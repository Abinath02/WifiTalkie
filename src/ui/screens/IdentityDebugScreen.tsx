import React, { useEffect, useMemo, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { MemberRole, inspectJoinRequestText, type MemberRoleValue } from '../../core/identity';
import { bytesToHex } from '../../core/protocol';
import { copyTextToClipboard, readTextFromClipboard } from '../../services/clipboard';
import { useIdentityStore } from '../../state/useIdentityStore';
import { theme } from '../theme';
import { SelfTestPanel } from './SelfTestPanel';

interface IdentityDebugScreenProps {
  onClose: () => void;
}

const ROLE_OPTIONS: { label: string; value: MemberRoleValue }[] = [
  { label: 'Member', value: MemberRole.MEMBER },
  { label: 'Supervisor', value: MemberRole.SUPERVISOR },
  { label: 'Admin', value: MemberRole.ADMIN },
];

function roleLabel(role: MemberRoleValue | null): string {
  switch (role) {
    case MemberRole.ADMIN:
      return 'Admin (2)';
    case MemberRole.SUPERVISOR:
      return 'Supervisor (1)';
    case MemberRole.MEMBER:
      return 'Member (0)';
    default:
      return '—';
  }
}

export function IdentityDebugScreen({ onClose }: IdentityDebugScreenProps) {
  const {
    publicState,
    loading,
    error,
    pendingInvite,
    lastInviteText,
    lastJoinRequestText,
    lastWelcomeText,
    clearError,
    refresh,
    createTeam,
    parseInvite,
    confirmInvite,
    createJoinRequest,
    issueWelcome,
    acceptWelcome,
    exportRootBackupRecoveryCode,
    exportRootBackupText,
    importRootBackupText,
    wipe,
  } = useIdentityStore();

  const [teamNameInput, setTeamNameInput] = useState('Alpha Team');
  const [adminNameInput, setAdminNameInput] = useState('Cmdr-1');
  const [invitePasteInput, setInvitePasteInput] = useState('');
  const [memberNameInput, setMemberNameInput] = useState('Unit-2');
  const [joinReqPasteInput, setJoinReqPasteInput] = useState('');
  const [selectedRole, setSelectedRole] = useState<MemberRoleValue>(MemberRole.MEMBER);
  const [welcomePasteInput, setWelcomePasteInput] = useState('');
  const [backupMode, setBackupMode] = useState<'recoveryCode' | 'passphrase'>('recoveryCode');
  const [backupSecretInput, setBackupSecretInput] = useState('');
  const [exportedBackupText, setExportedBackupText] = useState<string | null>(null);
  const [exportedRecoveryCode, setExportedRecoveryCode] = useState<string | null>(null);
  const [importBackupInput, setImportBackupInput] = useState('');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const inspectedJoinReq = useMemo(() => {
    if (joinReqPasteInput.trim().length === 0) {
      return null;
    }
    return inspectJoinRequestText(joinReqPasteInput);
  }, [joinReqPasteInput]);

  const notify = (msg: string) => {
    setStatusMessage(msg);
  };

  const handleCopy = async (value: string, label: string) => {
    await copyTextToClipboard(value);
    notify(`Copied ${label} to clipboard.`);
  };

  const handlePasteInto = async (setter: (value: string) => void) => {
    const clip = await readTextFromClipboard();
    setter(clip);
  };

  const handleRelayPut = async (slot: 'invite' | 'request' | 'welcome', value: string) => {
    if (!__DEV__) {
      return;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      notify(`Nothing to put to relay slot "${slot}".`);
      return;
    }
    try {
      const resp = await fetch(`http://127.0.0.1:8099/slot/${slot}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        body: trimmed,
      });
      if (!resp.ok) {
        notify(`Relay PUT ${slot} failed (HTTP ${resp.status}).`);
        return;
      }
      notify(`Put ${slot} (${trimmed.length} chars) to dev relay.`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      notify(`Relay PUT ${slot} error: ${msg}`);
    }
  };

  const handleRelayGet = async (
    slot: 'invite' | 'request' | 'welcome',
    setter: (value: string) => void
  ) => {
    if (!__DEV__) {
      return;
    }
    try {
      const resp = await fetch(`http://127.0.0.1:8099/slot/${slot}`);
      if (!resp.ok) {
        notify(`Relay GET ${slot} failed (HTTP ${resp.status}).`);
        return;
      }
      const text = (await resp.text()).trim();
      setter(text);
      notify(`Got ${slot} (${text.length} chars) from dev relay.`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      notify(`Relay GET ${slot} error: ${msg}`);
    }
  };

  const handleCreateTeam = async () => {
    setStatusMessage(null);
    const ok = await createTeam(teamNameInput.trim(), adminNameInput.trim());
    if (ok) {
      notify('Team created and admin keys stored in SecureStore.');
    }
  };

  const handleParseInvite = () => {
    setStatusMessage(null);
    const ok = parseInvite(invitePasteInput);
    if (ok) {
      notify('Invite parsed. Verify fingerprint out-of-band before confirming.');
    }
  };

  const handleConfirmInvite = async () => {
    setStatusMessage(null);
    const ok = await confirmInvite();
    if (ok) {
      const reqOk = await createJoinRequest(memberNameInput.trim() || 'Unit-2');
      notify(
        reqOk
          ? 'Team root pinned and JoinRequest generated.'
          : 'Team root pinned. Enter a valid name to generate JoinRequest.'
      );
    }
  };

  const handleCreateJoinRequest = async () => {
    setStatusMessage(null);
    const ok = await createJoinRequest(memberNameInput.trim());
    if (ok) {
      notify('JoinRequest generated.');
    }
  };

  const handleIssueWelcome = async () => {
    setStatusMessage(null);
    const ok = await issueWelcome(joinReqPasteInput, selectedRole);
    if (ok) {
      notify('WelcomeBundle issued.');
    }
  };

  const handleAcceptWelcome = async () => {
    setStatusMessage(null);
    const ok = await acceptWelcome(welcomePasteInput);
    if (ok) {
      notify('WelcomeBundle accepted and room keys stored.');
    }
  };

  const handleExportRecoveryBackup = async () => {
    setStatusMessage(null);
    setExportedBackupText(null);
    setExportedRecoveryCode(null);
    const res = await exportRootBackupRecoveryCode();
    if (res.ok) {
      setExportedBackupText(res.value.backupText);
      setExportedRecoveryCode(res.value.recoveryCode);
      notify('Recovery-code backup created. Save the recovery code now — it is shown once.');
    }
  };

  const handleExportPassphraseBackup = async () => {
    setStatusMessage(null);
    setExportedBackupText(null);
    setExportedRecoveryCode(null);
    const res = await exportRootBackupText(backupSecretInput);
    if (res.ok) {
      setExportedBackupText(res.value);
      notify('Passphrase root backup created.');
    }
  };

  const handleImportBackup = async () => {
    setStatusMessage(null);
    const ok = await importRootBackupText(
      importBackupInput,
      backupMode === 'recoveryCode'
        ? { kind: 'recoveryCode', code: backupSecretInput }
        : { kind: 'passphrase', passphrase: backupSecretInput }
    );
    if (ok) {
      setBackupSecretInput('');
      notify('Admin root backup restored.');
    }
  };

  const handleWipeConfirm = () => {
    Alert.alert(
      'Wipe Identity Storage?',
      'This permanently deletes device seeds, admin root seed, pinned team, cert, and room keys from SecureStore.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Wipe All',
          style: 'destructive',
          onPress: () => {
            setExportedBackupText(null);
            setExportedRecoveryCode(null);
            setBackupSecretInput('');
            void wipe().then(() => notify('All identity secrets & chat DB wiped.'));
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={styles.root} edges={['top', 'bottom']}>
      <View style={styles.topBar}>
        <Text style={styles.topBarTitle}>Identity Debug Console (DEV)</Text>
        <Pressable
          accessibilityRole="button"
          onPress={onClose}
          style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
        >
          <Text style={styles.closeBtnText}>Close</Text>
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
        {error !== null && (
          <View style={styles.errorBanner}>
            <Text style={styles.errorTitle}>
              {error.code}: {error.message}
              {error.detail ? ` (${error.detail})` : ''}
            </Text>
            <Pressable onPress={clearError}>
              <Text style={styles.dismissText}>Dismiss</Text>
            </Pressable>
          </View>
        )}

        {statusMessage !== null && (
          <View style={styles.statusBanner}>
            <Text style={styles.statusText}>{statusMessage}</Text>
          </View>
        )}

        {/* 1. Public State */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.sectionTitle}>1. Public Identity State</Text>
            <Pressable
              accessibilityRole="button"
              onPress={() => void refresh()}
              style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
            >
              <Text style={styles.smallBtnText}>Refresh</Text>
            </Pressable>
          </View>

          <Text style={styles.mono}>Status: {publicState?.status ?? 'loading...'}</Text>
          <Text style={styles.mono}>Team: {publicState?.teamName ?? '—'}</Text>
          <Text style={styles.mono}>Fingerprint: {publicState?.fingerprint ?? '—'}</Text>
          <Text style={styles.mono}>Callsign: {publicState?.name ?? '—'}</Text>
          <Text style={styles.mono}>Role: {roleLabel(publicState?.role ?? null)}</Text>
          <Text style={styles.mono}>Device ShortId: {publicState?.deviceShortId ?? '—'}</Text>
          <Text style={styles.mono}>
            Rooms:{' '}
            {publicState && publicState.rooms.length > 0
              ? publicState.rooms.map((r) => `#${r.roomId}(ep ${r.epoch})`).join(', ')
              : 'none'}
          </Text>

          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={handleWipeConfirm}
            style={({ pressed }) => [styles.dangerBtn, pressed && styles.pressed]}
          >
            <Text style={styles.dangerBtnText}>Wipe Identity Storage</Text>
          </Pressable>
        </View>

        {/* 2. Admin: Create Team */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>2. Admin: Create Team</Text>
          <TextInput
            style={styles.input}
            placeholder="Team Name (1..32B)"
            placeholderTextColor={theme.colors.textMuted}
            value={teamNameInput}
            onChangeText={setTeamNameInput}
          />
          <TextInput
            style={styles.input}
            placeholder="Admin Display Name (1..32B)"
            placeholderTextColor={theme.colors.textMuted}
            value={adminNameInput}
            onChangeText={setAdminNameInput}
          />
          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={() => void handleCreateTeam()}
            style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.primaryBtnText}>Create Team</Text>
          </Pressable>

          {lastInviteText !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.outputLabel}>
                Team Invite (Fingerprint: {publicState?.fingerprint ?? '—'})
              </Text>
              <Text style={styles.mono} selectable numberOfLines={3}>
                {lastInviteText}
              </Text>
              <View style={styles.rowGap}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleCopy(lastInviteText, 'invite')}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    styles.flex1,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.secondaryBtnText}>Copy Invite</Text>
                </Pressable>
                {__DEV__ && (
                  <Pressable
                    testID="relay-put-invite"
                    accessibilityRole="button"
                    onPress={() => void handleRelayPut('invite', lastInviteText)}
                    style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
                  >
                    <Text style={styles.smallBtnText}>Put to relay</Text>
                  </Pressable>
                )}
              </View>
            </View>
          )}
        </View>

        {/* 3. Joiner: Paste Invite -> Confirm -> Join Request */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>3. Joiner: Invite & Join Request</Text>
          <View style={styles.rowGap}>
            <TextInput
              style={[styles.input, styles.flex1]}
              placeholder="Paste WTINV1:... invite"
              placeholderTextColor={theme.colors.textMuted}
              value={invitePasteInput}
              onChangeText={setInvitePasteInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => void handlePasteInto(setInvitePasteInput)}
              style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
            >
              <Text style={styles.smallBtnText}>Paste</Text>
            </Pressable>
            {__DEV__ && (
              <Pressable
                testID="relay-get-invite"
                accessibilityRole="button"
                onPress={() => void handleRelayGet('invite', setInvitePasteInput)}
                style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
              >
                <Text style={styles.smallBtnText}>Get from relay</Text>
              </Pressable>
            )}
          </View>

          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={handleParseInvite}
            style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryBtnText}>Inspect Invite</Text>
          </Pressable>

          {pendingInvite !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.outputLabel}>PENDING INVITE (NOT PINNED YET)</Text>
              <Text style={styles.mono}>Team: {pendingInvite.teamName}</Text>
              <Text style={styles.mono}>Fingerprint: {pendingInvite.fingerprint}</Text>
              <TextInput
                style={styles.input}
                placeholder="Your Display Name (1..32B)"
                placeholderTextColor={theme.colors.textMuted}
                value={memberNameInput}
                onChangeText={setMemberNameInput}
              />
              <Pressable
                accessibilityRole="button"
                disabled={loading}
                onPress={() => void handleConfirmInvite()}
                style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
              >
                <Text style={styles.primaryBtnText}>Confirm Fingerprint & Generate Request</Text>
              </Pressable>
            </View>
          )}

          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={() => void handleCreateJoinRequest()}
            style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryBtnText}>Generate Join Request Only</Text>
          </Pressable>

          {lastJoinRequestText !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.outputLabel}>Join Request</Text>
              <Text style={styles.mono} selectable numberOfLines={3}>
                {lastJoinRequestText}
              </Text>
              <View style={styles.rowGap}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleCopy(lastJoinRequestText, 'join request')}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    styles.flex1,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.secondaryBtnText}>Copy Join Request</Text>
                </Pressable>
                {__DEV__ && (
                  <Pressable
                    testID="relay-put-request"
                    accessibilityRole="button"
                    onPress={() => void handleRelayPut('request', lastJoinRequestText)}
                    style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
                  >
                    <Text style={styles.smallBtnText}>Put to relay</Text>
                  </Pressable>
                )}
              </View>
            </View>
          )}
        </View>

        {/* 4. Admin: Paste Join Request -> Issue Welcome */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>4. Admin: Review Join Request & Issue Welcome</Text>
          <View style={styles.rowGap}>
            <TextInput
              style={[styles.input, styles.flex1]}
              placeholder="Paste WTREQ1:... join request"
              placeholderTextColor={theme.colors.textMuted}
              value={joinReqPasteInput}
              onChangeText={setJoinReqPasteInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => void handlePasteInto(setJoinReqPasteInput)}
              style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
            >
              <Text style={styles.smallBtnText}>Paste</Text>
            </Pressable>
            {__DEV__ && (
              <Pressable
                testID="relay-get-request"
                accessibilityRole="button"
                onPress={() => void handleRelayGet('request', setJoinReqPasteInput)}
                style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
              >
                <Text style={styles.smallBtnText}>Get from relay</Text>
              </Pressable>
            )}
          </View>

          {inspectedJoinReq !== null && (
            <View style={styles.outputBox}>
              {inspectedJoinReq.ok ? (
                <>
                  <Text style={styles.mono}>Applicant Name: {inspectedJoinReq.request.name}</Text>
                  <Text style={styles.mono}>
                    ShortId: {bytesToHex(inspectedJoinReq.request.senderShortId)}
                  </Text>
                  <Text
                    style={[
                      styles.mono,
                      inspectedJoinReq.request.proofOfPossessionValid
                        ? styles.passText
                        : styles.failText,
                    ]}
                  >
                    Proof of Possession:{' '}
                    {inspectedJoinReq.request.proofOfPossessionValid ? 'VALID' : 'INVALID'}
                  </Text>
                </>
              ) : (
                <Text style={styles.failText}>Invalid JoinRequest: {inspectedJoinReq.reason}</Text>
              )}
            </View>
          )}

          <View style={styles.roleRow}>
            {ROLE_OPTIONS.map((opt) => (
              <Pressable
                key={opt.label}
                accessibilityRole="button"
                onPress={() => setSelectedRole(opt.value)}
                style={[styles.roleChip, selectedRole === opt.value && styles.roleChipActive]}
              >
                <Text
                  style={[
                    styles.roleChipText,
                    selectedRole === opt.value && styles.roleChipTextActive,
                  ]}
                >
                  {opt.label}
                </Text>
              </Pressable>
            ))}
          </View>

          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={() => void handleIssueWelcome()}
            style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.primaryBtnText}>Issue Welcome</Text>
          </Pressable>

          {lastWelcomeText !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.outputLabel}>Welcome Bundle</Text>
              <Text style={styles.mono} selectable numberOfLines={3}>
                {lastWelcomeText}
              </Text>
              <View style={styles.rowGap}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void handleCopy(lastWelcomeText, 'welcome bundle')}
                  style={({ pressed }) => [
                    styles.secondaryBtn,
                    styles.flex1,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.secondaryBtnText}>Copy Welcome</Text>
                </Pressable>
                {__DEV__ && (
                  <Pressable
                    testID="relay-put-welcome"
                    accessibilityRole="button"
                    onPress={() => void handleRelayPut('welcome', lastWelcomeText)}
                    style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
                  >
                    <Text style={styles.smallBtnText}>Put to relay</Text>
                  </Pressable>
                )}
              </View>
            </View>
          )}
        </View>

        {/* 5. Joiner: Accept Welcome */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>5. Joiner: Accept Welcome</Text>
          <View style={styles.rowGap}>
            <TextInput
              style={[styles.input, styles.flex1]}
              placeholder="Paste WTWEL1:... welcome bundle"
              placeholderTextColor={theme.colors.textMuted}
              value={welcomePasteInput}
              onChangeText={setWelcomePasteInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => void handlePasteInto(setWelcomePasteInput)}
              style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
            >
              <Text style={styles.smallBtnText}>Paste</Text>
            </Pressable>
            {__DEV__ && (
              <Pressable
                testID="relay-get-welcome"
                accessibilityRole="button"
                onPress={() => void handleRelayGet('welcome', setWelcomePasteInput)}
                style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
              >
                <Text style={styles.smallBtnText}>Get from relay</Text>
              </Pressable>
            )}
          </View>

          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={() => void handleAcceptWelcome()}
            style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.primaryBtnText}>Accept Welcome</Text>
          </Pressable>
        </View>

        {/* 6. Admin Root Backup Export / Import */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>6. Admin Root Backup (WTB1)</Text>
          <View style={styles.rowGap}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setBackupMode('recoveryCode');
                setBackupSecretInput('');
              }}
              style={[
                styles.smallBtn,
                styles.flex1,
                backupMode === 'recoveryCode' && styles.primaryBtn,
              ]}
            >
              <Text
                style={[
                  styles.smallBtnText,
                  backupMode === 'recoveryCode' && styles.primaryBtnText,
                ]}
              >
                Recovery Code (Fast)
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setBackupMode('passphrase');
                setBackupSecretInput('');
              }}
              style={[
                styles.smallBtn,
                styles.flex1,
                backupMode === 'passphrase' && styles.primaryBtn,
              ]}
            >
              <Text
                style={[styles.smallBtnText, backupMode === 'passphrase' && styles.primaryBtnText]}
              >
                Passphrase (slow)
              </Text>
            </Pressable>
          </View>

          {backupMode === 'recoveryCode' ? (
            <Pressable
              accessibilityRole="button"
              disabled={loading}
              onPress={() => void handleExportRecoveryBackup()}
              style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
            >
              <Text style={styles.primaryBtnText}>Export Backup (Recovery Code)</Text>
            </Pressable>
          ) : (
            <>
              <TextInput
                style={styles.input}
                placeholder="Passphrase (min 10 chars, slow ~24s on phone)"
                placeholderTextColor={theme.colors.textMuted}
                secureTextEntry
                value={backupSecretInput}
                onChangeText={setBackupSecretInput}
              />
              <Pressable
                accessibilityRole="button"
                disabled={loading}
                onPress={() => void handleExportPassphraseBackup()}
                style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
              >
                <Text style={styles.secondaryBtnText}>Export Backup (Passphrase — slow)</Text>
              </Pressable>
            </>
          )}

          {exportedRecoveryCode !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.outputLabel}>
                One-Time Recovery Code (shown once, never stored)
              </Text>
              <Text style={styles.mono} selectable>
                {exportedRecoveryCode}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleCopy(exportedRecoveryCode, 'recovery code')}
                style={({ pressed }) => [styles.primaryBtn, pressed && styles.pressed]}
              >
                <Text style={styles.primaryBtnText}>Copy Recovery Code</Text>
              </Pressable>
            </View>
          )}

          {exportedBackupText !== null && (
            <View style={styles.outputBox}>
              <Text style={styles.outputLabel}>Encrypted Backup (WTB1)</Text>
              <Text style={styles.mono} selectable numberOfLines={3}>
                {exportedBackupText}
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void handleCopy(exportedBackupText, 'encrypted backup')}
                style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
              >
                <Text style={styles.secondaryBtnText}>Copy Backup</Text>
              </Pressable>
            </View>
          )}

          <View style={styles.rowGap}>
            <TextInput
              style={[styles.input, styles.flex1]}
              placeholder="Paste WTB1:... backup to import"
              placeholderTextColor={theme.colors.textMuted}
              value={importBackupInput}
              onChangeText={setImportBackupInput}
              autoCapitalize="none"
              autoCorrect={false}
            />
            <Pressable
              accessibilityRole="button"
              onPress={() => void handlePasteInto(setImportBackupInput)}
              style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
            >
              <Text style={styles.smallBtnText}>Paste</Text>
            </Pressable>
          </View>
          {backupMode === 'recoveryCode' && (
            <View style={styles.rowGap}>
              <TextInput
                style={[styles.input, styles.flex1]}
                placeholder="Paste 28-char recovery code (XXXX-XXXX-...)"
                placeholderTextColor={theme.colors.textMuted}
                value={backupSecretInput}
                onChangeText={setBackupSecretInput}
                autoCapitalize="characters"
                autoCorrect={false}
              />
              <Pressable
                accessibilityRole="button"
                onPress={() => void handlePasteInto(setBackupSecretInput)}
                style={({ pressed }) => [styles.smallBtn, pressed && styles.pressed]}
              >
                <Text style={styles.smallBtnText}>Paste</Text>
              </Pressable>
            </View>
          )}
          <Pressable
            accessibilityRole="button"
            disabled={loading}
            onPress={() => void handleImportBackup()}
            style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryBtnText}>
              {backupMode === 'recoveryCode'
                ? 'Import Root Backup (Recovery Code)'
                : 'Import Root Backup (Passphrase — slow)'}
            </Text>
          </Pressable>
        </View>

        {/* 7. On-Device Self-Test */}
        <SelfTestPanel />
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: theme.colors.surface,
    borderBottomColor: theme.colors.border,
    borderBottomWidth: 1,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  topBarTitle: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
  },
  closeBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: 6,
  },
  closeBtnText: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    fontWeight: '700',
  },
  scrollContent: {
    padding: theme.spacing.md,
    gap: theme.spacing.md,
    paddingBottom: theme.spacing.xxl,
  },
  errorBanner: {
    backgroundColor: theme.colors.dangerSosDim,
    borderColor: theme.colors.dangerSos,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    padding: theme.spacing.sm,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: theme.spacing.sm,
  },
  errorTitle: {
    ...theme.typography.caption,
    color: theme.colors.dangerSos,
    flex: 1,
  },
  dismissText: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
    fontWeight: '700',
  },
  statusBanner: {
    backgroundColor: theme.colors.accentEmeraldDim,
    borderColor: theme.colors.accentEmerald,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    padding: theme.spacing.sm,
  },
  statusText: {
    ...theme.typography.caption,
    color: theme.colors.accentEmerald,
  },
  card: {
    backgroundColor: theme.colors.surface,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.lg,
    padding: theme.spacing.md,
    gap: theme.spacing.sm,
  },
  sectionTitle: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
  },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  rowGap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.xs,
  },
  flex1: {
    flex: 1,
  },
  input: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xs,
    color: theme.colors.textPrimary,
    ...theme.typography.body,
  },
  primaryBtn: {
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.sm,
    alignItems: 'center',
  },
  primaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.textInverse,
    fontWeight: '700',
  },
  secondaryBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.xs,
    paddingHorizontal: theme.spacing.sm,
    alignItems: 'center',
  },
  secondaryBtnText: {
    ...theme.typography.caption,
    color: theme.colors.textPrimary,
    fontWeight: '600',
  },
  smallBtn: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.radii.sm,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xs,
  },
  smallBtnText: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    fontWeight: '600',
  },
  dangerBtn: {
    backgroundColor: theme.colors.dangerSosDim,
    borderColor: theme.colors.dangerSos,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    paddingVertical: theme.spacing.xs,
    alignItems: 'center',
    marginTop: theme.spacing.xs,
  },
  dangerBtnText: {
    ...theme.typography.caption,
    color: theme.colors.dangerSos,
    fontWeight: '700',
  },
  outputBox: {
    backgroundColor: theme.colors.surfaceElevated,
    borderColor: theme.colors.borderSubtle,
    borderWidth: 1,
    borderRadius: theme.radii.md,
    padding: theme.spacing.sm,
    gap: theme.spacing.xs,
  },
  outputLabel: {
    ...theme.typography.mono,
    color: theme.colors.textMuted,
  },
  mono: {
    ...theme.typography.mono,
    color: theme.colors.textPrimary,
  },
  roleRow: {
    flexDirection: 'row',
    gap: theme.spacing.xs,
  },
  roleChip: {
    flex: 1,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.pill,
    paddingVertical: 6,
    alignItems: 'center',
  },
  roleChipActive: {
    borderColor: theme.colors.accentCyan,
    backgroundColor: theme.colors.accentCyanDim,
  },
  roleChipText: {
    ...theme.typography.caption,
    color: theme.colors.textSecondary,
  },
  roleChipTextActive: {
    color: theme.colors.accentCyan,
    fontWeight: '700',
  },
  passText: {
    color: theme.colors.accentEmerald,
  },
  failText: {
    color: theme.colors.dangerSos,
  },
  pressed: {
    opacity: 0.78,
  },
});
