import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { keyDistService } from '../../services/linkSyncInstance';
import { useChannelStore, useSelectedChannel } from '../../state/useChannelStore';
import { useEngineStore } from '../../state/useEngineStore';
import { useFieldStore } from '../../state/useFieldStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { startMembersAutoRefresh, useMembersStore } from '../../state/useMembersStore';
import { useVoiceStore } from '../../state/useVoiceStore';
import { colors, radii, spacing, typography } from '../theme';
import { deriveChannelChips } from './channelsView';
import { deriveTalkView, FLOOR_NOTICE_MS, onlineErrorText, type TalkTone } from './talkView';

const TONE_COLORS: Record<TalkTone, { fill: string; ring: string; text: string }> = {
  offline: { fill: colors.surfaceElevated, ring: colors.border, text: colors.textMuted },
  idle: { fill: colors.accentCyanDim, ring: colors.accentCyan, text: colors.textPrimary },
  talking: { fill: colors.dangerSos, ring: colors.dangerSos, text: colors.textPrimary },
  receiving: {
    fill: colors.accentEmeraldDim,
    ring: colors.accentEmerald,
    text: colors.textPrimary,
  },
  warning: { fill: colors.warningAmberDim, ring: colors.warningAmber, text: colors.textPrimary },
};

/**
 * User-facing push-to-talk: press and hold to talk, release to stop. `onHoldChange` lets the screen
 * stop scrolling meanwhile: a scroll would take the touch away and end the talk. With more than one
 * channel the phone listens and talks on the selected one (ADR-038). Only press/release and the
 * channel choice cross the bridge; audio stays native (ADR-028).
 */
