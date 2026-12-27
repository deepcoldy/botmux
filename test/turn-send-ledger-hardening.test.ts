import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  FinalPublicationUnknownError,
  TurnSendLedger,
  TURN_SEND_LEDGER_COMPLETED_RETENTION_MS,
} from '../src/services/turn-send-ledger.js';
import { settleScheduledSend } from '../src/core/scheduled-send.js';
import { recordScheduleResultRoute } from '../src/services/schedule-result-route-store.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import {
  scheduleResultTargetSerializationTurnId,
  scheduleResultTargetTurnId,
} from '../src/core/schedule-result-ledger-key.js';

const baseKey = {
  larkAppId: 'cli_hardening',
  sessionId: 'session_hardening',
  turnId: 'turn_hardening',
  dispatchAttempt: 1,
};

async function withLedger(fn: (ledger: TurnSendLedger, dataDir: string) => Promise<void> | void): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-ledger-hardening-'));
  const ledger = new TurnSendLedger(dataDir);
  try {
    await fn(ledger, dataDir);
  } finally {
    vi.restoreAllMocks();
    ledger.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

function reservationPathFor(ledger: TurnSendLedger, key: typeof baseKey): string {
  return join(
    ledger.sessionDirectory(key.sessionId),
    `.schedule-result-event-${ledger.id(key)}.json`,
  );
}

function legacyPathFor(ledger: TurnSendLedger, key: typeof baseKey): string {
  return join(ledger.directory, `${ledger.id(key)}.json`);
}

function handoffFencePathFor(ledger: TurnSendLedger, key: typeof baseKey): string {
  return join(ledger.sessionDirectory(key.sessionId), `.final-handoff-${ledger.id(key)}`);
}

describe('TurnSendLedger hardening: reserveScheduleResultEventAtMs & validateRecord', () => {
  it('isolates reservation timestamps from other apps and other sessions (including legacy flat records and corrupt peer sessions)', async () => {
    await withLedger(async (ledger) => {
      const target = { kind: 'user' as const, id: 'ou_target' };
      const serializationTurnId = scheduleResultTargetSerializationTurnId('schedule:job', target);
      const samePrefixTurnId = scheduleResultTargetTurnId('schedule:job', target, 'payload');

      const ownSerializationKey = { ...baseKey, turnId: serializationTurnId };
      const otherAppSameSessionKey = {
        ...baseKey,
        larkAppId: 'cli_other_app',
        turnId: samePrefixTurnId,
      };
      const otherSessionSameAppKey = {
        ...baseKey,
        sessionId: 'session_other',
        turnId: samePrefixTurnId,
      };
      const legacyOtherAppKey = {
        ...baseKey,
        larkAppId: 'cli_legacy_other_app',
        turnId: scheduleResultTargetTurnId('schedule:job', target, 'legacy-payload'),
      };

      const farFuture = Date.now() + 10 * 365 * 24 * 60 * 60_000;

      // Seed records with far-future timestamps in another app (same session),
      // another session (same app), and another app migrated to legacy flat root.
      await ledger.execute(otherAppSameSessionKey, 'final', 'other app', async () => 'om_other_app', {
        scheduleResultEventAtMs: farFuture,
      });
      await ledger.execute(otherSessionSameAppKey, 'final', 'other session', async () => 'om_other_session', {
        scheduleResultEventAtMs: farFuture + 1000,
      });
      await ledger.execute(legacyOtherAppKey, 'final', 'legacy other app', async () => 'om_legacy_other', {
        scheduleResultEventAtMs: farFuture + 2000,
      });
      renameSync(ledger.recordPath(legacyOtherAppKey), legacyPathFor(ledger, legacyOtherAppKey));

      // Also drop a corrupt JSON file in the peer session directory; scanning must
      // stay scoped to ownSession + legacy flat root and never touch session_other.
      writeFileSync(
        join(ledger.sessionDirectory(otherSessionSameAppKey.sessionId), `${'a'.repeat(32)}.json`),
        '{corrupt-peer-session',
      );

      const before = Date.now();
      const reserved = await ledger.reserveScheduleResultEventAtMs(ownSerializationKey);
      const after = Date.now();

      expect(reserved).toBeGreaterThanOrEqual(before);
      expect(reserved).toBeLessThanOrEqual(after + 1000);
      expect(reserved).toBeLessThan(farFuture);
    });
  });

  it('tolerates concurrently vanished records during reservation scan', async () => {
    await withLedger(async (ledger) => {
      const target = { kind: 'user' as const, id: 'ou_vanish' };
      const serializationKey = {
        ...baseKey,
        turnId: scheduleResultTargetSerializationTurnId('schedule:vanish', target),
      };
      const ownRecordKey = {
        ...baseKey,
        turnId: scheduleResultTargetTurnId('schedule:vanish', target, 'body'),
      };
      const observedMs = Date.now() + 60_000;
      await ledger.execute(ownRecordKey, 'final', 'body', async () => 'om_live', {
        scheduleResultEventAtMs: observedMs,
      });

      const ghostPath = join(ledger.sessionDirectory(baseKey.sessionId), `${'f'.repeat(32)}.json`);
      vi.spyOn(ledger as unknown as { recordPathsForSession(sessionId: string): string[] }, 'recordPathsForSession')
        .mockReturnValue([ghostPath, ledger.recordPath(ownRecordKey)]);

      const reserved = await ledger.reserveScheduleResultEventAtMs(serializationKey);
      expect(reserved).toBe(observedMs + 1);
    });
  });

  it('rejects null/non-object/malformed reservation JSON cleanly without TypeError and fails closed on symlinks', async () => {
    await withLedger(async (ledger, dataDir) => {
      const target = { kind: 'user' as const, id: 'ou_corrupt_res' };
      const serializationKey = {
        ...baseKey,
        turnId: scheduleResultTargetSerializationTurnId('schedule:corrupt-res', target),
      };
      mkdirSync(ledger.sessionDirectory(serializationKey.sessionId), { recursive: true });
      const resPath = reservationPathFor(ledger, serializationKey);

      for (const badPayload of ['null', '[]', '123', '"str"', '{"version":1,"lastEventMs":0}', '{"version":1,"lastEventMs":1.5}', '{"version":2,"lastEventMs":100}']) {
        writeFileSync(resPath, badPayload);
        await expect(ledger.reserveScheduleResultEventAtMs(serializationKey))
          .rejects.toThrow('Invalid scheduled-result event reservation');
      }

      // Dangling symlink must fail closed rather than slipping past existsSync.
      rmSync(resPath, { force: true });
      symlinkSync(join(dataDir, 'nonexistent-target'), resPath);
      await expect(ledger.reserveScheduleResultEventAtMs(serializationKey))
        .rejects.toThrow('Unsafe scheduled-result event reservation');
    });
  });

  it('fails closed on non-safe-integer final timestamps and rejects MAX_SAFE_INTEGER reservation overflow', async () => {
    await withLedger(async (ledger) => {
      const target = { kind: 'user' as const, id: 'ou_norm' };
      const serializationKey = {
        ...baseKey,
        turnId: scheduleResultTargetSerializationTurnId('schedule:norm', target),
      };
      const recordKey = {
        ...baseKey,
        turnId: scheduleResultTargetTurnId('schedule:norm', target, 'float-body'),
      };
      await ledger.execute(recordKey, 'final', 'float-body', async () => 'om_float');
      const recordPath = ledger.recordPath(recordKey);

      // A float or out-of-range deliveredAtMs is illegal persisted state: it
      // must not be silently skipped during ordering (which would let a newer
      // rejection lose to an unorderable old final). Reads fail closed.
      for (const badTs of [Date.now() + 120_000 + 0.75, 1e25]) {
        const parsed = JSON.parse(readFileSync(recordPath, 'utf8'));
        parsed.final.deliveredAtMs = badTs;
        writeFileSync(recordPath, JSON.stringify(parsed));
        expect(() => ledger.read(recordKey)).toThrow('Invalid turn-send final record');
        await expect(ledger.reserveScheduleResultEventAtMs(serializationKey))
          .rejects.toThrow('Invalid turn-send final record');
      }

      // Restore a valid record so the scan succeeds and the reservation value
      // itself drives the overflow.
      const validRecord = JSON.parse(readFileSync(recordPath, 'utf8'));
      validRecord.final.deliveredAtMs = Date.now();
      writeFileSync(recordPath, JSON.stringify(validRecord));

      // MAX_SAFE_INTEGER in a valid reservation makes reserved + 1 overflow.
      const resPath = reservationPathFor(ledger, serializationKey);
      writeFileSync(resPath, JSON.stringify({ version: 1, lastEventMs: Number.MAX_SAFE_INTEGER }));
      await expect(ledger.reserveScheduleResultEventAtMs(serializationKey))
        .rejects.toThrow('Invalid scheduled-result event reservation');
    });
  });

  it('rejects null, array, and primitive ledger record JSON with a domain error instead of TypeError', async () => {
    await withLedger(async (ledger) => {
      mkdirSync(ledger.sessionDirectory(baseKey.sessionId), { recursive: true });
      const path = ledger.recordPath(baseKey);

      for (const bad of ['null', '[]', '42', '"hello"', 'true']) {
        writeFileSync(path, bad);
        expect(() => ledger.read(baseKey)).toThrow('Invalid turn-send ledger record');
        expect(() => ledger.inspect()).toThrow('Invalid turn-send ledger record');
      }
    });
  });
});

describe('TurnSendLedger hardening: state-machine invariants, attempt & legacy isolation', () => {
  it('clears scheduleResultRejected in restoreFinalReceipt and never leaks derived sentAtMs on replay', async () => {
    await withLedger(async (ledger) => {
      const rejectedKey = { ...baseKey, turnId: 'schedule-result:restore-after-reject:item' };
      const rejectedAtMs = Date.now();
      await expect(ledger.execute(rejectedKey, 'final', 'restored payload', async () => {
        throw new Error('rejected before commit');
      }, { fenced: true, noSideEffect: () => true, scheduleResultEventAtMs: rejectedAtMs }))
        .rejects.toThrow('rejected before commit');
      expect(ledger.read(rejectedKey)?.scheduleResultRejected).toEqual({ rejectedAtMs });

      const restored = await ledger.restoreFinalReceipt(rejectedKey, 'restored payload', {
        messageId: 'om_restored',
        sentAtMs: rejectedAtMs + 50,
      });
      expect(restored).toEqual({
        messageId: 'om_restored',
        replayed: false,
        sentAtMs: rejectedAtMs + 50,
      });
      // Record must remain readable and valid without scheduleResultRejected coexisting with final.
      const onDisk = ledger.read(rejectedKey);
      expect(onDisk?.scheduleResultRejected).toBeUndefined();
      expect(onDisk?.final?.messageId).toBe('om_restored');
      expect(ledger.inspect({ sessionId: rejectedKey.sessionId, turnId: rejectedKey.turnId })[0])
        .toMatchObject({ state: 'completed', messageId: 'om_restored' });

      // Derived sentAtMs on an existing final must NOT leak via restoreFinalReceipt replay.
      const derivedKey = { ...baseKey, turnId: 'turn_derived_restore' };
      await ledger.execute(derivedKey, 'final', 'derived payload', async () => 'om_derived');
      expect(ledger.read(derivedKey)?.final?.sentAtMsDerived).toBe(true);
      const replay = await ledger.restoreFinalReceipt(derivedKey, 'derived payload', {
        messageId: 'om_other',
        sentAtMs: Date.now() + 999,
      });
      expect(replay).toEqual({ messageId: 'om_derived', replayed: true });
      expect(replay.sentAtMs).toBeUndefined();
    });
  });

  it('clears scheduleResultRejected before writing nonIdempotentSequence checkpoints and final', async () => {
    await withLedger(async (ledger) => {
      const seqKey = { ...baseKey, turnId: 'schedule-result:seq-after-reject:item' };
      const rejectedAtMs = Date.now();
      await expect(ledger.execute(seqKey, 'final', 'doc payload', async () => {
        throw new Error('rejected');
      }, { fenced: true, noSideEffect: () => true, scheduleResultEventAtMs: rejectedAtMs }))
        .rejects.toThrow('rejected');

      // Fail mid-sequence after step 0 completes: intermediate checkpoint on disk must be valid!
      await expect(ledger.executeNonIdempotentSequence(
        seqKey,
        'final',
        'doc payload',
        2,
        async (index, effects) => {
          effects.providerRequestStarted();
          if (index === 0) {
            // Even while step 0 is in-flight, the persisted record must be readable and valid.
            expect(ledger.read(seqKey)?.scheduleResultRejected).toBeUndefined();
            return;
          }
          effects.providerRequestNotDelivered();
          throw new Error('transient step 1 rejection');
        },
        'doc:comment-seq',
      )).rejects.toThrow('transient step 1 rejection');

      expect(ledger.inspect({ sessionId: seqKey.sessionId, turnId: seqKey.turnId })[0])
        .toMatchObject({ state: 'incomplete', completedSteps: 1, stepCount: 2 });

      // Finish step 1: final must also be readable and free of scheduleResultRejected.
      const completed = await ledger.executeNonIdempotentSequence(
        seqKey,
        'final',
        'doc payload',
        2,
        async (_index, effects) => {
          effects.providerRequestStarted();
        },
        'doc:comment-seq',
      );
      expect(completed).toEqual({ messageId: 'doc:comment-seq', replayed: false });
      expect(ledger.read(seqKey)?.scheduleResultRejected).toBeUndefined();
      expect(ledger.read(seqKey)?.final?.messageId).toBe('doc:comment-seq');
    });
  });

  it('enforces cross-dispatchAttempt originalImReply isolation in executeNonIdempotentSequence', async () => {
    await withLedger(async (ledger) => {
      const attempt1Final = { ...baseKey, turnId: 'turn_seq_attempt_final', dispatchAttempt: 1 };
      ledger.enableHandoffFence(attempt1Final, true);
      await ledger.executeNonIdempotentSequence(
        attempt1Final, 'final', 'chunked reply', 1, async () => {}, 'doc:c1',
      );

      // Same dispatchAttempt replays cleanly.
      await expect(ledger.executeNonIdempotentSequence(
        attempt1Final, 'final', 'chunked reply', 1, async () => { throw new Error('must not run'); }, 'doc:c1',
      )).resolves.toEqual({ messageId: 'doc:c1', replayed: true });

      // A newer dispatchAttempt must fail closed with FinalPublicationUnknownError.
      await expect(ledger.executeNonIdempotentSequence(
        { ...attempt1Final, dispatchAttempt: 2 }, 'final', 'chunked reply', 1, async () => {}, 'doc:c1',
      )).rejects.toBeInstanceOf(FinalPublicationUnknownError);

      // Also applies when attempt 1 left an incomplete nonIdempotentSequence.
      const attempt1Partial = { ...baseKey, turnId: 'turn_seq_attempt_partial', dispatchAttempt: 1 };
      ledger.enableHandoffFence(attempt1Partial, true);
      await expect(ledger.executeNonIdempotentSequence(
        attempt1Partial,
        'final',
        'partial reply',
        2,
        async (index, effects) => {
          effects.providerRequestStarted();
          if (index === 1) {
            effects.providerRequestNotDelivered();
            throw new Error('step 1 failed');
          }
        },
        'doc:c2',
      )).rejects.toThrow('step 1 failed');

      await expect(ledger.executeNonIdempotentSequence(
        { ...attempt1Partial, dispatchAttempt: 2 }, 'final', 'partial reply', 2, async () => {}, 'doc:c2',
      )).rejects.toBeInstanceOf(FinalPublicationUnknownError);
    });
  });

  it('preserves R16/R17 matchedLegacy ownership isolation on sequence resume and replay', async () => {
    await withLedger(async (ledger) => {
      const legacyIdentity = JSON.stringify({ version: 1, content: 'doc chunks' });
      const newIdentity = JSON.stringify({ version: 2, content: 'doc chunks', pluginCardActionId: 'plugin-x' });
      const legacyFp = createHash('sha256').update(legacyIdentity).digest('hex');
      const seqKey = { ...baseKey, turnId: 'turn_seq_legacy_r16_r17' };

      mkdirSync(ledger.sessionDirectory(seqKey.sessionId), { recursive: true });
      writeFileSync(ledger.recordPath(seqKey), JSON.stringify({
        ...seqKey,
        version: 1,
        nonIdempotentSequence: {
          fingerprint: legacyFp,
          target: 'doc:legacy-1',
          stepCount: 2,
          completedSteps: 1,
          sentAtMs: Date.now(),
        },
      }), { mode: 0o600 });

      // R16: resume grounded in legacy sequence returns matchedLegacy: true and
      // R17: anchors record.final.fingerprint to legacyFp (not newIdentity fp).
      const resumed = await ledger.executeNonIdempotentSequence(
        seqKey, 'final', newIdentity, 2, async () => {}, 'doc:legacy-1',
        { legacyRenderedContent: legacyIdentity },
      );
      expect(resumed).toEqual({ messageId: 'doc:legacy-1', replayed: false, matchedLegacy: true });
      expect(ledger.read(seqKey)?.final?.fingerprint).toBe(legacyFp);

      // Every subsequent replay across all paths keeps matchedLegacy: true.
      const seqReplay = await ledger.executeNonIdempotentSequence(
        seqKey, 'final', newIdentity, 2, async () => { throw new Error('must not run'); }, 'doc:legacy-1',
        { legacyRenderedContent: legacyIdentity },
      );
      expect(seqReplay).toEqual({ messageId: 'doc:legacy-1', replayed: true, matchedLegacy: true });
      await expect(ledger.replayOrThrow(seqKey, 'final', newIdentity, legacyIdentity))
        .resolves.toEqual({ messageId: 'doc:legacy-1', replayed: true, matchedLegacy: true });

      // Contrast: a fresh current-identity sequence does NOT set matchedLegacy.
      const currentKey = { ...baseKey, turnId: 'turn_seq_current_no_legacy' };
      const fresh = await ledger.executeNonIdempotentSequence(
        currentKey, 'final', newIdentity, 1, async () => {}, 'doc:current-1',
        { legacyRenderedContent: legacyIdentity },
      );
      expect(fresh).toEqual({ messageId: 'doc:current-1', replayed: false });
      expect(fresh.matchedLegacy).toBeUndefined();
      const currentReplay = await ledger.executeNonIdempotentSequence(
        currentKey, 'final', newIdentity, 1, async () => { throw new Error('must not run'); }, 'doc:current-1',
        { legacyRenderedContent: legacyIdentity },
      );
      expect(currentReplay).toEqual({ messageId: 'doc:current-1', replayed: true });
      expect(currentReplay.matchedLegacy).toBeUndefined();
    });
  });
});

describe('TurnSendLedger hardening: lock split-brain & TOCTOU elimination', () => {
  it('unifies pruneCompleted locking on canonical recordPath for legacy flat completed and rejected records', async () => {
    await withLedger(async (ledger) => {
      const legacyDoneKey = { ...baseKey, turnId: 'turn_legacy_lock_done' };
      const legacyRejectedKey = { ...baseKey, turnId: 'schedule-result:legacy-lock:rej' };
      const now = Date.now();
      const future = now + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 24 * 60 * 60_000;

      ledger.enableHandoffFence(legacyDoneKey, true);
      await ledger.execute(legacyDoneKey, 'final', 'done', async () => 'om_legacy_done');
      await expect(ledger.execute(legacyRejectedKey, 'final', 'rej', async () => {
        throw new Error('rejected');
      }, { fenced: true, noSideEffect: () => true, scheduleResultEventAtMs: now }))
        .rejects.toThrow('rejected');

      // Move both records to the pre-session legacy flat layout.
      const legacyDonePath = legacyPathFor(ledger, legacyDoneKey);
      const legacyRejectedPath = legacyPathFor(ledger, legacyRejectedKey);
      renameSync(ledger.recordPath(legacyDoneKey), legacyDonePath);
      renameSync(ledger.recordPath(legacyRejectedKey), legacyRejectedPath);

      // While canonical locks are held via withReceiptLock, pruneCompleted MUST
      // observe contention and retain the legacy flat records instead of deleting them.
      await ledger.withReceiptLock(legacyDoneKey, async () => {
        await ledger.withReceiptLock(legacyRejectedKey, async () => {
          const busy = await ledger.pruneCompleted(future);
          expect(busy).toEqual({ removed: 0, retained: 2 });
          expect(existsSync(legacyDonePath)).toBe(true);
          expect(existsSync(legacyRejectedPath)).toBe(true);
        });
      });

      // Even if the session directory itself is missing when pruning legacy flat
      // records, pruneCompleted recreates it to acquire the canonical lock and cleans up.
      rmSync(ledger.sessionDirectory(baseKey.sessionId), { recursive: true, force: true });
      const cleaned = await ledger.pruneCompleted(future);
      expect(cleaned).toEqual({ removed: 2, retained: 0 });
      expect(existsSync(legacyDonePath)).toBe(false);
      expect(existsSync(legacyRejectedPath)).toBe(false);
      expect(existsSync(handoffFencePathFor(ledger, legacyDoneKey))).toBe(false);
    });
  });

  it('re-scans live records under reservation lock, enforces lastEventMs gate, sweeps corrupt expired orphans, and fails closed on symlinks', async () => {
    await withLedger(async (ledger, dataDir) => {
      const targetA = { kind: 'user' as const, id: 'ou_toctou' };
      const serKeyA = { ...baseKey, turnId: scheduleResultTargetSerializationTurnId('schedule:toctou', targetA) };
      const recKeyA = { ...baseKey, turnId: scheduleResultTargetTurnId('schedule:toctou', targetA, 'body') };
      const eventAtMsA = await ledger.reserveScheduleResultEventAtMs(serKeyA);
      await ledger.execute(recKeyA, 'final', 'body', async () => 'om_live_a', {
        scheduleResultEventAtMs: eventAtMsA,
      });
      const resPathA = reservationPathFor(ledger, serKeyA);
      const oldDate = new Date(Date.now() - TURN_SEND_LEDGER_COMPLETED_RETENTION_MS - 10_000);
      utimesSync(resPathA, oldDate, oldDate);

      // Simulate a TOCTOU race: the outer pre-scan returns [] (as if the record
      // did not exist yet), while the record exists on disk when the reservation
      // lock is acquired. Under-lock recordPathsForSession rescan must keep it!
      const recordPathsSpy = vi.spyOn(
        ledger as unknown as { recordPaths(): string[] },
        'recordPaths',
      ).mockReturnValue([]);
      await ledger.pruneCompleted(Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 60_000);
      recordPathsSpy.mockRestore();
      expect(existsSync(resPathA)).toBe(true);

      // Case 2: Orphan reservation whose mtime is old (<= cutoffMs), but whose
      // internal lastEventMs is newer (> cutoffMs) MUST be retained.
      const targetB = { kind: 'user' as const, id: 'ou_mtime_skew' };
      const serKeyB = { ...baseKey, turnId: scheduleResultTargetSerializationTurnId('schedule:skew', targetB) };
      const resPathB = reservationPathFor(ledger, serKeyB);
      const now = Date.now();
      const cutoffCheckNow = now + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 60_000;
      const futureEventMs = cutoffCheckNow - TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 5_000; // > cutoffMs
      writeFileSync(resPathB, JSON.stringify({ version: 1, lastEventMs: futureEventMs }));
      utimesSync(resPathB, oldDate, oldDate);

      // Case 3: Corrupt expired orphan reservations (invalid JSON / null / array)
      // with old mtime MUST be swept cleanly.
      const corruptPaths: string[] = [];
      for (const [idx, payload] of (['{bad', 'null', '[]', '{}'] as const).entries()) {
        const serKeyC = {
          ...baseKey,
          turnId: scheduleResultTargetSerializationTurnId(`schedule:corrupt-${idx}`, targetB),
        };
        const resPathC = reservationPathFor(ledger, serKeyC);
        writeFileSync(resPathC, payload);
        utimesSync(resPathC, oldDate, oldDate);
        corruptPaths.push(resPathC);
      }

      // Pin recKeyA so only orphan behavior is exercised here.
      ledger.retainFinal(recKeyA);
      await ledger.pruneCompleted(cutoffCheckNow);

      expect(existsSync(resPathB)).toBe(true);
      for (const p of corruptPaths) {
        expect(existsSync(p)).toBe(false);
      }

      // Once now advances past futureEventMs + retention, resPathB is pruned.
      await ledger.pruneCompleted(futureEventMs + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 1000);
      expect(existsSync(resPathB)).toBe(false);

      // Case 4: Symlink at reservation path fails closed.
      const serKeySym = {
        ...baseKey,
        turnId: scheduleResultTargetSerializationTurnId('schedule:symlink', targetB),
      };
      const symPath = reservationPathFor(ledger, serKeySym);
      symlinkSync(join(dataDir, 'missing-symlink-target'), symPath);
      await expect(ledger.pruneCompleted(cutoffCheckNow))
        .rejects.toThrow('Unsafe scheduled-result event reservation');
    });
  });

  it('creates v1 once and never downgrades an existing v1-im marker', async () => {
    await withLedger(async (ledger) => {
      const fenceKey = { ...baseKey, turnId: 'turn_handoff_downgrade' };
      mkdirSync(ledger.sessionDirectory(fenceKey.sessionId), { recursive: true });
      const fencePath = handoffFencePathFor(ledger, fenceKey);

      ledger.enableHandoffFence(fenceKey, false);
      expect(readFileSync(fencePath, 'utf8')).toBe('v1\n');
      // A second false call leaves the marker untouched.
      ledger.enableHandoffFence(fenceKey, false);
      expect(readFileSync(fencePath, 'utf8')).toBe('v1\n');

      // The stronger original-IM marker upgrades an existing v1.
      ledger.enableHandoffFence(fenceKey, true);
      expect(readFileSync(fencePath, 'utf8')).toBe('v1-im\n');

      // A later false call must not downgrade v1-im.
      ledger.enableHandoffFence(fenceKey, false);
      expect(readFileSync(fencePath, 'utf8')).toBe('v1-im\n');
      expect(ledger.requiresOriginalImReply(fenceKey)).toBe(true);
    });
  });

  it('does not block on a held fence lock sidecar (event-loop safety)', async () => {
    await withLedger(async (ledger) => {
      const fenceKey = { ...baseKey, turnId: 'turn_handoff_no_block' };
      mkdirSync(ledger.sessionDirectory(fenceKey.sessionId), { recursive: true });
      const fencePath = handoffFencePathFor(ledger, fenceKey);
      // Simulate a live process holding the legacy `<fence>.lock` sidecar. The
      // create-only fence protocol must ignore it and return immediately rather
      // than synchronously waiting up to its maxWait on the event loop.
      const lockFd = openSync(`${fencePath}.lock`, 'wx', 0o600);
      const started = Date.now();
      try {
        ledger.enableHandoffFence(fenceKey, false);
        expect(Date.now() - started).toBeLessThan(500);
        expect(readFileSync(fencePath, 'utf8')).toBe('v1\n');
      } finally {
        closeSync(lockFd);
      }
    });
  });

  it('keeps original-IM authority across a rolling-upgrade old writer that downgrades the legacy file', async () => {
    await withLedger(async (ledger) => {
      const fenceKey = { ...baseKey, turnId: 'turn_mixed_version' };
      mkdirSync(ledger.sessionDirectory(fenceKey.sessionId), { recursive: true });
      const fencePath = handoffFencePathFor(ledger, fenceKey);
      const strongPath = `${fencePath}.im`;

      // Replay the pre-protocol (master) weak writer interleaving: it observes
      // no fence, the new strong writer commits v1-im + sidecar, then the old
      // writer unconditionally renames v1 over the legacy file.
      const absent = !ledger.handoffFenced(fenceKey);
      ledger.enableHandoffFence(fenceKey, true);
      expect(existsSync(strongPath)).toBe(true);
      if (absent) {
        atomicWriteFileSync(fencePath, 'v1\n', {
          mode: 0o600, durable: true, followTargetSymlink: false,
        });
      }

      // Legacy content was downgraded, but the old writer cannot touch the
      // sibling authority marker, so new-version enforcement still binds.
      expect(readFileSync(fencePath, 'utf8')).toBe('v1\n');
      expect(ledger.requiresOriginalImReply(fenceKey)).toBe(true);

      // A new-version false call must likewise not remove the authority.
      ledger.enableHandoffFence(fenceKey, false);
      expect(ledger.requiresOriginalImReply(fenceKey)).toBe(true);
    });
  });

  it('removes the strong fence sidecar together with a pruned record', async () => {
    await withLedger(async (ledger) => {
      const fenceKey = { ...baseKey, turnId: 'turn_fence_prune_sidecar' };
      ledger.enableHandoffFence(fenceKey, true);
      await ledger.execute(fenceKey, 'final', 'done', async () => 'om_done');
      const fencePath = handoffFencePathFor(ledger, fenceKey);
      const strongPath = `${fencePath}.im`;
      expect(existsSync(strongPath)).toBe(true);

      const future = Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 24 * 60 * 60_000;
      const pruned = await ledger.pruneCompleted(future);
      expect(pruned.removed).toBe(1);
      expect(existsSync(fencePath)).toBe(false);
      expect(existsSync(strongPath)).toBe(false);
    });
  });

  it('returns false from requiresOriginalImReply when a legacy fence disappears after the existence check', async () => {
    await withLedger(async (ledger) => {
      const key = { ...baseKey, turnId: 'turn_fence_enoent' };
      mkdirSync(ledger.sessionDirectory(key.sessionId), { recursive: true });
      const fencePath = handoffFencePathFor(ledger, key);
      // Legacy marker without the strong sidecar (older-version layout).
      writeFileSync(fencePath, 'v1-im\n', { mode: 0o600 });

      // Simulate concurrent unlink between handoffFenced() and readFileSync().
      vi.spyOn(ledger, 'handoffFenced').mockImplementation(() => {
        rmSync(fencePath, { force: true });
        return true;
      });

      expect(ledger.requiresOriginalImReply(key)).toBe(false);
    });
  });

  it('tolerates concurrent session directory removal in recordPaths and scheduleResultReservationPaths', async () => {
    await withLedger(async (ledger) => {
      await ledger.execute(baseKey, 'final', 'done', async () => 'om_done');
      const target = { kind: 'user' as const, id: 'ou_dir_enoent' };
      await ledger.reserveScheduleResultEventAtMs({
        ...baseKey,
        turnId: scheduleResultTargetSerializationTurnId('schedule:dir-enoent', target),
      });

      // Remove ledger root entirely; internal enumerators must return [] cleanly instead of throwing ENOENT.
      rmSync(ledger.directory, { recursive: true, force: true });
      const internal = ledger as unknown as {
        recordPaths(): string[];
        scheduleResultReservationPaths(): string[];
      };
      expect(internal.recordPaths()).toEqual([]);
      expect(internal.scheduleResultReservationPaths()).toEqual([]);
    });
  });
});

describe('TurnSendLedger hardening: pruneCompletedIfDue clock-skew & marker recovery', () => {
  it('self-heals when system clock rolls back behind lastRunMs instead of freezing prune', async () => {
    await withLedger(async (ledger) => {
      const expiredKey = { ...baseKey, turnId: 'turn_clock_rollback' };
      await ledger.execute(expiredKey, 'final', 'old', async () => 'om_old');

      const markerPath = join(ledger.directory, '.completed-prune');
      const nowMs = Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 24 * 60 * 60_000;
      // Marker recorded 1 year ahead of nowMs (e.g. clock jumped forward then rolled back).
      writeFileSync(markerPath, JSON.stringify({ lastRunMs: nowMs + 365 * 24 * 60 * 60_000 }));

      const healed = await ledger.pruneCompletedIfDue(nowMs);
      expect(healed).toEqual({ ran: true, removed: 1, retained: 0 });
      expect(existsSync(ledger.recordPath(expiredKey))).toBe(false);
      expect(JSON.parse(readFileSync(markerPath, 'utf8'))).toEqual({ lastRunMs: nowMs });

      // Subsequent call within 24h honors the healed marker.
      await expect(ledger.pruneCompletedIfDue(nowMs + 60_000))
        .resolves.toEqual({ ran: false, removed: 0, retained: 0 });
    });
  });

  it('recovers from corrupt, empty, non-object, or non-finite prune marker JSON and rewrites it', async () => {
    for (const badMarker of ['{broken', '', 'null', '[]', '123', '{}', '{"lastRunMs":"bad"}', '{"lastRunMs":null}']) {
      await withLedger(async (ledger) => {
        const expiredKey = { ...baseKey, turnId: 'turn_bad_marker' };
        await ledger.execute(expiredKey, 'final', 'old', async () => 'om_old');

        const markerPath = join(ledger.directory, '.completed-prune');
        writeFileSync(markerPath, badMarker);

        const nowMs = Date.now() + TURN_SEND_LEDGER_COMPLETED_RETENTION_MS + 24 * 60 * 60_000;
        const result = await ledger.pruneCompletedIfDue(nowMs);
        expect(result).toEqual({ ran: true, removed: 1, retained: 0 });
        expect(JSON.parse(readFileSync(markerPath, 'utf8'))).toEqual({ lastRunMs: nowMs });
      });
    }
  });

  it('fails closed when the prune marker is a symlink (including dangling) or a directory', async () => {
    await withLedger(async (ledger, dataDir) => {
      mkdirSync(ledger.directory, { recursive: true });
      const markerPath = join(ledger.directory, '.completed-prune');

      // Symlink pointing to an existing file.
      const targetFile = join(dataDir, 'outside.json');
      writeFileSync(targetFile, JSON.stringify({ lastRunMs: Date.now() }));
      symlinkSync(targetFile, markerPath);
      await expect(ledger.pruneCompletedIfDue(Date.now()))
        .rejects.toThrow('Unsafe turn-send ledger prune marker');

      // Dangling symlink.
      rmSync(markerPath, { force: true });
      symlinkSync(join(dataDir, 'nonexistent-marker'), markerPath);
      await expect(ledger.pruneCompletedIfDue(Date.now()))
        .rejects.toThrow('Unsafe turn-send ledger prune marker');

      // Directory instead of regular file.
      rmSync(markerPath, { force: true });
      mkdirSync(markerPath);
      await expect(ledger.pruneCompletedIfDue(Date.now()))
        .rejects.toThrow('Unsafe turn-send ledger prune marker');
    });
  });
});

describe('TurnSendLedger hardening: settlement consistency and reservation self-heal', () => {
  const SETTLE_TURN = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
  const TARGET = { kind: 'user' as const, id: 'ou_target' };

  it('does not settle an old final as delivered when its timestamp is unorderable and a newer rejection exists', async () => {
    await withLedger(async (ledger, dataDir) => {
      const session = {
        sessionId: baseKey.sessionId,
        larkAppId: baseKey.larkAppId,
        chatId: 'oc_execution',
        scheduledRun: {
          taskId: 'abcdef12', runId: 'run_review', turnId: SETTLE_TURN,
          resultDelivery: { users: ['ou_target'], chats: [] },
        },
      } as never;
      recordScheduleResultRoute(
        dataDir,
        { sessionId: baseKey.sessionId, larkAppId: baseKey.larkAppId, turnId: SETTLE_TURN },
        { users: ['ou_target'], chats: [] },
      );

      const oldKey = {
        ...baseKey,
        turnId: scheduleResultTargetTurnId(SETTLE_TURN, TARGET, 'old body'),
      };
      await ledger.execute(oldKey, 'final', 'old body', async () => 'om_old');
      const oldPath = ledger.recordPath(oldKey);
      const oldRecord = JSON.parse(readFileSync(oldPath, 'utf8'));
      // Out-of-range timestamp still passes Number.isFinite but cannot be
      // ordered against the newer rejection.
      oldRecord.final.deliveredAtMs = 1e25;
      writeFileSync(oldPath, JSON.stringify(oldRecord));

      const newKey = {
        ...baseKey,
        turnId: scheduleResultTargetTurnId(SETTLE_TURN, TARGET, 'new body'),
      };
      await expect(ledger.execute(newKey, 'final', 'new body', async () => {
        throw Object.assign(new Error('definite rejection'), {
          response: { status: 400, data: { code: 230099 } },
        });
      }, {
        fenced: true,
        noSideEffect: () => true,
        scheduleResultEventAtMs: Date.now(),
      })).rejects.toThrow('definite rejection');

      const settlement = settleScheduledSend(dataDir, session, SETTLE_TURN);
      expect(settlement.state).not.toBe('delivered');
      expect(settlement).toMatchObject({ state: 'failed', errorCode: 'schedule_send_unknown' });
      expect((settlement as { messageId?: string }).messageId).toBeUndefined();
    });
  });

  it('converts an unorderable ORDINARY run receipt to unknown in both settle and delivering/expired', async () => {
    await withLedger(async (ledger, dataDir) => {
      const session = {
        sessionId: baseKey.sessionId,
        larkAppId: baseKey.larkAppId,
        chatId: 'oc_execution',
        scheduledRun: { taskId: 'abcdef12', runId: 'run_review', turnId: SETTLE_TURN },
      } as never;
      const runKey = { ...baseKey, turnId: SETTLE_TURN };
      await ledger.execute(runKey, 'final', 'body', async () => 'om_old');
      const path = ledger.recordPath(runKey);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      record.final.deliveredAtMs = 1e25;
      writeFileSync(path, JSON.stringify(record));

      const settled = settleScheduledSend(dataDir, session, SETTLE_TURN);
      expect(settled).toMatchObject({ state: 'failed', errorCode: 'schedule_send_unknown' });

      const whileDelivering = settleScheduledSend(dataDir, session, SETTLE_TURN, {
        daemonDelivering: true,
        expired: true,
      });
      expect(whileDelivering).toMatchObject({ state: 'failed', errorCode: 'schedule_send_unknown' });
    });
  });

  it.each([1e25, Number.MAX_SAFE_INTEGER])(
    'sweeps an expired orphan reservation with unsafe lastEventMs %s so the key can reserve again',
    async (badMs) => {
      await withLedger(async (ledger) => {
        const serializationKey = {
          ...baseKey,
          turnId: scheduleResultTargetSerializationTurnId(`schedule:unsafe-res-${badMs}`, TARGET),
        };
        const resPath = reservationPathFor(ledger, serializationKey);
        mkdirSync(ledger.sessionDirectory(serializationKey.sessionId), { recursive: true });
        writeFileSync(resPath, JSON.stringify({ version: 1, lastEventMs: badMs }));
        const expired = new Date(Date.now() - TURN_SEND_LEDGER_COMPLETED_RETENTION_MS - 10_000);
        utimesSync(resPath, expired, expired);

        const prune = await ledger.pruneCompleted(Date.now());
        expect(existsSync(resPath)).toBe(false);
        expect(prune).toEqual({ removed: 0, retained: 0 });

        const nextEventMs = await ledger.reserveScheduleResultEventAtMs(serializationKey);
        expect(Number.isSafeInteger(nextEventMs)).toBe(true);
        expect(nextEventMs).toBeGreaterThan(0);
      });
    },
  );
});

describe('TurnSendLedger hardening: round-3 state-overlap boundaries', () => {
  const SETTLE_TURN = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';

  it('writes a publication checkpoint when only the .im authority sidecar remains', async () => {
    await withLedger(async (ledger) => {
      const key = { ...baseKey, turnId: 'turn_im_only_checkpoint' };
      mkdirSync(ledger.sessionDirectory(key.sessionId), { recursive: true });
      ledger.enableHandoffFence(key, true);
      // Crash/old-prune window: legacy main file gone, strong sidecar remains.
      rmSync(handoffFencePathFor(ledger, key), { force: true });
      expect(ledger.handoffFenced(key)).toBe(true);
      expect(ledger.requiresOriginalImReply(key)).toBe(true);

      let duringDispatch: unknown;
      await ledger.execute(key, 'final', 'body', async () => {
        duringDispatch = ledger.read(key);
        return 'om_recovered';
      });
      expect((duringDispatch as { publication?: unknown }).publication).toBeDefined();
      expect(ledger.read(key)?.final?.messageId).toBe('om_recovered');
    });
  });

  it('rebuilds a saturated MAX-1 reservation instead of returning an unorderable event time', async () => {
    await withLedger(async (ledger) => {
      const target = { kind: 'user' as const, id: 'ou_sat' };
      const serializationKey = {
        ...baseKey,
        turnId: scheduleResultTargetSerializationTurnId(SETTLE_TURN, target),
      };
      const resPath = reservationPathFor(ledger, serializationKey);
      mkdirSync(ledger.sessionDirectory(serializationKey.sessionId), { recursive: true });
      writeFileSync(resPath, JSON.stringify({ version: 1, lastEventMs: Number.MAX_SAFE_INTEGER - 1 }));

      const eventAt = await ledger.reserveScheduleResultEventAtMs(serializationKey);
      expect(eventAt).toBeLessThan(Number.MAX_SAFE_INTEGER);
      expect(Number.isSafeInteger(eventAt)).toBe(true);

      const finalKey = { ...baseKey, turnId: scheduleResultTargetTurnId(SETTLE_TURN, target, 'body') };
      await ledger.execute(finalKey, 'final', 'body', async () => 'om_sat', {
        scheduleResultEventAtMs: eventAt,
      });
      // The persisted final must remain readable (deliveredAtMs stays orderable).
      expect(ledger.read(finalKey)?.final?.messageId).toBe('om_sat');

      // The production write entry itself rejects a saturated event time.
      await expect(ledger.execute(
        { ...baseKey, turnId: scheduleResultTargetTurnId(SETTLE_TURN, target, 'other') },
        'final', 'other', async () => 'om_sat2',
        { scheduleResultEventAtMs: Number.MAX_SAFE_INTEGER },
      )).rejects.toThrow('Invalid scheduled-result publication event time');
    });
  });

  it('lets a confirmed protected primary receipt outrank an unreadable ordinary record', async () => {
    await withLedger(async (ledger, dataDir) => {
      const key = { ...baseKey, turnId: SETTLE_TURN };
      await ledger.execute(key, 'final', 'body', async () => 'om_old');
      const path = ledger.recordPath(key);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      record.final.deliveredAtMs = 1e25;
      writeFileSync(path, JSON.stringify(record));

      const session = {
        sessionId: baseKey.sessionId, larkAppId: baseKey.larkAppId, chatId: 'oc_execution',
        scheduledRun: { taskId: 'abcdef12', runId: 'run', turnId: SETTLE_TURN },
      } as never;
      // Protected store is independently tested; stub its confirmed boundary.
      const spy = vi.spyOn(ProtectedResultStore.prototype, 'finalDeliveryStatus')
        .mockReturnValue({ completed: ['om_protected'], uncertain: false });
      try {
        const result = settleScheduledSend(dataDir, session, SETTLE_TURN);
        expect(result).toMatchObject({ state: 'delivered', messageId: 'om_protected' });
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('treats an ENOENT read race during non-expired delivering as in_flight, not failure', async () => {
    await withLedger(async (ledger, dataDir) => {
      const key = { ...baseKey, turnId: SETTLE_TURN };
      await ledger.execute(key, 'final', 'body', async () => 'om_old');
      const path = ledger.recordPath(key);
      const session = {
        sessionId: baseKey.sessionId, larkAppId: baseKey.larkAppId, chatId: 'oc_execution',
        scheduledRun: { taskId: 'abcdef12', runId: 'run', turnId: SETTLE_TURN },
      } as never;
      // settleScheduledSend opens its own ledger instance, so spy on the prototype
      // to reproduce the exists->read unlink TOCTOU.
      const spy = vi.spyOn(TurnSendLedger.prototype as unknown as {
        existingPath: (k: typeof key) => string | undefined;
      }, 'existingPath').mockImplementationOnce(function (this: TurnSendLedger, k) {
        rmSync(this.recordPath(k), { force: true });
        return this.recordPath(k);
      });
      try {
        const result = settleScheduledSend(dataDir, session, SETTLE_TURN, {
          daemonDelivering: true,
          expired: false,
        });
        expect(result.state).toBe('in_flight');
      } finally {
        spy.mockRestore();
      }
      expect(path).toBeDefined();
    });
  });

  it('read() returns undefined when the record vanishes between existence check and read', async () => {
    await withLedger(async (ledger) => {
      const key = { ...baseKey, turnId: SETTLE_TURN };
      await ledger.execute(key, 'final', 'body', async () => 'om_old');
      const spy = vi.spyOn(ledger as unknown as {
        existingPath: (k: typeof key) => string | undefined;
      }, 'existingPath').mockImplementationOnce(function (this: TurnSendLedger, k) {
        rmSync(this.recordPath(k), { force: true });
        return this.recordPath(k);
      });
      try {
        expect(ledger.read(key)).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('normal settle reports silent (not unknown failure) when the receipt vanishes in an ENOENT race', async () => {
    await withLedger(async (ledger, dataDir) => {
      const key = { ...baseKey, turnId: SETTLE_TURN };
      await ledger.execute(key, 'final', 'body', async () => 'om_old');
      const session = {
        sessionId: baseKey.sessionId, larkAppId: baseKey.larkAppId, chatId: 'oc_execution',
        scheduledRun: { taskId: 'abcdef12', runId: 'run', turnId: SETTLE_TURN },
      } as never;
      const spy = vi.spyOn(TurnSendLedger.prototype as unknown as {
        existingPath: (k: typeof key) => string | undefined;
      }, 'existingPath').mockImplementationOnce(function (this: TurnSendLedger, k) {
        rmSync(this.recordPath(k), { force: true });
        return this.recordPath(k);
      });
      try {
        const result = settleScheduledSend(dataDir, session, SETTLE_TURN);
        expect(result.state).toBe('silent');
      } finally {
        spy.mockRestore();
      }
    });
  });
});
