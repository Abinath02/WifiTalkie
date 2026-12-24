import { defaultSetup, FIELD_PROFILES } from '../../../core/fields';
import {
  fieldPrompt,
  formatDuration,
  headcountRowText,
  headcountTitle,
  telUrl,
} from '../fieldView';
import { SETUP_STEPS, setupPage, setupSummary } from '../setupView';

const glyphs =
  require('@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json') as Record<
    string,
    number
  >;

describe('first-time questions (ADR-061)', () => {
  it('asks for the field first and works for every field and page', () => {
    expect(setupPage('field', null).options).toHaveLength(FIELD_PROFILES.length);
    for (const p of FIELD_PROFILES) {
      const setup = defaultSetup(p.id);
      for (const step of SETUP_STEPS) {
        if (step === 'ready') continue;
        const page = setupPage(step, setup);
        expect(page.options.filter((o) => o.selected)).toHaveLength(1);
        for (const o of page.options) expect(glyphs[o.icon]).toBeDefined();
      }
    }
  });

  it('keeps the other answers when the same field is tapped again, not with another field', () => {
    const setup = { ...defaultSetup('sea'), actorId: 'skipper', alone: true };
    const tile = (id: string) => setupPage('field', setup).options.find((o) => o.id === id)?.next;
    expect(tile('sea')).toEqual(setup);
    expect(tile('mine')).toEqual(defaultSetup('mine'));
  });

  it('an answer changes only its own setting', () => {
    const setup = defaultSetup('forest');
    const [no, yes] = setupPage('safety', setup).options;
    expect(no.next).toEqual({ ...setup, alone: false });
    expect(yes.next).toEqual({ ...setup, alone: true });
    expect([no.suggested, yes.suggested]).toEqual([false, true]);
  });

  it('names the battery saver only on Android', () => {
    const s = defaultSetup('mine');
    expect(setupSummary(s, true)).toContainEqual({ text: 'Battery saver on', on: true });
    expect(JSON.stringify(setupSummary(s, false))).not.toContain('Battery');
  });
});

describe('headcount texts', () => {
  const rows = [
    { peerIdHex: 'a', name: 'A', isSelf: true, state: 'ok', at: 100 },
    { peerIdHex: 'b', name: 'B', isSelf: false, state: 'help', at: 100 },
    { peerIdHex: 'c', name: 'C', isSelf: false, state: 'missing', at: null },
  ] as const;

  it('counts a call for help as an answer', () => {
    const h = { rows: [...rows], ok: 1, help: 1, open: 1, off: 0 };
    expect(headcountTitle(h, true)).toBe('2 of 3 answered · 1 needs help');
    expect(headcountTitle(h, false)).toBe('1 of 3 OK · 1 late · 1 needs help');
    expect(headcountTitle({ ...h, off: 2 }, false)).toBe(
      '1 of 3 OK · 1 late · 1 needs help · 2 off duty'
    );
    expect(headcountRowText(rows[2], 200)).toBe('No answer');
    expect(headcountRowText(rows[0], 280)).toBe('OK · 3 min ago');
  });

  it('asks for a roll call answer even offline, for a check-in only when online and late', () => {
    const base = {
      lateTrip: null,
      roll: null,
      sinceCheckInSec: null,
      offDuty: false,
      checkInMin: 10,
      online: true,
    };
    expect(
      fieldPrompt({ ...base, online: false, roll: { startedBy: 'X', answered: false } })
    ).toEqual({ kind: 'roll', by: 'X' });
    expect(fieldPrompt({ ...base, roll: { startedBy: 'X', answered: true } })).toBeNull();
    expect(fieldPrompt(base)).toEqual({ kind: 'due' });
    // A late return comes after an open roll call and before a check-in.
    const lateTrip = { place: 'Level 3' };
    expect(fieldPrompt({ ...base, lateTrip })).toEqual({ kind: 'trip', place: 'Level 3' });
    expect(fieldPrompt({ ...base, lateTrip, roll: { startedBy: 'X', answered: false } })).toEqual({
      kind: 'roll',
      by: 'X',
    });
    expect(fieldPrompt({ ...base, lateTrip, roll: { startedBy: 'X', answered: true } })?.kind).toBe(
      'trip'
    );
    expect([0, 45, 60, 90, 480, 1440, 2880].map(formatDuration)).toEqual([
      '0 min',
      '45 min',
      '1 h',
      '1 h 30 min',
      '8 h',
      '1 day',
      '2 days',
    ]);
    expect(fieldPrompt({ ...base, sinceCheckInSec: 600 })).toBeNull();
    expect(fieldPrompt({ ...base, sinceCheckInSec: 601 })).toEqual({ kind: 'due' });
    expect(fieldPrompt({ ...base, online: false })).toBeNull();
    expect(fieldPrompt({ ...base, checkInMin: 0 })).toBeNull();
    // Off duty: no check-in, but a roll call still asks.
    expect(fieldPrompt({ ...base, sinceCheckInSec: 9999, offDuty: true })).toBeNull();
    expect(
      fieldPrompt({ ...base, offDuty: true, roll: { startedBy: 'X', answered: false } })?.kind
    ).toBe('roll');
  });

  it('finds the number to call', () => {
    expect(telUrl('119')).toBe('tel:119');
    expect(telUrl('Site: +94 (21) 222-3344 (day)')).toBe('tel:+94212223344');
    expect(telUrl('ask the boss')).toBeNull();
    expect(telUrl('7')).toBeNull();
  });
});
