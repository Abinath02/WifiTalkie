import { isNewerEpoch } from '../core/crypto';
import { KEYGRANT_SIZE, inspectKeyGrant } from '../core/identity';
import type { IdentityResult, PublicIdentityState } from '../core/identity';
import { createLogger, type Logger } from '../core/logger';
import { bytesToHex } from '../core/protocol';
import type { EngineNetActionResult } from './engine';
import {
  LinkChannel,
  type LinkChannelListener,
  type LinkChannelValue,
  type LinkLifecycleEvent,
} from './link';

/** KEYS channel body: version(1) | count(1) | count x KeyGrant(214). */
export const KEYS_MSG_VERSION = 1;
export const KEYS_MSG_MAX_GRANTS = 250;

/** Narrow view of LinkService that key distribution needs (easy to fake in tests). */
export interface KeyDistTransport {
  subscribeChannel(channel: LinkChannelValue, listener: LinkChannelListener): () => void;
  subscribeLifecycle(listener: (event: LinkLifecycleEvent) => void): () => void;
  sendChannelMessage(
    linkId: string,
    channel: LinkChannelValue,
    body: Uint8Array
  ): Promise<EngineNetActionResult>;
  getEstablishedLinks(): { linkId: string; peerIdHex: string }[];
  /** Re-pushes every held room key epoch to the native engine. */
  refreshRoomKeys(): Promise<EngineNetActionResult>;
}

/** Narrow view of IdentityService. */
export interface KeyDistIdentity {
  getPublicState(): Promise<IdentityResult<PublicIdentityState>>;
  getPinnedRootPub(): Promise<IdentityResult<Uint8Array | null>>;
  createCurrentKeyGrants(
    recipientCerts: readonly Uint8Array[]
  ): Promise<IdentityResult<Uint8Array[]>>;
  rotateAllRoomKeys(
    recipientCerts: readonly Uint8Array[]
  ): Promise<
    IdentityResult<{ rooms: { roomId: number; keyEpoch: number }[]; grants: Uint8Array[] }>
  >;
  acceptKeyGrant(
    bytes: Uint8Array
  ): Promise<IdentityResult<{ changed: boolean; roomId: number; keyEpoch: number }>>;
  /** Admin: adds a channel with a fresh key (ADR-038). */
  createRoom(): Promise<IdentityResult<{ roomId: number; keyEpoch: number }>>;
}

/** Narrow view of ChatService: the verified, non-revoked roster. */
export interface KeyDistChat {
  getMemberCertBytes(): Promise<Uint8Array[]>;
}

export interface KeyDistDeps {
  link: KeyDistTransport;
  identity: KeyDistIdentity;
  chat: KeyDistChat;
  logger?: Logger;
}

export interface PublicKeyDistState {
  /** Grants held for relaying to other teammates. */
  mailboxSize: number;
  grantsAccepted: number;
  grantsRelayed: number;
  grantsRejected: number;
  lastRotation: { rooms: { roomId: number; keyEpoch: number }[]; atMs: number } | null;
}

interface MailboxEntry {
  keyEpoch: number;
  recipientHex: string;
  bytes: Uint8Array;
}

export function encodeKeysMessage(grants: readonly Uint8Array[]): Uint8Array {
  if (grants.length > KEYS_MSG_MAX_GRANTS) {
    throw new RangeError(`at most ${KEYS_MSG_MAX_GRANTS} grants per message`);
  }
  const out = new Uint8Array(2 + grants.length * KEYGRANT_SIZE);
  out[0] = KEYS_MSG_VERSION;
  out[1] = grants.length;
  grants.forEach((g, i) => {
    if (g.byteLength !== KEYGRANT_SIZE) {
      throw new RangeError('KeyGrant must be 214 bytes');
    }
    out.set(g, 2 + i * KEYGRANT_SIZE);
  });
  return out;
}

/** Splits a KEYS body into grants; null when malformed. Never throws. */
export function decodeKeysMessage(body: Uint8Array): Uint8Array[] | null {
  if (body.byteLength < 2 || body[0] !== KEYS_MSG_VERSION) {
    return null;
  }
  const count = body[1];
  if (body.byteLength !== 2 + count * KEYGRANT_SIZE) {
    return null;
  }
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(body.slice(2 + i * KEYGRANT_SIZE, 2 + (i + 1) * KEYGRANT_SIZE));
  }
  return out;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * ADR-036: delivers rotated room keys without touching the chat log.
 * - KeyGrants are root-signed and encrypted to one recipient, so any teammate may hold and
 *   relay them; only the recipient can open one.
 * - Every phone keeps a small in-memory mailbox (latest epoch per room + recipient). On every
 *   new link it sends the whole mailbox; a newly learned grant is forwarded to every other link.
 * - The admin refills the mailbox with current-epoch grants for the whole roster when a link
 *   comes up (so restarts lose nothing), and rotates every room key on request.
 * - A grant addressed to this device is accepted into the keyring and pushed to the engine.
 */
