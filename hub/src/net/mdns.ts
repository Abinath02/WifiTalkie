/**
 * Small mDNS responder + browser for the `_wifitalkie._tcp` service (RFC 6762 / 6763 subset).
 *
 * - Advertises the hub: PTR + SRV + TXT + A, announced twice at start, goodbye (TTL 0) at stop.
 * - Browses: periodic PTR queries, caches answers by TTL, asks for missing SRV/TXT/A,
 *   and reports resolved peers (instance -> TXT record + IPv4) whenever the set changes.
 * No probing / conflict resolution: the instance name carries 6 random hex chars, like the phones.
 */
import { createSocket, type Socket } from 'node:dgram';

import {
  decodeDnsMessage,
  DnsType,
  encodeDnsMessage,
  sameName,
  type DnsMessage,
  type DnsQuestion,
  type DnsRecord,
} from './dnsPacket';
import { decodeDiscoveryTxt, SERVICE_TYPE, type DiscoveryRecord } from './discovery';

export const MDNS_ADDRESS = '224.0.0.251';
export const MDNS_PORT = 5353;
const SERVICES_META = '_services._dns-sd._udp.local';
const HOST_TTL_SEC = 120;
const OTHER_TTL_SEC = 4500;
const BROWSE_INTERVAL_MS = 15_000;
const SWEEP_INTERVAL_MS = 2_000;
const RESOLVE_RETRY_MS = 1_000;

export interface MdnsTransport {
  send(buf: Uint8Array, port: number, address: string): void;
  onMessage(cb: (buf: Uint8Array, from: { address: string; port: number }) => void): void;
  close(): void;
}

export interface MdnsPeer {
  instance: string;
  ip: string;
  record: DiscoveryRecord;
}

export interface MdnsAdvert {
  instance: string; // e.g. wt-hub-1a2b3c (no service suffix)
  host: string; // e.g. wt-hub-1a2b3c (no .local)
  ip: string;
  port: number;
  txt: Map<string, Uint8Array>;
}

export interface MdnsOptions {
  transport: MdnsTransport;
  nowMs?: () => number;
  log?: (msg: string) => void;
}

interface Cached<T> {
  value: T;
  expiresMs: number;
}

/** Opens a UDP socket joined to the mDNS group on one IPv4 interface. */
export async function openMdnsSocket(interfaceIp: string): Promise<MdnsTransport> {
  const sock: Socket = createSocket({ type: 'udp4', reuseAddr: true });
  await new Promise<void>((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(MDNS_PORT, () => {
      sock.off('error', reject);
      resolve();
    });
  });
  sock.addMembership(MDNS_ADDRESS, interfaceIp);
  sock.setMulticastInterface(interfaceIp);
  sock.setMulticastTTL(255);
  sock.setMulticastLoopback(true);
  sock.on('error', () => undefined);
  return {
    send(buf, port, address) {
      sock.send(buf, port, address);
    },
    onMessage(cb) {
      sock.on('message', (msg, rinfo) =>
        cb(new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength), rinfo)
      );
    },
    close() {
      try {
        sock.close();
      } catch {
        // already closed
      }
    },
  };
}

export class MdnsService {
  private readonly transport: MdnsTransport;
  private readonly nowMs: () => number;
  private readonly log: (msg: string) => void;
  private advert: MdnsAdvert | null = null;
  private browsing = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private readonly ptr = new Map<string, Cached<true>>(); // instance FQDN
  private readonly srv = new Map<string, Cached<{ port: number; target: string }>>();
  private readonly txt = new Map<string, Cached<Map<string, Uint8Array | null>>>();
  private readonly addr = new Map<string, Cached<string>>(); // host FQDN (lowercase) -> IPv4
  private readonly lastResolveAsk = new Map<string, number>();
  private readonly listeners = new Set<(peers: MdnsPeer[]) => void>();
  private lastPeersKey = '';

  public constructor(opts: MdnsOptions) {
    this.transport = opts.transport;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.log = opts.log ?? (() => undefined);
    this.transport.onMessage((buf, from) => this.onPacket(buf, from));
  }

