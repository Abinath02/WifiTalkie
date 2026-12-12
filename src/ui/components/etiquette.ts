/**
 * Radio etiquette guide (ADR-041): short, practical rules for a push-to-talk team. Static
 * content, shown in Settings.
 */
export interface EtiquetteTopic {
  id: string;
  title: string;
  points: string[];
}

export const ETIQUETTE_TOPICS: readonly EtiquetteTopic[] = [
  {
    id: 'before',
    title: 'Before you talk',
    points: [
      'Listen first. If someone is talking, wait: the app gives you a busy tone if you press now.',
      'Know what you will say before you press. Silence on air blocks everyone else.',
      'Press, wait for the talk tone, then speak. Words said before the tone are lost.',
    ],
  },
  {
    id: 'calling',
    title: 'Calling someone',
    points: [
      'Say who you are calling, then who you are: "Unit-3, this is Cmdr-1."',
      'Wait for them to answer before you pass the message.',
      'Use the names shown in the app so everyone knows who is who.',
    ],
  },
  {
    id: 'talking',
    title: 'While you talk',
    points: [
      'Keep it short: one idea per press. Release so others can answer.',
      'Speak at a normal volume, a hand-width from the phone. Shouting distorts.',
      'Say "over" when you expect a reply, and "out" when the conversation is finished.',
      'Spell hard words or numbers slowly; repeat key numbers back to confirm.',
    ],
  },
  {
    id: 'words',
    title: 'Useful words',
    points: [
      '"Copy" – I heard and understood you.',
      '"Say again" – please repeat your last message.',
      '"Stand by" – wait, I will come back to you.',
      '"Affirmative" / "Negative" – yes / no, clearer than the short words.',
    ],
  },
  {
    id: 'emergency',
    title: 'Emergencies',
    points: [
      'An emergency call has priority. Everyone else stops talking until it is handled.',
      'Start with "Emergency, emergency, emergency", then who you are, where you are, and what you need.',
      'If you hear an emergency call, do not talk over it. Answer only if you can help.',
    ],
  },
  {
    id: 'channels',
    title: 'Channels and chat',
    points: [
      'Stay on your team channel unless told to switch. Say so on the channel before you move.',
      'Use chat for long details (addresses, lists), and voice for anything urgent.',
      'Do not share invite or backup codes on air or in chat.',
    ],
  },
];
