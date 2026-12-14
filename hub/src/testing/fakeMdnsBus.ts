import type { MdnsTransport } from '../net/mdns';

type Receiver = (buf: Uint8Array, from: { address: string; port: number }) => void;

/** In-memory "LAN" for tests: multicast reaches every socket, unicast the sockets with that address. */
export class FakeMdnsBus {
  private readonly sockets: { address: string; cb: Receiver | null }[] = [];
  public sent = 0;

  public transport(address: string): MdnsTransport {
    const entry: { address: string; cb: Receiver | null } = { address, cb: null };
    this.sockets.push(entry);
    return {
      send: (buf, _port, to) => {
        this.sent += 1;
        for (const s of this.sockets) {
          if (s.cb && (to === '224.0.0.251' || to === s.address)) {
            s.cb(Uint8Array.from(buf), { address, port: 5353 });
          }
        }
      },
      onMessage: (cb) => {
        entry.cb = cb;
      },
      close: () => {
        entry.cb = null;
      },
    };
  }
}
