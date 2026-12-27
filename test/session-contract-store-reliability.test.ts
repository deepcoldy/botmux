import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { Worker } from 'node:worker_threads';
import {
  SessionContractConflict,
  SessionContractStore,
  sessionContractStore,
  type SessionContractSnapshot,
} from '../src/services/session-contract-store.js';
import {
  openDatabaseSyncOrThrow,
  sqliteTransactionIsOpen,
  type DatabaseSyncLike,
} from '../src/services/sqlite-compat.js';

const ref = { appId: 'cli_reliability_test', sessionId: 'session_rel' };
const refSecond = { appId: 'cli_reliability_test', sessionId: 'session_rel_two' };
const worker = { workerId: 'worker_rel', generation: 1 };
const nextWorker = { workerId: 'worker_rel_next', generation: 2 };
const identity = {
  backend: 'tmux',
  physicalId: 'pid:777:start:1000',
  proof: 'process_start' as const,
  nativeSessionId: 'native_rel_1',
};

const directories: string[] = [];
const stores: SessionContractStore[] = [];
const dbs: DatabaseSyncLike[] = [];

function tempDir(prefix = 'session-contract-rel-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function openStore(dir = tempDir(), appId = ref.appId): SessionContractStore {
  const store = new SessionContractStore(dir, appId);
  stores.push(store);
  return store;
}

function openRawDb(filename: string): DatabaseSyncLike {
  const db = openDatabaseSyncOrThrow(filename);
  dbs.push(db);
  return db;
}

function keyOf(target: { appId: string; sessionId: string }): string {
  return JSON.stringify([target.appId, target.sessionId]);
}

function setupBoundSession(store: SessionContractStore, target = ref) {
  store.ensure(target);
  store.bindWorker(target, worker);
  const reserved = store.reserveRuntime(target, worker, 'binding-1');
  const runtime = store.bindRuntime(target, reserved, worker, identity);
  store.apply(target, { type: 'runtime_ready', runtime: runtime.ref });
  return runtime;
}

/** Wrap a real DatabaseSyncLike to observe transaction state or inject a
 *  concurrent revision bump right before a real SQL UPDATE on contracts. */
