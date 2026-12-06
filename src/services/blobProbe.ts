import { createLogger } from '../core/logger';
import { bytesEqual } from '../core/protocol';
import { fromSqlBlob, type SqlDatabase } from '../data/sql';

const log = createLogger('services/blobProbe');

export interface BlobProbeCaseResult {
  label: string;
  expectedLen: number;
  actualLen: number;
  returnedType: string;
  byteExact: boolean;
  passed: boolean;
  error?: string;
}

export interface BlobProbeReport {
  allPassed: boolean;
  runtime: string;
  cases: BlobProbeCaseResult[];
}

export interface RunBlobProbeOptions {
  openDatabase: (name: string) => Promise<SqlDatabase>;
  deleteDatabase: (name: string) => Promise<void>;
}

function detectRuntime(): string {
  const g = globalThis as { HermesInternal?: unknown };
  return g.HermesInternal ? 'Hermes' : 'JS (non-Hermes)';
}

function describeReturnedType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (value === undefined) {
    return 'undefined';
  }
  if (value instanceof Uint8Array) {
    return 'Uint8Array';
  }
  if (value instanceof ArrayBuffer) {
    return 'ArrayBuffer';
  }
  if (ArrayBuffer.isView(value)) {
    return value.constructor?.name ?? 'ArrayBufferView';
  }
  return typeof value === 'object' ? Object.prototype.toString.call(value) : typeof value;
}

function makeDeterministicBytes(len: number, seed: number): Uint8Array {
  const out = new Uint8Array(len);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < len; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out[i] = state & 0xff;
  }
  return out;
}

/**
 * C1 BLOB binding probe (__DEV__ only).
 * Binds and reads back Uint8Array values of lengths 0, 1, 32 (random with explicit 0x00 bytes),
 * and 4096 through the injected SqlDatabase adapter, comparing byte-for-byte and reporting
 * the exact JS type returned by the driver.
 */
export async function runBlobProbe(options: RunBlobProbeOptions): Promise<BlobProbeReport> {
  const dbName = 'wt_blob_probe_tmp.db';
  try {
    await options.deleteDatabase(dbName);
  } catch {
    // Ignore if temp DB does not exist.
  }

  const db = await options.openDatabase(dbName);
  try {
    await db.exec(
      'CREATE TABLE IF NOT EXISTS blob_probe (id INTEGER PRIMARY KEY, payload BLOB NOT NULL);'
    );

    const buf0 = new Uint8Array(0);
    const buf1 = new Uint8Array([0xa5]);

    // 32-byte random buffer containing explicit 0x00 bytes (also exercises subarray offset > 0)
    const backing48 = makeDeterministicBytes(48, 0xc10032);
    const buf32 = backing48.subarray(8, 40);
    buf32[0] = 0x00;
    buf32[15] = 0x00;
    buf32[16] = 0xff;
    buf32[31] = 0x00;

    // 4096-byte random buffer containing explicit 0x00 and 0xff bytes
    const buf4096 = makeDeterministicBytes(4096, 0xc14096);
    buf4096[0] = 0x00;
    buf4096[2048] = 0x00;
    buf4096[4095] = 0x00;

    const testVectors: { id: number; label: string; bytes: Uint8Array }[] = [
      { id: 1, label: 'len=0 (empty)', bytes: buf0 },
      { id: 2, label: 'len=1 (0xA5)', bytes: buf1 },
      { id: 3, label: 'len=32 (random + 0x00, subarray)', bytes: buf32 },
      { id: 4, label: 'len=4096 (random + 0x00)', bytes: buf4096 },
    ];

    const cases: BlobProbeCaseResult[] = [];
    for (let i = 0; i < testVectors.length; i += 1) {
      const vec = testVectors[i];
      try {
        await db.run('INSERT INTO blob_probe (id, payload) VALUES (?, ?)', [vec.id, vec.bytes]);
        const rows = await db.all<{ payload: unknown }>(
          'SELECT payload FROM blob_probe WHERE id = ?',
          [vec.id]
        );
        if (rows.length !== 1) {
          cases.push({
            label: vec.label,
            expectedLen: vec.bytes.byteLength,
            actualLen: -1,
            returnedType: 'missing-row',
            byteExact: false,
            passed: false,
            error: `Expected 1 row, got ${rows.length}`,
          });
          continue;
        }
        const raw = rows[0].payload;
        const returnedType = describeReturnedType(raw);
        const actual = fromSqlBlob(raw, 'payload');
        const byteExact =
          actual.byteLength === vec.bytes.byteLength && bytesEqual(actual, vec.bytes);
        cases.push({
          label: vec.label,
          expectedLen: vec.bytes.byteLength,
          actualLen: actual.byteLength,
          returnedType,
          byteExact,
          passed: byteExact,
        });
      } catch (err) {
        cases.push({
          label: vec.label,
          expectedLen: vec.bytes.byteLength,
          actualLen: -1,
          returnedType: 'error',
          byteExact: false,
          passed: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const report: BlobProbeReport = {
      allPassed: cases.every((c) => c.passed),
      runtime: detectRuntime(),
      cases,
    };

    log.info('C1 BLOB probe completed', {
      reportText: formatBlobProbeReport(report),
    });

    return report;
  } finally {
    try {
      await db.close();
    } catch {
      // Ignore cleanup close error.
    }
    try {
      await options.deleteDatabase(dbName);
    } catch {
      // Ignore cleanup delete error.
    }
  }
}

export function formatBlobProbeReport(report: BlobProbeReport): string {
  const header = `C1 BLOB Probe (${report.runtime}): ${report.allPassed ? 'PASS' : 'FAIL'}`;
  const lines = report.cases.map(
    (c) =>
      `[${c.passed ? 'PASS' : 'FAIL'}] ${c.label} -> type=${c.returnedType}, len=${c.actualLen}/${c.expectedLen}, exact=${c.byteExact}${c.error ? ` (${c.error})` : ''}`
  );
  return [header, ...lines].join('\n');
}
