import { AppState } from 'react-native';

import type { SosReason } from '../core/sos';
import { useSosStore } from '../state/useSosStore';

import { chatService } from './chat';
import {
  cancelMessageNotifications,
  cancelSosAlarm,
  devEnginePttDown,
  devEnginePttUp,
  postMessageNotification,
  postSosAlarm,
  safetyImOk,
  subscribeToEngineEvents,
} from './engine';
import { identityService } from './identity';
import { KeyDistributionService } from './keyDist';
import { linkService } from './link';
import { LinkSyncService } from './linkSync';
import { MessageNotifier } from './messageNotifier';
import { sendSosSignal, SosWatcher } from './sos';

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

let chatRoomsWired = false;

/**
 * Starts every service that rides on established links (sync, key delivery). Idempotent.
 * Called once at app start, so release builds sync without the DEV panel.
 */
export function startLinkServices(): void {
  linkSyncService.start();
  keyDistService.start();
  if (!chatRoomsWired) {
    chatRoomsWired = true;
    // A new channel or rotated key changes which rooms chat may write to (ADR-038).
    keyDistService.subscribe(() => chatService.invalidateIdentityContext());
    startMessageNotifier();
    startSos();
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
