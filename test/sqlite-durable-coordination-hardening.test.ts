import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DURABLE_INBOX_LANE_LARK_MESSAGE,
  type SessionLease,
} from '../src/services/durable-coordination.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import {
  SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION,
  SqliteDurableCoordinationStore,
} from '../src/services/sqlite-durable-coordination.js';
import { isBunRuntime, tsEvalArgs, tsRunnerPrefix } from './helpers/ts-runner.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'botmux-sqlite-coord-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function acquired(
  result: Awaited<ReturnType<SqliteDurableCoordinationStore['acquireSessionLease']>>,
): SessionLease {
  expect(result.kind).toBe('acquired');
  if (result.kind !== 'acquired') throw new Error('expected acquired lease');
  return result.lease;
}

/**
 * Returns true iff the target SQLite file currently has an active write lock
 * held by another connection (e.g., inside `BEGIN IMMEDIATE`).
 */
function probeWriteLockHeld(probeDb: DatabaseSyncLike): boolean {
  try {
    probeDb.exec('BEGIN IMMEDIATE');
  } catch {
    return true;
  }
  try {
    probeDb.exec('ROLLBACK');
  } catch {
    // ignore cleanup error
  }
  return false;
}

function runSubprocess(
  command: string,
  args: string[],
  env?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

/**
 * Spawn a short-lived child process that acquires a real SQLite `BEGIN IMMEDIATE`
 * write lock on `dbPath`, signals readiness via stdout, holds the lock for
 * `holdMs`, and commits. Works identically under both Bun (`bun:sqlite`) and
 * Node (`node:sqlite`).
 */
function spawnLockHolder(
  dbPath: string,
  holdMs: number,
): Promise<{ waitDone: () => Promise<{ code: number | null; stderr: string }> }> {
  const script = isBunRuntime()
    ? `
      const { Database } = require('bun:sqlite');
      const db = new Database(process.env.DB_PATH);
      db.exec('PRAGMA busy_timeout = 3000;');
      db.exec('BEGIN IMMEDIATE;');
      process.stdout.write('LOCKED\\n');
      setTimeout(() => {
        db.exec('COMMIT;');
        db.close(true);
      }, Number(process.env.HOLD_MS));
    `
    : `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.env.DB_PATH);
      db.exec('PRAGMA busy_timeout = 3000;');
      db.exec('BEGIN IMMEDIATE;');
      process.stdout.write('LOCKED\\n');
      setTimeout(() => {
        db.exec('COMMIT;');
        db.close();
      }, Number(process.env.HOLD_MS));
    `;
  const args = isBunRuntime() ? ['-e', script] : ['--no-warnings', '-e', script];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, DB_PATH: dbPath, HOLD_MS: String(holdMs) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    const donePromise = new Promise<{ code: number | null; stderr: string }>((res, rej) => {
      child.on('error', err => {
        if (!settled) { settled = true; reject(err); }
        rej(err);
      });
      child.on('close', code => {
        if (!settled) {
          settled = true;
          reject(new Error(`lock holder exited before locking (code=${code}): ${stderr}`));
        }
        res({ code, stderr });
      });
    });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.stdout.on('data', chunk => {
      if (!settled && String(chunk).includes('LOCKED')) {
        settled = true;
        resolve({ waitDone: () => donePromise });
      }
    });
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SqliteDurableCoordinationStore hardening', () => {
  describe('post-BEGIN-IMMEDIATE clock sampling across all write transactions', () => {
    it('samples the store clock only while holding the BEGIN IMMEDIATE write lock across every write method', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'coordination.db');

      let now = 1_000;
      let probeDb: DatabaseSyncLike | null = null;
      let observations: boolean[] = [];

      const store = new SqliteDurableCoordinationStore(dbPath, {
        now: () => {
          if (probeDb) observations.push(probeWriteLockHeld(probeDb));
          return now;
        },
      });
      probeDb = openDatabaseSyncOrThrow(dbPath);
      probeDb.exec('PRAGMA busy_timeout = 0;');

      const expectClockSampledUnderWriteLock = async <T>(
        label: string,
        op: () => Promise<T>,
      ): Promise<T> => {
        observations = [];
        const result = await op();
        expect(observations.length, `${label} should sample clock at least once`).toBeGreaterThanOrEqual(1);
        expect(
          observations.every(Boolean),
          `${label} sampled clock before BEGIN IMMEDIATE acquired the write lock: ${JSON.stringify(observations)}`,
        ).toBe(true);
        return result;
      };

      // 1. acquireSessionLease
      const lease = acquired(await expectClockSampledUnderWriteLock('acquireSessionLease', () =>
        store.acquireSessionLease({ sessionKey: 'sess-1', ownerId: 'w-1', leaseDurationMs: 500 }),
      ));

      // 2. renewSessionLease
      now = 1_100;
      const renewed = await expectClockSampledUnderWriteLock('renewSessionLease', () =>
        store.renewSessionLease({ lease, leaseDurationMs: 500 }),
      );
      expect(renewed.kind).toBe('applied');

      // 3. writeSession
      now = 1_110;
      const writtenSession = await expectClockSampledUnderWriteLock('writeSession', () =>
        store.writeSession({ lease, expectedRevision: null, value: { step: 1 } }),
      );
      expect(writtenSession).toMatchObject({ kind: 'written', record: { revision: 1, updatedAt: 1_110 } });

      // 4. writeAuxiliaryState
      const auxLease = acquired(await expectClockSampledUnderWriteLock('acquireSessionLease(aux)', () =>
        store.acquireSessionLease({ sessionKey: 'aux::k1', ownerId: 'w-1', leaseDurationMs: 500 }),
      ));
      now = 1_120;
      const writtenAux = await expectClockSampledUnderWriteLock('writeAuxiliaryState', () =>
        store.writeAuxiliaryState({ lease: auxLease, expectedRevision: null, value: { v: 1 } }),
      );
      expect(writtenAux).toMatchObject({ kind: 'written', record: { revision: 1, updatedAt: 1_120 } });

      // 5. writeAuxiliaryStateConditionalOnLease
      now = 1_130;
      const writtenCondAux = await expectClockSampledUnderWriteLock('writeAuxiliaryStateConditionalOnLease', () =>
        store.writeAuxiliaryStateConditionalOnLease({
          lease,
          stateKey: 'aux::cond-1',
          expectedRevision: null,
          value: { ok: true },
        }),
      );
      expect(writtenCondAux).toMatchObject({ kind: 'written', record: { revision: 1, updatedAt: 1_130 } });

      // 6. deleteAuxiliaryState
      now = 1_140;
      const deletedAux = await expectClockSampledUnderWriteLock('deleteAuxiliaryState', () =>
        store.deleteAuxiliaryState({ lease: auxLease, expectedRevision: 1 }),
      );
      expect(deletedAux).toEqual({ kind: 'deleted' });

      // 7. enqueueInboxWithLease
      now = 1_150;
      const enqInbox = await expectClockSampledUnderWriteLock('enqueueInboxWithLease', () =>
        store.enqueueInboxWithLease({
          lease,
          event: {
            eventId: 'evt-1',
            partitionKey: 'p-1',
            payload: { n: 1 },
            visibleAt: 1_000,
            createdAt: 1_000,
          },
        }),
      );
      expect(enqInbox).toEqual({ kind: 'inserted' });

      // 8. claimNextInbox
      now = 1_160;
      const claim1 = await expectClockSampledUnderWriteLock('claimNextInbox', () =>
        store.claimNextInbox({ workerId: 'worker-1', leaseDurationMs: 100 }),
      );
      expect(claim1?.event.eventId).toBe('evt-1');

      // 9. renewInboxClaim
      now = 1_170;
      const renewedClaim = await expectClockSampledUnderWriteLock('renewInboxClaim', () =>
        store.renewInboxClaim({ claim: claim1!, leaseDurationMs: 100 }),
      );
      expect(renewedClaim.kind).toBe('applied');

      // 10. retryInboxClaim
      now = 1_180;
      const retriedClaim = await expectClockSampledUnderWriteLock('retryInboxClaim', () =>
        store.retryInboxClaim({ claim: claim1!, visibleAt: 1_180 }),
      );
      expect(retriedClaim).toEqual({ kind: 'applied' });

      // 11. completeInboxClaim
      now = 1_190;
      const claim2 = await expectClockSampledUnderWriteLock('claimNextInbox(2)', () =>
        store.claimNextInbox({ workerId: 'worker-1', leaseDurationMs: 100 }),
      );
      now = 1_200;
      const completedClaim = await expectClockSampledUnderWriteLock('completeInboxClaim', () =>
        store.completeInboxClaim(claim2!),
      );
      expect(completedClaim).toEqual({ kind: 'applied' });

      // 12. pruneTerminalCoordinationRecords (already fixed; keep covered)
      now = 1_205;
      const pruned = await expectClockSampledUnderWriteLock('pruneTerminalCoordinationRecords', () =>
        store.pruneTerminalCoordinationRecords({ lease, inboxCompletedBefore: 1_200, limitPerTable: 10 }),
      );
      expect(pruned).toEqual({ kind: 'pruned', inboxDeleted: 1, hasMore: false });

      // 13. enqueueOutbox
      now = 1_210;
      const enqOutbox = await expectClockSampledUnderWriteLock('enqueueOutbox', () =>
        store.enqueueOutbox({
          lease,
          message: {
            messageId: 'msg-1',
            sessionKey: 'sess-1',
            payload: { text: 'hi' },
            visibleAt: 1_200,
            createdAt: 1_200,
          },
        }),
      );
      expect(enqOutbox).toEqual({ kind: 'inserted' });

      // 14. reserveNextOutbox
      now = 1_220;
      const res1 = await expectClockSampledUnderWriteLock('reserveNextOutbox', () =>
        store.reserveNextOutbox({ workerId: 'sender-1', leaseDurationMs: 100 }),
      );
      expect(res1?.record.messageId).toBe('msg-1');

      // 15. beginOutboxAttempt
      now = 1_230;
      const att1 = await expectClockSampledUnderWriteLock('beginOutboxAttempt', () =>
        store.beginOutboxAttempt({ reservation: res1! }),
      );
      expect(att1.kind).toBe('applied');
      if (att1.kind !== 'applied') throw new Error('expected applied outbox attempt');

      // 16. retryOutboxAttempt
      now = 1_240;
      const retriedOutbox = await expectClockSampledUnderWriteLock('retryOutboxAttempt', () =>
        store.retryOutboxAttempt({ attempt: att1.attempt, visibleAt: 1_240, error: 'pre-send err' }),
      );
      expect(retriedOutbox).toMatchObject({ kind: 'applied', record: { state: 'pending', updatedAt: 1_240 } });

      // 17. markOutboxAmbiguous
      now = 1_250;
      const res2 = await store.reserveNextOutbox({ workerId: 'sender-1', leaseDurationMs: 100 });
      const att2 = await store.beginOutboxAttempt({ reservation: res2! });
      if (att2.kind !== 'applied') throw new Error('expected applied outbox attempt 2');
      now = 1_260;
      const markedAmb = await expectClockSampledUnderWriteLock('markOutboxAmbiguous', () =>
        store.markOutboxAmbiguous({ attempt: att2.attempt, error: 'unknown outcome' }),
      );
      expect(markedAmb).toMatchObject({ kind: 'applied', record: { state: 'ambiguous', updatedAt: 1_260 } });

      // 18. reserveAmbiguousOutbox
      now = 1_400;
      const ambRes1 = await expectClockSampledUnderWriteLock('reserveAmbiguousOutbox', () =>
        store.reserveAmbiguousOutbox({ workerId: 'reconciler-1', leaseDurationMs: 100, minAmbiguousAgeMs: 50 }),
      );
      expect(ambRes1?.record.messageId).toBe('msg-1');

      // 19. requeueAmbiguousOutbox (also verifies visibleAt aligns with post-lock now)
      now = 1_410;
      const requeuedAmb = await expectClockSampledUnderWriteLock('requeueAmbiguousOutbox', () =>
        store.requeueAmbiguousOutbox({ reservation: ambRes1!, error: 'confirmed unsent' }),
      );
      expect(requeuedAmb).toMatchObject({
        kind: 'applied',
        record: { state: 'pending', visibleAt: 1_410, updatedAt: 1_410 },
      });

      // 20. abandonAmbiguousOutbox
      now = 1_420;
      const res3 = await store.reserveNextOutbox({ workerId: 'sender-1', leaseDurationMs: 100 });
      const att3 = await store.beginOutboxAttempt({ reservation: res3! });
      if (att3.kind !== 'applied') throw new Error('expected applied outbox attempt 3');
      await store.markOutboxAmbiguous({ attempt: att3.attempt, error: 'unknown 2' });
      now = 1_550;
      const ambRes2 = await store.reserveAmbiguousOutbox({
        workerId: 'reconciler-1', leaseDurationMs: 100, minAmbiguousAgeMs: 50,
      });
      expect(ambRes2?.record.messageId).toBe('msg-1');
      now = 1_560;
      const abandonedAmb = await expectClockSampledUnderWriteLock('abandonAmbiguousOutbox', () =>
        store.abandonAmbiguousOutbox({
          reservation: ambRes2!,
          receipt: { abandoned: true },
          error: 'expired',
        }),
      );
      expect(abandonedAmb).toMatchObject({
        kind: 'applied',
        record: { state: 'delivered', updatedAt: 1_560, visibleAt: 1_410 },
      });

      // 21. completeOutboxAttempt (fresh message)
      now = 1_570;
      await store.enqueueOutbox({
        lease,
        message: { messageId: 'msg-2', sessionKey: 'sess-1', payload: { text: 'ok' }, visibleAt: 1_570, createdAt: 1_570 },
      });
      const res4 = await store.reserveNextOutbox({ workerId: 'sender-1', leaseDurationMs: 100 });
      const att4 = await store.beginOutboxAttempt({ reservation: res4! });
      if (att4.kind !== 'applied') throw new Error('expected applied outbox attempt 4');
      now = 1_580;
      const completedOutbox = await expectClockSampledUnderWriteLock('completeOutboxAttempt', () =>
        store.completeOutboxAttempt({ attempt: att4.attempt, receipt: { id: 'om_2' } }),
      );
      expect(completedOutbox).toMatchObject({ kind: 'applied', record: { state: 'delivered', updatedAt: 1_580 } });

      // 22. enqueueControlOperation
      now = 1_585;
      const enqCtrl = await expectClockSampledUnderWriteLock('enqueueControlOperation', () =>
        store.enqueueControlOperation({
          lease,
          operation: {
            operationId: 'ctrl-1',
            sessionKey: 'sess-1',
            payload: { action: 'close' },
            createdAt: 1_585,
          },
        }),
      );
      expect(enqCtrl).toEqual({ kind: 'inserted' });

      // 23. beginControlOperationAttempt
      now = 1_586;
      const ctrlAtt1 = await expectClockSampledUnderWriteLock('beginControlOperationAttempt', () =>
        store.beginControlOperationAttempt({ lease, operationId: 'ctrl-1' }),
      );
      expect(ctrlAtt1.kind).toBe('applied');
      if (ctrlAtt1.kind !== 'applied') throw new Error('expected applied control attempt');

      // 24. retryControlOperationAttempt
      now = 1_587;
      const retriedCtrl = await expectClockSampledUnderWriteLock('retryControlOperationAttempt', () =>
        store.retryControlOperationAttempt({ attempt: ctrlAtt1.attempt, error: 'pre-dispatch err' }),
      );
      expect(retriedCtrl).toMatchObject({ kind: 'applied', record: { state: 'pending', updatedAt: 1_587 } });

      // 25. markControlOperationAmbiguous
      now = 1_588;
      const ctrlAtt2 = await store.beginControlOperationAttempt({ lease, operationId: 'ctrl-1' });
      if (ctrlAtt2.kind !== 'applied') throw new Error('expected applied control attempt 2');
      now = 1_589;
      const ambCtrl = await expectClockSampledUnderWriteLock('markControlOperationAmbiguous', () =>
        store.markControlOperationAmbiguous({ attempt: ctrlAtt2.attempt, error: 'transport unknown' }),
      );
      expect(ambCtrl).toMatchObject({ kind: 'applied', record: { state: 'ambiguous', updatedAt: 1_589 } });

      // 26. reconcileControlOperation
      now = 1_590;
      const reconciledCtrl = await expectClockSampledUnderWriteLock('reconcileControlOperation', () =>
        store.reconcileControlOperation({
          lease,
          operationId: 'ctrl-1',
          expectedAttempt: 2,
          outcome: { kind: 'not_applied', evidence: { confirmed: true }, error: 'not applied' },
        }),
      );
      expect(reconciledCtrl).toMatchObject({ kind: 'applied', record: { state: 'pending', updatedAt: 1_590 } });

      // 27. completeControlOperationAttempt
      now = 1_591;
      const ctrlAtt3 = await store.beginControlOperationAttempt({ lease, operationId: 'ctrl-1' });
      if (ctrlAtt3.kind !== 'applied') throw new Error('expected applied control attempt 3');
      now = 1_592;
      const completedCtrl = await expectClockSampledUnderWriteLock('completeControlOperationAttempt', () =>
        store.completeControlOperationAttempt({ attempt: ctrlAtt3.attempt, result: { status: 'closed' } }),
      );
      expect(completedCtrl).toMatchObject({ kind: 'applied', record: { state: 'completed', updatedAt: 1_592 } });

      // 28. commitControlOperationCanonical (already fixed; keep covered)
      now = 1_593;
      const committedCtrl = await expectClockSampledUnderWriteLock('commitControlOperationCanonical', () =>
        store.commitControlOperationCanonical({
          lease,
          operationId: 'ctrl-1',
          expectedRevision: 1,
          value: { step: 2 },
          outbox: [],
        }),
      );
      expect(committedCtrl).toMatchObject({ kind: 'written', record: { revision: 2, updatedAt: 1_593 } });

      // 29. deleteSession (already fixed; keep covered)
      now = 1_594;
      const deletedSession = await expectClockSampledUnderWriteLock('deleteSession', () =>
        store.deleteSession({ lease, expectedRevision: 2 }),
      );
      expect(deletedSession).toEqual({ kind: 'deleted' });

      // 30. releaseSessionLease
      now = 1_595;
      const releasedLease = await expectClockSampledUnderWriteLock('releaseSessionLease', () =>
        store.releaseSessionLease(lease),
      );
      expect(releasedLease).toMatchObject({ kind: 'applied', lease: { leaseUntil: 1_595 } });

      probeDb.close();
      await store.close();
    });

    it('fails fast on invalid arguments without sampling the clock or starting a write transaction', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'fail-fast.db');
      let clockCalls = 0;
      const store = new SqliteDurableCoordinationStore(dbPath, {
        now: () => {
          clockCalls += 1;
          return 1_000;
        },
      });
      const dummyLease: SessionLease = {
        sessionKey: 'sess-1',
        ownerId: 'owner-1',
        epoch: 1,
        leaseUntil: 2_000,
      };
      const dummyClaim = {
        event: { eventId: 'e-1', partitionKey: 'p-1', payload: {}, visibleAt: 0, createdAt: 0 },
        workerId: 'w-1',
        claimEpoch: 1,
        claimUntil: 2_000,
        attempts: 1,
      };
      const dummyReservation = {
        record: {
          messageId: 'm-1',
          sessionKey: 'sess-1',
          payload: {},
          visibleAt: 0,
          createdAt: 0,
          state: 'ambiguous' as const,
          originEpoch: 1,
          attempts: 1,
          updatedAt: 1_000,
        },
        workerId: 'w-1',
        claimEpoch: 1,
        claimUntil: 2_000,
      };
      const dummyAttempt = { ...dummyReservation, attempt: 1 };

      await expect(store.acquireSessionLease({ sessionKey: 's', ownerId: 'o', leaseDurationMs: 0 }))
        .rejects.toThrow(/positive safe integer/);
      await expect(store.renewSessionLease({ lease: dummyLease, leaseDurationMs: -1 }))
        .rejects.toThrow(/positive safe integer/);
      await expect(store.writeSession({ lease: dummyLease, expectedRevision: 0, value: {} }))
        .rejects.toThrow(/expectedRevision/);
      await expect(store.writeAuxiliaryState({ lease: dummyLease, expectedRevision: 0, value: {} }))
        .rejects.toThrow(/expectedRevision/);
      await expect(store.writeAuxiliaryStateConditionalOnLease({
        lease: dummyLease, stateKey: '', expectedRevision: null, value: {},
      })).rejects.toThrow(/stateKey/);
      await expect(store.deleteAuxiliaryState({ lease: dummyLease, expectedRevision: 0 }))
        .rejects.toThrow(/expectedRevision/);
      await expect(store.claimNextInbox({ workerId: 'w', leaseDurationMs: 0 }))
        .rejects.toThrow(/positive safe integer/);
      await expect(store.renewInboxClaim({ claim: dummyClaim, leaseDurationMs: 0 }))
        .rejects.toThrow(/positive safe integer/);
      await expect(store.retryInboxClaim({ claim: dummyClaim, visibleAt: -1 }))
        .rejects.toThrow(/visibleAt/);
      await expect(store.enqueueOutbox({
        lease: dummyLease,
        message: { messageId: 'm', sessionKey: 'other', payload: {}, visibleAt: 0, createdAt: 0 },
      })).rejects.toThrow(/sessionKey must match/);
      await expect(store.reserveNextOutbox({ workerId: 'w', leaseDurationMs: 0 }))
        .rejects.toThrow(/positive safe integer/);
      await expect(store.retryOutboxAttempt({ attempt: dummyAttempt, visibleAt: -1, error: 'e' }))
        .rejects.toThrow(/visibleAt/);
      await expect(store.markOutboxAmbiguous({ attempt: dummyAttempt, error: '   ' }))
        .rejects.toThrow(/error must be non-empty/);
      await expect(store.reserveAmbiguousOutbox({ workerId: 'w', leaseDurationMs: 0, minAmbiguousAgeMs: 0 }))
        .rejects.toThrow(/positive safe integer/);
      await expect(store.requeueAmbiguousOutbox({ reservation: dummyReservation, error: '' }))
        .rejects.toThrow(/error must be non-empty/);
      await expect(store.abandonAmbiguousOutbox({ reservation: dummyReservation, receipt: {}, error: '' }))
        .rejects.toThrow(/error must be non-empty/);
      await expect(store.enqueueControlOperation({
        lease: dummyLease,
        operation: { operationId: 'op', sessionKey: 'other', payload: {}, createdAt: 0 },
      })).rejects.toThrow(/sessionKey must match/);
      await expect(store.beginControlOperationAttempt({ lease: dummyLease, operationId: '' }))
        .rejects.toThrow(/operationId/);
      await expect(store.retryControlOperationAttempt({
        attempt: { operationId: 'op', sessionKey: 's', ownerId: 'o', leaseEpoch: 1, attempt: 1 },
        error: '',
      })).rejects.toThrow(/error must be non-empty/);
      await expect(store.markControlOperationAmbiguous({
        attempt: { operationId: 'op', sessionKey: 's', ownerId: 'o', leaseEpoch: 1, attempt: 1 },
        error: '',
      })).rejects.toThrow(/error must be non-empty/);
      await expect(store.reconcileControlOperation({
        lease: dummyLease,
        operationId: 'op',
        expectedAttempt: 0,
        outcome: { kind: 'completed', result: {}, evidence: { ok: true } },
      })).rejects.toThrow(/expectedAttempt/);

      expect(clockCalls).toBe(0);
      await store.close();
    });

    it('rejects fencing bypass when a lease or claim expires while waiting on a real BEGIN IMMEDIATE lock', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'lock-wait-expiry.db');
      const store = new SqliteDurableCoordinationStore(dbPath, { now: () => Date.now() });

      // Lease expires in 60ms, while another process holds BEGIN IMMEDIATE for 180ms.
      const lease = acquired(await store.acquireSessionLease({
        sessionKey: 'sess-lock-wait',
        ownerId: 'worker-a',
        leaseDurationMs: 60,
      }));
      const holder1 = await spawnLockHolder(dbPath, 180);
      const writeResult = await store.writeSession({
        lease,
        expectedRevision: null,
        value: { shouldBeFenced: true },
      });
      await holder1.waitDone();
      expect(writeResult).toEqual({ kind: 'stale_lease' });
      expect(await store.readSession('sess-lock-wait')).toBeUndefined();

      // Re-acquiring the same owner after expiry during lock wait must advance epoch (not reuse old epoch).
      const lease2 = acquired(await store.acquireSessionLease({
        sessionKey: 'sess-epoch-bump',
        ownerId: 'worker-a',
        leaseDurationMs: 60,
      }));
      expect(lease2.epoch).toBe(1);
      const holder2 = await spawnLockHolder(dbPath, 180);
      const reacquired = acquired(await store.acquireSessionLease({
        sessionKey: 'sess-epoch-bump',
        ownerId: 'worker-a',
        leaseDurationMs: 500,
      }));
      await holder2.waitDone();
      expect(reacquired.epoch).toBe(2);

      // Inbox claim expiring during BEGIN IMMEDIATE lock wait must be rejected by completeInboxClaim.
      const now = Date.now();
      await store.enqueueInbox({
        eventId: 'evt-lock-wait',
        partitionKey: 'p-lock-wait',
        payload: {},
        visibleAt: now - 10,
        createdAt: now - 10,
      });
      const claim = await store.claimNextInbox({ workerId: 'worker-a', leaseDurationMs: 60 });
      expect(claim).toBeDefined();
      const holder3 = await spawnLockHolder(dbPath, 180);
      const completed = await store.completeInboxClaim(claim!);
      await holder3.waitDone();
      expect(completed).toEqual({ kind: 'stale' });
      expect(await store.readInboxStatus('evt-lock-wait')).toMatchObject({ state: 'claimed' });

      await store.close();
    }, 15_000);
  });

  describe('releaseSessionLease expiration and idempotency', () => {
    it('returns stale on expired lease and never pushes lease_until forward', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'release-expiry.db');
      let now = 100;
      const store = new SqliteDurableCoordinationStore(dbPath, { now: () => now });

      const lease = acquired(await store.acquireSessionLease({
        sessionKey: 'sess-exp',
        ownerId: 'worker-a',
        leaseDurationMs: 50,
      }));
      expect(lease.leaseUntil).toBe(150);

      // Exact boundary (now === leaseUntil): already expired.
      now = 150;
      expect(await store.releaseSessionLease(lease)).toEqual({ kind: 'stale' });

      // Well past expiry (now > leaseUntil): must stay stale and NOT move lease_until to 250.
      now = 250;
      expect(await store.releaseSessionLease(lease)).toEqual({ kind: 'stale' });

      const raw = openDatabaseSyncOrThrow(dbPath);
      const row = raw.prepare(
        'SELECT owner_id, epoch, lease_until, updated_at FROM durable_session_leases WHERE session_key = ?',
      ).get('sess-exp') as { owner_id: string; epoch: number; lease_until: number; updated_at: number };
      raw.close();

      expect(row).toEqual({
        owner_id: 'worker-a',
        epoch: 1,
        lease_until: 150,
        updated_at: 100,
      });
      await store.close();
    });

    it('returns stale on duplicate release without advancing lease_until', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'release-double.db');
      let now = 100;
      const store = new SqliteDurableCoordinationStore(dbPath, { now: () => now });

      const lease = acquired(await store.acquireSessionLease({
        sessionKey: 'sess-dbl',
        ownerId: 'worker-a',
        leaseDurationMs: 100,
      }));

      now = 120;
      expect(await store.releaseSessionLease(lease)).toEqual({
        kind: 'applied',
        lease: { ...lease, leaseUntil: 120 },
      });

      // Second release at same timestamp and later timestamp must both return stale.
      expect(await store.releaseSessionLease(lease)).toEqual({ kind: 'stale' });
      now = 140;
      expect(await store.releaseSessionLease(lease)).toEqual({ kind: 'stale' });

      const raw = openDatabaseSyncOrThrow(dbPath);
      const row = raw.prepare(
        'SELECT lease_until, updated_at FROM durable_session_leases WHERE session_key = ?',
      ).get('sess-dbl') as { lease_until: number; updated_at: number };
      raw.close();

      expect(row).toEqual({ lease_until: 120, updated_at: 120 });
      await store.close();
    });
  });

  describe('constructor pre-DDL version check, atomic init, cleanup, and idempotent close', () => {
    it.each([0, -1, SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION + 1, 99, 1.5])(
      'rejects unsupported schema version %s before running any DDL and closes the connection cleanly',
      async (badVersion) => {
        const dir = makeTempDir();
        const dbPath = join(dir, `bad-version-${badVersion}.db`);

        const setup = openDatabaseSyncOrThrow(dbPath);
        setup.exec(`
          CREATE TABLE durable_coordination_meta (
            singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            schema_version INTEGER NOT NULL
          );
        `);
        setup.prepare(
          'INSERT INTO durable_coordination_meta(singleton, schema_version) VALUES(1, ?)',
        ).run(badVersion);
        setup.close();

        expect(() => new SqliteDurableCoordinationStore(dbPath))
          .toThrow(`unsupported durable coordination schema version ${badVersion}`);

        // Verify zero DDL/DML side effects AND zero leaked DB connection (switching
        // out of WAL mode with busy_timeout=0 fails with SQLITE_BUSY if any other
        // handle remains open).
        const inspect = openDatabaseSyncOrThrow(dbPath);
        inspect.exec('PRAGMA busy_timeout = 0;');
        const mode = inspect.prepare('PRAGMA journal_mode = DELETE;').get() as { journal_mode: string };
        expect(mode.journal_mode.toLowerCase()).toBe('delete');

        const tables = (inspect.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        ).all() as { name: string }[]).map(row => row.name);
        expect(tables).toEqual(['durable_coordination_meta']);

        const stored = inspect.prepare(
          'SELECT schema_version FROM durable_coordination_meta WHERE singleton = 1',
        ).get() as { schema_version: number };
        expect(Number(stored.schema_version)).toBe(badVersion);
        inspect.close();
      },
    );

    it.each(['DURABLE_COORDINATION_META', 'Durable_Coordination_Meta'])(
      'rejects a case-variant meta table %s before running any DDL',
      (tableName) => {
        const dir = makeTempDir();
        const dbPath = join(dir, `case-variant-${tableName}.db`);
        const unsupportedVersion = SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION + 1;

        const setup = openDatabaseSyncOrThrow(dbPath);
        setup.exec(`
          CREATE TABLE "${tableName}" (
            singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            schema_version INTEGER NOT NULL
          );
        `);
        setup.prepare(
          `INSERT INTO "${tableName}"(singleton, schema_version) VALUES(1, ?)`,
        ).run(unsupportedVersion);
        setup.close();

        // SQLite identifiers are case-insensitive: the pre-DDL existence check
        // must match the meta table regardless of its stored name casing.
        expect(() => new SqliteDurableCoordinationStore(dbPath))
          .toThrow(`unsupported durable coordination schema version ${unsupportedVersion}`);

        const inspect = openDatabaseSyncOrThrow(dbPath);
        inspect.exec('PRAGMA busy_timeout = 0;');
        const mode = inspect.prepare('PRAGMA journal_mode = DELETE;').get() as { journal_mode: string };
        expect(mode.journal_mode.toLowerCase()).toBe('delete');

        const tables = (inspect.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        ).all() as { name: string }[]).map(row => row.name);
        expect(tables).toEqual([tableName]);

        const stored = inspect.prepare(
          `SELECT schema_version FROM "${tableName}" WHERE singleton = 1`,
        ).get() as { schema_version: number };
        expect(Number(stored.schema_version)).toBe(unsupportedVersion);
        inspect.close();
      },
    );

    it('cleans up the SQLite handle when opening a corrupt database file fails', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'corrupt.db');
      writeFileSync(dbPath, 'definitely-not-a-valid-sqlite-file', 'utf8');

      expect(() => new SqliteDurableCoordinationStore(dbPath)).toThrow();
      // File can be cleanly replaced and opened as a fresh valid store.
      rmSync(dbPath, { force: true });
      const fresh = new SqliteDurableCoordinationStore(dbPath, { now: () => 100 });
      await expect(fresh.readStoreTime()).resolves.toBe(100);
      await fresh.close();
    });

    it('handles idempotent v1 migration when durable_inbox.lane already exists', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'v1-idempotent-lane.db');

      const seed = new SqliteDurableCoordinationStore(dbPath, { now: () => 10 });
      await seed.enqueueInbox({
        eventId: 'evt-existing',
        partitionKey: 'chat-a',
        payload: { ok: true },
        visibleAt: 0,
        createdAt: 1,
      });
      await seed.close();

      // Leave durable_inbox.lane intact while setting schema_version back to 1.
      const raw = openDatabaseSyncOrThrow(dbPath);
      raw.prepare('UPDATE durable_coordination_meta SET schema_version = 1 WHERE singleton = 1').run();
      raw.close();

      const reopened = new SqliteDurableCoordinationStore(dbPath, { now: () => 20 });
      const claim = await reopened.claimNextInbox({
        workerId: 'w-1',
        lane: DURABLE_INBOX_LANE_LARK_MESSAGE,
        leaseDurationMs: 100,
      });
      expect(claim?.event.eventId).toBe('evt-existing');
      await reopened.close();

      const verify = openDatabaseSyncOrThrow(dbPath);
      expect(verify.prepare(
        'SELECT schema_version FROM durable_coordination_meta WHERE singleton = 1',
      ).get()).toEqual({ schema_version: SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION });
      verify.close();
    });

    it('rolls back schema DDL and migration atomically and closes handle if mid-migration fails', () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'atomic-rollback.db');

      // Seed a v4 database whose durable_control_operations contains a corrupt JSON
      // payload matching the v4->v5 feedback-lane migration query, forcing an error
      // mid-migration after ALTER TABLE durable_outbox ADD COLUMN fifo_lane.
      const seed = new SqliteDurableCoordinationStore(dbPath, { now: () => 10 });
      seed.close();

      const raw = openDatabaseSyncOrThrow(dbPath);
      raw.exec('DROP TABLE durable_inbox_retention_tombstone;');
      raw.exec('ALTER TABLE durable_outbox DROP COLUMN fifo_lane;');
      raw.prepare(
        `INSERT INTO durable_control_operations(
           operation_id, session_key, payload_json, payload_hash, origin_epoch,
           state, created_at, updated_at
         ) VALUES(?, ?, ?, ?, 1, 'completed', 1, 1)`,
      ).run('lark-command.session-control:cli_x:om_corrupt', 'sess-x', '{not-json', 'sha256:bad');
      raw.prepare('UPDATE durable_coordination_meta SET schema_version = 4 WHERE singleton = 1').run();
      raw.close();

      expect(() => new SqliteDurableCoordinationStore(dbPath)).toThrow();

      // Confirm atomic rollback AND closed connection (journal_mode switch succeeds).
      const inspect = openDatabaseSyncOrThrow(dbPath);
      inspect.exec('PRAGMA busy_timeout = 0;');
      const mode = inspect.prepare('PRAGMA journal_mode = DELETE;').get() as { journal_mode: string };
      expect(mode.journal_mode.toLowerCase()).toBe('delete');

      expect(inspect.prepare(
        'SELECT schema_version FROM durable_coordination_meta WHERE singleton = 1',
      ).get()).toEqual({ schema_version: 4 });
      const outboxCols = (inspect.prepare('PRAGMA table_info(durable_outbox)').all() as { name: string }[])
        .map(col => col.name);
      expect(outboxCols).not.toContain('fifo_lane');
      const tombstoneExists = inspect.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'durable_inbox_retention_tombstone'",
      ).get();
      expect(tombstoneExists).toBeUndefined();
      inspect.close();
    });

    it('serializes concurrent multi-process v1-to-v6 upgrades without duplicate column errors', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'concurrent-v1-upgrade.db');

      const seed = new SqliteDurableCoordinationStore(dbPath, { now: () => 10 });
      await seed.enqueueInbox({
        eventId: 'evt-concurrent-v1',
        partitionKey: 'chat-concurrent',
        payload: { msg: 'hello' },
        visibleAt: 0,
        createdAt: 1,
      });
      await seed.close();

      const raw = openDatabaseSyncOrThrow(dbPath);
      raw.exec('DROP INDEX durable_inbox_lane_claim_idx;');
      raw.exec('DROP INDEX durable_inbox_lane_partition_claim_idx;');
      raw.exec('ALTER TABLE durable_inbox DROP COLUMN lane;');
      raw.exec('ALTER TABLE durable_outbox DROP COLUMN fifo_lane;');
      raw.exec('DROP TABLE durable_inbox_retention_tombstone;');
      raw.prepare('UPDATE durable_coordination_meta SET schema_version = 1 WHERE singleton = 1').run();
      raw.close();

      const workerScript = `
        import { SqliteDurableCoordinationStore } from './src/services/sqlite-durable-coordination.js';
        const store = new SqliteDurableCoordinationStore(process.env.DB_PATH, { now: () => 100 });
        await store.readStoreTime();
        await store.close();
      `;
      const { command, prefixArgs } = tsRunnerPrefix();
      const { args } = tsEvalArgs(workerScript);

      const results = await Promise.all(
        Array.from({ length: 4 }, () => runSubprocess(command, [...prefixArgs, ...args], { DB_PATH: dbPath })),
      );
      for (const res of results) {
        expect(res.code, `worker failed: ${res.stderr}`).toBe(0);
      }

      const verify = new SqliteDurableCoordinationStore(dbPath, { now: () => 200 });
      const claim = await verify.claimNextInbox({
        workerId: 'verify-worker',
        lane: DURABLE_INBOX_LANE_LARK_MESSAGE,
        leaseDurationMs: 100,
      });
      expect(claim?.event.eventId).toBe('evt-concurrent-v1');
      await verify.close();

      const inspect = openDatabaseSyncOrThrow(dbPath);
      expect(inspect.prepare(
        'SELECT schema_version FROM durable_coordination_meta WHERE singleton = 1',
      ).get()).toEqual({ schema_version: SQLITE_DURABLE_COORDINATION_SCHEMA_VERSION });
      inspect.close();
    }, 15_000);

    it('makes close() idempotent across repeated invocations', async () => {
      const dir = makeTempDir();
      const dbPath = join(dir, 'idempotent-close.db');
      const store = new SqliteDurableCoordinationStore(dbPath, { now: () => 100 });
      await expect(store.close()).resolves.toBeUndefined();
      await expect(store.close()).resolves.toBeUndefined();
      await expect(store.close()).resolves.toBeUndefined();
    });
  });
});
