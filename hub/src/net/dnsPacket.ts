/**
 * Minimal DNS message codec for mDNS / DNS-SD (RFC 1035, 6762, 6763): A, PTR, SRV, TXT records,
 * name compression on read, none on write. Never throws on hostile input (decode returns null).
 */

export const DnsType = {
  A: 1,
  PTR: 12,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  NSEC: 47,
  ANY: 255,
} as const;

export const DNS_CLASS_IN = 1;
/** Top bit of the class field: cache-flush in answers, unicast-response (QU) in questions. */
export const DNS_CLASS_FLAG = 0x8000;

export interface DnsQuestion {
  name: string;
  type: number;
  /** QU bit: the querier asks for a unicast reply. */
  unicast: boolean;
}

export interface SrvData {
  priority: number;
  weight: number;
  port: number;
  target: string;
}

export type DnsRecord =
  | { name: string; type: typeof DnsType.A; ttl: number; flush: boolean; data: string }
  | { name: string; type: typeof DnsType.PTR; ttl: number; flush: boolean; data: string }
  | { name: string; type: typeof DnsType.SRV; ttl: number; flush: boolean; data: SrvData }
  | {
      name: string;
      type: typeof DnsType.TXT;
      ttl: number;
      flush: boolean;
      data: Map<string, Uint8Array | null>;
    }
  | { name: string; type: number; ttl: number; flush: boolean; data: null };

export interface DnsMessage {
  id: number;
  response: boolean;
  questions: DnsQuestion[];
  answers: DnsRecord[];
  additionals: DnsRecord[];
}

const MAX_NAME_JUMPS = 32;

class Reader {
  public pos = 0;
  public readonly buf: Uint8Array;
  // No parameter properties: Node's type stripping only removes erasable syntax.
  public constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  public u8(): number {
    if (this.pos + 1 > this.buf.length) throw new RangeError('short');
    return this.buf[this.pos++];
  }

  public u16(): number {
    if (this.pos + 2 > this.buf.length) throw new RangeError('short');
    const v = (this.buf[this.pos] << 8) | this.buf[this.pos + 1];
    this.pos += 2;
    return v;
  }

  public u32(): number {
    const hi = this.u16();
    const lo = this.u16();
    return hi * 0x10000 + lo;
  }

  public name(): string {
    const labels: string[] = [];
    let pos = this.pos;
    let jumped = false;
    let jumps = 0;
    for (;;) {
      if (pos >= this.buf.length) throw new RangeError('short');
      const len = this.buf[pos];
      if (len === 0) {
        pos += 1;
        break;
      }
      if ((len & 0xc0) === 0xc0) {
        if (pos + 1 >= this.buf.length) throw new RangeError('short');
        const ptr = ((len & 0x3f) << 8) | this.buf[pos + 1];
        if (!jumped) this.pos = pos + 2;
        jumped = true;
        jumps += 1;
        if (jumps > MAX_NAME_JUMPS || ptr >= this.buf.length) throw new RangeError('loop');
        pos = ptr;
        continue;
      }
      if ((len & 0xc0) !== 0) throw new RangeError('label');
      if (pos + 1 + len > this.buf.length) throw new RangeError('short');
      labels.push(latin1(this.buf.subarray(pos + 1, pos + 1 + len)));
      pos += 1 + len;
    }
    if (!jumped) this.pos = pos;
    return labels.join('.');
  }
}