  public onPeers(listener: (peers: MdnsPeer[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public peers(): MdnsPeer[] {
    const now = this.nowMs();
    const out: MdnsPeer[] = [];
    for (const [inst, p] of this.ptr) {
      if (p.expiresMs <= now) continue;
      if (this.advert && sameName(inst, this.ownInstanceFqdn())) continue;
      const s = this.srv.get(inst.toLowerCase());
      const t = this.txt.get(inst.toLowerCase());
      if (!s || !t || s.expiresMs <= now || t.expiresMs <= now) continue;
      const a = this.addr.get(s.value.target.toLowerCase());
      if (!a || a.expiresMs <= now) continue;
      const record = decodeDiscoveryTxt(t.value);
      if (record === null) continue;
      out.push({ instance: inst, ip: a.value, record });
    }
    return out.sort((x, y) => x.record.peerIdHex.localeCompare(y.record.peerIdHex));
  }

  public advertise(advert: MdnsAdvert): void {
    this.advert = advert;
    const announce = () => {
      if (this.advert === advert) this.sendResponse(this.ownRecords(false), [], MDNS_ADDRESS);
    };
    announce();
    this.timers.push(setTimeout(announce, 1_000) as unknown as ReturnType<typeof setInterval>);
    this.log(`mdns: advertising ${advert.instance} on ${advert.ip}:${advert.port}`);
  }

  public unadvertise(): void {
    if (!this.advert) return;
    this.sendResponse(this.ownRecords(true), [], MDNS_ADDRESS);
    this.advert = null;
  }

  public startBrowsing(): void {
    if (this.browsing) return;
    this.browsing = true;
    const query = () => this.sendQuery([{ name: SERVICE_TYPE, type: DnsType.PTR, unicast: false }]);
    query();
    this.timers.push(setTimeout(query, 1_000) as unknown as ReturnType<typeof setInterval>);
    this.timers.push(setInterval(query, BROWSE_INTERVAL_MS));
    this.timers.push(setInterval(() => this.sweep(), SWEEP_INTERVAL_MS));
  }

  public stop(): void {
    this.unadvertise();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.browsing = false;
    this.transport.close();
  }

  private ownInstanceFqdn(): string {
    return `${this.advert!.instance}.${SERVICE_TYPE}`;
  }

  private ownHostFqdn(): string {
    return `${this.advert!.host}.local`;
  }

  private ownRecords(goodbye: boolean): DnsRecord[] {
    const a = this.advert!;
    const ttl = (t: number) => (goodbye ? 0 : t);
    return [
      {
        name: SERVICE_TYPE,
        type: DnsType.PTR,
        ttl: ttl(OTHER_TTL_SEC),
        flush: false,
        data: this.ownInstanceFqdn(),
      },
      {
        name: this.ownInstanceFqdn(),
        type: DnsType.SRV,
        ttl: ttl(HOST_TTL_SEC),
        flush: true,
        data: { priority: 0, weight: 0, port: a.port, target: this.ownHostFqdn() },
      },
      {
        name: this.ownInstanceFqdn(),
        type: DnsType.TXT,
        ttl: ttl(OTHER_TTL_SEC),
        flush: true,
        data: a.txt,
      },
      {
        name: this.ownHostFqdn(),
        type: DnsType.A,
        ttl: ttl(HOST_TTL_SEC),
        flush: true,
        data: a.ip,
      },
    ];
  }

  private sendQuery(questions: DnsQuestion[]): void {
    this.send(
      { id: 0, response: false, questions, answers: [], additionals: [] },
      MDNS_PORT,
      MDNS_ADDRESS
    );
  }

  private sendResponse(
    answers: DnsRecord[],
    additionals: DnsRecord[],
    address: string,
    port = MDNS_PORT,
    id = 0,
    questions: DnsQuestion[] = []
  ): void {
    if (answers.length === 0) return;
    this.send({ id, response: true, questions, answers, additionals }, port, address);
  }

  private send(msg: DnsMessage, port: number, address: string): void {
    try {
      this.transport.send(encodeDnsMessage(msg), port, address);
    } catch (err) {
      this.log(`mdns: send failed ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private onPacket(buf: Uint8Array, from: { address: string; port: number }): void {
    const msg = decodeDnsMessage(buf);
    if (msg === null) return;
    if (msg.response) {
      this.ingest([...msg.answers, ...msg.additionals]);
    } else if (this.advert) {
      this.answer(msg, from);
    }
  }

  private answer(msg: DnsMessage, from: { address: string; port: number }): void {
    const own = this.ownRecords(false);
    const [ptrRec, srvRec, txtRec, aRec] = own;
    const answers: DnsRecord[] = [];
    const add = (r: DnsRecord) => {
      if (!answers.includes(r)) answers.push(r);
    };
    let unicast = from.port !== MDNS_PORT;
    for (const q of msg.questions) {
      const any = q.type === DnsType.ANY;
      if (sameName(q.name, SERVICE_TYPE) && (any || q.type === DnsType.PTR)) add(ptrRec);
      else if (sameName(q.name, SERVICES_META) && (any || q.type === DnsType.PTR)) {
        add({
          name: SERVICES_META,
          type: DnsType.PTR,
          ttl: OTHER_TTL_SEC,
          flush: false,
          data: SERVICE_TYPE,
        });
      } else if (sameName(q.name, this.ownInstanceFqdn())) {
        if (any || q.type === DnsType.SRV) add(srvRec);
        if (any || q.type === DnsType.TXT) add(txtRec);
      } else if (sameName(q.name, this.ownHostFqdn()) && (any || q.type === DnsType.A)) add(aRec);
      else continue;
      if (q.unicast) unicast = true;
    }
    if (answers.length === 0) return;
    const additionals = [srvRec, txtRec, aRec].filter((r) => !answers.includes(r));
    if (!answers.includes(ptrRec) && !answers.includes(srvRec)) additionals.length = 0;
    this.sendResponse(answers, additionals, MDNS_ADDRESS);
    if (unicast) {
      const legacy = from.port !== MDNS_PORT;
      this.sendResponse(
        answers,
        additionals,
        from.address,
        from.port,
        legacy ? msg.id : 0,
        legacy ? msg.questions : []
      );
    }
  }

  private ingest(records: DnsRecord[]): void {
    const now = this.nowMs();
    const exp = (ttl: number) => (ttl === 0 ? now + 1_000 : now + ttl * 1000);
    for (const r of records) {
      if (r.type === DnsType.PTR && sameName(r.name, SERVICE_TYPE)) {
        this.ptr.set(r.data as string, { value: true, expiresMs: exp(r.ttl) });
      } else if (r.type === DnsType.SRV) {
        const d = r.data as { port: number; target: string };
        this.srv.set(r.name.toLowerCase(), {
          value: { port: d.port, target: d.target },
          expiresMs: exp(r.ttl),
        });
      } else if (r.type === DnsType.TXT) {
        this.txt.set(r.name.toLowerCase(), {
          value: r.data as Map<string, Uint8Array | null>,
          expiresMs: exp(r.ttl),
        });
      } else if (r.type === DnsType.A) {
        this.addr.set(r.name.toLowerCase(), { value: r.data as string, expiresMs: exp(r.ttl) });
      }
    }
    this.askForMissing();
    this.emitIfChanged();
  }

  private askForMissing(): void {
    const now = this.nowMs();
    for (const [inst, p] of this.ptr) {
      if (p.expiresMs <= now) continue;
      if (this.advert && sameName(inst, this.ownInstanceFqdn())) continue;
      const key = inst.toLowerCase();
      const s = this.srv.get(key);
      const questions: DnsQuestion[] = [];
      if (!s || s.expiresMs <= now)
        questions.push({ name: inst, type: DnsType.SRV, unicast: false });
      const t = this.txt.get(key);
      if (!t || t.expiresMs <= now)
        questions.push({ name: inst, type: DnsType.TXT, unicast: false });
      if (s && s.expiresMs > now) {
        const a = this.addr.get(s.value.target.toLowerCase());
        if (!a || a.expiresMs <= now)
          questions.push({ name: s.value.target, type: DnsType.A, unicast: false });
      }
      if (questions.length === 0) continue;
      const last = this.lastResolveAsk.get(key) ?? 0;
      if (now - last < RESOLVE_RETRY_MS) continue;
      this.lastResolveAsk.set(key, now);
      this.sendQuery(questions);
    }
  }

  private sweep(): void {
    const now = this.nowMs();
    for (const m of [this.ptr, this.srv, this.txt, this.addr] as Map<string, Cached<unknown>>[]) {
      for (const [k, v] of m) if (v.expiresMs <= now) m.delete(k);
    }
    this.askForMissing();
    this.emitIfChanged();
  }

  private emitIfChanged(): void {
    const peers = this.peers();
    const key = peers
      .map(
        (p) =>
          `${p.record.peerIdHex}@${p.ip}:${p.record.tcpPort}/${p.record.udpPort}/${p.record.teamTagHex}`
      )
      .join(',');
    if (key === this.lastPeersKey) return;
    this.lastPeersKey = key;
    for (const l of this.listeners) l(peers);
  }
}