export class KeyDistributionService {
  private readonly link: KeyDistTransport;
  private readonly identity: KeyDistIdentity;
  private readonly chat: KeyDistChat;
  private readonly logger: Logger;

  private readonly mailbox = new Map<string, MailboxEntry>();
  private readonly unsubs: (() => void)[] = [];
  private readonly listeners = new Set<(s: PublicKeyDistState) => void>();
  private queue: Promise<void> = Promise.resolve();
  private adminGrantsSignature: string | null = null;
  private started = false;
  private grantsAccepted = 0;
  private grantsRelayed = 0;
  private grantsRejected = 0;
  private lastRotation: PublicKeyDistState['lastRotation'] = null;

  public constructor(deps: KeyDistDeps) {
    this.link = deps.link;
    this.identity = deps.identity;
    this.chat = deps.chat;
    this.logger = deps.logger ?? createLogger('services/keyDist');
  }

  public start(): void {
    if (this.started) {
      return;
    }
    this.started = true;
    this.unsubs.push(
      this.link.subscribeChannel(LinkChannel.KEYS, (linkId, body) =>
        this.enqueue(() => this.onKeysMessage(linkId, body))
      )
    );
    this.unsubs.push(
      this.link.subscribeLifecycle((e) => {
        if (e.type === 'established') {
          this.enqueue(() => this.onLinkUp(e.linkId));
        }
      })
    );
    for (const l of this.link.getEstablishedLinks()) {
      this.enqueue(() => this.onLinkUp(l.linkId));
    }
  }

  public stop(): void {
    for (const u of this.unsubs.splice(0)) {
      u();
    }
    this.started = false;
  }