function latin1(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

function decodeTxt(bytes: Uint8Array): Map<string, Uint8Array | null> {
  const out = new Map<string, Uint8Array | null>();
  let i = 0;
  while (i < bytes.length) {
    const len = bytes[i];
    const entry = bytes.subarray(i + 1, i + 1 + len);
    i += 1 + len;
    if (entry.length === 0) continue;
    const eq = entry.indexOf(0x3d);
    const key = latin1(eq < 0 ? entry : entry.subarray(0, eq));
    if (out.has(key)) continue; // RFC 6763 6.4: only the first occurrence counts
    out.set(key, eq < 0 ? null : entry.slice(eq + 1));
  }
  return out;
}

function readRecord(r: Reader): DnsRecord {
  const name = r.name();
  const type = r.u16();
  const klass = r.u16();
  const ttl = r.u32();
  const rdLen = r.u16();
  const start = r.pos;
  if (start + rdLen > r.buf.length) throw new RangeError('short');
  const flush = (klass & DNS_CLASS_FLAG) !== 0;
  let rec: DnsRecord;
  switch (type) {
    case DnsType.A:
      if (rdLen !== 4) throw new RangeError('A');
      rec = {
        name,
        type,
        ttl,
        flush,
        data: Array.from(r.buf.subarray(start, start + 4)).join('.'),
      };
      break;
    case DnsType.PTR:
      rec = { name, type, ttl, flush, data: r.name() };
      break;
    case DnsType.SRV: {
      const priority = r.u16();
      const weight = r.u16();
      const port = r.u16();
      rec = { name, type, ttl, flush, data: { priority, weight, port, target: r.name() } };
      break;
    }
    case DnsType.TXT:
      rec = { name, type, ttl, flush, data: decodeTxt(r.buf.subarray(start, start + rdLen)) };
      break;
    default:
      rec = { name, type, ttl, flush, data: null };
  }
  r.pos = start + rdLen;
  return rec;
}

/** Decodes one DNS message; null when it is malformed. */
export function decodeDnsMessage(buf: Uint8Array): DnsMessage | null {
  try {
    const r = new Reader(buf);
    const id = r.u16();
    const flags = r.u16();
    const qd = r.u16();
    const an = r.u16();
    const ns = r.u16();
    const ar = r.u16();
    const questions: DnsQuestion[] = [];
    for (let i = 0; i < qd; i += 1) {
      const name = r.name();
      const type = r.u16();
      const klass = r.u16();
      questions.push({ name, type, unicast: (klass & DNS_CLASS_FLAG) !== 0 });
    }
    const answers: DnsRecord[] = [];
    for (let i = 0; i < an; i += 1) answers.push(readRecord(r));
    for (let i = 0; i < ns; i += 1) readRecord(r);
    const additionals: DnsRecord[] = [];
    for (let i = 0; i < ar; i += 1) additionals.push(readRecord(r));
    return { id, response: (flags & 0x8000) !== 0, questions, answers, additionals };
  } catch {
    return null;
  }
}

class Writer {
  private readonly parts: number[] = [];

  public u8(v: number): void {
    this.parts.push(v & 0xff);
  }

  public u16(v: number): void {
    this.parts.push((v >>> 8) & 0xff, v & 0xff);
  }

  public u32(v: number): void {
    this.u16(Math.floor(v / 0x10000) & 0xffff);
    this.u16(v & 0xffff);
  }

  public bytes(b: ArrayLike<number>): void {
    for (let i = 0; i < b.length; i += 1) this.parts.push(b[i] & 0xff);
  }

  public name(name: string): void {
    for (const label of name.split('.').filter((l) => l.length > 0)) {
      const b = asciiBytes(label);
      if (b.length > 63) throw new RangeError('label too long');
      this.u8(b.length);
      this.bytes(b);
    }
    this.u8(0);
  }

  public get length(): number {
    return this.parts.length;
  }

  public patch16(at: number, v: number): void {
    this.parts[at] = (v >>> 8) & 0xff;
    this.parts[at + 1] = v & 0xff;
  }

  public finish(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

function asciiBytes(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i += 1) out.push(s.charCodeAt(i) & 0xff);
  return out;
}

function writeRecord(w: Writer, rec: DnsRecord): void {
  w.name(rec.name);
  w.u16(rec.type);
  w.u16(DNS_CLASS_IN | (rec.flush ? DNS_CLASS_FLAG : 0));
  w.u32(rec.ttl);
  const lenAt = w.length;
  w.u16(0);
  const start = w.length;
  switch (rec.type) {
    case DnsType.A: {
      const parts = (rec.data as string).split('.').map((p) => Number.parseInt(p, 10));
      w.bytes(parts);
      break;
    }
    case DnsType.PTR:
      w.name(rec.data as string);
      break;
    case DnsType.SRV: {
      const d = rec.data as SrvData;
      w.u16(d.priority);
      w.u16(d.weight);
      w.u16(d.port);
      w.name(d.target);
      break;
    }
    case DnsType.TXT: {
      const map = rec.data as Map<string, Uint8Array | null>;
      if (map.size === 0) w.u8(0);
      for (const [k, v] of map) {
        const kb = asciiBytes(k);
        const entry = v === null ? kb : [...kb, 0x3d, ...Array.from(v)];
        if (entry.length > 255) throw new RangeError('TXT entry too long');
        w.u8(entry.length);
        w.bytes(entry);
      }
      break;
    }
    default:
      break;
  }
  w.patch16(lenAt, w.length - start);
}

export function encodeDnsMessage(msg: DnsMessage): Uint8Array {
  const w = new Writer();
  w.u16(msg.id);
  w.u16(msg.response ? 0x8400 : 0); // response + authoritative
  w.u16(msg.questions.length);
  w.u16(msg.answers.length);
  w.u16(0);
  w.u16(msg.additionals.length);
  for (const q of msg.questions) {
    w.name(q.name);
    w.u16(q.type);
    w.u16(DNS_CLASS_IN | (q.unicast ? DNS_CLASS_FLAG : 0));
  }
  for (const a of msg.answers) writeRecord(w, a);
  for (const a of msg.additionals) writeRecord(w, a);
  return w.finish();
}

/** DNS names compare case-insensitively. */
export function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
