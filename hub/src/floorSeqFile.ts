/**
 * Last floorSeq the hub started a talk burst with, per (sender id, room), in a small JSON file
 * in the data folder. Same job as PrefsFloorSeqStore on Android (ADR-037): after a restart the
 * hub skips ahead so phones do not drop its first bursts as stale.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

import type { FloorSeqStore } from './net/voiceEngine';

export class FloorSeqFile implements FloorSeqStore {
  private readonly path: string;
  private cache: Record<string, number> | null = null;

  public constructor(path: string) {
    this.path = path;
  }

  public load(shortIdHex: string, roomId: number): number | null {
    const v = this.read()[`${shortIdHex}/${roomId}`];
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffff ? v : null;
  }

  public save(shortIdHex: string, roomId: number, floorSeq: number): void {
    const data = { ...this.read(), [`${shortIdHex}/${roomId}`]: floorSeq & 0xffff };
    this.cache = data;
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(data));
    renameSync(tmp, this.path);
  }

  private read(): Record<string, number> {
    if (this.cache) return this.cache;
    try {
      const v: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      this.cache = v && typeof v === 'object' ? (v as Record<string, number>) : {};
    } catch {
      this.cache = {};
    }
    return this.cache;
  }
}