export function TalkPanel(props: { onHoldChange?: (holding: boolean) => void }) {
  const { onHoldChange } = props;
  const publicState = useIdentityStore((s) => s.publicState);
  const refreshIdentity = useIdentityStore((s) => s.refresh);
  const engineState = useEngineStore((s) => s.state);
  const busy = useEngineStore((s) => s.busy);
  const recordAudioGranted = useEngineStore((s) => s.permissions.recordAudio);
  const peerCount = useEngineStore((s) => s.netSnapshot.peers.length);
  const notice = useEngineStore((s) => s.floorNotice);
  const start = useEngineStore((s) => s.start);
  const stop = useEngineStore((s) => s.stop);
  const startDiscovery = useEngineStore((s) => s.startDiscovery);
  const requestRecordAudio = useEngineStore((s) => s.requestRecordAudio);
  const requestPostNotifications = useEngineStore((s) => s.requestPostNotifications);
  const requestNearbyWifiDevices = useEngineStore((s) => s.requestNearbyWifiDevices);
  const requestLocalNetwork = useEngineStore((s) => s.requestLocalNetwork);
  const pttDown = useEngineStore((s) => s.pttDown);
  const pttUp = useEngineStore((s) => s.pttUp);
  const membersByShortId = useMembersStore((s) => s.byShortId);
  const storedRoomId = useChannelStore((s) => s.storedRoomId);
  const channelsLoaded = useChannelStore((s) => s.loaded);
  const loadChannel = useChannelStore((s) => s.load);
  const selectChannel = useChannelStore((s) => s.select);
  const floors = useEngineStore((s) => s.netSnapshot.floors);
  const voxOn = useVoiceStore((s) => s.options.vox);
  const bigButton = useFieldStore((s) => s.setup?.bigButtons === true);

  // A pinned invite (still joining) is not a team yet: there are no room keys until the welcome.
  const hasTeam = publicState !== null && publicState.status !== 'none';
  const { roomIds, roomId } = useSelectedChannel();
  const floor = useEngineStore((s) =>
    roomId === null ? null : (s.netSnapshot.floors.find((f) => f.roomId === roomId) ?? null)
  );

  const [lastPressError, setLastPressError] = useState<string | null>(null);
  const [onlineError, setOnlineError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const pressedRef = useRef(false);

  useEffect(() => {
    if (publicState === null) {
      void refreshIdentity();
    }
  }, [publicState, refreshIdentity]);

  useEffect(() => startMembersAutoRefresh(), []);

  // A new channel's key can arrive at any time (ADR-038): refresh the channel list.
  useEffect(() => keyDistService.subscribe(() => void refreshIdentity()), [refreshIdentity]);

  useEffect(() => {
    if (!channelsLoaded) loadChannel();
  }, [channelsLoaded, loadChannel]);

  // Keep the native listen channel equal to what is shown (e.g. a stale choice fell back).
  useEffect(() => {
    if (channelsLoaded && roomId !== null && roomId !== storedRoomId) {
      void selectChannel(roomId);
    }
  }, [channelsLoaded, roomId, storedRoomId, selectChannel]);

  // Re-render once when a busy / floor-lost notice expires.
  useEffect(() => {
    // A fresh notice shows at once (stale nowMs < atMs); this timer hides it after it expires.
    if (notice === null) return undefined;
    const remaining = notice.atMs + FLOOR_NOTICE_MS - Date.now();
    if (remaining <= 0) return undefined;
    const timer = setTimeout(() => setNowMs(Date.now()), remaining + 50);
    return () => clearTimeout(timer);
  }, [notice]);

  const view = deriveTalkView({
    engineState,
    hasTeam,
    roomId,
    floor,
    notice,
    selfShortIdHex: publicState?.deviceShortId ?? null,
    nameForShortId: (hex) => membersByShortId[hex.toLowerCase()]?.name ?? null,
    peerCount,
    lastPressError,
    nowMs,
  });
  const tone = TONE_COLORS[view.tone];
  const chips = deriveChannelChips({ roomIds, selected: roomId, floors });
  const canSwitch = view.tone !== 'talking';

  const handleSelectChannel = (next: number) => {
    // Never move channels while the talk button is held.
    if (pressedRef.current) return;
    void selectChannel(next);
  };

  // The button can be switched off while it is held; then no release arrives.
  useEffect(() => {
    if (!view.canPress) onHoldChange?.(false);
  }, [view.canPress, onHoldChange]);

  const handlePressIn = () => {
    if (roomId === null || !view.canPress) return;
    pressedRef.current = true;
    onHoldChange?.(true);
    setNowMs(Date.now());
    void pttDown(roomId).then((res) => {
      setLastPressError(res.ok ? null : res.reason);
    });
  };

  const handlePressOut = () => {
    onHoldChange?.(false);
    if (roomId === null || !pressedRef.current) return;
    pressedRef.current = false;
    void pttUp(roomId);
  };

  const handleGoOnline = async () => {
    setOnlineError(null);
    if (!recordAudioGranted) {
      const outcome = await requestRecordAudio();
      if (outcome !== 'granted' && outcome !== 'unavailable') {
        setOnlineError('Microphone permission is needed to talk');
        return;
      }
    }
    await requestPostNotifications();
    await requestNearbyWifiDevices();
    await requestLocalNetwork();
    const res = await start();
    if (!res.ok) {
      setOnlineError(onlineErrorText(res.reason));
      return;
    }
    const disc = await startDiscovery();
    if (!disc.ok) {
      setOnlineError(`Discovery failed (${disc.reason})`);
    }
  };

  const showGoOnline = hasTeam && engineState !== 'RUNNING';
  const showGoOffline = hasTeam && engineState === 'RUNNING';

  return (
    <View style={styles.card} testID="talk-panel">
      <View style={styles.header}>
        <Text style={styles.channel} testID="talk-channel-name">
          {publicState?.teamName ? `${publicState.teamName} · Channel ${roomId ?? '-'}` : 'Channel'}
        </Text>
        <View
          style={[
            styles.dot,
            {
              backgroundColor: engineState === 'RUNNING' ? colors.accentEmerald : colors.textMuted,
            },
          ]}
        />
      </View>

      {chips.length > 1 ? (
        <View style={styles.chips} testID="talk-channel-chips">
          {chips.map((c) => (
            <Pressable
              key={c.roomId}
              accessibilityRole="button"
              accessibilityState={{ selected: c.selected, disabled: !canSwitch }}
              disabled={!canSwitch || c.selected}
              onPress={() => handleSelectChannel(c.roomId)}
              style={[styles.chip, c.selected && styles.chipSelected]}
              testID={`talk-channel-chip-${c.roomId}`}
            >
              <Text style={[styles.chipText, c.selected && styles.chipTextSelected]}>
                {c.label}
              </Text>
              {c.busy ? <View style={styles.chipBusy} /> : null}
            </Pressable>
          ))}
        </View>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={view.title}
        accessibilityState={{ disabled: !view.canPress }}
        disabled={!view.canPress}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        style={[
          styles.ptt,
          bigButton && styles.pttBig,
          { backgroundColor: tone.fill, borderColor: tone.ring },
        ]}
        testID="talk-ptt-btn"
      >
        <Text style={[styles.pttTitle, { color: tone.text }]} testID="talk-ptt-title">
          {view.title}
        </Text>
        <Text style={styles.pttSubtitle} testID="talk-ptt-subtitle">
          {view.subtitle}
        </Text>
      </Pressable>

      {voxOn && engineState === 'RUNNING' ? (
        <Text style={styles.vox} testID="talk-vox-note">
          Hands-free on: just speak
        </Text>
      ) : null}

      {showGoOnline ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy || engineState === 'STARTING'}
          onPress={() => void handleGoOnline()}
          style={({ pressed }) => [styles.onlineBtn, pressed && styles.onlineBtnPressed]}
          testID="talk-go-online-btn"
        >
          <Text style={styles.onlineBtnText}>Go online</Text>
        </Pressable>
      ) : null}
      {showGoOffline ? (
        <Pressable
          accessibilityRole="button"
          disabled={busy || view.tone === 'talking'}
          onPress={() => void stop()}
          style={({ pressed }) => [styles.offlineBtn, pressed && styles.onlineBtnPressed]}
          testID="talk-go-offline-btn"
        >
          <Text style={styles.offlineBtnText}>Go offline</Text>
        </Pressable>
      ) : null}
      {onlineError ? (
        <Text style={styles.error} testID="talk-online-error">
          {onlineError}
        </Text>
      ) : null}
    </View>
  );
}

const PTT_SIZE = 200;
/** For gloves (ADR-061). */
const PTT_SIZE_BIG = 240;

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.surface,
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.lg,
    padding: spacing.lg,
    alignItems: 'center',
    marginBottom: spacing.lg,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'stretch',
    justifyContent: 'space-between',
    marginBottom: spacing.lg,
  },
  channel: {
    ...typography.heading,
    color: colors.textPrimary,
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignSelf: 'stretch',
    justifyContent: 'center',
    gap: spacing.xs,
    marginBottom: spacing.lg,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radii.pill,
    paddingVertical: spacing.xxs,
    paddingHorizontal: spacing.md,
  },
  chipSelected: {
    backgroundColor: colors.accentCyan,
    borderColor: colors.accentCyan,
  },
  chipText: {
    ...typography.body,
    color: colors.textSecondary,
  },
  chipTextSelected: {
    color: colors.textInverse,
  },
  chipBusy: {
    width: 8,
    height: 8,
    marginLeft: spacing.xxs,
    borderRadius: radii.pill,
    backgroundColor: colors.accentEmerald,
  },
  dot: {
    width: 10,
    height: 10,
    borderRadius: radii.pill,
  },
  ptt: {
    width: PTT_SIZE,
    height: PTT_SIZE,
    borderRadius: PTT_SIZE / 2,
    borderWidth: 4,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
  },
  pttBig: { width: PTT_SIZE_BIG, height: PTT_SIZE_BIG, borderRadius: PTT_SIZE_BIG / 2 },
  pttTitle: {
    ...typography.heading,
    textAlign: 'center',
  },
  pttSubtitle: {
    ...typography.body,
    fontSize: 13,
    color: colors.textSecondary,
    textAlign: 'center',
    marginTop: spacing.xxs,
  },
  onlineBtn: {
    marginTop: spacing.lg,
    backgroundColor: colors.accentCyan,
    borderRadius: radii.pill,
    paddingVertical: spacing.sm,
    paddingHorizontal: spacing.xl,
  },
  offlineBtn: {
    marginTop: spacing.md,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.lg,
  },
  offlineBtnText: {
    ...typography.body,
    color: colors.textMuted,
  },
  onlineBtnPressed: {
    opacity: 0.8,
  },
  onlineBtnText: {
    ...typography.heading,
    color: colors.textInverse,
  },
  error: {
    ...typography.body,
    fontSize: 13,
    color: colors.dangerSos,
    marginTop: spacing.sm,
    textAlign: 'center',
  },
  vox: {
    ...typography.body,
    fontSize: 13,
    color: colors.accentCyan,
    marginTop: spacing.sm,
    textAlign: 'center',
  },
});
