import {
  deriveTalkView,
  FLOOR_NOTICE_MS,
  holderLabel,
  onlineErrorText,
  type TalkViewInput,
} from '../talkView';

const base: TalkViewInput = {
  engineState: 'RUNNING',
  hasTeam: true,
  roomId: 1,
  floor: { roomId: 1, status: 'IDLE', holderShortIdHex: null, priority: null },
  notice: null,
  selfShortIdHex: '02d1a092aabbccdd',
  peerCount: 1,
  lastPressError: null,
  nowMs: 10_000,
};

describe('deriveTalkView', () => {
  it('asks to create or join a team when there is none', () => {
    const v = deriveTalkView({ ...base, hasTeam: false, roomId: null });
    expect(v.tone).toBe('offline');
    expect(v.canPress).toBe(false);
  });

  it('is not pressable while the engine is not running', () => {
    expect(deriveTalkView({ ...base, engineState: 'STOPPED' })).toMatchObject({
      tone: 'offline',
      title: 'Offline',
      canPress: false,
    });
    expect(deriveTalkView({ ...base, engineState: 'STARTING' }).title).toBe('Going online…');
  });

  it('shows hold-to-talk with the nearby member count when idle', () => {
    expect(deriveTalkView(base)).toMatchObject({
      tone: 'idle',
      title: 'Hold to talk',
      subtitle: '1 member nearby',
      canPress: true,
    });
    expect(deriveTalkView({ ...base, peerCount: 0 }).subtitle).toBe('Nobody nearby yet');
    expect(deriveTalkView({ ...base, peerCount: 3 }).subtitle).toBe('3 members nearby');
  });

  it('shows talking while holding the floor', () => {
    const v = deriveTalkView({
      ...base,
      floor: { roomId: 1, status: 'TALKING', holderShortIdHex: '02d1a092aabbccdd', priority: 1 },
    });
    expect(v).toMatchObject({ tone: 'talking', title: 'Talking…', canPress: true });
  });

  it('names the talker by short id while receiving', () => {
    const v = deriveTalkView({
      ...base,
      floor: { roomId: 1, status: 'RECEIVING', holderShortIdHex: '5d795f2811223344', priority: 2 },
    });
    expect(v).toMatchObject({ tone: 'receiving', title: '5d795f28 talking' });
  });

  it('names the talker from the member directory when known', () => {
    const floor = {
      roomId: 1,
      status: 'RECEIVING' as const,
      holderShortIdHex: '5D795F2811223344',
      priority: 2,
    };
    const names: Record<string, string> = { '5d795f2811223344': 'Ravi' };
    const nameForShortId = (hex: string) => names[hex.toLowerCase()] ?? null;
    expect(deriveTalkView({ ...base, floor, nameForShortId }).title).toBe('Ravi talking');
    expect(
      deriveTalkView({
        ...base,
        floor: { ...floor, holderShortIdHex: 'aaaaaaaa11223344' },
        nameForShortId,
      }).title
    ).toBe('aaaaaaaa talking');
  });

  it('falls back to the short id for a blank name', () => {
    expect(holderLabel('5d795f2811223344', () => '  ')).toBe('5d795f28');
    expect(holderLabel(null)).toBe('someone');
  });

  it('shows a busy / interrupted notice only for its room and only for a short time', () => {
    const busy = { roomId: 1, kind: 'busy' as const, atMs: 9_000 };
    expect(deriveTalkView({ ...base, notice: busy }).title).toBe('Channel busy');
    expect(deriveTalkView({ ...base, notice: busy, nowMs: 9_000 + FLOOR_NOTICE_MS }).title).toBe(
      'Hold to talk'
    );
    expect(deriveTalkView({ ...base, notice: { ...busy, roomId: 2 } }).title).toBe('Hold to talk');
    expect(
      deriveTalkView({ ...base, notice: { roomId: 1, kind: 'floor_lost', atMs: 9_500 } }).title
    ).toBe('Interrupted');
  });

  it('says how to turn the microphone on', () => {
    expect(onlineErrorText('PERMISSION_RECORD_AUDIO_DENIED')).toContain('phone settings');
    expect(onlineErrorText('NO_WIFI')).toBe('Could not go online (NO_WIFI)');
  });

  it('explains a missing room key', () => {
    expect(deriveTalkView({ ...base, lastPressError: 'NO_ROOM_KEY' }).title).toBe(
      'No key for this channel'
    );
  });
});
