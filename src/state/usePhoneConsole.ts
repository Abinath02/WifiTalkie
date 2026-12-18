import { useSyncExternalStore } from 'react';

import type { PhoneConsoleState } from '../services/phoneConsole';
import { phoneConsoleService } from '../services/phoneConsoleInstance';

const subscribe = (listener: () => void) => phoneConsoleService.subscribe(listener);
const getSnapshot = () => phoneConsoleService.getState();

/** Phone-served web console (ADR-053): switched on, running, where. Never the PIN. */
export function usePhoneConsoleState(): PhoneConsoleState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
