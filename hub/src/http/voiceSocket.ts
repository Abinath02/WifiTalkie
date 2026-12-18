/**
 * Voice between console browsers and the hub's VoiceEngine, over a WebSocket (`/api/voice`).
 *
 * Browser -> hub
 *   text   {"t":"listen","room":n}      n = 0 stops listening
 *   text   {"t":"ptt","room":n,"down":b}
 *   binary 0x01 room:u8 opus...          one 20 ms Opus frame while this client holds the floor
 * Hub -> browser
 *   text   {"t":"floor","ev":"talking"|"busy"|"lost"|"stopped","room":n,"who"?:name}
 *   binary 0x02 room:u8 seq:u32 holder:8 opus...   a teammate's frame on the listened channel
 *
 * One console talks per channel at a time (the hub has one identity). A talker whose frames stop
 * for TALK_IDLE_RELEASE_MS (frozen tab, dropped Wi-Fi) is released, as is one that disconnects.
 */
import type { VoiceEngine } from '../net/voiceEngine';

import type { WsConnection } from './websocket';

export const MSG_TX_VOICE = 0x01;
export const MSG_RX_VOICE = 0x02;
export const TALK_IDLE_RELEASE_MS = 2_000;
/** Skip voice to a client whose socket is this far behind (~3 s of audio). */
const MAX_CLIENT_BACKLOG = 32 * 1024;

interface Client {
  ws: WsConnection;
  listenRoom: number;
}

interface Talk {
  client: Client;
  lastFrameMs: number;
  pending: boolean;
}

export class VoiceSocket {
  private readonly engine: VoiceEngine;
  private readonly nameOf: (shortIdHex: string) => string;
  private readonly nowMs: () => number;
  private readonly clients = new Set<Client>();
  private readonly talks = new Map<number, Talk>();
  private readonly timer: ReturnType<typeof setInterval>;

  public constructor(opts: {
    engine: VoiceEngine;
    nameOf: (shortIdHex: string) => string;
    nowMs?: () => number;
  }) {
    this.engine = opts.engine;
    this.nameOf = opts.nameOf;
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.engine.onVoice((f) => {
      const msg = new Uint8Array(14 + f.opus.length);
      msg[0] = MSG_RX_VOICE;
      msg[1] = f.roomId & 0xff;
      new DataView(msg.buffer).setUint32(2, f.seq >>> 0);
      msg.set(Buffer.from(f.holderShortIdHex, 'hex'), 6);
      msg.set(f.opus, 14);
      for (const c of this.clients) {
        if (c.listenRoom === f.roomId && c.ws.isOpen && c.ws.buffered < MAX_CLIENT_BACKLOG) {
          c.ws.sendBinary(msg);
        }
      }
    });
    this.engine.onLocal((e) => {
      const talk = this.talks.get(e.roomId);
      if (!talk) return;
      if (e.type === 'talking') {
        talk.pending = false;
        talk.lastFrameMs = this.nowMs();
        this.tell(talk.client, { t: 'floor', ev: 'talking', room: e.roomId });
        return;
      }
      this.talks.delete(e.roomId);
      if (e.type === 'busy')
        this.tell(talk.client, {
          t: 'floor',
          ev: 'busy',
          room: e.roomId,
          who: this.nameOf(e.holderShortIdHex),
        });
      else if (e.type === 'lost')
        this.tell(talk.client, {
          t: 'floor',
          ev: 'lost',
          room: e.roomId,
          who: this.nameOf(e.winnerShortIdHex),
        });
      else this.tell(talk.client, { t: 'floor', ev: 'stopped', room: e.roomId });
    });
    this.timer = setInterval(() => this.releaseIdle(), 250);
    this.timer.unref?.();
  }

  public attach(ws: WsConnection): void {
    const client: Client = { ws, listenRoom: 0 };
    this.clients.add(client);
    ws.on({
      onText: (text) => this.onText(client, text),
      onBinary: (data) => this.onBinary(client, data),
      onClose: () => {
        this.clients.delete(client);
        for (const [room, t] of [...this.talks]) {
          if (t.client === client) this.release(room);
        }
      },
    });
  }

  public close(): void {
    clearInterval(this.timer);
    for (const room of [...this.talks.keys()]) this.release(room);
    for (const c of this.clients) c.ws.close(1001);
    this.clients.clear();
  }

  private onText(client: Client, text: string): void {
    let msg: { t?: unknown; room?: unknown; down?: unknown };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    const room = Number(msg.room);
    if (!Number.isInteger(room) || room < 0 || room > 255) return;
    if (msg.t === 'listen') {
      client.listenRoom = room;
      return;
    }
    if (msg.t !== 'ptt' || room === 0) return;
    if (msg.down === true) {
      const current = this.talks.get(room);
      if (current && current.client !== client) {
        this.tell(client, { t: 'floor', ev: 'busy', room, who: 'another console' });
        return;
      }
      if (current) return;
      this.talks.set(room, { client, lastFrameMs: this.nowMs(), pending: true });
      // The engine answers synchronously (talking / busy). Silence means no key for the channel.
      this.engine.pttDown(room);
      if (this.talks.get(room)?.pending) {
        this.talks.delete(room);
        this.tell(client, { t: 'floor', ev: 'stopped', room });
      }
    } else if (msg.down === false) {
      if (this.talks.get(room)?.client === client) this.release(room);
    }
  }

  private onBinary(client: Client, data: Uint8Array): void {
    if (data.length < 3 || data[0] !== MSG_TX_VOICE) return;
    const room = data[1];
    const talk = this.talks.get(room);
    if (!talk || talk.client !== client || talk.pending) return;
    talk.lastFrameMs = this.nowMs();
    this.engine.sendVoiceFrame(room, data.subarray(2));
  }

  private releaseIdle(): void {
    const now = this.nowMs();
    for (const [room, t] of [...this.talks]) {
      if (!t.pending && now - t.lastFrameMs > TALK_IDLE_RELEASE_MS) this.release(room);
    }
  }

  private release(room: number): void {
    const t = this.talks.get(room);
    this.talks.delete(room);
    this.engine.pttUp(room);
    if (t) this.tell(t.client, { t: 'floor', ev: 'stopped', room });
  }

  private tell(client: Client, msg: Record<string, unknown>): void {
    if (client.ws.isOpen) client.ws.sendText(JSON.stringify(msg));
  }
}
