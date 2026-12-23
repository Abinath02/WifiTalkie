import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';

import { useAccountStore } from '../../state/useAccountStore';
import { useEngineStore } from '../../state/useEngineStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { bridgedMembers } from '../../services/phoneHub';
import { startMembersAutoRefresh, useMembersStore } from '../../state/useMembersStore';
import { usePhoneHubState } from '../../state/usePhoneHub';
import { EmptyState } from '../components/EmptyState';
import { deriveMembersView, type MemberPresence, type MemberRow } from '../components/membersView';
import { theme } from '../theme';

const { colors, spacing, radii, typography } = theme;

const PRESENCE_COLORS: Record<MemberPresence, { fg: string; bg: string }> = {
  talking: { fg: colors.dangerSos, bg: colors.dangerSosDim },
  online: { fg: colors.accentEmerald, bg: colors.accentEmeraldDim },
  nearby: { fg: colors.warningAmber, bg: colors.warningAmberDim },
  offline: { fg: colors.textMuted, bg: colors.surfaceElevated },
};

/** Team roster with live presence: talking / online / nearby / offline (ADR-032). */
export function MembersScreen() {
  const publicState = useIdentityStore((s) => s.publicState);
  const refreshIdentity = useIdentityStore((s) => s.refresh);
  const members = useMembersStore((s) => s.members);
  const engineRunning = useEngineStore((s) => s.state === 'RUNNING');
  const peers = useEngineStore((s) => s.netSnapshot.peers);
  const floors = useEngineStore((s) => s.netSnapshot.floors);
  const revoke = useMembersStore((s) => s.revoke);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const viewerIsAdmin = publicState?.status === 'admin';

  useEffect(() => {
    if (publicState === null) {
      void refreshIdentity();
    }
  }, [publicState, refreshIdentity]);

  useEffect(() => startMembersAutoRefresh(), []);

  const hub = usePhoneHubState();
  const bridged = useMemo(() => bridgedMembers(hub), [hub]);

  const view = useMemo(
    () => deriveMembersView({ members, peers, floors, engineRunning, viewerIsAdmin, bridged }),
    [members, peers, floors, engineRunning, viewerIsAdmin, bridged]
  );

  const confirmRemove = useCallback(
    (row: MemberRow) => {
      Alert.alert(
        `Remove ${row.name}?`,
        `They will no longer be able to connect to ${publicState?.teamName ?? 'the team'}. Every teammate learns this when they next sync, and the room key is replaced. This cannot be undone; to come back they need a new invite.`,
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Remove',
            style: 'destructive',
            onPress: () => {
              void revoke(row.peerIdHex).then(setRemoveError);
            },
          },
        ]
      );
    },
    [publicState?.teamName, revoke]
  );

  if (publicState === null || publicState.status === 'none') {
    return (
      <View style={[styles.screen, styles.centered]}>
        <EmptyState
          icon="people-outline"
          badgeLabel="No team"
          title="No Team Yet"
          description="Create or join a team in Settings. Your teammates will be listed here with live talk status."
          accent="amber"
        />
      </View>
    );
  }

  const others = view.rows.filter((r) => !r.isSelf).length;
  const summary = engineRunning
    ? `${view.rows.length} ${view.rows.length === 1 ? 'member' : 'members'} · ${view.onlineCount} of ${others} online`
    : `${view.rows.length} ${view.rows.length === 1 ? 'member' : 'members'} · offline`;

  return (
    <View style={styles.screen} testID="members-screen">
      <View style={styles.header}>
        <Text style={styles.team} testID="members-team-name">
          {publicState.teamName ?? 'Team'}
        </Text>
        <Text style={styles.summary} testID="members-summary">
          {summary}
        </Text>
        {viewerIsAdmin ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => useAccountStore.getState().setAdminOpen(true)}
            style={({ pressed }) => [styles.accounts, pressed && { opacity: 0.8 }]}
            testID="members-accounts-btn"
          >
            <Text style={styles.accountsText}>Accounts and new members</Text>
          </Pressable>
        ) : null}
        {view.unknownNearby > 0 ? (
          <Text style={styles.unknown} testID="members-unknown">
            {`${view.unknownNearby} unverified ${view.unknownNearby === 1 ? 'device' : 'devices'} nearby`}
          </Text>
        ) : null}
        {removeError !== null ? (
          <Text
            style={styles.error}
            testID="members-remove-error"
            onPress={() => setRemoveError(null)}
          >
            {removeError}
          </Text>
        ) : null}
      </View>
      <FlatList
        data={view.rows}
        keyExtractor={(r) => r.key}
        renderItem={({ item }) => <MemberRowView row={item} onRemove={confirmRemove} />}
        contentContainerStyle={styles.list}
        ItemSeparatorComponent={() => <View style={styles.separator} />}
        ListEmptyComponent={<Text style={styles.summary}>Loading members…</Text>}
      />
    </View>
  );
}

