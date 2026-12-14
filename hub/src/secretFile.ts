/**
 * The hub's SecretStore: one JSON file (base64url values) in the hub data folder, written
 * atomically. It holds the hub's device seeds, member cert and room keys, so the folder must stay
 * private to the user running the hub (the default under %LOCALAPPDATA% / ~ is).
 * Values are never logged; errors never echo stored content.
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

import { base64UrlDecode, base64UrlEncode } from '../../src/core/crypto';
import type { SecretStore } from '../../src/core/identity';

export class SecretFileStore implements SecretStore {
  private readonly path: string;
  private cache: Record<string, string> | null = null;

  public constructor(path: string) {
    this.path = path;
  }

  private load(): Record<string, string> {
    if (this.cache) return this.cache;
    if (!existsSync(this.path)) {
      this.cache = {};
      return this.cache;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      throw new Error('Hub secret file is not valid JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Hub secret file has an unexpected shape');
    }
    this.cache = { ...(parsed as Record<string, string>) };
    return this.cache;
  }

  private save(next: Record<string, string>): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      // Windows: the per-user folder ACL is what protects the file.
    }
    this.cache = next;
  }

  public async get(key: string): Promise<Uint8Array | null> {
    const v = this.load()[key];
    if (v === undefined) return null;
    const decoded = base64UrlDecode(v);
    if (decoded === null) throw new Error(`Invalid encoding in hub secret file for key "${key}"`);
    return decoded;
  }

  public async set(key: string, value: Uint8Array): Promise<void> {
    this.save({ ...this.load(), [key]: base64UrlEncode(value) });
  }

  public async delete(key: string): Promise<void> {
    const next = { ...this.load() };
    delete next[key];
    this.save(next);
  }
}
