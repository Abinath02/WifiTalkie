import {
  FIELD_PROFILES,
  defaultSetup,
  fieldProfile,
  type FieldId,
  type FieldSetup,
} from '../../core/fields';

/** The first-time questions, one per page (ADR-061). */
export type SetupStep = 'field' | 'job' | 'noise' | 'talk' | 'safety' | 'power' | 'ready';

export const SETUP_STEPS: readonly SetupStep[] = [
  'field',
  'job',
  'noise',
  'talk',
  'safety',
  'power',
  'ready',
];

export interface SetupOption {
  id: string;
  title: string;
  text: string;
  icon: string;
  selected: boolean;
  /** The field's usual answer. */
  suggested: boolean;
  /** The setup when this answer is chosen. */
  next: FieldSetup;
}

export interface SetupPage {
  title: string;
  hint: string;
  options: SetupOption[];
}

type YesNoKey = 'noisy' | 'handsFree' | 'alone' | 'longShift';

const YES_NO: Record<
  'noise' | 'talk' | 'safety' | 'power',
  { key: YesNoKey; title: string; hint: string; no: string[]; yes: string[] }
> = {
  noise: {
    key: 'noisy',
    title: 'How loud is it there?',
    hint: 'We set the noise filter for your voice.',
    no: ['Quiet', 'Rooms, forest, fields', 'volume-low'],
    yes: ['Loud', 'Machines, wind, crowds, engines', 'volume-high'],
  },
  talk: {
    key: 'handsFree',
    title: 'How do you want to talk?',
    hint: 'You can change this any time in Settings.',
    no: ['Hold a button', 'Press and hold while you speak. Best in loud places', 'finger-print'],
    yes: ['Hands-free', 'Just speak. The microphone stays on and uses more battery', 'mic'],
  },
  safety: {
    key: 'alone',
    title: 'Do you work alone sometimes?',
    hint: 'The phone can call for help when you cannot.',
    no: ['Always with others', 'You can still send an SOS by hand', 'people'],
    yes: [
      'Yes, sometimes alone',
      'A fall or 90 s without movement asks if you are OK, then sends an SOS',
      'person',
    ],
  },
  power: {
    key: 'longShift',
    title: 'Can you charge during the day?',
    hint: 'We balance battery and speed.',
    no: ['Yes, power is near', 'Voice starts as fast as possible', 'flash'],
    yes: ['No, long shift', 'Battery saver on. Voice may start a moment later', 'battery-half'],
  },
};

/** The page for a step; `setup` holds the answers so far (null before a field is chosen). */
export function setupPage(step: Exclude<SetupStep, 'ready'>, setup: FieldSetup | null): SetupPage {
  if (step === 'field' || setup === null) {
    return {
      title: 'Where will you use WifiTalkie?',
      hint: 'We prepare the guide, first aid and quick messages for it.',
      options: FIELD_PROFILES.map((p) => ({
        id: p.id,
        title: p.name,
        text: p.tagline,
        icon: p.icon,
        selected: setup?.fieldId === p.id,
        suggested: false,
        // Tapping the chosen field again keeps the other answers.
        next: setup?.fieldId === p.id ? setup : defaultSetup(p.id as FieldId),
      })),
    };
  }
  const profile = fieldProfile(setup.fieldId);
  if (step === 'job') {
    return {
      title: 'What is your job there?',
      hint: 'Your rights in the team come from the team admin, not from this answer.',
      options: profile.actors.map((a) => ({
        id: a.id,
        title: a.name,
        text: a.does,
        icon: a.role === 'admin' ? 'star' : a.role === 'supervisor' ? 'ribbon' : 'person',
        selected: setup.actorId === a.id,
        suggested: false,
        next: { ...setup, actorId: a.id },
      })),
    };
  }
  const q = YES_NO[step];
  return {
    title: q.title,
    hint: q.hint,
    options: [false, true].map((value) => {
      const [title, text, icon] = value ? q.yes : q.no;
      return {
        id: value ? 'yes' : 'no',
        title,
        text,
        icon,
        selected: setup[q.key] === value,
        suggested: profile.defaults[q.key] === value,
        next: { ...setup, [q.key]: value },
      };
    }),
  };
}

/** What the last page lists before the start. */
export function setupSummary(
  setup: FieldSetup,
  isAndroid: boolean
): { text: string; on: boolean }[] {
  const on = (text: string) => ({ text, on: true });
  const onOff = (name: string, value: boolean) => ({
    text: `${name} ${value ? 'on' : 'off'}`,
    on: value,
  });
  const p = fieldProfile(setup.fieldId);
  const job = p.actors.find((a) => a.id === setup.actorId) ?? p.actors[0];
  return [
    on(`Guide for ${p.name}, you are: ${job.name}`),
    on(`First aid: the ${p.firstAid.length} most useful cards for this place come first`),
    on(`${p.quickMessages.length} quick messages in the chat`),
    onOff('Noise filter', setup.noisy),
    on(setup.handsFree ? 'Hands-free talk' : 'Hold the button to talk'),
    onOff('Man-down alarm', setup.alone),
    ...(isAndroid ? [onOff('Battery saver', setup.longShift)] : []),
  ];
}
