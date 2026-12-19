import type { EngineLifecycleState, EngineRoomFloorSnapshot } from '../../services/engine';
import type { FloorNotice } from '../../state/useEngineStore';

/** How long a "busy" / "floor lost" notice stays on the PTT button. */
export const FLOOR_NOTICE_MS = 2_500;

export type TalkTone = 'offline' | 'idle' | 'talking' | 'receiving' | 'warning';

export interface TalkView {
  tone: TalkTone;
  title: string;
  subtitle: string;
  /** Whether pressing the button should send PTT. */
  canPress: boolean;
}

export interface TalkViewInput {
  engineState: EngineLifecycleState;
  hasTeam: boolean;
  roomId: number | null;
  floor: EngineRoomFloorSnapshot | null;
  notice: FloorNotice | null;
  selfShortIdHex: string | null;
  /** Team member name for a 16-hex short id, from the verified directory; null if unknown. */
  nameForShortId?: (shortIdHex: string) => string | null;
  peerCount: number;
  lastPressError: string | null;
  nowMs: number;
}

export function shortLabel(shortIdHex: string | null): string {
  return shortIdHex ? shortIdHex.slice(0, 8) : 'someone';
}

/** Talker label: directory name if known, else the short-id prefix. */
export function holderLabel(
  shortIdHex: string | null,
  nameForShortId?: (shortIdHex: string) => string | null
): string {
  if (shortIdHex && nameForShortId) {
    const name = nameForShortId(shortIdHex)?.trim();
    if (name) return name;
  }
  return shortLabel(shortIdHex);
}

/** Pure mapping from engine/floor state to what the PTT button shows. */
export function deriveTalkView(input: TalkViewInput): TalkView {
  if (!input.hasTeam || input.roomId === null) {
    return {
      tone: 'offline',
      title: 'No team yet',
      subtitle: 'Create or join a team in Settings',
      canPress: false,
    };
  }
  if (input.engineState !== 'RUNNING') {
    return {
      tone: 'offline',
      title: input.engineState === 'STARTING' ? 'Going online…' : 'Offline',
      subtitle: 'Go online to talk',
      canPress: false,
    };
  }

  const floor = input.floor;
  if (floor?.status === 'TALKING') {
    return { tone: 'talking', title: 'Talking…', subtitle: 'Release to stop', canPress: true };
  }
  if (floor?.status === 'RECEIVING') {
    const isSelf =
      input.selfShortIdHex !== null &&
      floor.holderShortIdHex !== null &&
      floor.holderShortIdHex.toLowerCase().startsWith(input.selfShortIdHex.toLowerCase());
    return {
      tone: 'receiving',
      title: `${isSelf ? 'You' : holderLabel(floor.holderShortIdHex, input.nameForShortId)} talking`,
      subtitle: 'Wait for them to finish',
      canPress: true,
    };
  }

  const notice = input.notice;
  if (
    notice !== null &&
    notice.roomId === input.roomId &&
    input.nowMs - notice.atMs < FLOOR_NOTICE_MS
  ) {
    return {
      tone: 'warning',
      title: notice.kind === 'busy' ? 'Channel busy' : 'Interrupted',
      subtitle:
        notice.kind === 'busy'
          ? 'Someone else is talking'
          : 'A higher-priority member took the channel',
      canPress: true,
    };
  }
  if (input.lastPressError === 'NO_ROOM_KEY') {
    return {
      tone: 'warning',
      title: 'No key for this channel',
      subtitle: 'Ask your admin to re-share the channel key',
      canPress: true,
    };
  }

  return {
    tone: 'idle',
    title: 'Hold to talk',
    subtitle:
      input.peerCount === 0
        ? 'Nobody nearby yet'
        : `${input.peerCount} ${input.peerCount === 1 ? 'member' : 'members'} nearby`,
    canPress: true,
  };
}

/** Why the engine did not start, in words. */
export function onlineErrorText(reason: string): string {
  return reason === 'PERMISSION_RECORD_AUDIO_DENIED'
    ? 'Microphone access is off for WifiTalkie. Turn it on in the phone settings, then go online.'
    : `Could not go online (${reason})`;
}
