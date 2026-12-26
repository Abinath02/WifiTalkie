import { AppState } from 'react-native';

import type { TimelineKey } from '../core/log';
import { bytesToHex } from '../core/protocol';
import { encodeFileText, type FileRef, type FileKind } from '../core/files';
import type { SosReason } from '../core/sos';
import { useChatStore } from '../state/useChatStore';
import { useFieldStore } from '../state/useFieldStore';
import { useFilesStore } from '../state/useFilesStore';
import { useIdentityStore } from '../state/useIdentityStore';
import { useSosStore } from '../state/useSosStore';

import { chatService } from './chat';
import {
  cancelMessageNotifications,
  cancelEvacuationAlarm,
  cancelSosAlarm,
  devEnginePttDown,
  devEnginePttUp,
  getEngineStatus,
  nativeBlobs,
  postMessageNotification,
  postEvacuationAlarm,
  postSosAlarm,
  setReminders,
  safetyImOk,
  setEngineHubLinks,
  setEngineStaticPeers,
  subscribeToEngineEvents,
} from './engine';
import { FieldWatcher } from './fieldWatcher';
import { blobStoreFromNative, FileWatcher } from './files';
import { FileTransferService } from './fileTransfer';
import { identityService } from './identity';
import { KeyDistributionService } from './keyDist';
import { linkService } from './link';
import { LinkSyncService } from './linkSync';
import { MessageNotifier } from './messageNotifier';
import { PhoneHubService } from './phoneHub';
import { prefsStore } from './prefs';
import { expoRandomSource } from './random';
import { expoSecureStore } from './secureStore';
import { sendSosSignal, SosWatcher } from './sos';
import { FileStorage } from './storage';

const FIRE_ROOM_ID = 1;

/**
 * App-wide LinkSyncService wired to the real LinkService, ChatService and DEV PTT bridge.
 * `start()` is idempotent; useEngineStore calls it once at init.
 */
export const linkSyncService = new LinkSyncService({
  link: linkService,
  chat: chatService,
  ptt: {
    down: () =>
      devEnginePttDown({
        roomId: FIRE_ROOM_ID,
        priority: linkService.getPublicState().defaultPriority,
      }),
    up: () => devEnginePttUp({ roomId: FIRE_ROOM_ID }),
  },
  nowMs: () => Date.now(),
});

/** App-wide room-key distribution over the KEYS link channel (ADR-036). */
export const keyDistService = new KeyDistributionService({
  link: linkService,
  identity: identityService,
  chat: chatService,
});

/** Phone hub mode: bridge this site to a hub at another site (ADR-052). */
export const phoneHubService = new PhoneHubService({
  link: linkService,
  sync: {
    subscribeLogChanged: (listener) => chatService.subscribeTimeline(listener),
    requestSync: (linkId) => linkSyncService.requestSync(linkId),
  },
  store: expoSecureStore,
  native: { setStaticPeers: setEngineStaticPeers, setHubLinks: setEngineHubLinks },
});

let chatRoomsWired = false;

/**
 * Starts every service that rides on established links (sync, key delivery). Idempotent.
 * Called once at app start, so release builds sync without the DEV panel.
 */
export function startLinkServices(): void {
  linkSyncService.start();
  keyDistService.start();
  void phoneHubService.start();
  if (!chatRoomsWired) {
    chatRoomsWired = true;
    // A new channel or rotated key changes which rooms chat may write to (ADR-038).
    keyDistService.subscribe(() => chatService.invalidateIdentityContext());
    startMessageNotifier();
    startSos();
    startFiles();
    startField();
  }
}

/** Background chat alerts (ADR-041), wired once by startLinkServices. */
const messageNotifier = new MessageNotifier({
  roomIds: async () => {
    const res = await identityService.getPublicState();
    if (!res.ok || res.value.status === 'none') return [];
    return Array.from(new Set(res.value.rooms.map((r) => r.roomId)));
  },
  latest: async (roomId) => {
    const res = await chatService.timeline(roomId, undefined, 20);
    return res.ok ? res.value.messages : [];
  },
  post: postMessageNotification,
  cancelAll: cancelMessageNotifications,
});

