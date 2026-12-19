import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { Platform } from 'react-native';

import type { PickedFile } from '../../services/linkSyncInstance';

export type PickSource = 'library' | 'camera' | 'document';

export type PickOutcome =
  { ok: true; file: PickedFile } | { ok: false; reason: 'cancelled' | 'denied' | 'error' };

/**
 * System pickers (ADR-044). The gallery uses the Android photo picker (no storage permission);
 * the camera asks for the camera permission the first time. Bytes are resized and stripped of
 * EXIF natively after picking, so the picker returns the original.
 */
export async function pickFile(source: PickSource): Promise<PickOutcome> {
  try {
    if (source === 'document') {
      const res = await DocumentPicker.getDocumentAsync({
        // iOS lets only the picker read a file outside the app; the import deletes the copy.
        copyToCacheDirectory: Platform.OS === 'ios',
        multiple: false,
      });
      if (res.canceled || res.assets.length === 0) return { ok: false, reason: 'cancelled' };
      const a = res.assets[0];
      const isImage = (a.mimeType ?? '').startsWith('image/');
      return {
        ok: true,
        file: { kind: isImage ? 'photo' : 'file', uri: a.uri, name: a.name ?? null },
      };
    }
    if (source === 'camera') {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) return { ok: false, reason: 'denied' };
    }
    const options: ImagePicker.ImagePickerOptions = {
      mediaTypes: ['images'],
      quality: 1,
      exif: false,
      allowsMultipleSelection: false,
    };
    const res =
      source === 'camera'
        ? await ImagePicker.launchCameraAsync(options)
        : await ImagePicker.launchImageLibraryAsync(options);
    if (res.canceled || res.assets.length === 0) return { ok: false, reason: 'cancelled' };
    const a = res.assets[0];
    return { ok: true, file: { kind: 'photo', uri: a.uri, name: a.fileName ?? null } };
  } catch {
    return { ok: false, reason: 'error' };
  }
}
