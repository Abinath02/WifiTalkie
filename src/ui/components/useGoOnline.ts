import { useState } from 'react';

import { useEngineStore } from '../../state/useEngineStore';
import { onlineErrorText } from './talkView';

/** Asks for the permissions, then starts the engine and looks for teammates. */
export function useGoOnline(): { goOnline: () => Promise<void>; error: string | null } {
  const [error, setError] = useState<string | null>(null);

  const goOnline = async () => {
    const engine = useEngineStore.getState();
    setError(null);
    if (!engine.permissions.recordAudio) {
      const outcome = await engine.requestRecordAudio();
      if (outcome !== 'granted' && outcome !== 'unavailable') {
        setError('Microphone permission is needed to talk');
        return;
      }
    }
    await engine.requestPostNotifications();
    await engine.requestNearbyWifiDevices();
    await engine.requestLocalNetwork();
    const res = await engine.start();
    if (!res.ok) {
      setError(onlineErrorText(res.reason));
      return;
    }
    const disc = await engine.startDiscovery();
    if (!disc.ok) setError(`Discovery failed (${disc.reason})`);
  };

  return { goOnline, error };
}
