import type { FirstAidCard } from './types';

/**
 * First aid cards, written in our own words from the named source, read in December 2026
 * (docs/FIELDS.md). Change a step only together with its source.
 */
const CARDS: readonly FirstAidCard[] = [
  {
    id: 'cpr',
    title: 'Not breathing: CPR',
    signs: [
      'Does not respond to voice or a gentle shake',
      'Not breathing normally, or only gasping',
    ],
    steps: [
      'Make sure the place is safe for you.',
      'Call emergency help on speaker. Send someone for a defibrillator (AED).',
      'Tilt the head back, lift the chin, and check for normal breathing for up to 10 seconds.',
      'Put both hands on the middle of the chest. Push 5 to 6 cm deep, 100 to 120 times a minute, and let the chest come back up each time.',
      'If you are trained: 2 rescue breaths after every 30 pushes. If not, keep pushing without breaths.',
      'Swap with a helper every 1 to 2 minutes. Go on until help takes over, the person breathes normally, or you cannot continue.',
    ],
    donts: ['Do not leave the person to look for a defibrillator when you are alone.'],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/',
  },
  {
    id: 'recovery',
    title: 'Unconscious but breathing',
    signs: ['Does not respond, but the chest rises and falls normally'],
    steps: [
      'Kneel beside them. Put the near arm out at a right angle, palm up.',
      'Bring the far arm across the chest and hold the back of that hand against the near cheek.',
      'Pull the far knee up, foot flat, and roll the person towards you onto their side.',
      'Tilt the head back a little so the airway stays open.',
      'Call emergency help. Keep checking the breathing. After 30 minutes, turn them to the other side.',
    ],
    donts: [
      'If the back or neck may be hurt, keep the head in line with the body, and roll them only if the airway will not stay open.',
    ],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/',
  },
  {
    id: 'bleeding',
    title: 'Heavy bleeding',
    signs: ['Blood flows fast, spurts, or soaks through a cloth'],
    steps: [
      'Wear gloves if you have them. Uncover the wound.',
      'Press hard on it with a clean dressing or cloth, and keep pressing.',
      'Call emergency help on speaker while you press.',
      'Fix the dressing with a firm bandage. If blood comes through, put on a new pad and press again.',
      'Lay the person down with the legs raised, unless a leg or the hip may be broken. Keep them warm.',
      'Every 10 minutes, press a nail beyond the bandage: if the colour does not return within 2 seconds, loosen it a little.',
      'If pressure does not stop it, emergency services may tell you to use a tourniquet.',
    ],
    donts: ['Do not pull out an object that is stuck in the wound. Press on both sides of it.'],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/severe-bleeding/',
  },
  {
    id: 'crush',
    title: 'Trapped or crushed',
    signs: ['A body part is held under rock, soil, a vehicle or a machine'],
    steps: [
      'Stop machines and make sure nothing else can fall.',
      'Call emergency help at once. Say what is trapped and since when.',
      'If you can do it safely, take the weight off soon. Do not risk a second collapse.',
      'Control bleeding, keep the person still and warm, and note the time they were freed.',
      'They need a hospital even if they feel well: serious effects can come later.',
    ],
    donts: [
      'Do not dig or lift alone in ground that can still move.',
      'Older courses teach not to free someone after 15 minutes. Newer rescue guidance favours early release. Follow the emergency service on the phone.',
    ],
    source: 'Faculty of Pre-Hospital Care, crush injury consensus',
    url: 'https://fphc.rcsed.ac.uk/media/3930/crush-consensus-fphc_fw.pdf',
  },
  {
    id: 'fracture',
    title: 'Broken bone',
    signs: [
      'Pain, swelling or bruising',
      'The limb looks bent, twisted or short',
      'Cannot move it normally',
    ],
    steps: [
      'Tell the person to keep still. Support the joints above and below the injury.',
      'Take off rings and watches before swelling starts.',
      'If there is a wound, cover it with a clean dressing and press around it, not on the bone.',
      'Put padding around the limb. Secure an arm with a sling, and a leg to the other leg with broad bandages.',
      'Call emergency help for an open break, a thigh, hip, back or neck.',
    ],
    donts: ['Do not move them before the injury is supported, unless they are in danger.'],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/fractures-and-broken-bones/',
  },
  {
    id: 'spine',
    title: 'Fall from height: head, neck, back',
    signs: [
      'Neck or back pain after a fall or a heavy blow',
      'Weak, numb or tingling arms or legs',
      'Confused, sleepy, or clear fluid or blood from the ear or nose',
    ],
    steps: [
      'Tell them not to move. Call emergency help.',
      'Kneel behind the head and hold it still, in line with the body.',
      'Let a helper put rolled clothes on both sides of the head.',
      'Keep checking breathing and whether they answer you.',
      'If they stop breathing, start CPR.',
    ],
    donts: ['Do not move them unless they are in danger where they are.'],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/spinal-injury/',
  },
  {
    id: 'electric',
    title: 'Electric shock',
    signs: [
      'Person beside or holding a cable or machine',
      'Burns where the current went in and out',
    ],
    steps: [
      'Do not touch them. Switch off the power first.',
      'If you cannot, stand on something dry that does not conduct, and push the limb away with a wooden pole.',
      'When the contact is broken, check breathing. Start CPR if needed.',
      'Call emergency help.',
    ],
    donts: [
      'Stay far away from fallen power lines and high voltage. Wait until the power company says it is off.',
    ],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/electrocution/',
  },
  {
    id: 'gas',
    title: 'Gas, smoke, carbon monoxide',
    signs: [
      'Headache, sickness, dizziness, confusion',
      'Several people feel ill in the same place',
      'Carbon monoxide has no smell and no colour',
    ],
    steps: [
      'Warn everyone and get out to fresh air.',
      'Call emergency help and say that you suspect gas or fumes.',
      'Help the person out only if you do not have to go into the gas yourself.',
      'Outside, keep them calm and watch the breathing. Start CPR if needed.',
      'Everyone who was in there needs a medical check.',
    ],
    donts: [
      'Do not go in after someone without breathing equipment. Many who die in confined spaces are people who tried to rescue.',
    ],
    source: 'St John Ambulance and NIOSH',
    url: 'https://www.sja.org.uk/first-aid-advice/carbon-monoxide-poisoning/',
  },
  {
    id: 'burn',
    title: 'Burns',
    signs: ['Red, peeling, blistered or white skin'],
    steps: [
      'Hold the burn under cool running water for 20 minutes. Start as soon as you can.',
      'Take off clothes and jewellery near it, but not anything that is stuck.',
      'When it is cool, lay clean plastic film over it. Do not wrap it around.',
      'Go to a hospital for burns on the face, and for large, deep, chemical or electrical burns.',
    ],
    donts: ['No cream, oil or butter.'],
    source: 'NHS',
    url: 'https://www.nhs.uk/conditions/burns-and-scalds/treatment/',
  },
  {
    id: 'chemical',
    title: 'Chemical on skin or in eyes',
    signs: ['Stinging, blisters or discoloured skin', 'Red, painful, watering eyes'],
    steps: [
      'Protect yourself: gloves and eye protection. Go into fresh air.',
      'Brush off dry powder. Take off clothes that have chemical on them.',
      'Rinse with plenty of running water for at least 15 minutes, eyes too. Let the water run away from you both.',
      'Read the first aid part of the label, and call a poison centre or emergency help.',
      'Take the label or a photo of it to the hospital.',
    ],
    donts: ['Do not try to neutralise it with another chemical.'],
    source: 'St John Ambulance and US EPA',
    url: 'https://www.epa.gov/pesticide-incidents/first-aid-case-pesticide-exposure',
  },
  {
    id: 'poison',
    title: 'Swallowed poison',
    signs: ['Sickness, pain or burning in the mouth', 'Empty container, plants or berries nearby'],
    steps: [
      'Ask what, when and how much.',
      'Call a poison centre or emergency help. Keep the package or a piece of the plant.',
      'Watch the breathing. Start CPR if needed.',
    ],
    donts: ['Do not make them vomit.', 'Do not give food or drink.'],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/poisoning/',
  },
  {
    id: 'heat',
    title: 'Heat exhaustion and heatstroke',
    signs: [
      'Exhaustion: heavy sweating, headache, dizziness, cramps, sickness',
      'Heatstroke: confused, hot skin, fast breathing, collapse. This is an emergency',
    ],
    steps: [
      'Move them to shade. Take off extra clothes.',
      'Cool the skin: cold water, wet cloths and fanning, cold packs in the armpits and on the neck.',
      'If awake and not confused, give water or a rehydration drink.',
      'Not better after 30 minutes, or confused: heatstroke. Call emergency help.',
      'For heatstroke use the strongest cooling you have, best of all cold water over the whole body, until help comes. Stay with them.',
    ],
    donts: ['Do not leave them alone.', 'No drinks for someone who is confused or unconscious.'],
    source: 'NHS and US OSHA',
    url: 'https://www.nhs.uk/conditions/heat-exhaustion-heatstroke/',
  },
  {
    id: 'hypothermia',
    title: 'Too cold: hypothermia',
    signs: ['Shivering, pale cold skin, slurred speech', 'Slow breathing, tired, confused'],
    steps: [
      'Get them out of the wind and wet, into shelter.',
      'Take off wet clothes. Wrap them in dry blankets or a sleeping bag, and cover the head.',
      'Handle them gently. Warm the chest, neck and head first.',
      'If fully awake: a warm sweet drink and sugary food.',
      'Call emergency help. Keep them awake and stay with them. If they stop breathing, start CPR and do not stop early.',
    ],
    donts: [
      'No hot bath, no hot water bottle, no heat lamp.',
      'Do not rub arms or legs.',
      'No alcohol.',
    ],
    source: 'NHS and NIOSH',
    url: 'https://www.nhs.uk/conditions/hypothermia/',
  },
  {
    id: 'frostbite',
    title: 'Frostbite',
    signs: [
      'Fingers, toes, nose or ears numb',
      'Skin hard, white, blue or blotchy; later blisters',
    ],
    steps: [
      'Get into shelter. Take off wet gloves, boots and rings.',
      'Warm it with body heat: hands in the armpits, or between a partner’s hands.',
      'If it cannot freeze again: put the part in warm, not hot, water (37 to 39 °C). Then dry it and cover it loosely.',
      'Raise it to reduce swelling. Get medical help.',
      'Check for hypothermia. It comes first.',
    ],
    donts: [
      'Do not thaw it if it may freeze again on the way. That does more damage.',
      'Do not rub it.',
      'No fire, heater or hot water bottle: numb skin burns without pain.',
    ],
    source: 'NHS and Wilderness Medical Society',
    url: 'https://www.nhs.uk/conditions/frostbite/',
  },
  {
    id: 'drowning',
    title: 'Drowning',
    signs: ['Pulled from the water, not responding or not breathing'],
    steps: [
      'Get them out without going into danger yourself.',
      'Check breathing. If not breathing, call emergency help on speaker.',
      'Give 5 rescue breaths first, then 30 chest pushes, then 2 breaths. Go on with 30 and 2.',
      'If they vomit, roll them onto the side and clear the mouth.',
      'If they breathe again: recovery position, dry clothes, blankets.',
      'They need a doctor even if they seem well.',
    ],
    donts: [
      'Do not swim out to a panicking person if you can reach with a pole or throw something that floats.',
    ],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/drowning/',
  },
  {
    id: 'snakebite',
    title: 'Snake bite',
    signs: ['Bite marks, pain or swelling', 'Later: drooping eyelids, bleeding, trouble breathing'],
    steps: [
      'Move away from the snake.',
      'Take off rings, bands and anything tight near the bite.',
      'Keep the person completely still. Splint the limb and carry them.',
      'Lay them on the left side, mouth turned down, so the airway stays free.',
      'Go to a hospital that has antivenom as fast as you can. Call ahead.',
      'Watch the breathing all the way. Be ready for CPR.',
    ],
    donts: [
      'Never use a tight tourniquet.',
      'Do not cut, suck or put stones or herbs on it.',
      'Do not try to catch the snake.',
    ],
    source: 'World Health Organization',
    url: 'https://www.who.int/teams/control-of-neglected-tropical-diseases/snakebite-envenoming/treatment',
  },
  {
    id: 'allergy',
    title: 'Severe allergy, stings',
    signs: ['Swollen lips, face or throat', 'Wheezing, trouble breathing', 'Rash, collapse'],
    steps: [
      'Ask for their adrenaline injector and help them use it.',
      'Call emergency help and say "anaphylaxis".',
      'Lay them down with the legs raised. If breathing is hard, let them sit.',
      'No better after 5 minutes: use a second injector if there is one.',
      'If they stop breathing, start CPR.',
    ],
    donts: ['Do not wait to see if it gets better on its own.'],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/anaphylaxis/',
  },
  {
    id: 'altitude',
    title: 'Altitude sickness',
    signs: [
      'Above about 2,500 m: headache, sickness, dizziness, tired',
      'Danger: cannot walk straight, confused, breathless at rest, frothy or bloody spit',
    ],
    steps: [
      'Tell the group. Stop climbing and rest at the same height.',
      'Drink water. A painkiller can help the headache.',
      'Worse, or no better after 1 day: go down 300 to 1,000 m.',
      'Any danger sign: go down at once, day or night, and get medical help.',
    ],
    donts: ['Do not climb higher with symptoms.', 'Do not let them go down alone.'],
    source: 'NHS',
    url: 'https://www.nhs.uk/conditions/altitude-sickness/',
  },
  {
    id: 'choking',
    title: 'Choking',
    signs: ['Cannot speak, cough or breathe', 'Holds the throat'],
    steps: [
      'Ask "Are you choking?" If they can cough, let them cough.',
      'If not: lean them forward and give up to 5 sharp blows between the shoulder blades.',
      'Still blocked: stand behind them and give up to 5 thrusts, inwards and upwards, above the belly button.',
      'Repeat 5 and 5. Call emergency help if it does not clear.',
      'If they become unconscious, start CPR.',
    ],
    donts: ['For a baby the steps are different: no thrusts on the belly.'],
    source: 'St John Ambulance',
    url: 'https://www.sja.org.uk/first-aid-advice/choking/',
  },
];

export const FIRST_AID_CARDS: ReadonlyMap<string, FirstAidCard> = new Map(
  CARDS.map((c) => [c.id, c])
);

/** The field's cards first, then all others, so nothing is ever missing. */
export function orderedFirstAid(first: readonly string[]): FirstAidCard[] {
  const head = first.map((id) => FIRST_AID_CARDS.get(id)).filter((c) => c !== undefined);
  return [...head, ...CARDS.filter((c) => !first.includes(c.id))];
}

/** Always shown with the cards. */
export const FIRST_AID_NOTE =
  'A reminder for people at the scene, not a replacement for a first aid course or a doctor. Call emergency help first when you can.';
