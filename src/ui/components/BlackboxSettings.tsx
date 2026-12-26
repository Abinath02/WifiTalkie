import React, { useCallback, useEffect, useState } from 'react';
import { Alert, FlatList, Modal, Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';

import {
  nativeBlackbox,
  type EngineBlackboxBurst,
  type EngineBlackboxList,
  type EngineBlackboxPlaybackState,
} from '../../services/engine';
import { useMembersStore } from '../../state/useMembersStore';
import { theme } from '../theme';
import {
  SHARE_MAX,
  blackboxRows,
  formatBlackboxUsage,
  formatClipDuration,
  shareRequest,
} from './blackboxView';

const { colors, spacing, radii, typography } = theme;
const POLL_MS = 300;

const IDLE: EngineBlackboxPlaybackState = { playingId: null, positionMs: 0, durationMs: 0 };

/** Blackbox recording switch and the recordings list (ADR-045), with sharing (ADR-075). */
export function BlackboxSettings() {
  const [enabled, setEnabled] = useState(() => nativeBlackbox.getEnabled());
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [bursts, setBursts] = useState<EngineBlackboxBurst[]>([]);
  const [usage, setUsage] = useState<string | null>(null);
  const [playback, setPlayback] = useState<EngineBlackboxPlaybackState>(IDLE);
  /** The recordings chosen to share; null while the list only plays. */
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const [sharing, setSharing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const membersByShortId = useMembersStore((s) => s.byShortId);

  const apply = useCallback((res: EngineBlackboxList) => {
    setNowMs(Date.now());
    if (res.ok) {
      setBursts(res.bursts);
      setUsage(formatBlackboxUsage(res.totalBytes, res.maxBytes));
    } else {
      setUsage(null);
    }
  }, []);

  const refresh = useCallback(() => nativeBlackbox.list().then(apply), [apply]);

  useEffect(() => {
    let alive = true;
    void nativeBlackbox.list().then((res) => {
      if (alive) apply(res);
    });
    return () => {
      alive = false;
    };
  }, [apply]);

  // Follow playback while the list is open (the native player has no events).
  useEffect(() => {
    if (!open || playback.playingId === null) return undefined;
    const timer = setInterval(() => setPlayback(nativeBlackbox.playbackState()), POLL_MS);
    return () => clearInterval(timer);
  }, [open, playback.playingId]);

  const toggle = (value: boolean) => {
    setEnabled(value);
    setError(null);
    void nativeBlackbox.setEnabled(value).then((res) => {
      if (!res.ok) {
        setEnabled(!value);
        setError('Could not save. Try again.');
      }
    });
  };

  const openList = () => {
    setError(null);
    setOpen(true);
    void refresh();
  };

  const closeList = () => {
    nativeBlackbox.stop();
    setPlayback(IDLE);
    setPicked(null);
    setOpen(false);
  };

  const nameForShortId = (hex: string) => membersByShortId[hex.toLowerCase()]?.name ?? null;

  const startPicking = () => {
    nativeBlackbox.stop();
    setPlayback(IDLE);
    setError(null);
    setPicked(new Set());
  };

  const share = async () => {
    const request = picked === null ? null : shareRequest(bursts, picked, nameForShortId);
    if (request === null || sharing) return;
    setSharing(true);
    const res = await nativeBlackbox.share(request.parts, request.name);
    setSharing(false);
    if (res.ok) {
      setPicked(null);
    } else {
      setError('The recordings could not be shared.');
      void refresh();
    }
  };

  const onRow = (id: string) => {
    if (picked !== null) {
      const next = new Set(picked);
      if (!next.delete(id) && next.size < SHARE_MAX) next.add(id);
      setPicked(next);
      return;
    }
    if (playback.playingId === id) {
      nativeBlackbox.stop();
      setPlayback(IDLE);
      return;
    }
    void nativeBlackbox.play(id).then((res) => {
      if (res.ok) {
        setPlayback(nativeBlackbox.playbackState());
      } else {
        setError('That recording could not be played.');
        void refresh();
      }
    });
  };

  const deleteAll = () => {
    Alert.alert('Delete all recordings?', 'This cannot be undone.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          setPlayback(IDLE);
          void nativeBlackbox.remove().then(() => refresh());
        },
      },
    ]);
  };

  const rows = blackboxRows(bursts, {
    nowMs,
    nameForShortId,
  });

  const action = (label: string, testID: string, onPress: () => void, disabled = false) => (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.button, (pressed || disabled) && styles.pressed]}
      testID={testID}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );

  return (
    <View style={styles.card} testID="blackbox-settings">
      <Text style={styles.title}>Blackbox</Text>
      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={styles.rowTitle}>Record talk</Text>
          <Text style={styles.desc}>
            Keeps every talk on your channels (yours and your team&apos;s) on this phone only, for 7
            days or up to 64 MB. Older ones are removed first. Nobody else gets them unless you
            share them.
          </Text>
        </View>
        <Switch
          accessibilityLabel="Record talk"
          value={enabled}
          onValueChange={toggle}
          trackColor={{ false: colors.border, true: colors.accentCyanDim }}
          thumbColor={enabled ? colors.accentCyan : colors.textMuted}
          testID="blackbox-switch"
        />
      </View>
      <Pressable
        accessibilityRole="button"
        onPress={openList}
        style={({ pressed }) => [styles.button, pressed && styles.pressed]}
        testID="blackbox-open"
      >
        <Ionicons name="recording-outline" size={18} color={colors.accentCyan} />
        <Text style={styles.buttonText}>
          {bursts.length === 0 ? 'Recordings' : `Recordings (${bursts.length})`}
        </Text>
      </Pressable>
      {error ? <Text style={styles.error}>{error}</Text> : null}

      {open ? (
        <Modal visible animationType="slide" onRequestClose={closeList}>
          <SafeAreaView style={styles.sheet} edges={['top', 'bottom']} testID="blackbox-list">
            <View style={styles.header}>
              <Text style={styles.title}>Recordings</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={closeList}
                hitSlop={12}
                testID="blackbox-close"
              >
                <Ionicons name="close" size={24} color={colors.textPrimary} />
              </Pressable>
            </View>
            {picked !== null ? (
              <Text style={styles.desc} testID="blackbox-share-note">
                Choose what to share. It becomes one sound file with names and times in it. Whoever
                gets the file can listen to it: ask the people you hear first, if your rules say so.
              </Text>
            ) : usage ? (
              <Text style={styles.desc}>{usage}</Text>
            ) : null}
            {error ? <Text style={styles.error}>{error}</Text> : null}
            <FlatList
              data={rows}
              keyExtractor={(r) => r.id}
              contentContainerStyle={styles.list}
              ListEmptyComponent={
                <Text style={[styles.desc, styles.empty]}>
                  {enabled
                    ? 'No recordings yet. Talk on a channel while online.'
                    : 'Recording is off. Turn on "Record talk" to keep talk here.'}
                </Text>
              }
              renderItem={({ item }) => {
                const playing = playback.playingId === item.id;
                const on = picked?.has(item.id) === true;
                return (
                  <Pressable
                    accessibilityRole={picked === null ? 'button' : 'checkbox'}
                    accessibilityState={picked === null ? undefined : { checked: on }}
                    accessibilityLabel={
                      picked === null
                        ? `${playing ? 'Stop' : 'Play'} ${item.talker}`
                        : `${item.talker}, ${item.detail}`
                    }
                    onPress={() => onRow(item.id)}
                    style={({ pressed }) => [styles.item, pressed && styles.pressed]}
                    testID={`blackbox-row-${item.id}`}
                  >
                    <Ionicons
                      name={
                        picked !== null
                          ? on
                            ? 'checkbox'
                            : 'square-outline'
                          : playing
                            ? 'stop-circle'
                            : 'play-circle'
                      }
                      size={32}
                      color={item.isSelf ? colors.textSecondary : colors.accentCyan}
                    />
                    <View style={styles.itemText}>
                      <Text style={styles.rowTitle}>{item.talker}</Text>
                      <Text style={styles.desc}>
                        {playing
                          ? `Playing ${formatClipDuration(playback.positionMs)} / ${formatClipDuration(playback.durationMs)}`
                          : item.detail}
                      </Text>
                    </View>
                  </Pressable>
                );
              }}
            />
            {picked !== null ? (
              <View style={styles.actions}>
                {action('Cancel', 'blackbox-share-cancel', () => setPicked(null))}
                {action(
                  rows.length > SHARE_MAX ? `Last ${SHARE_MAX}` : 'All',
                  'blackbox-share-all',
                  () => setPicked(new Set(rows.slice(0, SHARE_MAX).map((r) => r.id)))
                )}
                {action(
                  `Share (${picked.size})`,
                  'blackbox-share-send',
                  () => void share(),
                  picked.size === 0 || sharing
                )}
              </View>
            ) : rows.length > 0 ? (
              <View style={styles.actions}>
                {action('Share…', 'blackbox-share', startPicking)}
                <Pressable
                  accessibilityRole="button"
                  onPress={deleteAll}
                  style={({ pressed }) => [styles.button, styles.danger, pressed && styles.pressed]}
                  testID="blackbox-delete-all"
                >
                  <Ionicons name="trash-outline" size={18} color={colors.dangerSos} />
                  <Text style={[styles.buttonText, styles.dangerText]}>Delete all</Text>
                </Pressable>
              </View>
            ) : null}
          </SafeAreaView>
        </Modal>
      ) : null}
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
  title: { ...typography.heading, color: colors.textPrimary, marginBottom: spacing.sm },
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.sm },
  rowText: { flex: 1, marginRight: spacing.sm },
  rowTitle: { ...typography.body, color: colors.textPrimary, fontWeight: '600' },
  desc: { ...typography.body, fontSize: 13, color: colors.textMuted },
  error: { ...typography.body, fontSize: 13, color: colors.dangerSos, marginTop: spacing.xs },
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    alignSelf: 'flex-start',
    minHeight: 44,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  buttonText: { ...typography.body, color: colors.textPrimary },
  pressed: { opacity: 0.6 },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  sheet: { flex: 1, backgroundColor: colors.background, padding: spacing.lg },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  list: { paddingVertical: spacing.sm, gap: spacing.xs },
  empty: { marginTop: spacing.lg, textAlign: 'center' },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    padding: spacing.sm,
    borderRadius: radii.md,
    backgroundColor: colors.surface,
  },
  itemText: { flex: 1 },
  danger: { borderColor: colors.dangerSos },
  dangerText: { color: colors.dangerSos },
});