function wrapDb(
  inner: DatabaseSyncLike,
  hooks: {
    onPrepare?: (sql: string) => void;
    beforeRun?: (sql: string, inTransaction: boolean) => void;
    beforeGet?: (sql: string, inTransaction: boolean) => void;
    beforeAll?: (sql: string, inTransaction: boolean) => void;
    onExec?: (sql: string) => void;
  },
): DatabaseSyncLike {
  return {
    get isTransaction() { return inner.isTransaction; },
    get inTransaction() { return inner.inTransaction; },
    exec(sql: string) {
      hooks.onExec?.(sql);
      return inner.exec(sql);
    },
    prepare(sql: string) {
      hooks.onPrepare?.(sql);
      const stmt = inner.prepare(sql);
      return {
        get(...params: unknown[]) {
          hooks.beforeGet?.(sql, sqliteTransactionIsOpen(inner));
          return stmt.get(...params);
        },
        run(...params: unknown[]) {
          hooks.beforeRun?.(sql, sqliteTransactionIsOpen(inner));
          return stmt.run(...params);
        },
        all(...params: unknown[]) {
          hooks.beforeAll?.(sql, sqliteTransactionIsOpen(inner));
          return stmt.all(...params);
        },
      };
    },
    close() { return inner.close(); },
  };
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close(); } catch { /* cleanup */ }
  }
  for (const db of dbs.splice(0)) {
    try { db.close(); } catch { /* cleanup */ }
  }
  for (const dir of directories.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('session-contract-store reliability', () => {
  describe('1. transaction rollback, memory atomicity, and usingDatabase', () => {
    it('preserves the original error when SQLite already rolled back via RAISE(ROLLBACK)', () => {
      const store = openStore();
      store.ensure(ref);
      const external = openRawDb(store.filename);
      external.exec(
        "CREATE TRIGGER auto_rollback_contracts BEFORE UPDATE ON contracts BEGIN SELECT RAISE(ROLLBACK, 'trigger_auto_rollback'); END",
      );

      expect(() => store.apply(ref, { type: 'worker_bound', worker })).toThrow('trigger_auto_rollback');

      external.exec('DROP TRIGGER auto_rollback_contracts');
      // Connection must remain healthy with no lingering transaction lock.
      expect(store.apply(ref, { type: 'worker_bound', worker }).decision).toBe('applied');
      expect(store.read(ref)?.worker).toEqual(worker);
    });

    it('preserves the original error and releases the write lock on the original handle when the file is replaced mid-transaction', () => {
      const dir = tempDir();
      const store = openStore(dir);
      store.ensure(ref);
      const replacementPath = join(dir, 'replacement.db');
      copyFileSync(store.filename, replacementPath);

      expect(() => store.atomic(() => {
        store.apply(ref, { type: 'worker_bound', worker });
        renameSync(replacementPath, store.filename);
        throw new Error('inner_tx_failure');
      })).toThrow('inner_tx_failure');

      // The original store must detect replacement on subsequent calls, and the
      // replacement DB must be immediately writable (no leaked lock).
      expect(() => store.read(ref)).toThrow('session_contract_database_replaced');
      const reopened = openStore(dir);
      expect(reopened.read(ref)?.worker).toBeUndefined();
      expect(reopened.apply(ref, { type: 'worker_bound', worker }).decision).toBe('applied');
    });

    it('does not leak uncommitted epochFloors on transaction rollback (prevents permanent epoch holes)', () => {
      const store = openStore();
      store.ensure(ref);
      const first = store.reserveRuntime(ref, worker);
      expect(first.epoch).toBe(1);
      expect(store.knownEpochFloors().get(keyOf(ref))).toBe(1);

      expect(() => store.atomic(() => {
        const tentative = store.reserveRuntime(ref, worker);
        expect(tentative.epoch).toBe(2);
        // Uncommitted epoch must not be exposed via knownEpochFloors() before COMMIT.
        expect(store.knownEpochFloors().get(keyOf(ref))).toBe(1);
        throw new Error('rollback_after_reserve');
      })).toThrow('rollback_after_reserve');

      expect(store.knownEpochFloors().get(keyOf(ref))).toBe(1);
      expect(store.read(ref)?.runtimeEpoch).toBe(1);

      // Next allocation must reuse epoch 2 instead of leaving a hole at 2 and jumping to 3.
      const second = store.reserveRuntime(ref, worker);
      expect(second.epoch).toBe(2);
      expect(store.knownEpochFloors().get(keyOf(ref))).toBe(2);
    });

    it('does not advance writesSincePrune across rolled-back transactions', () => {
      const store = openStore();
      store.ensure(ref);
      const raw = openRawDb(store.filename);

      // Seed 1030 non-structural events (> retention.events = 1024).
      raw.exec('BEGIN IMMEDIATE');
      const insert = raw.prepare(
        'INSERT INTO events(session_key,event_id,type,decision,value,revision) VALUES(?,?,?,?,?,?)',
      );
      for (let i = 0; i < 1030; i++) {
        insert.run(keyOf(ref), `seed-${i}`, 'worker_bound', 'applied', `sha256:seed${i}`, 0);
      }
      raw.exec('COMMIT');

      // 127 rolled-back writes must NOT advance writesSincePrune toward retention.interval (128).
      for (let i = 0; i < 127; i++) {
        expect(() => store.atomic(() => {
          store.apply(ref, { type: 'worker_bound', worker }, `rolled-back-${i}`);
          throw new Error('abort_write');
        })).toThrow('abort_write');
      }

      // One committed write should have writesSincePrune = 1, NOT 128, so old events are NOT pruned yet.
      store.apply(ref, { type: 'worker_bound', worker }, 'committed-1');
      const count = (raw.prepare('SELECT count(*) AS total FROM events WHERE session_key=?').get(keyOf(ref)) as { total: number }).total;
      expect(count).toBe(1031);
    });

    it('isolates borrowed database operations from the owned store epochFloors and writesSincePrune', () => {
      const dir = tempDir();
      const store = openStore(dir);
      store.ensure(ref);
      expect(store.reserveRuntime(ref, worker).epoch).toBe(1);

      const borrowed = openRawDb(join(dir, 'borrowed.db'));
      store.usingDatabase(borrowed, () => {
        store.ensure(ref);
        store.apply(ref, { type: 'runtime_epoch_floor', epoch: 25 });
        for (let i = 0; i < 127; i++) {
          store.apply(ref, { type: 'worker_bound', worker }, `borrowed-evt-${i}`);
        }
      });

      // Owned store's epochFloors must remain 1 (not polluted to 25).
      expect(store.knownEpochFloors().get(keyOf(ref))).toBe(1);
      expect(store.reserveRuntime(ref, worker).epoch).toBe(2);

      // Owned store's writesSincePrune must not have been bumped by borrowed writes.
      const rawOwned = openRawDb(store.filename);
      rawOwned.exec('BEGIN IMMEDIATE');
      const ins = rawOwned.prepare(
        'INSERT INTO events(session_key,event_id,type,decision,value,revision) VALUES(?,?,?,?,?,?)',
      );
      for (let i = 0; i < 1030; i++) {
        ins.run(keyOf(ref), `owned-seed-${i}`, 'worker_bound', 'applied', `sha256:o${i}`, 0);
      }
      rawOwned.exec('COMMIT');

      store.apply(ref, { type: 'worker_bound', worker }, 'owned-after-borrowed');
      const ownedEvents = (rawOwned.prepare('SELECT count(*) AS total FROM events WHERE session_key=?').get(keyOf(ref)) as { total: number }).total;
      expect(ownedEvents).toBeGreaterThan(1024);
    });

    it('allows transaction() to begin, commit, and rollback inside usingDatabase() when the borrowed DB has no open transaction', () => {
      const dir = tempDir();
      const store = openStore(dir);
      const borrowed = openRawDb(join(dir, 'borrowed-no-tx.db'));

      store.usingDatabase(borrowed, () => {
        store.ensure(ref);
        expect(sqliteTransactionIsOpen(borrowed)).toBe(false);

        expect(() => store.atomic(() => {
          expect(sqliteTransactionIsOpen(borrowed)).toBe(true);
          const reserved = store.reserveRuntime(ref, worker);
          expect(reserved.epoch).toBe(1);
          throw new Error('borrowed_tx_abort');
        })).toThrow('borrowed_tx_abort');

        expect(sqliteTransactionIsOpen(borrowed)).toBe(false);
        expect(store.read(ref)?.runtimeEpoch).toBe(0);
      });
    });
  });

  describe('2. optimistic locking changes verification', () => {
    it('throws SessionContractConflict from apply() when UPDATE contracts matches 0 rows and rolls back', () => {
      const dir = tempDir();
      const store = openStore(dir);
      const target = openRawDb(join(dir, 'optimistic-apply.db'));

      store.usingDatabase(target, () => {
        store.ensure(ref);
      });

      let bumped = false;
      const racingDb = wrapDb(target, {
        beforeRun(sql) {
          if (!bumped && sql.startsWith('UPDATE contracts SET revision=?,value=? WHERE session_key=? AND revision=?')) {
            bumped = true;
            // Simulate concurrent writer bumping revision right before UPDATE runs.
            target.prepare('UPDATE contracts SET revision=revision+1 WHERE session_key=?').run(keyOf(ref));
          }
        },
      });

      expect(() => store.usingDatabase(racingDb, () => {
        store.apply(ref, { type: 'worker_bound', worker }, 'race-evt');
      })).toThrow(SessionContractConflict);

      // Event and revision bump must both be rolled back.
      const events = target.prepare('SELECT count(*) AS total FROM events WHERE session_key=?').get(keyOf(ref)) as { total: number };
      expect(events.total).toBe(0);
      const row = target.prepare('SELECT revision FROM contracts WHERE session_key=?').get(keyOf(ref)) as { revision: number };
      expect(row.revision).toBe(0);
    });

    it('throws SessionContractConflict from authorizeExecutionObserver() when UPDATE contracts matches 0 rows and rolls back observer grant', () => {
      const store = openStore();
      const firstRuntime = setupBoundSession(store);
      const execution = store.admitExecution(ref, 'turn-obs');
      store.bindQueuedExecution(ref, execution.ref, firstRuntime.ref);
      store.apply(ref, { type: 'execution_phase', execution: execution.ref, runtime: firstRuntime.ref, phase: 'accepted' });
      store.apply(ref, { type: 'runtime_lost', runtime: firstRuntime.ref, confirmed: false });

      // Successor worker binds a new runtime pointing to the same physical process.
      store.bindWorker(ref, nextWorker);
      const replacement = store.reserveRuntime(ref, nextWorker, 'binding-2');
      // Use a distinct runtime entity (same physical process) by creating an intermediate bare runtime first
      // or direct re-observation so source.ref !== current.ref while reusableRuntimeIdentity holds.
      const bare = store.bindRuntime(ref, replacement, nextWorker, {
        backend: identity.backend,
        physicalId: identity.physicalId,
        proof: 'process_start',
      });
      const current = store.bindRuntime(ref, bare.ref, nextWorker, identity);
      expect(current.ref.runtimeId).not.toBe(firstRuntime.ref.runtimeId);

      // Trigger bumps contracts.revision right after execution_observer entity is inserted,
      // causing authorizeExecutionObserver's optimistic UPDATE contracts to affect 0 rows.
      const raw = openRawDb(store.filename);
      raw.exec(
        "CREATE TRIGGER bump_rev_on_observer AFTER INSERT ON entities WHEN NEW.kind='execution_observer' BEGIN UPDATE contracts SET revision=revision+1 WHERE session_key=NEW.session_key; END",
      );

      expect(() => store.authorizeExecutionObserver(ref, nextWorker, execution.ref)).toThrow(SessionContractConflict);
      // Rollback must undo the execution_observer entity write as well.
      expect(store.authorizedExecutionObserver(ref, firstRuntime.ref, nextWorker, execution.ref)).toBe(false);

      raw.exec('DROP TRIGGER bump_rev_on_observer');
      expect(store.authorizeExecutionObserver(ref, nextWorker, execution.ref)).toBe(true);
      expect(store.authorizedExecutionObserver(ref, firstRuntime.ref, nextWorker, execution.ref)).toBe(true);
    });
  });

  describe('3. atomic multi-step writes (eliminating TOCTOU races)', () => {
    it('executes bindWorker() ensure + apply atomically so a failed apply leaves no orphaned session row', () => {
      const store = openStore();
      const raw = openRawDb(store.filename);
      raw.exec(
        "CREATE TRIGGER reject_worker_update BEFORE UPDATE ON contracts BEGIN SELECT RAISE(ABORT, 'worker_update_blocked'); END",
      );

      expect(() => store.bindWorker(ref, worker)).toThrow('worker_update_blocked');
      expect(store.read(ref)).toBeUndefined();

      raw.exec('DROP TRIGGER reject_worker_update');
      const bound = store.bindWorker(ref, worker);
      expect(bound.worker).toEqual(worker);
    });

    it('executes markUnresolvedExecutions() across multiple open executions in a single atomic transaction', () => {
      const store = openStore();
      const runtime = setupBoundSession(store);
      const exec1 = store.admitExecution(ref, 'turn-1');
      const exec2 = store.admitExecution(ref, 'turn-2');
      store.bindQueuedExecution(ref, exec1.ref, runtime.ref);
      store.bindQueuedExecution(ref, exec2.ref, runtime.ref);
      store.apply(ref, { type: 'execution_phase', execution: exec1.ref, runtime: runtime.ref, phase: 'running' });
      store.apply(ref, { type: 'execution_phase', execution: exec2.ref, runtime: runtime.ref, phase: 'running' });

      const raw = openRawDb(store.filename);
      // Abort on the 2nd execution_terminal event insert to verify the 1st is rolled back too.
      raw.exec(`
        CREATE TRIGGER abort_second_terminal BEFORE INSERT ON events
        WHEN NEW.type='execution_terminal'
          AND (SELECT count(*) FROM events WHERE session_key=NEW.session_key AND type='execution_terminal') >= 1
        BEGIN SELECT RAISE(ABORT, 'second_terminal_blocked'); END
      `);

      expect(() => store.markUnresolvedExecutions(ref, runtime.ref)).toThrow('second_terminal_blocked');
      expect(store.execution(ref, exec1.ref.executionId)?.phase).toBe('running');
      expect(store.execution(ref, exec2.ref.executionId)?.phase).toBe('running');

      raw.exec('DROP TRIGGER abort_second_terminal');
      store.markUnresolvedExecutions(ref, runtime.ref);
      expect(store.execution(ref, exec1.ref.executionId)?.phase).toBe('reconciling');
      expect(store.execution(ref, exec2.ref.executionId)?.phase).toBe('reconciling');
    });

    it('executes retainEpochFloors() atomically for all entries and rolls back both DB and epochFloors on error', () => {
      const store = openStore();
      store.ensure(ref);
      store.ensure(refSecond);
      expect(store.reserveRuntime(ref, worker).epoch).toBe(1);
      expect(store.reserveRuntime(refSecond, worker).epoch).toBe(1);

      const badFloors = new Map<string, number>([
        [keyOf(ref), 9],
        [keyOf({ appId: 'other_app', sessionId: 'bad' }), 10],
      ]);

      expect(() => store.retainEpochFloors(badFloors)).toThrow('contract_app_mismatch');
      expect(store.read(ref)?.runtimeEpoch).toBe(1);
      expect(store.knownEpochFloors().get(keyOf(ref))).toBe(1);
    });

    it('runs inheritExecutionContinuation() read-check-write inside a single transaction', () => {
      const dir = tempDir();
      const store = openStore(dir);
      const target = openRawDb(join(dir, 'inherit-tx.db'));

      let reserved2!: { runtimeId: string; epoch: number };
      let reserved3!: { runtimeId: string; epoch: number };
      store.usingDatabase(target, () => {
        const runtime1 = setupBoundSession(store);
        const exec = store.admitExecution(ref, 'turn-cont');
        store.bindQueuedExecution(ref, exec.ref, runtime1.ref);
        store.apply(ref, { type: 'execution_phase', execution: exec.ref, runtime: runtime1.ref, phase: 'running' });
        reserved2 = store.reserveRuntime(ref, worker, 'binding-2');
        store.planExecutionContinuation(ref, 'binding-2', reserved2, worker, {
          reason: 'traex-auto-model',
          execution: exec.ref,
          from: runtime1.ref,
          nativeSessionId: identity.nativeSessionId,
        });
        reserved3 = store.reserveRuntime(ref, worker, 'binding-3');
        store.bindRuntime(ref, reserved3, worker, {
          ...identity,
          physicalId: 'pid:888:start:2000',
        });
      });

      const txStates: boolean[] = [];
      let beginCount = 0;
      const observed = wrapDb(target, {
        onExec(sql) { if (sql === 'BEGIN IMMEDIATE') beginCount++; },
        beforeGet(_sql, inTx) { txStates.push(inTx); },
        beforeRun(_sql, inTx) { txStates.push(inTx); },
      });

      store.usingDatabase(observed, () => {
        store.inheritExecutionContinuation(ref, 'binding-2', 'binding-3', worker);
      });

      expect(beginCount).toBe(1);
      expect(txStates.length).toBeGreaterThan(0);
      expect(txStates.every(Boolean)).toBe(true);
    });

    it('runs confirmContinuationFailureDelivery() check and versioned write inside a single transaction', () => {
      const dir = tempDir();
      const store = openStore(dir);
      const target = openRawDb(join(dir, 'confirm-failure-tx.db'));

      let executionRef!: { executionId: string; turnId: string };
      store.usingDatabase(target, () => {
        const runtime = setupBoundSession(store);
        const exec = store.admitExecution(ref, 'turn-fail');
        executionRef = exec.ref;
        store.bindQueuedExecution(ref, exec.ref, runtime.ref);
        store.apply(ref, {
          type: 'execution_terminal',
          execution: exec.ref,
          runtime: runtime.ref,
          status: 'failed',
          evidence: 'native_terminal',
          errorCode: 'rotation_failed',
        });
      });

      const txStates: boolean[] = [];
      let beginCount = 0;
      const observed = wrapDb(target, {
        onExec(sql) { if (sql === 'BEGIN IMMEDIATE') beginCount++; },
        beforeGet(_sql, inTx) { txStates.push(inTx); },
        beforeRun(_sql, inTx) { txStates.push(inTx); },
      });

      store.usingDatabase(observed, () => {
        store.confirmContinuationFailureDelivery(ref, executionRef, 'rotation_failed');
      });

      expect(beginCount).toBe(1);
      expect(txStates.length).toBeGreaterThan(0);
      expect(txStates.every(Boolean)).toBe(true);
      store.usingDatabase(target, () => {
        expect(store.continuationFailureDelivered(ref, executionRef, 'rotation_failed')).toBe(true);
      });
    });
  });

  describe('4. restore() corrupt snapshot validation and sessions projection sync', () => {
    it('rejects malformed or incomplete snapshots without wiping existing tables', () => {
      const store = openStore();
      const runtime = setupBoundSession(store);
      const exec = store.admitExecution(ref, 'turn-keep');
      store.bindQueuedExecution(ref, exec.ref, runtime.ref);
      store.deferEvent(ref, 'binding-1', 'def-1', 1, { type: 'ping' });
      store.acceptObservation(ref, worker, runtime.ref, 1);

      const baseline = store.snapshot(ref);
      expect(baseline.tables.entities.length).toBeGreaterThan(0);
      expect(baseline.tables.events.length).toBeGreaterThan(0);
      expect(baseline.tables.runtime_bindings.length).toBeGreaterThan(0);
      expect(baseline.tables.runtime_producers.length).toBeGreaterThan(0);
      expect(baseline.tables.deferred_events.length).toBeGreaterThan(0);
      expect(baseline.tables.observation_watermarks.length).toBeGreaterThan(0);

      const corruptCases: Array<[string, unknown, string]> = [
        ['null snapshot', null, 'invalid_contract_checkpoint'],
        ['array snapshot', [], 'invalid_contract_checkpoint'],
        ['wrong version', { ...structuredClone(baseline), version: 1 }, 'invalid_contract_checkpoint'],
        ['missing session', { version: 2, tables: structuredClone(baseline.tables) }, 'invalid_contract_checkpoint'],
        ['missing session.ref', { version: 2, session: { revision: 0, runtimeEpoch: 0 }, tables: structuredClone(baseline.tables) }, 'invalid_contract_checkpoint'],
        ['non-string ref.sessionId', { ...structuredClone(baseline), session: { ...structuredClone(baseline.session), ref: { appId: ref.appId, sessionId: 42 } } }, 'invalid_contract_checkpoint'],
        ['negative revision', { ...structuredClone(baseline), session: { ...structuredClone(baseline.session), revision: -1 } }, 'invalid_contract_checkpoint'],
        ['non-integer revision', { ...structuredClone(baseline), session: { ...structuredClone(baseline.session), revision: 1.5 } }, 'invalid_contract_checkpoint'],
        ['NaN runtimeEpoch', { ...structuredClone(baseline), session: { ...structuredClone(baseline.session), runtimeEpoch: Number.NaN } }, 'invalid_contract_checkpoint'],
        ['negative runtimeEpoch', { ...structuredClone(baseline), session: { ...structuredClone(baseline.session), runtimeEpoch: -2 } }, 'invalid_contract_checkpoint'],
        ['missing tables object', { version: 2, session: structuredClone(baseline.session) }, 'invalid_contract_checkpoint'],
        ['non-array table value', { ...structuredClone(baseline), tables: { ...structuredClone(baseline.tables), events: {} } }, 'invalid_contract_checkpoint'],
        ['null row in table', { ...structuredClone(baseline), tables: { ...structuredClone(baseline.tables), events: [null] } }, 'invalid_contract_checkpoint'],
        ['array row in table', { ...structuredClone(baseline), tables: { ...structuredClone(baseline.tables), events: [[]] } }, 'invalid_contract_checkpoint'],
        ['Date row in table', { ...structuredClone(baseline), tables: { ...structuredClone(baseline.tables), events: [new Date()] } }, 'invalid_contract_checkpoint'],
        ['empty row object', { ...structuredClone(baseline), tables: { ...structuredClone(baseline.tables), events: [{}] } }, 'invalid_contract_checkpoint'],
        ['scope mismatch row', { ...structuredClone(baseline), tables: { ...structuredClone(baseline.tables), events: [{ session_key: keyOf(refSecond), event_id: 'e' }] } }, 'contract_checkpoint_scope_mismatch'],
        ['invalid column name', { ...structuredClone(baseline), tables: { ...structuredClone(baseline.tables), events: [{ session_key: keyOf(ref), 'bad-col': 'x' }] } }, 'invalid_checkpoint_column'],
      ];

      for (const table of ['entities', 'events', 'runtime_bindings', 'runtime_producers', 'deferred_events', 'observation_watermarks'] as const) {
        const missingTable = structuredClone(baseline) as unknown as { version: number; session: unknown; tables: Record<string, unknown> };
        delete missingTable.tables[table];
        corruptCases.push([`missing table ${table}`, missingTable, 'invalid_contract_checkpoint']);
      }

      for (const [_label, payload, expectedError] of corruptCases) {
        expect(() => store.restore(payload as SessionContractSnapshot)).toThrow(expectedError);
        // Existing rows across all tables must remain completely intact.
        expect(store.snapshot(ref)).toEqual(baseline);
      }
    });

    it('synchronizes the shared sessions projection table when restore() writes contracts', () => {
      const store = openStore();
      setupBoundSession(store);
      const raw = openRawDb(store.filename);
      raw.exec('CREATE TABLE sessions(session_id TEXT PRIMARY KEY, status TEXT, row TEXT)');
      raw.prepare('INSERT INTO sessions(session_id, status, row) VALUES(?,?,?)').run(
        ref.sessionId,
        'active',
        JSON.stringify({ sessionId: ref.sessionId, status: 'active', sessionContractRevision: 0, sessionLifecycle: 'active' }),
      );

      // Snapshot an active state, then close the session and take a closed snapshot.
      const activeSnapshot = store.snapshot(ref);
      const closeOp = store.beginOperation(ref, 'close').operation;
      store.apply(ref, { type: 'control_started', operationId: closeOp.operationId });
      store.apply(ref, { type: 'control_result', operationId: closeOp.operationId, phase: 'confirmed' });
      const closedSnapshot = store.snapshot(ref);

      // Reset sessions projection back to stale active revision 0, then restore closedSnapshot.
      raw.prepare('UPDATE sessions SET status=?, row=? WHERE session_id=?').run(
        'active',
        JSON.stringify({ sessionId: ref.sessionId, status: 'active', sessionContractRevision: 0, sessionLifecycle: 'active' }),
        ref.sessionId,
      );

      store.restore(closedSnapshot);
      const afterClosed = raw.prepare('SELECT status, row FROM sessions WHERE session_id=?').get(ref.sessionId) as { status: string; row: string };
      expect(afterClosed.status).toBe('closed');
      expect(JSON.parse(afterClosed.row)).toMatchObject({
        status: 'closed',
        sessionLifecycle: 'closed',
        sessionContractRevision: closedSnapshot.session.revision,
      });
      expect(JSON.parse(afterClosed.row).closedAt).toBeTruthy();

      // Restoring an active snapshot over a closed sessions row must also project active status back.
      store.restore(activeSnapshot);
      const afterActive = raw.prepare('SELECT status, row FROM sessions WHERE session_id=?').get(ref.sessionId) as { status: string; row: string };
      expect(afterActive.status).toBe('active');
      expect(JSON.parse(afterActive.row)).toMatchObject({
        status: 'active',
        sessionLifecycle: 'active',
        sessionContractRevision: activeSnapshot.session.revision,
      });
    });
  });

  describe('5. constructor FD leak, Open-vs-Stat TOCTOU, permissions, and cache key normalization', () => {
    it('closes the opened SQLite handle when initialization fails so file descriptors do not leak', () => {
      const dir = tempDir();
      const storeDir = join(dir, 'session-stores', ref.appId);
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const dbPath = join(storeDir, 'sessions.db');
      writeFileSync(dbPath, 'not a valid sqlite database payload');

      const fdDir = existsSync('/dev/fd') ? '/dev/fd' : existsSync('/proc/self/fd') ? '/proc/self/fd' : undefined;
      const beforeCount = fdDir ? readdirSync(fdDir).length : 0;

      for (let i = 0; i < 40; i++) {
        expect(() => new SessionContractStore(dir, ref.appId)).toThrow();
      }

      if (fdDir) {
        const afterCount = readdirSync(fdDir).length;
        // Without closing on init error, 40 failed opens leak >= 40 FDs.
        expect(afterCount - beforeCount).toBeLessThan(10);
      }
    });

    it('tightens pre-existing directory to 0o700 and DB/-wal/-shm files to 0o600 while ignoring missing WAL/SHM', () => {
      const dir = tempDir();
      const storeDir = join(dir, 'session-stores', ref.appId);
      mkdirSync(storeDir, { recursive: true, mode: 0o755 });
      chmodSync(storeDir, 0o755);

      const initial = new SessionContractStore(dir, ref.appId);
      initial.ensure(ref);
      const dbFile = initial.filename;
      // Loosen permissions on dir, db, wal, shm before reopening.
      chmodSync(storeDir, 0o755);
      chmodSync(dbFile, 0o644);
      if (existsSync(`${dbFile}-wal`)) chmodSync(`${dbFile}-wal`, 0o644);
      if (existsSync(`${dbFile}-shm`)) chmodSync(`${dbFile}-shm`, 0o644);

      const reopened = openStore(dir);
      expect(statSync(storeDir).mode & 0o777).toBe(0o700);
      expect(statSync(dbFile).mode & 0o777).toBe(0o600);
      if (existsSync(`${dbFile}-wal`)) expect(statSync(`${dbFile}-wal`).mode & 0o777).toBe(0o600);
      if (existsSync(`${dbFile}-shm`)) expect(statSync(`${dbFile}-shm`).mode & 0o777).toBe(0o600);

      initial.close();
      reopened.close();

      // Remove -wal and -shm cleanly after checkpoint and verify reopening tolerates ENOENT.
      const cleaner = openDatabaseSyncOrThrow(dbFile);
      cleaner.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      cleaner.close();
      try { unlinkSync(`${dbFile}-wal`); } catch { /* absent */ }
      try { unlinkSync(`${dbFile}-shm`); } catch { /* absent */ }

      const third = openStore(dir);
      expect(third.read(ref)?.lifecycle).toBe('active');
    });

    it('detects Open-vs-Stat atomic database replacement during constructor and retries onto the replacement inode', async () => {
      const dir = tempDir();
      const storeDir = join(dir, 'session-stores', ref.appId);
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const dbPath = join(storeDir, 'sessions.db');

      // Create initial DB (inode A) in DELETE journal mode with a real table so
      // BEGIN EXCLUSIVE + INSERT acquires an OS-level exclusive lock that blocks
      // constructor's PRAGMA journal_mode=WAL until the worker swaps the inode.
      const initDb = openDatabaseSyncOrThrow(dbPath);
      initDb.exec('PRAGMA journal_mode=DELETE; CREATE TABLE _lock(id INTEGER);');
      initDb.close();

      // Prepare replacement DB (inode B) containing a committed session row for refSecond.
      const repDir = tempDir('rep-');
      const repStore = new SessionContractStore(repDir, ref.appId);
      repStore.ensure(refSecond);
      repStore.bindWorker(refSecond, worker);
      repStore.close();
      const repCheckpoint = openDatabaseSyncOrThrow(repStore.filename);
      repCheckpoint.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');
      repCheckpoint.close();
      const repPath = join(dir, 'replacement.db');
      copyFileSync(repStore.filename, repPath);

      const signalBuffer = new SharedArrayBuffer(16);
      const signal = new Int32Array(signalBuffer);
      const workerCode = `
        const { workerData } = require('node:worker_threads');
        const { renameSync } = require('node:fs');
        const open = (p) => typeof Bun !== 'undefined'
          ? new (require('bun:sqlite').Database)(p)
          : new (require('node:sqlite').DatabaseSync)(p);
        const sig = new Int32Array(workerData.signalBuffer);
        const held = open(workerData.targetPath);
        held.exec('BEGIN EXCLUSIVE; INSERT INTO _lock VALUES(1);');
        Atomics.store(sig, 0, 1);
        Atomics.notify(sig, 0);
        Atomics.wait(sig, 1, 0, 120);
        renameSync(workerData.replacementPath, workerData.targetPath);
        Atomics.store(sig, 2, 1);
        held.exec('ROLLBACK');
        held.close();
      `;
      const bg = new Worker(workerCode, {
        eval: true,
        workerData: { targetPath: dbPath, replacementPath: repPath, signalBuffer },
      });

      try {
        // Wait until worker holds EXCLUSIVE lock on inode A.
        while (Atomics.load(signal, 0) === 0) {
          Atomics.wait(signal, 0, 0, 20);
        }
        const store = openStore(dir);
        expect(Atomics.load(signal, 2)).toBe(1);
        expect(store.isCurrentDatabase()).toBe(true);
        // Must be connected to inode B (containing refSecond), NOT orphaned inode A!
        expect(store.read(refSecond)?.worker).toEqual(worker);
      } finally {
        await bg.terminate();
      }
    });

    it('fails closed with session_contract_database_replaced when replacement repeats across all constructor retry attempts', async () => {
      const dir = tempDir();
      const storeDir = join(dir, 'session-stores', ref.appId);
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const dbPath = join(storeDir, 'sessions.db');

      const makeDeleteModeDb = (path: string) => {
        const db = openDatabaseSyncOrThrow(path);
        db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE _lock(id INTEGER);');
        db.close();
      };
      makeDeleteModeDb(dbPath);
      const replacements = [join(dir, 'rep1.db'), join(dir, 'rep2.db'), join(dir, 'rep3.db')];
      for (const path of replacements) makeDeleteModeDb(path);

      const signalBuffer = new SharedArrayBuffer(16);
      const signal = new Int32Array(signalBuffer);
      const workerCode = `
        const { workerData } = require('node:worker_threads');
        const { renameSync } = require('node:fs');
        const open = (p) => typeof Bun !== 'undefined'
          ? new (require('bun:sqlite').Database)(p)
          : new (require('node:sqlite').DatabaseSync)(p);
        const sig = new Int32Array(workerData.signalBuffer);
        const locks = [open(workerData.targetPath), open(workerData.replacements[0]), open(workerData.replacements[1])];
        for (const db of locks) db.exec('BEGIN EXCLUSIVE; INSERT INTO _lock VALUES(1);');
        Atomics.store(sig, 0, 1);
        Atomics.notify(sig, 0);
        const delays = [150, 250, 250];
        for (let i = 0; i < 3; i++) {
          Atomics.wait(sig, 1, 0, delays[i]);
          renameSync(workerData.replacements[i], workerData.targetPath);
          locks[i].exec('ROLLBACK');
          locks[i].close();
        }
      `;
      const bg = new Worker(workerCode, {
        eval: true,
        workerData: { targetPath: dbPath, replacements, signalBuffer },
      });

      try {
        while (Atomics.load(signal, 0) === 0) {
          Atomics.wait(signal, 0, 0, 20);
        }
        expect(() => new SessionContractStore(dir, ref.appId)).toThrow('session_contract_database_replaced');
      } finally {
        await bg.terminate();
      }
    });

    it('normalizes dataDir via resolve() in sessionContractStore() cache key', () => {
      const dir = tempDir();
      const nested = join(dir, 'sub');
      mkdirSync(nested, { recursive: true });

      const canonical = sessionContractStore(dir, ref.appId);
      stores.push(canonical);
      const withTrailingSlash = sessionContractStore(`${dir}/`, ref.appId);
      const withDotDot = sessionContractStore(join(nested, '..'), ref.appId);
      const withRelative = sessionContractStore(relative(process.cwd(), dir), ref.appId);

      expect(withTrailingSlash).toBe(canonical);
      expect(withDotDot).toBe(canonical);
      expect(withRelative).toBe(canonical);
    });
  });
});
