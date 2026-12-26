import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  canEndEvacuation,
  deriveHeadcount,
  isLate,
  jobForSelf,
  tripBoard,
  type Casualty,
  type Danger,
  type FieldMember,
  type Headcount,
  type Job,
  type RollCall,
  type Supply,
  type Trip,
  type TripBoard,
} from '../../core/fields';
import { fieldWatcher } from '../../services/linkSyncInstance';
import { useEngineStore } from '../../state/useEngineStore';
import { useFieldStore } from '../../state/useFieldStore';
import { useIdentityStore } from '../../state/useIdentityStore';
import { fieldPrompt, type FieldPrompt } from './fieldView';

export interface FieldActions {
  hasTeam: boolean;
  canLead: boolean;
  headcount: Headcount;
  /** A running roll call or evacuation. */
  roll: RollCall | null;
  canEndEvacuation: boolean;
  board: TripBoard;
  ownTrip: Trip | null;
  dangers: readonly Danger[];
  jobs: readonly Job[];
  supplies: readonly Supply[];
  /** Hurt people the team looks after (ADR-070). */
  hurt: readonly Casualty[];
  /** A job this person should answer now (ADR-067). */
  askedJob: Job | null;
  members: readonly FieldMember[];
  prompt: FieldPrompt;
  /** The team checks in regularly and this person has not left yet. */
  canLeave: boolean;
  nowSec: number;
  busy: boolean;
  error: string | null;
  run: (action: () => Promise<string | null>) => Promise<boolean>;
}

/** Roll call and check-in state for a screen, re-evaluated every 20 s (ADR-061). */
export function useFieldActions(): FieldActions {
  const hasTeam = useIdentityStore(
    (s) => s.publicState !== null && s.publicState.status !== 'none'
  );
  const online = useEngineStore((s) => s.state === 'RUNNING');
  const status = useFieldStore((s) => s.status);
  const members = useFieldStore((s) => s.members);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const id = setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 20_000);
    return () => clearInterval(id);
  }, []);

  // The team may have changed since the last message.
  useEffect(() => void fieldWatcher.refresh(), [hasTeam]);

  const checkInMin = status.site?.site.checkInMin ?? 0;
  const headcount = useMemo(
    () => deriveHeadcount(status, members, checkInMin, nowSec),
    [status, members, checkInMin, nowSec]
  );
  const board = useMemo(() => tripBoard(status.trips, nowSec), [status.trips, nowSec]);
  const ownTrip = status.trips.find((t) => t.isSelf) ?? null;
  const self = members.find((m) => m.isSelf);
  const selfKey = self?.peerIdHex.toLowerCase() ?? '';
  const last = status.lastCheckIn.get(selfKey);
  const prompt = !hasTeam
    ? null
    : fieldPrompt({
        roll:
          status.roll === null
            ? null
            : { startedBy: status.roll.startedBy, answered: status.roll.answers.has(selfKey) },
        lateTrip: ownTrip !== null && isLate(ownTrip, nowSec) ? ownTrip : null,
        sinceCheckInSec: last === undefined ? null : nowSec - last.at,
        offDuty: last?.state === 'off',
        checkInMin,
        online,
      });

  const run = useCallback(async (action: () => Promise<string | null>) => {
    setBusy(true);
    setError(null);
    let message: string | null;
    try {
      message = await action();
    } catch {
      message = 'Could not send. Try again.';
    }
    setNowSec(Math.floor(Date.now() / 1000));
    setBusy(false);
    setError(message);
    return message === null;
  }, []);

  return {
    hasTeam,
    canLead: self?.leads === true,
    headcount,
    roll: status.roll,
    canEndEvacuation: status.roll !== null && canEndEvacuation(status.roll, members),
    board,
    ownTrip,
    dangers: status.dangers,
    jobs: status.jobs,
    supplies: status.supplies,
    hurt: status.hurt,
    askedJob: !hasTeam || last?.state === 'off' ? null : jobForSelf(status.jobs, selfKey),
    members,
    prompt,
    canLeave: hasTeam && checkInMin > 0 && last?.state !== 'off',
    nowSec,
    busy,
    error,
    run,
  };
}
