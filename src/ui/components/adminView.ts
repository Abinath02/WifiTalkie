import { fieldProfile } from '../../core/fields';
import type { MemberRoleValue } from '../../core/identity';
import type { AccountRecord } from '../../services/accounts';
import type { PublicMember } from '../../services/chat';
import type { EnginePeerSnapshot } from '../../services/engine';
import { roleLabel } from '../../services/link';

export type AccountStatus =
  /** Linked right now. */
  | 'online'
  /** Used before. */
  | 'active'
  /** The card was not used yet and still works. */
  | 'waiting'
  /** Never used, and the card is too old. */
  | 'expired';

export interface AccountRow {
  peerIdHex: string;
  name: string;
  /** Null for a member who joined with codes. */
  username: string | null;
  role: MemberRoleValue;
  /** "Mining · Member". */
  detail: string;
  status: AccountStatus;
  statusText: string;
}

export interface AdminView {
  rows: AccountRow[];
  tiles: { id: string; label: string; value: number; alert: boolean }[];
}

/** "2 days", "5 hours", "1 hour": how long a card still works. */
export function cardTimeLeft(expiresAt: number, nowSec: number): string {
  const hours = Math.max(1, Math.ceil((expiresAt - nowSec) / 3600));
  if (hours < 48) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  return `${Math.floor(hours / 24)} days`;
}

const ORDER: Record<AccountStatus, number> = { waiting: 0, expired: 1, online: 2, active: 3 };

/** The admin dashboard's list: this phone's accounts and the members who came another way. */
export function deriveAdminView(input: {
  accounts: readonly AccountRecord[];
  members: readonly PublicMember[];
  peers: readonly EnginePeerSnapshot[];
  engineRunning: boolean;
  needHelp: number;
  nowSec: number;
}): AdminView {
  const { accounts, members, peers, engineRunning, needHelp, nowSec } = input;
  const online = new Set(
    engineRunning ? peers.filter((p) => p.linkOpen ?? p.authenticated).map((p) => p.peerIdHex) : []
  );
  const known = new Set(accounts.map((a) => a.peerIdHex));
  const rows: AccountRow[] = accounts.map((a) => {
    const status: AccountStatus = online.has(a.peerIdHex)
      ? 'online'
      : a.seenAt !== null
        ? 'active'
        : nowSec > a.expiresAt
          ? 'expired'
          : 'waiting';
    const statusText = {
      online: 'Online',
      active: 'In use',
      waiting: `Card not used, ${cardTimeLeft(a.expiresAt, nowSec)} left`,
      expired: 'Card too old',
    }[status];
    return {
      peerIdHex: a.peerIdHex,
      name: a.name,
      username: a.username,
      role: a.role,
      detail: `${fieldProfile(a.field).name} · ${roleLabel(a.role)}`,
      status,
      statusText,
    };
  });
  for (const m of members) {
    if (m.isSelf || known.has(m.peerIdHex)) continue;
    const isOnline = online.has(m.peerIdHex);
    rows.push({
      peerIdHex: m.peerIdHex,
      name: m.name,
      username: null,
      role: m.role,
      detail: `Joined with codes · ${roleLabel(m.role)}`,
      status: isOnline ? 'online' : 'active',
      statusText: isOnline ? 'Online' : 'In use',
    });
  }
  rows.sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name));
  const count = (...s: AccountStatus[]) => rows.filter((r) => s.includes(r.status)).length;
  const unused = count('waiting', 'expired');
  return {
    rows,
    tiles: [
      { id: 'people', label: 'People', value: rows.length, alert: false },
      { id: 'online', label: 'Online', value: count('online'), alert: false },
      { id: 'unused', label: 'Card not used', value: unused, alert: unused > 0 },
      { id: 'help', label: 'Need help or late', value: needHelp, alert: needHelp > 0 },
    ],
  };
}

/** The message that goes with a shared card. The password is left out on purpose. */
export function cardMessage(teamName: string, username: string, card: string): string {
  return `WifiTalkie login for ${teamName}\nUsername: ${username}\nOpen the app, tap "Log in" and paste this card:\n${card}`;
}

/** Finds the card in a pasted message like the one above. */
export function findCard(text: string): string {
  return /WTACC1:[A-Za-z0-9_-]+/.exec(text)?.[0] ?? text.trim();
}
