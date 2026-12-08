import { createLogger } from '../core/logger';
import {
  migrateDatabase,
  readConnectionPragmas,
  type SqlDatabase,
  type SqliteConnectionPragmas,
} from '../data';

const log = createLogger('services/adapterProbes');

export interface AdapterProbeCaseResult {
  id: 'a' | 'b' | 'c';
  name: string;
  passed: boolean;
  detail: string;
}

export interface AdapterProbesReport {
  pragmas: SqliteConnectionPragmas;
  cases: AdapterProbeCaseResult[];
  allPassed: boolean;
  tempDbDeleted: boolean;
}

export interface RunAdapterProbesOptions {
  openDatabase: (name: string) => Promise<SqlDatabase>;
  deleteDatabase: (name: string) => Promise<void>;
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * __DEV__-only on-device SQLite adapter probes exercising the real `expo-sqlite` adapter:
 * - (a) Rollback: insert rows in a transaction, throw, verify 0 rows and unblocked queue
 * - (b) Concurrency: 20 simultaneous ops (write transactions + plain reads from 2 logical
 *       callers); zero "database is locked", all writes visible, zero read/write interleaving
 * - (c) Lifecycle: populate cached prepared statements, close, delete, reopen fresh DB,
 *       confirm clean state and working write/read with synchronous=FULL
 *
 * Uses a single temporary database deleted in `finally`.
 */
export async function runAdapterProbes(
  options: RunAdapterProbesOptions
): Promise<AdapterProbesReport> {
  const { openDatabase, deleteDatabase } = options;
  const dbName = 'wt_adapter_probes_tmp.db';
  let activeDb: SqlDatabase | null = null;
  let tempDbDeleted = false;

  try {
    try {
      await deleteDatabase(dbName);
    } catch {
      // Ignore if temp DB does not exist yet.
    }

    activeDb = await openDatabase(dbName);
    const mig = await migrateDatabase(activeDb);
    if (!mig.ok) {
      throw new Error(`Probe DB migration failed: ${mig.reason}`);
    }
    const pragmas = await readConnectionPragmas(activeDb);
    const cases: AdapterProbeCaseResult[] = [];

    // ------------------------------------------------------------------
    // Probe (a): Rollback & queue recovery
    // ------------------------------------------------------------------
    try {
      await activeDb.exec(
        'CREATE TABLE probe_rb (id INTEGER PRIMARY KEY NOT NULL, label TEXT NOT NULL);'
      );
      let caughtExpected = false;
      try {
        await activeDb.transaction(async (tx) => {
          await tx.run('INSERT INTO probe_rb (id, label) VALUES (?, ?)', [1, 'row-1']);
          await tx.run('INSERT INTO probe_rb (id, label) VALUES (?, ?)', [2, 'row-2']);
          await tx.run('INSERT INTO probe_rb (id, label) VALUES (?, ?)', [3, 'row-3']);
          throw new Error('Intentional probe rollback');
        });
      } catch (err) {
        caughtExpected = err instanceof Error && err.message.includes('Intentional probe rollback');
      }

      const countRows = await activeDb.all<{ c: number }>('SELECT COUNT(*) AS c FROM probe_rb');
      const countAfterRollback = countRows.length > 0 ? Number(countRows[0].c) : -1;

      await activeDb.transaction(async (tx) => {
        await tx.run('INSERT INTO probe_rb (id, label) VALUES (?, ?)', [99, 'after-rollback']);
      });
      const afterRows = await activeDb.all<{ id: number; label: string }>(
        'SELECT id, label FROM probe_rb ORDER BY id ASC'
      );

      const passed =
        caughtExpected &&
        countAfterRollback === 0 &&
        afterRows.length === 1 &&
        Number(afterRows[0].id) === 99 &&
        afterRows[0].label === 'after-rollback';

      cases.push({
        id: 'a',
        name: 'Rollback',
        passed,
        detail: `rowsAfterThrow=${countAfterRollback}, nextTxAndReadRows=${afterRows.length}`,
      });
    } catch (err) {
      cases.push({
        id: 'a',
        name: 'Rollback',
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    // ------------------------------------------------------------------
    // Probe (b): Concurrency (20 simultaneous ops, 2 logical callers)
    // ------------------------------------------------------------------
    try {
      const db = activeDb;
      await db.exec(
        'CREATE TABLE probe_conc (caller TEXT NOT NULL, tx_id INTEGER NOT NULL, step INTEGER NOT NULL);'
      );

      let inWriteTx = false;
      let interleavingCount = 0;
      let partialVisibilityCount = 0;
      let completedOps = 0;

      const makeWriteTx = (caller: string, txId: number): Promise<void> =>
        db.transaction(async (tx) => {
          inWriteTx = true;
          try {
            await tx.run('INSERT INTO probe_conc (caller, tx_id, step) VALUES (?, ?, ?)', [
              caller,
              txId,
              1,
            ]);
            // Yield while transaction is open to expose any queue interleaving bug.
            await delayMs(2);
            await tx.run('INSERT INTO probe_conc (caller, tx_id, step) VALUES (?, ?, ?)', [
              caller,
              txId,
              2,
            ]);
          } finally {
            inWriteTx = false;
          }
          completedOps += 1;
        });

      const makePlainRead = (): Promise<void> =>
        db
          .all<{ caller: string; tx_id: number; cnt: number }>(
            'SELECT caller, tx_id, COUNT(*) AS cnt FROM probe_conc GROUP BY caller, tx_id'
          )
          .then((rows) => {
            if (inWriteTx) {
              interleavingCount += 1;
            }
            for (let i = 0; i < rows.length; i += 1) {
              if (Number(rows[i].cnt) !== 2) {
                partialVisibilityCount += 1;
              }
            }
            completedOps += 1;
          });

      // Launch 20 simultaneous operations (10 write txs + 10 plain reads, alternating Caller A & B)
      const ops: Promise<void>[] = [];
      for (let i = 1; i <= 5; i += 1) {
        ops.push(makeWriteTx('A', i));
        ops.push(makePlainRead());
        ops.push(makeWriteTx('B', i));
        ops.push(makePlainRead());
      }
      await Promise.all(ops);

      const finalCountRows = await db.all<{ c: number }>('SELECT COUNT(*) AS c FROM probe_conc');
      const finalRows = finalCountRows.length > 0 ? Number(finalCountRows[0].c) : -1;

      const passed =
        completedOps === 20 &&
        finalRows === 20 &&
        interleavingCount === 0 &&
        partialVisibilityCount === 0;

      cases.push({
        id: 'b',
        name: 'Concurrency',
        passed,
        detail: `ops=${completedOps}/20, rows=${finalRows}/20, interleaves=${interleavingCount}, partial=${partialVisibilityCount}`,
      });
    } catch (err) {
      cases.push({
        id: 'b',
        name: 'Concurrency',
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    // ------------------------------------------------------------------
    // Probe (c): Lifecycle (prepared stmt cache -> close -> delete -> reopen)
    // ------------------------------------------------------------------
    try {
      // Exercise parameterized queries to populate the prepared statement cache.
      await activeDb.all('SELECT id, label FROM probe_rb WHERE id = ?', [99]);
      await activeDb.all('SELECT caller, tx_id FROM probe_conc WHERE caller = ?', ['A']);

      // Close (finalizes all cached prepared statements) and delete the DB file.
      const toClose = activeDb;
      activeDb = null;
      await toClose.close();
      await deleteDatabase(dbName);

      // Reopen a brand-new DB at the same name and verify clean state + write/read + FULL sync.
      activeDb = await openDatabase(dbName);
      const freshPragmas = await readConnectionPragmas(activeDb);
      const existingTables = await activeDb.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('probe_rb', 'probe_conc')"
      );
      await activeDb.exec(
        'CREATE TABLE probe_life (k TEXT PRIMARY KEY NOT NULL, v TEXT NOT NULL);'
      );
      await activeDb.run('INSERT INTO probe_life (k, v) VALUES (?, ?)', ['hello', 'fresh-db']);
      const rows = await activeDb.all<{ k: string; v: string }>(
        'SELECT k, v FROM probe_life WHERE k = ?',
        ['hello']
      );

      const passed =
        existingTables.length === 0 &&
        freshPragmas.synchronous === 2 &&
        rows.length === 1 &&
        rows[0].v === 'fresh-db';

      cases.push({
        id: 'c',
        name: 'Lifecycle',
        passed,
        detail: `oldTables=${existingTables.length}, freshSync=${freshPragmas.synchronous}(${freshPragmas.synchronousName}), readBack=${rows[0]?.v ?? 'none'}`,
      });
    } catch (err) {
      cases.push({
        id: 'c',
        name: 'Lifecycle',
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }

    if (activeDb !== null) {
      const toClose = activeDb;
      activeDb = null;
      await toClose.close();
    }
    await deleteDatabase(dbName);
    tempDbDeleted = true;

    const allPassed =
      pragmas.synchronous === 2 && pragmas.journalMode === 'wal' && cases.every((c) => c.passed);

    const report: AdapterProbesReport = {
      pragmas,
      cases,
      allPassed,
      tempDbDeleted,
    };

    log.info('Adapter probes completed', { reportText: formatAdapterProbesReport(report) });
    return report;
  } finally {
    if (activeDb !== null) {
      try {
        await activeDb.close();
      } catch {
        // Ignore cleanup close error.
      }
    }
    try {
      await deleteDatabase(dbName);
    } catch {
      // Ignore cleanup delete error.
    }
  }
}

export function formatAdapterProbesReport(report: AdapterProbesReport): string {
  const lines = [
    `Adapter Probes: ${report.allPassed ? 'PASS' : 'FAIL'}`,
    `PRAGMAs: synchronous=${report.pragmas.synchronous} (${report.pragmas.synchronousName}) | journal_mode=${report.pragmas.journalMode}`,
    ...report.cases.map(
      (c) => `  (${c.id}) ${c.name}: ${c.passed ? 'PASS' : 'FAIL'} — ${c.detail}`
    ),
    `Temp DB deleted: ${report.tempDbDeleted ? 'YES' : 'NO'}`,
  ];
  return lines.join('\n');
}
