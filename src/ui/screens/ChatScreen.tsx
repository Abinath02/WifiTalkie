import React, { useEffect, useState } from 'react';
import { useBottomTabBarHeight } from '@react-navigation/bottom-tabs';
import {
  Dimensions,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { ENTRY_MAX_PAYLOAD } from '../../core/log';
import { parseSosText, sosDisplayText } from '../../core/sos';
import { chatService, type PublicTimelineMessage } from '../../services/chat';
import { useSelectedChannel } from '../../state/useChannelStore';
import { useChatStore } from '../../state/useChatStore';
import { useEngineStore } from '../../state/useEngineStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { authorLabel, formatMessageTime, sendableText } from '../components/chatView';
import { EmptyState } from '../components/EmptyState';
import { theme } from '../theme';

/**
 * Team text chat for the selected channel (ADR-039). Messages are signed log entries that sync
 * over links (ADR-026), so they also reach teammates who were offline when sent.
 */
export function ChatScreen() {
  const publicState = useIdentityStore((s) => s.publicState);
  const refreshIdentity = useIdentityStore((s) => s.refresh);
  const { roomId } = useSelectedChannel();
  const messages = useChatStore((s) => s.messages);
  const selectedRoomId = useChatStore((s) => s.selectedRoomId);
  const sending = useChatStore((s) => s.sending);
  const error = useChatStore((s) => s.error);
  const selectRoom = useChatStore((s) => s.selectRoom);
  const refresh = useChatStore((s) => s.refresh);
  const loadOlder = useChatStore((s) => s.loadOlder);
  const sendText = useChatStore((s) => s.sendText);
  const linkCount = useEngineStore(
    (s) => s.linkState.links.filter((l) => l.state === 'ESTABLISHED').length
  );
  const [draft, setDraft] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const tabBarHeight = useBottomTabBarHeight();

  const hasTeam = publicState !== null && publicState.status !== 'none';

  useEffect(() => {
    if (publicState === null) {
      void refreshIdentity();
    }
  }, [publicState, refreshIdentity]);

  // Edge-to-edge Android (RN 0.8x) no longer resizes the window for the keyboard: lift the
  // composer from the screen bottom to the keyboard top, minus the tab bar it covers. The
  // reported height can leave out toolbars / the nav bar, so use the keyboard's top edge.
  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const show = Keyboard.addListener(showEvt, (e) => {
      const fromTop = Dimensions.get('screen').height - e.endCoordinates.screenY;
      setKeyboardHeight(Math.max(e.endCoordinates.height, fromTop));
    });
    const hide = Keyboard.addListener(hideEvt, () => setKeyboardHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  // Follow the channel picked on the Talk screen.
  useEffect(() => {
    if (hasTeam && roomId !== null) {
      void selectRoom(roomId);
    }
  }, [hasTeam, roomId, selectRoom]);

  // Live push / sync can change the timeline at any time: coalesce to one refresh per 250 ms.
  useEffect(() => {
    let pending: ReturnType<typeof setTimeout> | null = null;
    const unsub = chatService.subscribeTimeline(() => {
      if (pending !== null) return;
      pending = setTimeout(() => {
        pending = null;
        setNowMs(Date.now());
        void refresh();
      }, 250);
    });
    return () => {
      unsub();
      if (pending !== null) clearTimeout(pending);
    };
  }, [refresh]);

  if (!hasTeam) {
    return (
      <View style={styles.centered}>
        <EmptyState
          icon="chatbubbles-outline"
          badgeLabel="Team chat"
          title="No team yet"
          description="Create or join a team in Settings to chat with your teammates."
          accent="emerald"
        />
      </View>
    );
  }

  const text = sendableText(draft, ENTRY_MAX_PAYLOAD);
  const onSend = async () => {
    if (text === null || sending) return;
    if (await sendText(text)) {
      setDraft('');
      setNowMs(Date.now());
    }
  };

  const renderItem = ({ item }: { item: PublicTimelineMessage }) => {
    const sos = parseSosText(item.text);
    return (
      <View
        style={[
          styles.bubble,
          item.isSelf ? styles.bubbleSelf : styles.bubbleOther,
          sos?.kind === 'sos' ? styles.bubbleSos : null,
        ]}
      >
        {item.isSelf ? null : <Text style={styles.author}>{authorLabel(item)}</Text>}
        <Text style={[styles.body, sos?.kind === 'sos' ? styles.bodySos : null]} selectable>
          {sos === null ? item.text : sosDisplayText(item.text)}
        </Text>
        <Text style={styles.time}>{formatMessageTime(item.claimedAt, nowMs)}</Text>
      </View>
    );
  };

  return (
    <View
      style={[styles.screen, { paddingBottom: Math.max(0, keyboardHeight - tabBarHeight) }]}
      testID="chat-screen"
    >
      <View style={styles.header}>
        <Text style={styles.channel} testID="chat-channel-name">{`Channel ${selectedRoomId}`}</Text>
        <Text style={styles.muted} testID="chat-link-count">
          {linkCount === 0 ? 'No teammates connected' : `${linkCount} connected`}
        </Text>
      </View>

      {messages.length === 0 ? (
        <View style={styles.list}>
          <Text style={[styles.muted, styles.empty]} testID="chat-empty">
            No messages on this channel yet.
          </Text>
        </View>
      ) : (
        <FlatList
          style={styles.list}
          contentContainerStyle={styles.listContent}
          data={messages}
          inverted
          keyExtractor={(m) => `${m.authorPeerId}:${m.seq}`}
          renderItem={renderItem}
          onEndReached={() => void loadOlder()}
          onEndReachedThreshold={0.3}
          testID="chat-list"
        />
      )}

      {error ? (
        <Text style={styles.error} testID="chat-error">
          {error.message}
        </Text>
      ) : null}

      <View style={styles.composer}>
        <TextInput
          style={styles.input}
          value={draft}
          onChangeText={setDraft}
          placeholder="Message"
          placeholderTextColor={theme.colors.textMuted}
          multiline
          testID="chat-input"
        />
        <Pressable
          accessibilityRole="button"
          disabled={text === null || sending}
          onPress={() => void onSend()}
          style={({ pressed }) => [
            styles.send,
            (text === null || sending) && styles.sendDisabled,
            pressed && styles.pressed,
          ]}
          testID="chat-send-btn"
        >
          <Text style={styles.sendText}>{sending ? '…' : 'Send'}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: theme.colors.background,
  },
  centered: {
    flex: 1,
    backgroundColor: theme.colors.background,
    justifyContent: 'center',
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
    borderBottomColor: theme.colors.border,
    borderBottomWidth: 1,
  },
  channel: {
    ...theme.typography.heading,
    color: theme.colors.textPrimary,
  },
  muted: {
    ...theme.typography.caption,
    color: theme.colors.textMuted,
  },
  list: {
    flex: 1,
  },
  listContent: {
    padding: theme.spacing.md,
    gap: theme.spacing.xs,
  },
  empty: {
    textAlign: 'center',
    marginTop: 'auto',
    marginBottom: theme.spacing.lg,
  },
  bubble: {
    maxWidth: '82%',
    borderRadius: theme.radii.lg,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xs,
  },
  bubbleSelf: {
    alignSelf: 'flex-end',
    backgroundColor: theme.colors.accentCyanDim,
  },
  bubbleSos: {
    backgroundColor: theme.colors.dangerSosDim,
    borderColor: theme.colors.dangerSos,
    borderWidth: 1,
  },
  bodySos: {
    color: theme.colors.textPrimary,
    fontWeight: '700',
  },
  bubbleOther: {
    alignSelf: 'flex-start',
    backgroundColor: theme.colors.surfaceElevated,
  },
  author: {
    ...theme.typography.caption,
    color: theme.colors.accentEmerald,
    fontWeight: '700',
  },
  body: {
    ...theme.typography.body,
    color: theme.colors.textPrimary,
  },
  time: {
    ...theme.typography.caption,
    fontSize: 11,
    color: theme.colors.textMuted,
    alignSelf: 'flex-end',
  },
  error: {
    ...theme.typography.caption,
    color: theme.colors.dangerSos,
    paddingHorizontal: theme.spacing.md,
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: theme.spacing.xs,
    padding: theme.spacing.sm,
    borderTopColor: theme.colors.border,
    borderTopWidth: 1,
    backgroundColor: theme.colors.surface,
  },
  input: {
    ...theme.typography.body,
    flex: 1,
    maxHeight: 120,
    color: theme.colors.textPrimary,
    backgroundColor: theme.colors.surfaceElevated,
    borderRadius: theme.radii.md,
    paddingHorizontal: theme.spacing.sm,
    paddingVertical: theme.spacing.xs,
  },
  send: {
    backgroundColor: theme.colors.accentCyan,
    borderRadius: theme.radii.pill,
    paddingHorizontal: theme.spacing.md,
    paddingVertical: theme.spacing.sm,
  },
  sendDisabled: {
    opacity: 0.4,
  },
  sendText: {
    ...theme.typography.caption,
    color: theme.colors.textInverse,
    fontWeight: '700',
  },
  pressed: {
    opacity: 0.8,
  },
});
