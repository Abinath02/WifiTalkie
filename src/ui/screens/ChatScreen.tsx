import React, { useEffect, useState } from 'react';
import { useBottomTabBarHeight, type BottomTabNavigationProp } from '@react-navigation/bottom-tabs';
import { useNavigation } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import {
  Dimensions,
  FlatList,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { ENTRY_MAX_PAYLOAD } from '../../core/log';
import { fieldDisplayText } from '../../core/fields';
import { parseFileText } from '../../core/files';
import { formatLatLon, parsePinText, pinDisplayText } from '../../core/geo';
import { parseSosText, sosDisplayText } from '../../core/sos';
import { chatService, type PublicTimelineMessage } from '../../services/chat';
import { useSelectedChannel } from '../../state/useChannelStore';
import { useChatStore } from '../../state/useChatStore';
import { useEngineStore } from '../../state/useEngineStore';
import { useFieldProfile } from '../../state/useFieldStore';
import { useFilesStore } from '../../state/useFilesStore';
import { sendPickedFile } from '../../services/linkSyncInstance';
import { useIdentityStore } from '../../state/useIdentityStore';
import { authorLabel, formatMessageTime, sendableText } from '../components/chatView';
import { EmptyState } from '../components/EmptyState';
import { FileBubble } from '../components/FileBubble';
import { pickFile, type PickSource } from '../components/filePicker';
import { useAfterSheet } from '../components/useAfterSheet';
import type { RootTabParamList } from '../navigation/AppNavigator';
import { theme } from '../theme';

/** Bytes kept free in a file message for its headline and marker line (ADR-044). */
const CAPTION_RESERVE = 512;

const ATTACH_OPTIONS: {
  source: PickSource;
  label: string;
  icon: 'images-outline' | 'camera-outline' | 'document-outline';
}[] = [
  { source: 'library', label: 'Photo from gallery', icon: 'images-outline' },
  { source: 'camera', label: 'Take a photo', icon: 'camera-outline' },
  { source: 'document', label: 'File (up to 10 MB)', icon: 'document-outline' },
];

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
  const quickMessages = useFieldProfile().quickMessages;
  const [draft, setDraft] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [attachOpen, setAttachOpen] = useState(false);
  const attachSheet = useAfterSheet();
  const preparing = useFilesStore((s) => s.preparing);
  const fileError = useFilesStore((s) => s.lastError);
  const setPreparing = useFilesStore((s) => s.setPreparing);
  const tabBarHeight = useBottomTabBarHeight();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<BottomTabNavigationProp<RootTabParamList>>();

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

  // The draft becomes the caption; keep room for the file marker in the entry.
  const onAttach = async (source: PickSource) => {
    const picked = await pickFile(source);
    if (!picked.ok) {
      if (picked.reason === 'denied') {
        setPreparing(
          false,
          'Camera access is off for WifiTalkie. Turn it on in the phone settings.'
        );
      } else if (picked.reason === 'error') {
        setPreparing(false, 'Could not open the picker.');
      }
      return;
    }
    const caption = sendableText(draft, ENTRY_MAX_PAYLOAD - CAPTION_RESERVE) ?? '';
    if (await sendPickedFile(picked.file, caption)) {
      // The timeline subscription refreshes the list and the times.
      setDraft('');
    }
  };
  const renderItem = ({ item }: { item: PublicTimelineMessage }) => {
    const sos = parseSosText(item.text);
    const isFile = sos === null && parseFileText(item.text) !== null;
    const pin = sos === null && !isFile ? parsePinText(item.text) : null;
    return (
      <View
        style={[
          styles.bubble,
          item.isSelf ? styles.bubbleSelf : styles.bubbleOther,
          sos?.kind === 'sos' ? styles.bubbleSos : null,
        ]}
      >
        {item.isSelf ? null : <Text style={styles.author}>{authorLabel(item)}</Text>}
        {isFile ? (
          <FileBubble
            text={item.text}
            isSelf={item.isSelf}
            authorPeerId={item.authorPeerId}
            claimedAt={item.claimedAt}
          />
        ) : pin !== null ? (
          <Pressable
            onPress={() => navigation.navigate('Map', { focusLat: pin.lat, focusLon: pin.lon })}
            testID={`chat-pin-${item.entryHashPrefix}`}
          >
            <Text style={styles.body}>{pinDisplayText(item.text)}</Text>
            <Text style={styles.pinLink}>{`${formatLatLon(pin.lat, pin.lon)} · Show on map`}</Text>
          </Pressable>
        ) : (
          <Text style={[styles.body, sos?.kind === 'sos' ? styles.bodySos : null]} selectable>
            {sos === null ? fieldDisplayText(item.text) : sosDisplayText(item.text)}
          </Text>
        )}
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
          // An iPhone keyboard has no key to close it.
          keyboardDismissMode={Platform.OS === 'ios' ? 'on-drag' : 'none'}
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
      {fileError ? (
        <Text style={styles.error} testID="chat-file-error">
          {fileError}
        </Text>
      ) : null}

      {/* Tapping only fills the field: a sent message cannot be taken back. */}
      {draft.length === 0 ? (
        <ScrollView
          horizontal
          style={styles.quick}
          contentContainerStyle={styles.quickContent}
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          testID="chat-quick"
        >
          {quickMessages.map((q) => (
            <Pressable
              key={q}
              accessibilityRole="button"
              onPress={() => setDraft(q)}
              style={({ pressed }) => [styles.quickChip, pressed && styles.pressed]}
            >
              <Text style={styles.quickText}>{q}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}

      <View style={styles.composer}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Attach a photo or file"
          disabled={preparing || sending}
          onPress={() => setAttachOpen(true)}
          style={({ pressed }) => [
            styles.attach,
            (preparing || sending) && styles.sendDisabled,
            pressed && styles.pressed,
          ]}
          testID="chat-attach-btn"
        >
          <Ionicons
            name={preparing ? 'hourglass-outline' : 'attach'}
            size={24}
            color={theme.colors.accentCyan}
          />
        </Pressable>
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

      <Modal
        visible={attachOpen}
        transparent
        animationType="slide"
        onRequestClose={() => setAttachOpen(false)}
        onDismiss={attachSheet.onDismiss}
      >
        <Pressable style={styles.sheetBackdrop} onPress={() => setAttachOpen(false)}>
          <View
            style={[styles.sheet, { paddingBottom: theme.spacing.xl + insets.bottom }]}
            testID="chat-attach-sheet"
          >
            {ATTACH_OPTIONS.map((o) => (
              <Pressable
                key={o.source}
                accessibilityRole="button"
                onPress={() => {
                  setAttachOpen(false);
                  attachSheet.afterClose(() => void onAttach(o.source));
                }}
                style={({ pressed }) => [styles.sheetRow, pressed && styles.pressed]}
                testID={`chat-attach-${o.source}`}
              >
                <Ionicons name={o.icon} size={22} color={theme.colors.accentCyan} />
                <Text style={styles.sheetText}>{o.label}</Text>
              </Pressable>
            ))}
            <Text style={styles.sheetNote}>
              Photos are resized and their location data removed before sending.
            </Text>
          </View>
        </Pressable>
      </Modal>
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
  pinLink: {
    ...theme.typography.caption,
    color: theme.colors.accentCyan,
    marginTop: theme.spacing.xxs,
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
  quick: {
    flexGrow: 0,
    borderTopColor: theme.colors.border,
    borderTopWidth: 1,
    backgroundColor: theme.colors.surface,
  },
  quickContent: { paddingHorizontal: theme.spacing.sm, paddingVertical: theme.spacing.xs, gap: 8 },
  quickChip: {
    justifyContent: 'center',
    minHeight: 40,
    paddingHorizontal: theme.spacing.sm,
    borderRadius: theme.radii.pill,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surfaceElevated,
  },
  quickText: { ...theme.typography.caption, color: theme.colors.textPrimary },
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
  attach: {
    paddingHorizontal: 4,
    paddingVertical: theme.spacing.xs,
  },
  sheetBackdrop: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.5)',
  },
  sheet: {
    backgroundColor: theme.colors.surface,
    borderTopLeftRadius: theme.radii.lg,
    borderTopRightRadius: theme.radii.lg,
    padding: theme.spacing.md,
    paddingBottom: theme.spacing.xl,
    gap: theme.spacing.xs,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.sm,
    paddingVertical: theme.spacing.sm,
  },
  sheetText: {
    ...theme.typography.body,
    color: theme.colors.textPrimary,
  },
  sheetNote: {
    ...theme.typography.caption,
    color: theme.colors.textMuted,
    marginTop: theme.spacing.xs,
  },
  pressed: { opacity: 0.8 },
});