function startMessageNotifier(): void {
  const apply = (state: string | null | undefined) => {
    if (state === 'active') {
      messageNotifier.enterForeground();
    } else if (state === 'background') {
      void messageNotifier.enterBackground();
    }
  };
  apply(AppState.currentState);
  AppState.addEventListener('change', apply);
  chatService.subscribeTimeline(() => void messageNotifier.timelineChanged());
}

async function heldRoomIds(): Promise<number[]> {
  const res = await identityService.getPublicState();
  if (!res.ok || res.value.status === 'none') return [];
  return Array.from(new Set(res.value.rooms.map((r) => r.roomId))).sort((a, b) => a - b);
}

/** SOS alarms from the chat log (ADR-042), in the foreground and the background. */
const sosWatcher = new SosWatcher({
  roomIds: heldRoomIds,
  latest: async (roomId) => {
    const res = await chatService.timeline(roomId, undefined, 50);
    return res.ok ? res.value.messages : [];
  },
  nowSec: () => Math.floor(Date.now() / 1000),
  onActive: (alerts) => useSosStore.getState().setActive(alerts),
  postAlarm: postSosAlarm,
  cancelAlarm: cancelSosAlarm,
});

const sosSender = {
  roomIds: heldRoomIds,
  send: async (roomId: number, text: string) => (await chatService.sendText(roomId, text)).ok,
  after: () => sosWatcher.refresh(),
};

/** Sends an SOS to every channel this phone holds. PTT then uses emergency priority. */
export async function triggerSos(reason: SosReason): Promise<boolean> {
  const store = useSosStore.getState();
  store.setSending(true);
  const res = await sendSosSignal(sosSender, 'sos', reason);
  store.setSending(false, res.sent === 0 ? 'SOS could not be sent. Try again.' : null);
  return res.sent > 0;
}

/** "I'm OK": stops a man-down countdown and cancels this phone's active SOS. */
export async function cancelSos(): Promise<boolean> {
  safetyImOk();
  const store = useSosStore.getState();
  store.setPrealarm(null);
  if (store.own === null) return true;
  store.setSending(true);
  const res = await sendSosSignal(sosSender, 'clear', store.own.reason);
  store.setSending(false, res.sent === 0 ? 'Cancel could not be sent. Try again.' : null);
  return res.sent > 0;
}

function startSos(): void {
  chatService.subscribeTimeline(() => void sosWatcher.refresh());
  keyDistService.subscribe(() => void sosWatcher.refresh());
  void sosWatcher.refresh();
  subscribeToEngineEvents((event) => {
    if (event.type !== 'safety') return;
    const store = useSosStore.getState();
    if (event.state === 'prealarm') {
      store.setPrealarm({ reason: event.reason, deadlineMs: event.deadlineMs });
    } else if (event.state === 'ok') {
      store.setPrealarm(null);
    } else {
      store.setPrealarm(null);
      void triggerSos(event.reason);
    }
  });
}

/** Roll call, check-ins and site info (ADR-061). */
export const fieldWatcher = new FieldWatcher({
  main: async () => {
    // The store's copy saves slow key store reads; this runs on every new message.
    let state = useIdentityStore.getState().publicState;
    if (state === null) {
      const res = await identityService.getPublicState();
      // Not "no team": that would clear the board and the reminders.
      if (!res.ok) throw new Error('Identity could not be read');
      state = res.value;
    }
    if (state === null || state.status === 'none' || state.teamId === null) return null;
    const roomIds = state.rooms.map((r) => r.roomId);
    return roomIds.length === 0 ? null : { roomId: Math.min(...roomIds), teamId: state.teamId };
  },
  timeline: (roomId, cursor, limit) => chatService.timeline(roomId, cursor ?? undefined, limit),
  members: async () => {
    const res = await chatService.getMembers({ cached: true });
    return res.ok ? res.value : [];
  },
  sendText: (roomId, text) => chatService.sendText(roomId, text),
  nowSec: () => Math.floor(Date.now() / 1000),
  randomId: () => bytesToHex(expoRandomSource.bytes(4)),
  onStatus: (status, members) => useFieldStore.getState().setStatus(status, members),
  online: () => getEngineStatus().state === 'RUNNING',
  onReminders: (reminders) => void setReminders(reminders),
  onAlarm: (alarm) => (alarm === null ? cancelEvacuationAlarm() : void postEvacuationAlarm(alarm)),
});