function MemberRowView({ row, onRemove }: { row: MemberRow; onRemove: (row: MemberRow) => void }) {
  const tone = PRESENCE_COLORS[row.presence];
  return (
    <View style={styles.row} testID={`member-row-${row.shortIdPrefix}`}>
      <View style={[styles.avatar, { backgroundColor: tone.bg, borderColor: tone.fg }]}>
        <Text style={[styles.avatarText, { color: tone.fg }]}>{row.initial}</Text>
      </View>
      <View style={styles.rowBody}>
        <Text style={styles.name} numberOfLines={1}>
          {row.name}
        </Text>
        <Text style={styles.meta}>{`${row.roleText} · ${row.shortIdPrefix}`}</Text>
      </View>
      <View style={[styles.pill, { backgroundColor: tone.bg }]}>
        <Text
          style={[styles.pillText, { color: tone.fg }]}
          testID={`member-status-${row.shortIdPrefix}`}
        >
          {row.statusText}
        </Text>
      </View>
      {row.canRemove ? (
        <Pressable
          onPress={() => onRemove(row)}
          style={styles.removeBtn}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`Remove ${row.name}`}
          testID={`member-remove-${row.shortIdPrefix}`}
        >
          <Text style={styles.removeText}>Remove</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  accounts: {
    backgroundColor: colors.accentCyan,
    borderRadius: radii.md,
    paddingVertical: spacing.sm,
    alignItems: 'center',
    marginTop: spacing.sm,
  },
  accountsText: { ...typography.caption, color: colors.textInverse, fontWeight: '700' },
  screen: {
    flex: 1,
    backgroundColor: colors.background,
  },
  centered: {
    justifyContent: 'center',
  },
  header: {
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.lg,
    paddingBottom: spacing.md,
  },
  team: {
    ...typography.title,
    color: colors.textPrimary,
  },
  summary: {
    ...typography.body,
    color: colors.textSecondary,
    marginTop: spacing.xxs,
  },
  unknown: {
    ...typography.body,
    fontSize: 13,
    color: colors.warningAmber,
    marginTop: spacing.xxs,
  },
  list: {
    paddingHorizontal: spacing.lg,
    paddingBottom: spacing.xl,
  },
  separator: {
    height: spacing.xs,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.md,
    padding: spacing.sm,
  },
  avatar: {
    width: 40,
    height: 40,
    borderRadius: radii.pill,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: {
    ...typography.heading,
  },
  rowBody: {
    flex: 1,
    marginHorizontal: spacing.sm,
  },
  name: {
    ...typography.heading,
    color: colors.textPrimary,
  },
  meta: {
    ...typography.body,
    fontSize: 13,
    color: colors.textMuted,
  },
  pill: {
    borderRadius: radii.pill,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xxs,
  },
  error: {
    ...typography.body,
    fontSize: 13,
    color: colors.dangerSos,
    marginTop: spacing.xxs,
  },
  removeBtn: {
    marginLeft: spacing.xs,
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xxs,
  },
  removeText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.dangerSos,
  },
  pillText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
