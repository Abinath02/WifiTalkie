import { AppState } from 'react-native';

import { chatService } from './chat';
import {
  cancelMessageNotifications,
  devEnginePttDown,
  devEnginePttUp,
  postMessageNotification,
} from './engine';
import { identityService } from './identity';
import { KeyDistributionService } from './keyDist';
import { linkService } from './link';
import { LinkSyncService } from './linkSync';
import { MessageNotifier } from './messageNotifier';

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
