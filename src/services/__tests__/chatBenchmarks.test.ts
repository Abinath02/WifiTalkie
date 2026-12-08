import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openNodeSqlDatabase } from '../../data/testing/nodeSqliteAdapter';
import { formatAdapterProbesReport, runAdapterProbes } from '../adapterProbes';
import { formatBlobProbeReport, runBlobProbe } from '../blobProbe';
import {
  formatChatBenchmarksReport,
  formatSendTextBenchmarkReport,
  runChatBenchmarks,
  runSendTextBenchmark,
} from '../chatBenchmarks';

describe('services/chatBenchmarks (injected SqlDatabase smoke tests)', () => {
  it('runs 6a (60 entries, 3 authors), 6b (60 & 200 entries timeline ordering), and 6c with node:sqlite and deletes temp DBs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-bench-smoke-'));
    const createdPaths = new Set<string>();

    try {
      const report = await runChatBenchmarks({
        openDatabase: async (name) => {
          const filePath = path.join(tmpDir, name);
          createdPaths.add(filePath);
          return openNodeSqlDatabase(filePath);
        },
        deleteDatabase: async (name) => {
          const filePath = path.join(tmpDir, name);
          for (const suffix of ['', '-wal', '-shm']) {
            const target = `${filePath}${suffix}`;
            if (fs.existsSync(target)) {
              fs.rmSync(target, { force: true });
            }
          }
        },
        lateJoinCounts: [20, 20, 20], // 60 entries across 3 authors
        largeTimelineCount: 200,
        timelinePageSize: 25,
        sequentialSendCount: 5,
      });

      // BLOB roundtrip & cleanup
      expect(report.blobUint8ArrayVerified).toBe(true);
      expect(report.tempDbsDeleted).toBe(true);
      expect(createdPaths.size).toBe(4);
      for (const filePath of createdPaths) {
        expect(fs.existsSync(filePath)).toBe(false);
      }

      // 6a: exact counts and chain-based verification (3 certs, ~3 entry verifications, << 60)
      expect(report.lateJoin.entryCount).toBe(60);
      expect(report.lateJoin.authorCount).toBe(3);
      expect(report.lateJoin.frames).toBeGreaterThan(0);
      expect(report.lateJoin.certVerifications).toBe(3);
      expect(report.lateJoin.entryVerifications).toBeGreaterThanOrEqual(3);
      expect(report.lateJoin.entryVerifications).toBeLessThan(60);
      expect(report.lateJoin.targetDbBytes).toBeGreaterThan(0);

      // 6b: exact page sizes (first, page 2, deep midpoint) and strict descending keyset ordering
      expect(report.timelineQuery.smallCount).toBe(60);
      expect(report.timelineQuery.entries2kPage1Count).toBe(25);
      expect(report.timelineQuery.entries2kPage2Count).toBe(25);
      expect(report.timelineQuery.entries2kDeepPageCount).toBe(25);
      expect(report.timelineQuery.entries2kOrdered).toBe(true);

      expect(report.timelineQuery.largeCount).toBe(200);
      expect(report.timelineQuery.entries20kPage1Count).toBe(25);
      expect(report.timelineQuery.entries20kPage2Count).toBe(25);
      expect(report.timelineQuery.entries20kDeepPageCount).toBe(25);
      expect(report.timelineQuery.entries20kOrdered).toBe(true);
      expect(report.timelineQuery.entries20kDbBytes).toBeGreaterThan(0);

      // 6c: sendText counts
      expect(report.sendText.sequentialCount).toBe(5);

      // Report formatter produces readable output
      const text = formatChatBenchmarksReport(report);
      expect(text).toContain('60 entries, 3 authors');
      expect(text).toContain('interval: 100 ms, expected: ~');
      expect(text).toContain('200 entries');
      expect(text).toContain('Temp DBs deleted: YES');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('C1 BLOB probe roundtrips 0, 1, 32 (with 0x00), and 4096 bytes cleanly via node:sqlite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-blob-probe-'));
    try {
      const report = await runBlobProbe({
        openDatabase: async (name) => openNodeSqlDatabase(path.join(tmpDir, name)),
        deleteDatabase: async (name) => {
          const filePath = path.join(tmpDir, name);
          for (const suffix of ['', '-wal', '-shm']) {
            if (fs.existsSync(`${filePath}${suffix}`)) {
              fs.rmSync(`${filePath}${suffix}`, { force: true });
            }
          }
        },
      });
      expect(report.allPassed).toBe(true);
      expect(report.cases.map((c) => c.expectedLen)).toEqual([0, 1, 32, 4096]);
      expect(report.cases.every((c) => c.byteExact && c.returnedType === 'Uint8Array')).toBe(true);
      expect(formatBlobProbeReport(report)).toContain(': PASS');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('adapter probes (a rollback, b concurrency, c lifecycle) pass cleanly and delete temp DB', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-adapter-probes-'));
    try {
      const report = await runAdapterProbes({
        openDatabase: async (name) => openNodeSqlDatabase(path.join(tmpDir, name)),
        deleteDatabase: async (name) => {
          const filePath = path.join(tmpDir, name);
          for (const suffix of ['', '-wal', '-shm']) {
            if (fs.existsSync(`${filePath}${suffix}`)) {
              fs.rmSync(`${filePath}${suffix}`, { force: true });
            }
          }
        },
      });
      expect(report.allPassed).toBe(true);
      expect(report.pragmas.synchronous).toBe(2);
      expect(report.pragmas.journalMode).toBe('wal');
      expect(report.cases.map((c) => c.passed)).toEqual([true, true, true]);
      expect(report.tempDbDeleted).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'wt_adapter_probes_tmp.db'))).toBe(false);
      expect(formatAdapterProbesReport(report)).toContain('Adapter Probes: PASS');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('standalone 6c sendText benchmark reports PRAGMA synchronous=2 (FULL), journal_mode=wal, and deletes temp DB', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-bench-6c-'));
    try {
      const report = await runSendTextBenchmark({
        openDatabase: async (name) => openNodeSqlDatabase(path.join(tmpDir, name)),
        deleteDatabase: async (name) => {
          const filePath = path.join(tmpDir, name);
          for (const suffix of ['', '-wal', '-shm']) {
            if (fs.existsSync(`${filePath}${suffix}`)) {
              fs.rmSync(`${filePath}${suffix}`, { force: true });
            }
          }
        },
        sequentialSendCount: 5,
      });
      expect(report.pragmas.synchronous).toBe(2);
      expect(report.pragmas.journalMode).toBe('wal');
      expect(report.sendText.sequentialCount).toBe(5);
      expect(report.tempDbDeleted).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'wt_bench_6c_only_tmp.db'))).toBe(false);
      const formatted = formatSendTextBenchmarkReport(report);
      expect(formatted).toContain('synchronous=2 (FULL) | journal_mode=wal');
      expect(formatted).toContain('Temp DB deleted: YES');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
