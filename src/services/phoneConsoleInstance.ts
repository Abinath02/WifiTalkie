/**
 * App-wide phone console (ADR-053), wired to the app's services. Separate from
 * linkSyncInstance so screens that only need the link services do not pull in the map.
 */
import { useEngineStore } from '../state/useEngineStore';
import { useFieldStore } from '../state/useFieldStore';
import { useSosStore } from '../state/useSosStore';

import { chatService, type PublicMember } from './chat';
import { ConsoleData, type ConsoleTalker } from './consoleData';
import { watchFileStates } from './consoleFiles';
import { consoleNative, nativeBlobs, subscribeToEngineEvents } from './engine';
import { identityService } from './identity';
import {
  fieldWatcher,
  fileStorage,
  fileTransferService,
  keyDistService,
  phoneHubService,
} from './linkSyncInstance';
import { geoShareService } from './mapService';
import { PhoneConsoleService } from './phoneConsole';
import { expoSecureStore } from './secureStore';

let members: PublicMember[] = [];
/** When each channel's current talker started, as first seen here. */
const talkStart = new Map<string, number>();

function talkers(): ConsoleTalker[] {
  const out: ConsoleTalker[] = [];
  const seen = new Set<string>();
  for (const f of useEngineStore.getState().netSnapshot.floors) {
    if (!f.holderShortIdHex || (f.status !== 'TALKING' && f.status !== 'RECEIVING')) continue;
    const key = `${f.roomId}:${f.holderShortIdHex}`;
    seen.add(key);
    if (!talkStart.has(key)) talkStart.set(key, Date.now());
    out.push({
      roomId: f.roomId,
      holderShortIdHex: f.holderShortIdHex.toLowerCase(),
      local: f.status === 'TALKING',
      priority: f.priority ?? 0,
      sinceMs: talkStart.get(key) ?? Date.now(),
    });
  }
  for (const k of [...talkStart.keys()]) if (!seen.has(k)) talkStart.delete(k);
  return out;
}

const consoleData = new ConsoleData({
  kind: 'phone',
  selfLabel: 'Phone hub',
  identity: identityService,
  chat: chatService,
  members: () => members,
  peers: () => useEngineStore.getState().netSnapshot.peers,
  talkers,
  bridges: () => phoneHubService.bridgeStatus(),
  remoteOnline: () => phoneHubService.remoteOnline(),
  sosAlerts: () => {
    const s = useSosStore.getState();
    return s.own ? [...s.alerts, s.own] : s.alerts;
  },
  positions: () => geoShareService.list(),
  field: {
    current: () => {
      const { status, members: people } = useFieldStore.getState();
      return { status, members: people };
    },
    actions: fieldWatcher,
  },
  files: {
    status: (hash) => fileTransferService.getStatus(hash),
    stored: async (hash) => (await nativeBlobs.stat(hash)).state === 'complete',
    mayAutoDownload: (claimedAtSec) => fileStorage.mayAutoDownload(claimedAtSec),
    fetch: (ref, author) => fileTransferService.ensure(ref, author),
    sent: (hash, size) => fileTransferService.markComplete(hash, size),
  },
  net: () => {
    const snap = useEngineStore.getState().netSnapshot;
    return {
      ip: consoleNative.info()?.ip ?? snap.boundAddress ?? '',
      tcpPort: snap.tcpPort,
      udpPort: snap.udpPort,
      links: snap.tcpStats.establishedLinks ?? snap.tcpStats.activeLinks,
    };
  },
});

async function refreshMembers(): Promise<void> {
  const res = await chatService.getMembers();
  if (!res.ok) return;
  members = res.value;
  phoneConsoleService.notify('state');
  await phoneConsoleService.refreshNames();
}

export const phoneConsoleService = new PhoneConsoleService({
  native: consoleNative,
  data: consoleData,
  store: expoSecureStore,
  names: async () => Object.fromEntries(members.map((m) => [m.shortIdHex, m.name])),
});

let wired = false;

/** Starts the console service and its refresh hints. Idempotent; called once at app start. */
export function startPhoneConsole(): void {
  if (wired) return;
  wired = true;
  void phoneConsoleService.start();
  void refreshMembers();
  chatService.subscribeTimeline(() => {
    phoneConsoleService.notify('chat');
    phoneConsoleService.notify('map');
    void refreshMembers();
  });
  keyDistService.subscribe(() => phoneConsoleService.notify('state'));
  geoShareService.subscribe(() => phoneConsoleService.notify('map'));
  phoneHubService.subscribe(() => phoneConsoleService.notify('state'));
  useSosStore.subscribe(() => phoneConsoleService.notify('state'));
  watchFileStates(fileTransferService, () => phoneConsoleService.notify('chat'));
  useFieldStore.subscribe((s, prev) => {
    if (s.status !== prev.status || s.members !== prev.members) phoneConsoleService.notify('field');
  });
  useEngineStore.subscribe((s, prev) => {
    if (s.state === 'RUNNING' && prev.state !== 'RUNNING') phoneConsoleService.engineRunning();
    if (
      s.netSnapshot.peers !== prev.netSnapshot.peers ||
      s.netSnapshot.floors !== prev.netSnapshot.floors
    ) {
      phoneConsoleService.notify('state');
    }
  });
  subscribeToEngineEvents((e) => {
    if (e.type === 'tcp_link') phoneConsoleService.notify('state');
  });
}