  public subscribe(listener: (s: PublicKeyDistState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getPublicState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public getPublicState(): PublicKeyDistState {
    return {
      mailboxSize: this.mailbox.size,
      grantsAccepted: this.grantsAccepted,
      grantsRelayed: this.grantsRelayed,
      grantsRejected: this.grantsRejected,
      lastRotation: this.lastRotation,
    };
  }

  /** Resolves once every queued message / link-up has been handled (tests). */
  public whenIdle(): Promise<void> {
    return this.queue;
  }

  /**
   * Admin-only: rotates every room key, switches this phone's engine to the new epoch and
   * sends the new grants to every connected teammate. Resolves the new epochs.
   */
  public rotateNow(): Promise<IdentityResult<{ roomId: number; keyEpoch: number }[]>> {
    return new Promise((resolve) => {
      this.enqueue(async () => {
        resolve(await this.rotateOnQueue());
      });
    });
  }

  private async rotateOnQueue(): Promise<IdentityResult<{ roomId: number; keyEpoch: number }[]>> {
    const certs = await this.chat.getMemberCertBytes();
    const res = await this.identity.rotateAllRoomKeys(certs);
    if (!res.ok) {
      return res;
    }
    const root = await this.rootPub();
    if (root !== null) {
      for (const g of res.value.grants) {
        this.storeInMailbox(g, root);
      }
    }
    this.adminGrantsSignature = null;
    await this.link.refreshRoomKeys();
    this.lastRotation = { rooms: res.value.rooms, atMs: Date.now() };
    this.logger.info('Rotated room keys', {
      rooms: res.value.rooms,
      grants: res.value.grants.length,
    });
    for (const l of this.link.getEstablishedLinks()) {
      await this.sendGrants(l.linkId, res.value.grants);
    }
    this.emit();
    return { ok: true, value: res.value.rooms };
  }

  /**
   * Admin-only (ADR-038): adds a channel, pushes its key to this phone's engine and sends its
   * grants to every connected teammate (others get them from the mailbox on their next link).
   */
  public addChannelNow(): Promise<IdentityResult<{ roomId: number; keyEpoch: number }>> {
    return new Promise((resolve) => {
      this.enqueue(async () => {
        resolve(await this.addChannelOnQueue());
      });
    });
  }

  private async addChannelOnQueue(): Promise<IdentityResult<{ roomId: number; keyEpoch: number }>> {
    const created = await this.identity.createRoom();
    if (!created.ok) {
      return created;
    }
    const { roomId } = created.value;
    const certs = await this.chat.getMemberCertBytes();
    const grantsRes = await this.identity.createCurrentKeyGrants(certs);
    const root = await this.rootPub();
    const fresh: Uint8Array[] = [];
    if (grantsRes.ok && root !== null) {
      for (const g of grantsRes.value) {
        const info = inspectKeyGrant(g, root);
        if (info.ok && info.roomId === roomId && this.storeInspected(g, info)) {
          fresh.push(g);
        }
      }
    }
    this.adminGrantsSignature = null;
    await this.link.refreshRoomKeys();
    this.logger.info('Added channel', { roomId, grants: fresh.length });
    for (const l of this.link.getEstablishedLinks()) {
      await this.sendGrants(l.linkId, fresh);
    }
    this.emit();
    return created;
  }

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((err: unknown) => {
      this.logger.warn('Key distribution task failed', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    });
  }

  private async rootPub(): Promise<Uint8Array | null> {
    const res = await this.identity.getPinnedRootPub();
    return res.ok ? res.value : null;
  }

  /** Keeps `grant` if it verifies and is newer than what is held. Returns true if stored. */
  private storeInMailbox(grant: Uint8Array, rootPub: Uint8Array): boolean {
    const info = inspectKeyGrant(grant, rootPub);
    return info.ok ? this.storeInspected(grant, info) : false;
  }

  private storeInspected(
    grant: Uint8Array,
    info: { roomId: number; keyEpoch: number; recipientPeerId: Uint8Array }
  ): boolean {
    const recipientHex = bytesToHex(info.recipientPeerId);
    const key = `${info.roomId}:${recipientHex}`;
    const held = this.mailbox.get(key);
    if (held !== undefined) {
      if (sameBytes(held.bytes, grant)) {
        return false;
      }
      if (held.keyEpoch === info.keyEpoch || !isNewerEpoch(info.keyEpoch, held.keyEpoch)) {
        return false;
      }
    }
    this.mailbox.set(key, { keyEpoch: info.keyEpoch, recipientHex, bytes: grant.slice() });
    return true;
  }

  /** Admin: make sure the mailbox holds current-epoch grants for the whole roster. */
  private async refillAdminGrants(pub: PublicIdentityState, rootPub: Uint8Array): Promise<void> {
    const certs = await this.chat.getMemberCertBytes();
    const signature =
      pub.rooms.map((r) => `${r.roomId}:${r.epoch}`).join(',') +
      '|' +
      certs
        .map((c) => bytesToHex(c))
        .sort()
        .join(',');
    if (signature === this.adminGrantsSignature) {
      return;
    }
    const res = await this.identity.createCurrentKeyGrants(certs);
    if (!res.ok) {
      return;
    }
    for (const g of res.value) {
      this.storeInMailbox(g, rootPub);
    }
    this.adminGrantsSignature = signature;
  }

  private async onLinkUp(linkId: string): Promise<void> {
    const pubRes = await this.identity.getPublicState();
    if (!pubRes.ok || pubRes.value.status === 'none') {
      return;
    }
    const root = await this.rootPub();
    if (root === null) {
      return;
    }
    if (pubRes.value.status === 'admin') {
      await this.refillAdminGrants(pubRes.value, root);
    }
    const all = Array.from(this.mailbox.values()).map((e) => e.bytes);
    await this.sendGrants(linkId, all);
    this.emit();
  }

  private async sendGrants(linkId: string, grants: readonly Uint8Array[]): Promise<void> {
    for (let i = 0; i < grants.length; i += KEYS_MSG_MAX_GRANTS) {
      const chunk = grants.slice(i, i + KEYS_MSG_MAX_GRANTS);
      const res = await this.link.sendChannelMessage(
        linkId,
        LinkChannel.KEYS,
        encodeKeysMessage(chunk)
      );
      if (!res.ok) {
        return;
      }
    }
  }

  private async onKeysMessage(linkId: string, body: Uint8Array): Promise<void> {
    const grants = decodeKeysMessage(body);
    if (grants === null) {
      this.grantsRejected += 1;
      this.emit();
      return;
    }
    const pubRes = await this.identity.getPublicState();
    const root = await this.rootPub();
    if (!pubRes.ok || pubRes.value.status === 'none' || root === null) {
      return;
    }
    const selfHex = pubRes.value.devicePeerId?.toLowerCase() ?? null;
    let keysChanged = false;
    const fresh: Uint8Array[] = [];
    for (const grant of grants) {
      const info = inspectKeyGrant(grant, root);
      if (!info.ok) {
        this.grantsRejected += 1;
        continue;
      }
      if (bytesToHex(info.recipientPeerId) === selfHex) {
        const res = await this.identity.acceptKeyGrant(grant);
        if (!res.ok) {
          this.grantsRejected += 1;
          continue;
        }
        if (res.value.changed) {
          keysChanged = true;
          this.grantsAccepted += 1;
        }
        continue;
      }
      if (this.storeInspected(grant, info)) {
        fresh.push(grant);
      }
    }
    if (keysChanged) {
      await this.link.refreshRoomKeys();
    }
    if (fresh.length > 0) {
      for (const l of this.link.getEstablishedLinks()) {
        if (l.linkId !== linkId) {
          this.grantsRelayed += fresh.length;
          await this.sendGrants(l.linkId, fresh);
        }
      }
    }
    this.emit();
  }

  private emit(): void {
    const s = this.getPublicState();
    for (const l of this.listeners) {
      try {
        l(s);
      } catch {
        // Isolate subscriber errors
      }
    }
  }
}