function startField(): void {
  chatService.subscribeTimeline(() => void fieldWatcher.refresh());
  keyDistService.subscribe(() => void fieldWatcher.refresh());
  // Reminders about teammates depend on being online.
  subscribeToEngineEvents((event) => {
    if (event.type === 'state') void fieldWatcher.refresh();
  });
  void fieldWatcher.refresh();
}

/** File and photo transfer over the FILES link channel (ADR-044). */
export const fileTransferService = new FileTransferService({
  link: linkService,
  store: blobStoreFromNative(nativeBlobs),
});

/** Clean-up of stored photos and files (ADR-068). */
export const fileStorage = new FileStorage<TimelineKey>({
  list: () => nativeBlobs.list(),
  remove: (hash) => nativeBlobs.remove(hash),
  clear: () => nativeBlobs.clear(),
  forget: (hashes) => {
    fileTransferService.forget(hashes);
    useFilesStore.getState().forget(hashes);
  },
  isActive: (hash) => fileTransferService.isActive(hash),
  roomIds: heldRoomIds,
  page: async (roomId, cursor, limit) => {
    const res = await chatService.timeline(roomId, cursor ?? undefined, limit);
    return res.ok ? { messages: res.value.messages, next: res.value.nextCursor } : null;
  },
  prefs: prefsStore,
  nowMs: () => Date.now(),
});

const fileWatcher = new FileWatcher({
  roomIds: heldRoomIds,
  latest: async (roomId) => {
    const res = await chatService.timeline(roomId, undefined, 30);
    return res.ok ? res.value.messages : [];
  },
  ensure: (ref, author) => fileTransferService.ensure(ref, author),
  mayFetch: (claimedAt) => fileStorage.mayAutoDownload(claimedAt),
});

/** Reads a stored file's URI into the store (for display). */
export async function loadFileUri(hash: string): Promise<void> {
  const st = await nativeBlobs.stat(hash);
  if (st.state === 'complete' && st.uri) {
    useFilesStore.getState().setUri(hash, st.uri);
  }
}

/** Starts (or retries) a download; used for big files and after a failure. */
export async function downloadFile(ref: FileRef, authorPeerHex: string | null): Promise<void> {
  await fileTransferService.ensure(ref, authorPeerHex);
}

export async function shareFile(ref: FileRef): Promise<boolean> {
  return (await nativeBlobs.share(ref.hash, ref.mime, ref.name)).ok;
}

export interface PickedFile {
  kind: FileKind;
  uri: string;
  name: string | null;
}

/**
 * Imports a picked photo (resized, EXIF and location dropped) or file into the store and sends
 * it to the selected channel as a file message.
 */
export async function sendPickedFile(picked: PickedFile, caption: string): Promise<boolean> {
  const files = useFilesStore.getState();
  files.setPreparing(true);
  const res =
    picked.kind === 'photo'
      ? await nativeBlobs.importImage(picked.uri)
      : await nativeBlobs.importFile(picked.uri);
  if (!res.ok) {
    const msg =
      res.reason === 'TOO_LARGE' || res.reason === 'TOO_LARGE_OR_EMPTY'
        ? 'File is empty or larger than 10 MB.'
        : 'Could not read that file.';
    files.setPreparing(false, msg);
    return false;
  }
  const ref: FileRef = {
    kind: picked.kind,
    hash: res.hash,
    size: res.size,
    mime: res.mime,
    name: picked.name ?? res.name ?? (picked.kind === 'photo' ? 'photo.jpg' : 'file'),
    width: res.width ?? 0,
    height: res.height ?? 0,
  };
  fileTransferService.markComplete(ref.hash, ref.size);
  await loadFileUri(ref.hash);
  let text: string;
  try {
    text = encodeFileText(ref, caption);
  } catch {
    files.setPreparing(false, 'Could not send that file.');
    return false;
  }
  const ok = await useChatStore.getState().sendText(text);
  files.setPreparing(false, ok ? null : 'Could not send. Try again.');
  return ok;
}

function startFiles(): void {
  fileTransferService.start();
  fileTransferService.subscribe((hash, status) => {
    useFilesStore.getState().setStatus(hash, status);
    if (status.state === 'complete') void loadFileUri(hash);
  });
  chatService.subscribeTimeline(() => {
    void fileWatcher.refresh();
    void fileStorage.cleanIfDue();
  });
  void fileWatcher.refresh();
  void fileStorage.cleanIfDue();
}
