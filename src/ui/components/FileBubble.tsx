import React, { useEffect, useMemo, useState } from 'react';
import { Image, Modal, Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';

import { AUTO_DOWNLOAD_MAX_BYTES } from '../../services/fileTransfer';
import { parseFileText, type FileRef } from '../../core/files';
import { downloadFile, fileStorage, loadFileUri, shareFile } from '../../services/linkSyncInstance';
import { useFilesStore } from '../../state/useFilesStore';
import { theme } from '../theme';
import { fileBubbleView, photoBox } from './fileView';

const PHOTO_MAX_W = 240;
const PHOTO_MAX_H = 320;

/** A photo or file inside a chat bubble (ADR-044). */
export function FileBubble({
  text,
  isSelf,
  authorPeerId,
  claimedAt,
}: {
  /** A chat text that parseFileText accepts. */
  text: string;
  isSelf: boolean;
  authorPeerId: string;
  /** Unix seconds. */
  claimedAt: number;
}) {
  const parsed = useMemo(() => parseFileText(text), [text]);
  if (parsed === null) return null;
  return (
    <FileBubbleInner
      fileRef={parsed.ref}
      caption={parsed.caption}
      isSelf={isSelf}
      authorPeerId={authorPeerId}
      claimedAt={claimedAt}
    />
  );
}

function FileBubbleInner({
  fileRef: ref,
  caption,
  isSelf,
  authorPeerId,
  claimedAt,
}: {
  fileRef: FileRef;
  caption: string;
  isSelf: boolean;
  authorPeerId: string;
  claimedAt: number;
}) {
  const status = useFilesStore((s) => s.statuses[ref.hash] ?? null);
  const uri = useFilesStore((s) => s.uris[ref.hash] ?? null);
  const [viewing, setViewing] = useState(false);
  const [auto, setAuto] = useState(true);

  // Older messages are not seen by the watcher: check the store, then fetch small files.
  useEffect(() => {
    if (uri !== null) return;
    let alive = true;
    void (async () => {
      const may = await fileStorage.mayAutoDownload(claimedAt);
      if (alive) setAuto(may);
      await loadFileUri(ref.hash);
      const st = useFilesStore.getState();
      if (!alive || !may || st.uris[ref.hash] || st.statuses[ref.hash] || isSelf) return;
      if (ref.size <= AUTO_DOWNLOAD_MAX_BYTES) void downloadFile(ref, authorPeerId);
    })();
    return () => {
      alive = false;
    };
  }, [ref, uri, isSelf, authorPeerId, claimedAt]);

  const view = fileBubbleView({ ref, isSelf, status, uri, auto });
  const onPress = () => {
    if (view.action === 'open') {
      if (ref.kind === 'photo' && uri !== null) setViewing(true);
      else void shareFile(ref);
    } else if (view.action === 'download' || view.action === 'retry') {
      void downloadFile(ref, isSelf ? null : authorPeerId);
    }
  };

  const box = photoBox(ref, PHOTO_MAX_W, PHOTO_MAX_H);
  return (
    <View testID={`file-bubble-${ref.hash.slice(0, 8)}`}>
      {ref.kind === 'photo' ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={uri ? 'Open photo' : `Photo: ${view.status}`}
          onPress={onPress}
          style={[styles.photo, box]}
          testID={`file-photo-${ref.hash.slice(0, 8)}`}
        >
          {uri !== null ? (
            <Image source={{ uri }} style={box} resizeMode="cover" />
          ) : (
            <View style={styles.placeholder}>
              <Ionicons name="image-outline" size={32} color={theme.colors.textMuted} />
              <Text style={styles.status} testID={`file-status-${ref.hash.slice(0, 8)}`}>
                {view.status}
              </Text>
              {view.progress !== null ? (
                <View style={styles.track}>
                  <View style={[styles.fill, { width: `${Math.round(view.progress * 100)}%` }]} />
                </View>
              ) : null}
            </View>
          )}
        </Pressable>
      ) : (
        <Pressable
          accessibilityRole="button"
          onPress={onPress}
          style={styles.fileCard}
          testID={`file-card-${ref.hash.slice(0, 8)}`}
        >
          <Ionicons
            name={view.action === 'open' ? 'document-outline' : 'cloud-download-outline'}
            size={28}
            color={theme.colors.accentCyan}
          />
          <View style={styles.fileText}>
            <Text style={styles.fileName} numberOfLines={2}>
              {ref.name}
            </Text>
            <Text style={styles.status} testID={`file-status-${ref.hash.slice(0, 8)}`}>
              {view.action === 'open' ? `${view.status} · Tap to share` : view.status}
            </Text>
          </View>
        </Pressable>
      )}
      {caption.length > 0 ? (
        <Text style={styles.caption} selectable>
          {caption}
        </Text>
      ) : null}

      {viewing && uri !== null ? (
        <Modal visible animationType="fade" onRequestClose={() => setViewing(false)}>
          <SafeAreaView style={styles.viewer} edges={['top', 'bottom']} testID="photo-viewer">
            <Image source={{ uri }} style={styles.full} resizeMode="contain" />
            <View style={styles.viewerBar}>
              <Pressable
                accessibilityRole="button"
                onPress={() => void shareFile(ref)}
                style={styles.viewerBtn}
                testID="photo-viewer-share"
              >
                <Ionicons name="share-outline" size={22} color={theme.colors.textPrimary} />
                <Text style={styles.viewerText}>Share</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => setViewing(false)}
                style={styles.viewerBtn}
                testID="photo-viewer-close"
              >
                <Ionicons name="close" size={22} color={theme.colors.textPrimary} />
                <Text style={styles.viewerText}>Close</Text>
              </Pressable>
            </View>
          </SafeAreaView>
        </Modal>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  photo: {
    borderRadius: theme.radii.md,
    overflow: 'hidden',
    backgroundColor: theme.colors.background,
    marginVertical: 2,
  },
  placeholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: theme.spacing.sm,
    gap: 6,
  },
  status: {
    ...theme.typography.caption,
    fontSize: 12,
    color: theme.colors.textSecondary,
    textAlign: 'center',
  },
  track: {
    alignSelf: 'stretch',
    height: 4,
    borderRadius: 2,
    backgroundColor: theme.colors.border,
    overflow: 'hidden',
  },
  fill: {
    height: 4,
    backgroundColor: theme.colors.accentCyan,
  },
  fileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing.xs,
    paddingVertical: 4,
    minWidth: 180,
  },
  fileText: {
    flexShrink: 1,
  },
  fileName: {
    ...theme.typography.body,
    color: theme.colors.textPrimary,
    fontWeight: '600',
  },
  caption: {
    ...theme.typography.body,
    color: theme.colors.textPrimary,
    marginTop: 4,
  },
  viewer: {
    flex: 1,
    backgroundColor: '#000',
    justifyContent: 'center',
  },
  full: {
    flex: 1,
  },
  viewerBar: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    paddingVertical: theme.spacing.md,
  },
  viewerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    padding: theme.spacing.sm,
  },
  viewerText: {
    ...theme.typography.body,
    color: theme.colors.textPrimary,
  },
});
