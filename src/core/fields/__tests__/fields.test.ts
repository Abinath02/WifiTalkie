import { ENTRY_MAX_PAYLOAD } from '../../log';
import { utf8ToBytes } from '../../crypto/primitives';
import {
  FIELD_IDS,
  FIELD_PROFILES,
  FIRST_AID_CARDS,
  ROLL_MAX_AGE_SEC,
  SITE_LIMITS,
  checklistText,
  checklistToday,
  defaultSetup,
  deriveFieldStatus,
  deriveHeadcount,
  encodeFieldText,
  fieldDisplayText,
  fieldProfile,
  localDay,
  orderedFirstAid,
  parseChecklist,
  parseFieldText,
  parseSetup,
  sosLightSteps,
  switchesFor,
  type FieldMember,
  type FieldMessageLike,
  type SiteInfo,
} from '../index';

const glyphs =
  require('@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json') as Record<
    string,
    number
  >;

const SITE: SiteInfo = {
  field: 'mine',
  emergencyPhone: '119',
  meetingPoint: 'Gate 2',
  medical: 'Base hospital, 5 km',
  notes: 'Old shaft is closed\nWater on level 3',
  checkInMin: 45,
};

describe('field profiles (ADR-061)', () => {
  it('has one complete profile per field', () => {
    expect(FIELD_PROFILES.map((p) => p.id)).toEqual([...FIELD_IDS]);
    for (const p of FIELD_PROFILES) {
      expect(glyphs[p.icon]).toBeDefined();
      expect(p.actors.some((a) => a.role === 'admin')).toBe(true);
      expect(p.actors.some((a) => a.role === 'supervisor')).toBe(true);
      expect(p.checklist.length).toBeGreaterThan(0);
      expect(p.survival.length).toBeGreaterThan(0);
      expect(p.notes.length).toBeGreaterThan(0);
      for (const id of p.firstAid) expect(FIRST_AID_CARDS.has(id)).toBe(true);
      const unique = (xs: readonly string[]) => expect(new Set(xs).size).toBe(xs.length);
      unique(p.firstAid);
      unique(p.quickMessages);
      unique(p.actors.map((a) => a.id));
      unique(p.checklist.map((c) => c.id));
      unique([...p.survival, ...p.notes].map((t) => t.id));
      for (const t of [...p.survival, ...p.notes]) unique(t.points);
    }
  });

  it('every first aid card has signs, steps, warnings and an https source', () => {
    for (const c of FIRST_AID_CARDS.values()) {
      expect(Math.min(c.signs.length, c.steps.length, c.donts.length)).toBeGreaterThan(0);
      expect(c.source.length).toBeGreaterThan(0);
      expect(c.url).toMatch(/^https:\/\//);
    }
  });

  it('lists the field’s cards first and leaves none out', () => {
    const all = orderedFirstAid(fieldProfile('forest').firstAid);
    expect(all[0].id).toBe('snakebite');
    expect(new Set(all.map((c) => c.id)).size).toBe(FIRST_AID_CARDS.size);
  });

  it('warns about explosive gas in a mine', () => {
    expect(fieldProfile('mine').wifi[0]).toMatch(/DANGER.*methane/);
  });

  it('flashes SOS slowly enough not to trigger seizures', () => {
    const steps = sosLightSteps();
    expect(steps.filter((s) => s.on).map((s) => s.ms / 300)).toEqual([1, 1, 1, 3, 3, 3, 1, 1, 1]);
    // Every flash (on + off) takes longer than 1/3 s.
    for (let i = 0; i < steps.length; i += 2) {
      expect(steps[i].ms + steps[i + 1].ms).toBeGreaterThan(334);
    }
  });
});

describe('field messages', () => {
  it('round-trips every signal, and shows a readable text', () => {
    const roll = encodeFieldText({ kind: 'roll', id: '0a1b2c3d' });
    expect(parseFieldText(roll)).toEqual({ kind: 'roll', id: '0a1b2c3d' });
    expect(fieldDisplayText(roll)).toBe('📋 Roll call: check in now');
    expect(parseFieldText(encodeFieldText({ kind: 'rollEnd', id: '0a1b2c3d' }))).toEqual({
      kind: 'rollEnd',
      id: '0a1b2c3d',
    });
    for (const rollId of ['0a1b2c3d', null]) {
      const sig = { kind: 'checkIn', state: 'help', rollId } as const;
      expect(parseFieldText(encodeFieldText(sig))).toEqual(sig);
    }
    const site = encodeFieldText({ kind: 'site', site: SITE });
    expect(parseFieldText(site)).toEqual({ kind: 'site', site: SITE });
    expect(fieldDisplayText(site)).toContain('Meeting point: Gate 2');
    expect(fieldDisplayText(site)).not.toContain('\u2063');
  });

  it('keeps the longest site info in one message, in any script', () => {
    const long = (n: number) => 'அ'.repeat(n);
    const text = encodeFieldText({
      kind: 'site',
      site: {
        field: 'mine',
        emergencyPhone: long(SITE_LIMITS.emergencyPhone + 50),
        meetingPoint: long(SITE_LIMITS.meetingPoint + 50),
        medical: long(SITE_LIMITS.medical + 50),
        notes: long(SITE_LIMITS.notes + 50),
        checkInMin: 99999,
      },
    });
    const sig = parseFieldText(text);
    expect(sig?.kind === 'site' && sig.site.notes.length).toBe(SITE_LIMITS.notes);
    expect(sig?.kind === 'site' && sig.site.checkInMin).toBe(24 * 60);
    expect(utf8ToBytes(text).byteLength).toBeLessThanOrEqual(ENTRY_MAX_PAYLOAD);
  });

  it('ignores typed look-alikes and broken markers', () => {
    const bad = [
      'WTFLD1:roll:0a1b2c3d',
      'x\nWTFLD1:roll:0a1b2c3d',
      'x\n\u2063WTFLD1:roll:0A1B2C3D',
      'x\n\u2063WTFLD1:roll',
      'x\n\u2063WTFLD1:in:dead:-',
      'x\n\u2063WTFLD1:in:ok:zz',
      'x\n\u2063WTFLD1:site:!!!',
      'x\n\u2063WTFLD1:site:bnVsbA',
      '',
    ];
    for (const t of bad) expect(parseFieldText(t)).toBeNull();
  });
});

const M = (id: string, name: string, leads: boolean, isSelf = false): FieldMember => ({
  peerIdHex: id,
  name,
  leads,
  isSelf,
});
const BOSS = M('aa', 'Boss', true);
const RAVI = M('bb', 'Ravi', false, true);
const KUMAR = M('cc', 'Kumar', false);
const TEAM = [BOSS, RAVI, KUMAR];
let seq = 0;
const msg = (from: FieldMember, claimedAt: number, text: string): FieldMessageLike => ({
  authorPeerId: from.peerIdHex,
  authorName: from.name,
  seq: (seq += 1),
  claimedAt,
  text,
});
const roll = (id: string) => encodeFieldText({ kind: 'roll', id });
const checkIn = (state: 'ok' | 'help', rollId: string | null) =>
  encodeFieldText({ kind: 'checkIn', state, rollId });

describe('roll call and headcount', () => {
  it('counts answers to the running roll call only', () => {
    const log = [
      msg(KUMAR, 90, checkIn('ok', null)),
      msg(BOSS, 100, roll('00000001')),
      msg(RAVI, 110, checkIn('ok', '00000001')),
      msg(RAVI, 120, checkIn('help', '00000001')),
    ];
    const st = deriveFieldStatus(log, TEAM, 130);
    expect(st.roll?.startedBy).toBe('Boss');
    const h = deriveHeadcount(st, TEAM, 0, 130);
    expect(h.rows.map((r) => [r.name, r.state])).toEqual([
      ['Ravi', 'help'],
      ['Kumar', 'missing'],
      ['Boss', 'ok'],
    ]);
    expect([h.ok, h.help, h.open]).toEqual([1, 1, 1]);
  });

  it('the newest roll call replaces the old one; ending or age closes it', () => {
    const log = [
      msg(BOSS, 100, roll('00000001')),
      msg(RAVI, 110, checkIn('ok', '00000001')),
      msg(BOSS, 200, roll('00000002')),
    ];
    expect(deriveFieldStatus(log, TEAM, 210).roll?.id).toBe('00000002');
    // Only whoever started it: old answers do not count.
    expect([...deriveFieldStatus(log, TEAM, 210).roll!.answers.keys()]).toEqual(['aa']);
    expect(deriveFieldStatus(log, TEAM, 200 + ROLL_MAX_AGE_SEC + 1).roll).toBeNull();
    log.push(msg(BOSS, 300, encodeFieldText({ kind: 'rollEnd', id: '00000002' })));
    // The old one does not come back.
    expect(deriveFieldStatus(log, TEAM, 310).roll).toBeNull();
  });

  it('only leaders start, end or write the site info', () => {
    const site = encodeFieldText({ kind: 'site', site: SITE });
    const byMember = [msg(KUMAR, 100, roll('00000001')), msg(KUMAR, 101, site)];
    const st = deriveFieldStatus(byMember, TEAM, 110);
    expect([st.roll, st.site]).toEqual([null, null]);
    const log = [
      msg(BOSS, 100, roll('00000001')),
      msg(KUMAR, 105, encodeFieldText({ kind: 'rollEnd', id: '00000001' })),
      msg(BOSS, 101, site),
    ];
    const st2 = deriveFieldStatus(log, TEAM, 110);
    expect(st2.roll?.id).toBe('00000001');
    expect(st2.site?.by).toBe('Boss');
  });

  it('marks a late check-in, but only with an interval', () => {
    const st = deriveFieldStatus([msg(RAVI, 100, checkIn('ok', null))], TEAM, 100);
    const states = (min: number, now: number) =>
      Object.fromEntries(deriveHeadcount(st, TEAM, min, now).rows.map((r) => [r.name, r.state]));
    expect(states(1, 160)).toEqual({ Ravi: 'ok', Boss: 'late', Kumar: 'late' });
    expect(states(1, 161).Ravi).toBe('late');
    expect(states(0, 99999)).toEqual({ Ravi: 'ok', Boss: 'none', Kumar: 'none' });
  });
});

describe('first-time answers', () => {
  it('starts from the field’s usual answers and maps them to the switches', () => {
    const s = defaultSetup('polar');
    expect(switchesFor(s)).toEqual({
      noiseSuppression: true,
      vox: true,
      manDown: false,
      powerSaver: false,
    });
    expect(switchesFor({ ...s, alone: true }).manDown).toBe(true);
  });

  it('reads stored answers and survives broken ones', () => {
    const s = { ...defaultSetup('sea'), actorId: 'skipper', alone: true };
    expect(parseSetup(JSON.stringify(s))).toEqual(s);
    expect(parseSetup(JSON.stringify({ fieldId: 'sea', actorId: 'gone', noisy: 'x' }))).toEqual(
      defaultSetup('sea')
    );
    for (const bad of [
      null,
      '',
      '{',
      'null',
      '5',
      '{"fieldId":"moon"}',
      '{"fieldId":"toString"}',
    ]) {
      expect(parseSetup(bad)).toBeNull();
    }
  });

  it('starts the checklist again every day and for another field', () => {
    const day = localDay(new Date(2026, 11, 23, 23, 59).getTime());
    expect(day).toBe('2026-12-23');
    const raw = { fieldId: 'mine' as const, day, done: ['tag', 'gone'] };
    expect(checklistToday(raw, 'mine', day).done).toEqual(['tag']);
    expect(checklistToday(raw, 'mine', '2026-12-24').done).toEqual([]);
    expect(checklistToday(raw, 'sea', day).done).toEqual([]);
    expect(parseChecklist(JSON.stringify(raw))).toEqual(raw);
    expect(parseChecklist('{"fieldId":"mine","day":"x"}')).toBeNull();
  });

  it('names what is still open when the checklist is sent', () => {
    const p = fieldProfile('general');
    expect(
      checklistText(
        p,
        p.checklist.map((c) => c.id)
      )
    ).toContain('done (4 of 4)');
    const text = checklistText(p, ['power', 'meet', 'talk']);
    expect(text).toContain('3 of 4');
    expect(text).toContain('Open: First aid kit with us');
  });
});
