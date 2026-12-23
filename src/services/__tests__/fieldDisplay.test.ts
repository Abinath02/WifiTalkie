import { encodeFieldText } from '../../core/fields';
import type { PublicTimelineMessage } from '../chat';
import { toConsoleMessage } from '../consoleData';
import { buildMessageAlert } from '../messageNotifier';

const m: PublicTimelineMessage = {
  roomId: 1,
  authorPeerId: 'aabbccdd',
  authorName: 'Boss',
  isSelf: false,
  seq: 1,
  claimedAt: 1,
  text: encodeFieldText({ kind: 'roll', id: '0a1b2c3d' }),
  entryHashPrefix: 'h1',
};

it('notifications and the web console show a roll call without its marker line', () => {
  expect(buildMessageAlert(1, 1, m).text).toBe('📋 Roll call: check in now');
  expect(toConsoleMessage(m, 'Me')).toMatchObject({
    kind: 'text',
    text: '📋 Roll call: check in now',
  });
});
