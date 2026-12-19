import { useRef } from 'react';
import { Platform } from 'react-native';

/** If iOS never reports the sheet as gone, the action runs anyway. */
export const SHEET_GONE_FALLBACK_MS = 1_500;

/**
 * Runs an action that opens a system picker from a bottom sheet (`Modal`). iOS cannot show a
 * picker while the sheet is still sliding away, so there the action waits for `onDismiss`.
 */
export function useAfterSheet(): {
  afterClose: (action: () => void) => void;
  onDismiss: () => void;
} {
  const waiting = useRef<(() => void) | null>(null);

  const onDismiss = () => {
    const action = waiting.current;
    waiting.current = null;
    action?.();
  };

  const afterClose = (action: () => void) => {
    if (Platform.OS !== 'ios') {
      action();
      return;
    }
    waiting.current = action;
    setTimeout(() => {
      if (waiting.current === action) onDismiss();
    }, SHEET_GONE_FALLBACK_MS);
  };

  return { afterClose, onDismiss };
}
