import { useSyncExternalStore } from 'react';

import { phoneHubService } from '../services/linkSyncInstance';
import type { PhoneHubState } from '../services/phoneHub';

const subscribe = (listener: () => void) => phoneHubService.subscribe(listener);
const getSnapshot = () => phoneHubService.getState();

/** Phone hub mode state (ADR-052): saved bridge code, link up, teammates at the other site. */
export function usePhoneHubState(): PhoneHubState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
