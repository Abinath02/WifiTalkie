/**
 * Phone hub mode, bridge half (ADR-052): a phone stands in for a laptop hub at its site. With a
 * hub's bridge code saved (Settings > Hub bridge) it dials that hub over the internet (mobile
 * data when the site Wi-Fi has no internet) and joins the two sites like two laptop hubs do
 * (ADR-050): team log by resync, presence, and voice/floor tunnelled by the native engine.
 */
import { bytesToUtf8Strict, utf8ToBytes } from '../core/crypto/primitives';
import type { SecretStore } from '../core/identity';

import {
  Bridge,
  parseBridgeCode,
  type BridgeHubStatus,
  type BridgeLinkApi,
  type BridgeTarget,
} from './hubBridge';

export const HUB_BRIDGE_STORE_KEY = 'hubBridge.v1';

export interface PhoneHubState {
  /** The saved bridge code, or null when phone hub mode is off. */
  code: string | null;
  /** The hub it points at. */
  hubPeerIdHex: string | null;
  connected: boolean;
  /** Teammates the other hub reports online at its site. */
  remoteOnline: string[];
}

export interface PhoneHubDeps {
  link: BridgeLinkApi;
  sync: { subscribeLogChanged(l: () => void): () => void; requestSync(id: string): Promise<void> };
  store: SecretStore;
  native: {
    setStaticPeers(peers: BridgeTarget[]): Promise<boolean>;
    setHubLinks(linkIds: string[]): Promise<boolean>;
  };
}

/** Members reached through the bridge, for the roster: the hub itself and the other site. */
export function bridgedMembers(state: PhoneHubState): Map<string, string> {
  const out = new Map<string, string>();
  if (!state.connected || !state.hubPeerIdHex) return out;
  for (const id of state.remoteOnline) out.set(id.toLowerCase(), 'Online via bridge');
  out.set(state.hubPeerIdHex, 'Online · hub link');
  return out;
}

export type SaveCodeResult = { ok: true } | { ok: false; reason: 'INVALID_CODE' | 'OWN_CODE' };

export class PhoneHubService {
  private readonly deps: PhoneHubDeps;
  private readonly bridge: Bridge;
  private code: string | null = null;
  private target: BridgeTarget | null = null;
  private state: PhoneHubState = {
    code: null,
    hubPeerIdHex: null,
    connected: false,
    remoteOnline: [],
  };
  private readonly listeners = new Set<() => void>();
  private started = false;

  public constructor(deps: PhoneHubDeps) {
    this.deps = deps;
    this.bridge = new Bridge({
      link: deps.link,
      sync: deps.sync,
      onChange: () => this.refresh(),
      onHubLinksChanged: (ids) => {
        // Never let the bridge break the link layer: the next hello or drop sets it again.
        Promise.resolve()
          .then(() => deps.native.setHubLinks(ids))
          .catch(() => undefined);
      },
    });
  }

  /** Loads the saved code and starts the bridge. Idempotent. */
  public async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    let saved: string | null = null;
    try {
      const raw = await this.deps.store.get(HUB_BRIDGE_STORE_KEY);
      saved = raw ? bytesToUtf8Strict(raw) : null;
    } catch {
      saved = null;
    }
    const target = saved ? parseBridgeCode(saved) : null;
    this.code = target ? saved : null;
    this.target = target;
    await this.setStaticPeers(target ? [target] : []);
    this.bridge.start();
    this.bridge.setTargets(target ? [target] : []);
    this.refresh();
  }

  /** Saves and dials a hub's bridge code. `ownPeerIdHex` refuses this phone's own code. */
  public async saveCode(text: string, ownPeerIdHex: string | null): Promise<SaveCodeResult> {
    const target = parseBridgeCode(text);
    if (!target) return { ok: false, reason: 'INVALID_CODE' };
    if (ownPeerIdHex && target.peerIdHex === ownPeerIdHex.toLowerCase()) {
      return { ok: false, reason: 'OWN_CODE' };
    }
    const code = text.trim();
    await this.deps.store.set(HUB_BRIDGE_STORE_KEY, utf8ToBytes(code));
    this.code = code;
    this.target = target;
    await this.setStaticPeers([target]);
    this.bridge.setTargets([target]);
    this.refresh();
    return { ok: true };
  }

  /** Turns phone hub mode off. A link that is up stays until it drops; it is not redialled. */
  public async clearCode(): Promise<void> {
    await this.deps.store.delete(HUB_BRIDGE_STORE_KEY);
    this.code = null;
    this.target = null;
    await this.setStaticPeers([]);
    this.bridge.setTargets([]);
    this.refresh();
  }

  public getState(): PhoneHubState {
    return this.state;
  }

  /** Every hub link (for the web console's bridge list). */
  public bridgeStatus(): BridgeHubStatus[] {
    return this.bridge.status();
  }

  /** Teammates online at the other site, for the Members roster. */
  public remoteOnline(): Set<string> {
    return this.bridge.remoteOnline();
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public stop(): void {
    this.bridge.stop();
    this.started = false;
  }

  private async setStaticPeers(peers: BridgeTarget[]): Promise<void> {
    try {
      await this.deps.native.setStaticPeers(peers);
    } catch {
      // No native engine (tests, web): dialling fails with PEER_NOT_FOUND and is retried.
    }
  }

  private refresh(): void {
    const row = this.target
      ? this.bridge.status().find((s) => s.peerIdHex === this.target?.peerIdHex)
      : undefined;
    const next: PhoneHubState = {
      code: this.code,
      hubPeerIdHex: this.target?.peerIdHex ?? null,
      connected: !!row?.connected,
      remoteOnline: row ? [...row.remoteOnline] : [],
    };
    const same =
      next.code === this.state.code &&
      next.connected === this.state.connected &&
      next.hubPeerIdHex === this.state.hubPeerIdHex &&
      next.remoteOnline.join(',') === this.state.remoteOnline.join(',');
    if (same) return;
    this.state = next;
    for (const l of this.listeners) l();
  }
}
