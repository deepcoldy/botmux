import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  INTERNAL_TASK_PREFIX,
  internalTaskEventKey,
  internalTaskFingerprint,
  type InternalTaskEnvelope,
} from '../src/services/internal-task-protocol.js';
import {
  InternalTaskTransport,
  InternalTaskWorkerInbox,
  readInternalWorkerBindings,
  type InternalTaskWireProvider,
  type InternalTaskWireWrite,
} from '../src/services/internal-task-transport.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(prefix = 'task-xport-sec-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function dbPath(dataDir: string, appId: string): string {
  return join(dataDir, 'internal-task-transport-v1', `${sha256(appId)}.sqlite`);
}

function stopDir(dataDir: string, appId: string): string {
  return join(dataDir, 'internal-task-stop-intents-v1', sha256(appId));
}

const transportConfig = {
  appId: 'cli_main',
  fixedChatId: 'oc_internal',
  peers: [{ appId: 'cli_worker', openId: 'ou_worker_peer' }],
};

function makeEnvelope(overrides: Partial<InternalTaskEnvelope> = {}): InternalTaskEnvelope {
  return {
    version: 1,
    eventId: 'evt_default_1',
    kind: 'OFFER',
    taskId: 'task_1',
    parentTaskId: 'parent_1',
    attempt: 1,
    planRevision: 1,
    seq: 1,
    sourceAppId: 'cli_main',
    targetAppId: 'cli_worker',
    executionChatId: 'oc_internal',
    executionRootId: 'om_root_1',
    payload: { instruction: 'run check' },
    ...overrides,
  };
}

describe('stopped slot replay and late activation hardening', () => {
  it('transitions starting controls to stopped on finishSlotStop and blocks lease-expiry reclaim, late start, and idle wakeup', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker', { capacity: 1 });
    const offer = makeEnvelope({ eventId: 'evt_stop_starting' });
    expect(inbox.acceptControl(offer, internalTaskFingerprint(offer))).toBe('processed');

    const [claim] = inbox.claimOffers(1_000);
    expect(claim).toBeDefined();
    inbox.bindSlotExecution(claim.sessionId, 'turn_1', 1);

    // Finalize stop while control is still in 'starting' (completeStart never ran).
    expect(inbox.releaseSlot(claim.sessionId, { reason: 'native_terminal', workerGeneration: 1, turnId: 'turn_1' })).toBe(true);
    expect(inbox.occupiedSlots()).toBe(0);

    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_worker'));
    try {
      const row = db.prepare('SELECT status, token, lease_until FROM controls WHERE id=?').get(claim.id) as {
        status: string; token: string | null; lease_until: number;
      };
      expect(row).toEqual({ status: 'stopped', token: null, lease_until: 0 });
    } finally {
      db.close();
    }

    // Late completeStart and post-lease-expiry claimOffers must both fail.
    expect(inbox.completeStart(claim)).toBe(false);
    expect(inbox.claimOffers(1_000 + 200_000)).toEqual([]);
    expect(inbox.startedExecutions()).toEqual([]);

    // Drain STOPPED report and confirm nextWorkAt no longer schedules the stopped control.
    for (const report of inbox.pendingReports()) inbox.reportSent(report.eventId);
    expect(inbox.nextWorkAt(500_000)).toBeUndefined();
  });

  it('removes residual worker_active entry when finishSlotStop commits STOPPED on a started execution', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker', { capacity: 1 });
    const offer = makeEnvelope({ eventId: 'evt_stop_started' });
    expect(inbox.acceptControl(offer, internalTaskFingerprint(offer))).toBe('processed');

    const [claim] = inbox.claimOffers(1_000);
    expect(inbox.completeStart(claim)).toBe(true);
    expect(inbox.startedExecutions()).toHaveLength(1);

    inbox.bindSlotExecution(claim.sessionId, 'turn_started', 2);
    expect(inbox.releaseSlot(claim.sessionId, { reason: 'native_terminal', workerGeneration: 2, turnId: 'turn_started' })).toBe(true);

    expect(inbox.startedExecutions()).toEqual([]);
    for (const report of inbox.pendingReports()) inbox.reportSent(report.eventId);
    expect(inbox.nextWorkAt(2_000)).toBeUndefined();
  });

  it('refuses claimOffers, completeStart, and nextWorkAt when worker_stopped already exists for a starting/offered control', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker', { capacity: 2 });
    const offerA = makeEnvelope({ eventId: 'evt_legacy_starting', taskId: 'task_a' });
    const offerB = makeEnvelope({ eventId: 'evt_legacy_offered', taskId: 'task_b' });
    expect(inbox.acceptControl(offerA, internalTaskFingerprint(offerA))).toBe('processed');
    expect(inbox.acceptControl(offerB, internalTaskFingerprint(offerB))).toBe('processed');

    const [claimA] = inbox.claimOffers(1_000, 1);
    expect(claimA.envelope.taskId).toBe('task_a');

    // Simulate a persisted worker_stopped proof whose controls rows stayed in starting/offered.
    const proof = JSON.stringify({ reason: 'native_terminal', workerGeneration: 1, turnId: 'turn_legacy' });
    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_worker'));
    try {
      const controlB = db.prepare("SELECT id FROM controls WHERE status='offered'").get() as { id: string };
      db.prepare('INSERT INTO worker_stopped(control_id,proof) VALUES(?,?)').run(claimA.id, proof);
      db.prepare('INSERT INTO worker_stopped(control_id,proof) VALUES(?,?)').run(controlB.id, proof);
      db.prepare('DELETE FROM worker_slots WHERE control_id=?').run(claimA.id);
    } finally {
      db.close();
    }

    expect(inbox.completeStart(claimA)).toBe(false);
    expect(inbox.claimOffers(1_000 + 200_000)).toEqual([]);
    expect(inbox.nextWorkAt(5_000)).toBeUndefined();
  });
});

describe('send-edge cancellation cleanup and retransmit route validation', () => {
  it('reverts first_at and deletes newly created delivery on send-edge cancellation, preventing ghost redelivery', async () => {
    const dir = makeDir();
    let now = 10_000;
    let current = true;
    let flipAtSend = true;
    const provider: InternalTaskWireProvider = {
      write: vi.fn(async (input: InternalTaskWireWrite) => {
        if (flipAtSend) current = false;
        if (input.isCurrent && !input.isCurrent()) throw new Error('internal_envelope_cancelled_at_send');
        return 'om_sent_after_retry';
      }),
    };
    const transport = new InternalTaskTransport(dir, transportConfig, provider, () => now);
    const offer = makeEnvelope({ eventId: 'evt_cancel_edge' });

    await expect(transport.sendEnvelope(offer, { isCurrent: () => current })).rejects.toThrow('internal_envelope_cancelled_at_send');

    // No delivery left behind -> no ghost redelivery after 30s+.
    expect(transport.nextRedeliveryAt()).toBeUndefined();
    now += 60_000;
    expect(await transport.retransmitUnconfirmed()).toBe(0);
    expect(provider.write).toHaveBeenCalledTimes(1);

    // Because first_at was reverted to NULL, a legitimate retry >55min later is not blocked as uncertain.
    now += 60 * 60_000;
    current = true;
    flipAtSend = false;
    expect(await transport.sendEnvelope(offer, { isCurrent: () => current })).toBe('om_sent_after_retry');
    expect(provider.write).toHaveBeenCalledTimes(2);
  });

  it('preserves pre-existing first_at and delivery when a retry hits send-edge cancellation', async () => {
    const dir = makeDir();
    let now = 10_000;
    let mode: 'fail' | 'cancel' = 'fail';
    let current = true;
    const provider: InternalTaskWireProvider = {
      write: vi.fn(async (input: InternalTaskWireWrite) => {
        if (mode === 'fail') throw new Error('network_timeout');
        current = false;
        if (input.isCurrent && !input.isCurrent()) throw new Error('internal_envelope_cancelled_at_send');
        return 'om_ok';
      }),
    };
    const transport = new InternalTaskTransport(dir, transportConfig, provider, () => now);
    const offer = makeEnvelope({ eventId: 'evt_existing_first_at' });

    // First attempt records first_at and creates deliveries row, then fails with uncertain outcome.
    await expect(transport.sendEnvelope(offer)).rejects.toThrow('network_timeout');
    expect(transport.nextRedeliveryAt()).toBe(10_000 + 30_000);

    // Second attempt cancels at send-edge; existing first_at and deliveries row must remain intact.
    now += 5_000;
    mode = 'cancel';
    current = true;
    await expect(transport.sendEnvelope(offer, { isCurrent: () => current })).rejects.toThrow('internal_envelope_cancelled_at_send');
    expect(transport.nextRedeliveryAt()).toBe(10_000 + 30_000);

    // After 55 minutes from the initial uncertain write, replay is still blocked for reconciliation.
    now = 10_000 + 56 * 60_000;
    await expect(transport.sendEnvelope(offer, { isCurrent: () => true })).rejects.toThrow('reconciliation required');
  });

  it('preserves the original send-edge cancellation error even if cleanup SQL fails', async () => {
    const dir = makeDir();
    const provider: InternalTaskWireProvider = {
      write: vi.fn(async () => {
        throw new Error('internal_envelope_cancelled_at_send');
      }),
    };
    const transport = new InternalTaskTransport(dir, transportConfig, provider, () => 1_000);
    // Ensure schema exists first.
    expect(transport.nextRedeliveryAt()).toBeUndefined();

    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_main'));
    try {
      db.exec("CREATE TRIGGER fail_delivery_cleanup BEFORE DELETE ON deliveries BEGIN SELECT RAISE(ABORT, 'cleanup_db_broken'); END");
      db.exec("CREATE TRIGGER fail_write_cleanup BEFORE UPDATE ON writes WHEN NEW.first_at IS NULL BEGIN SELECT RAISE(ABORT, 'write_cleanup_broken'); END");
    } finally {
      db.close();
    }

    await expect(transport.sendEnvelope(makeEnvelope({ eventId: 'evt_cleanup_fail' }))).rejects.toThrow('internal_envelope_cancelled_at_send');
  });

  it('quarantines tampered delivery routes in retransmitUnconfirmed and always writes with config.fixedChatId', async () => {
    const dir = makeDir();
    let now = 10_000;
    const provider: InternalTaskWireProvider = {
      write: vi.fn(async () => 'om_redelivered'),
    };
    const transport = new InternalTaskTransport(dir, transportConfig, provider, () => now);
    const legit = makeEnvelope({ eventId: 'evt_legit_route', taskId: 'task_legit' });
    await transport.sendEnvelope(legit);
    expect(provider.write).toHaveBeenCalledTimes(1);

    const wrongSource = makeEnvelope({ eventId: 'evt_bad_src', sourceAppId: 'cli_other' });
    const wrongChat = makeEnvelope({ eventId: 'evt_bad_chat', executionChatId: 'oc_evil_chat' });
    const selfLoop = makeEnvelope({ eventId: 'evt_self_loop', targetAppId: 'cli_main' });

    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_main'));
    try {
      for (const bad of [wrongSource, wrongChat, selfLoop]) {
        const id = internalTaskEventKey(bad);
        db.prepare('INSERT INTO deliveries(id,event_id,target_app,envelope,fingerprint,round,last_at) VALUES(?,?,?,?,?,0,?)')
          .run(id, bad.eventId, bad.targetAppId, JSON.stringify(bad), internalTaskFingerprint(bad), now);
      }
    } finally {
      db.close();
    }

    now += 35_000;
    await expect(transport.retransmitUnconfirmed()).rejects.toThrow('internal_delivery_quarantined');

    // Only the legitimate delivery was retransmitted, and with config.fixedChatId.
    expect(provider.write).toHaveBeenCalledTimes(2);
    const redeliveryCall = (provider.write as ReturnType<typeof vi.fn>).mock.calls[1][0] as InternalTaskWireWrite;
    expect(redeliveryCall.chatId).toBe('oc_internal');
    expect(redeliveryCall.content).toContain('evt_legit_route');

    const check = openDatabaseSyncOrThrow(dbPath(dir, 'cli_main'));
    try {
      for (const bad of [wrongSource, wrongChat, selfLoop]) {
        const id = internalTaskEventKey(bad);
        const delivery = check.prepare('SELECT round FROM deliveries WHERE id=?').get(id) as { round: number };
        expect(delivery.round).toBe(5);
        const quarantine = check.prepare("SELECT reason FROM worker_quarantine WHERE kind='delivery' AND id=?").get(id) as { reason: string };
        expect(quarantine.reason).toBe('invalid_delivery_route');
      }
    } finally {
      check.close();
    }

    // Subsequent retransmit ignores the quarantined routes.
    now += 100_000;
    await expect(transport.retransmitUnconfirmed()).resolves.toBe(1);
  });
});

describe('control plane self-loop rejection, corrupt row safety, and primary-key receipt lookup', () => {
  it('rejects self-loop envelopes in acceptControl and queueReceipt', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker');

    const selfOffer = makeEnvelope({
      eventId: 'evt_self_offer',
      sourceAppId: 'cli_worker',
      targetAppId: 'cli_worker',
    });
    const fp = internalTaskFingerprint(selfOffer);
    expect(inbox.acceptControl(selfOffer, fp)).toBe('rejected');
    expect(inbox.hasProcessedControl(selfOffer, fp)).toBe(false);
    expect(inbox.claimOffers()).toEqual([]);

    const selfCancel = makeEnvelope({
      eventId: 'evt_self_cancel',
      kind: 'CANCEL',
      sourceAppId: 'cli_worker',
      targetAppId: 'cli_worker',
    });
    expect(inbox.acceptControl(selfCancel, internalTaskFingerprint(selfCancel))).toBe('rejected');

    const selfReceipt = makeEnvelope({
      eventId: 'evt_self_receipt',
      kind: 'RECEIPT',
      sourceAppId: 'cli_worker',
      targetAppId: 'cli_worker',
      payload: { eventId: 'evt_any', fingerprint: 'a'.repeat(64) },
    });
    expect(inbox.acceptControl(selfReceipt, internalTaskFingerprint(selfReceipt))).toBe('rejected');

    expect(() => inbox.queueReceipt(selfOffer, fp)).toThrow('invalid_receipt_source');
  });

  it('rejects CONFIRMATION against quarantined or corrupt control rows without crashing', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker');
    const offerQ = makeEnvelope({ eventId: 'evt_q', taskId: 'task_q' });
    const offerC = makeEnvelope({ eventId: 'evt_c', taskId: 'task_c' });
    expect(inbox.acceptControl(offerQ, internalTaskFingerprint(offerQ))).toBe('processed');
    expect(inbox.acceptControl(offerC, internalTaskFingerprint(offerC))).toBe('processed');

    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_worker'));
    try {
      const idQ = JSON.stringify([offerQ.sourceAppId, offerQ.parentTaskId, offerQ.taskId, offerQ.planRevision, offerQ.attempt]);
      const idC = JSON.stringify([offerC.sourceAppId, offerC.parentTaskId, offerC.taskId, offerC.planRevision, offerC.attempt]);
      db.prepare("UPDATE controls SET status='quarantined' WHERE id=?").run(idQ);
      db.prepare("UPDATE controls SET envelope='{broken-json' WHERE id=?").run(idC);
    } finally {
      db.close();
    }

    const confQ = makeEnvelope({
      eventId: 'evt_conf_q',
      kind: 'CONFIRMATION',
      taskId: 'task_q',
      payload: { blockId: 'a'.repeat(64), outcome: 'approved' },
    });
    const confC = makeEnvelope({
      eventId: 'evt_conf_c',
      kind: 'CONFIRMATION',
      taskId: 'task_c',
      payload: { blockId: 'b'.repeat(64), outcome: 'approved' },
    });
    expect(inbox.acceptControl(confQ, internalTaskFingerprint(confQ))).toBe('rejected');
    expect(inbox.acceptControl(confC, internalTaskFingerprint(confC))).toBe('rejected');
  });

  it('looks up RECEIPT by primary key, validates fingerprint, and safely rejects corrupt delivery JSON', async () => {
    const dir = makeDir();
    const provider: InternalTaskWireProvider = { write: vi.fn(async () => 'om_sent') };
    const sender = new InternalTaskTransport(dir, transportConfig, provider, () => 1_000);
    const senderInbox = new InternalTaskWorkerInbox(dir, 'cli_main');

    const offerGood = makeEnvelope({ eventId: 'evt_pk_good', taskId: 'task_pk_good' });
    const offerCorrupt = makeEnvelope({ eventId: 'evt_pk_corrupt', taskId: 'task_pk_corrupt' });
    await sender.sendEnvelope(offerGood);
    await sender.sendEnvelope(offerCorrupt);

    const goodFp = internalTaskFingerprint(offerGood);
    const corruptFp = internalTaskFingerprint(offerCorrupt);

    // Mismatched fingerprint for existing primary key must be rejected and not mark received_at.
    const badFpReceipt = makeEnvelope({
      eventId: 'evt_rcpt_bad_fp',
      kind: 'RECEIPT',
      taskId: 'task_pk_good',
      sourceAppId: 'cli_worker',
      targetAppId: 'cli_main',
      payload: { eventId: 'evt_pk_good', fingerprint: 'f'.repeat(64) },
    });
    expect(senderInbox.acceptControl(badFpReceipt, internalTaskFingerprint(badFpReceipt))).toBe('rejected');

    // Valid primary-key receipt marks received_at.
    const goodReceipt = makeEnvelope({
      eventId: 'evt_rcpt_good',
      kind: 'RECEIPT',
      taskId: 'task_pk_good',
      sourceAppId: 'cli_worker',
      targetAppId: 'cli_main',
      payload: { eventId: 'evt_pk_good', fingerprint: goodFp },
    });
    expect(senderInbox.acceptControl(goodReceipt, internalTaskFingerprint(goodReceipt))).toBe('processed');

    // Corrupt stored delivery envelope must return 'rejected' instead of throwing SyntaxError.
    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_main'));
    try {
      const goodDelivery = db.prepare('SELECT received_at FROM deliveries WHERE id=?')
        .get(internalTaskEventKey(offerGood)) as { received_at: number | null };
      expect(goodDelivery.received_at).not.toBeNull();
      db.prepare("UPDATE deliveries SET envelope='{corrupt' WHERE id=?").run(internalTaskEventKey(offerCorrupt));
    } finally {
      db.close();
    }

    const corruptReceipt = makeEnvelope({
      eventId: 'evt_rcpt_corrupt',
      kind: 'RECEIPT',
      taskId: 'task_pk_corrupt',
      sourceAppId: 'cli_worker',
      targetAppId: 'cli_main',
      payload: { eventId: 'evt_pk_corrupt', fingerprint: corruptFp },
    });
    expect(senderInbox.acceptControl(corruptReceipt, internalTaskFingerprint(corruptReceipt))).toBe('rejected');
  });
});

describe('outbound memory bounds and O_NOFOLLOW bounded stop-intent reads', () => {
  it('rejects oversized outbound non-artifact envelopes before persisting deliveries or writes', async () => {
    const dir = makeDir();
    const provider: InternalTaskWireProvider = { write: vi.fn(async () => 'om_never') };
    const transport = new InternalTaskTransport(dir, transportConfig, provider);
    // Initialize schema first so we can verify zero rows are written.
    expect(transport.nextRedeliveryAt()).toBeUndefined();

    const oversized = makeEnvelope({
      eventId: 'evt_oversized_progress',
      kind: 'PROGRESS',
      payload: { note: 'x'.repeat(256 * 1024) },
    });
    expect(Buffer.byteLength(INTERNAL_TASK_PREFIX + JSON.stringify(oversized), 'utf8')).toBeGreaterThan(256 * 1024);
    await expect(transport.sendEnvelope(oversized)).rejects.toThrow('internal_envelope_too_large');
    expect(provider.write).not.toHaveBeenCalled();

    const oversizedTracked = makeEnvelope({
      eventId: 'evt_oversized_blocked',
      kind: 'BLOCKED',
      payload: { detail: 'y'.repeat(256 * 1024) },
    });
    await expect(transport.sendEnvelope(oversizedTracked)).rejects.toThrow('internal_envelope_too_large');
    expect(provider.write).not.toHaveBeenCalled();

    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_main'));
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM deliveries').get()).toEqual({ n: 0 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM writes').get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it('keeps OFFER/RESULT >512KiB context artifact bound intact and rejects oversized or non-Buffer publishArtifact inputs', async () => {
    const dir = makeDir();
    const provider: InternalTaskWireProvider = {
      write: vi.fn(async () => 'om_never'),
      upload: vi.fn(async () => 'file_key_never'),
    };
    const transport = new InternalTaskTransport(dir, transportConfig, provider);

    const hugeOffer = makeEnvelope({
      eventId: 'evt_huge_offer',
      kind: 'OFFER',
      payload: { blob: 'z'.repeat(513 * 1024) },
    });
    await expect(transport.sendEnvelope(hugeOffer)).rejects.toThrow('internal context too large');

    await expect(
      transport.publishArtifact('om_root_1', 'art_non_buffer', {
        type: 'file',
        name: 'data.bin',
        bytes: 'not-a-buffer' as unknown as Buffer,
      }),
    ).rejects.toThrow('invalid internal artifact');

    await expect(
      transport.publishArtifact('om_root_1', 'art_too_large', {
        type: 'file',
        name: 'huge.bin',
        bytes: Buffer.alloc(50 * 1024 * 1024 + 1),
      }),
    ).rejects.toThrow('internal_artifact_too_large');
    expect(provider.upload).not.toHaveBeenCalled();
  });

  it('refuses symlinks, directories, and >16KiB files in stop-intent recovery and durable terminal proof lookup', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker', { capacity: 1 });
    const offer = makeEnvelope({ eventId: 'evt_stop_bounds' });
    expect(inbox.acceptControl(offer, internalTaskFingerprint(offer))).toBe('processed');
    const [claim] = inbox.claimOffers(1_000);
    inbox.completeStart(claim);
    inbox.bindSlotExecution(claim.sessionId, 'turn_bound', 3);

    const sDir = stopDir(dir, 'cli_worker');
    mkdirSync(sDir, { recursive: true, mode: 0o700 });

    // 1. Symlink pointing to a valid-looking stop intent file outside stopDir.
    const validPayload = JSON.stringify({
      appId: 'cli_worker',
      sessionId: claim.sessionId,
      proof: { reason: 'native_terminal', workerGeneration: 3, turnId: 'turn_bound' },
      observed: false,
    });
    const externalTarget = join(dir, 'external-secret-intent.json');
    writeFileSync(externalTarget, validPayload, 'utf8');
    symlinkSync(externalTarget, join(sDir, `${sha256(validPayload)}.json`));

    // 2. Oversized (>16KiB) regular file with matching sha256 filename.
    const hugeContent = JSON.stringify({
      appId: 'cli_worker',
      sessionId: claim.sessionId,
      proof: { reason: 'native_terminal', workerGeneration: 3, turnId: 'turn_bound' },
      observed: false,
      padding: 'p'.repeat(17 * 1024),
    });
    writeFileSync(join(sDir, `${sha256(hugeContent)}.json`), hugeContent, 'utf8');

    // 3. Directory masquerading as a 64-hex .json journal entry.
    mkdirSync(join(sDir, `${'c'.repeat(64)}.json`), { mode: 0o700 });

    // findDurableTerminalProof must ignore symlink, oversized file, and directory.
    expect(inbox.findDurableTerminalProof(claim.sessionId, 'turn_bound', 3)).toBeUndefined();

    // recoverSlotStops must report errors and never release the slot via symlink or oversized file.
    const errors: unknown[] = [];
    inbox.recoverSlotStops(err => errors.push(err));
    expect(errors.length).toBeGreaterThanOrEqual(3);
    expect(inbox.occupiedSlots()).toBe(1);
    expect(inbox.pendingReports().some(r => r.kind === 'STOPPED')).toBe(false);
  });
});

describe('transaction rollback preservation, clock-rollback guard, and read-only worker binding resilience', () => {
  it('preserves original root-cause error when SQLite auto-rolls back a transaction', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker');
    const offer = makeEnvelope({ eventId: 'evt_tx_init' });
    expect(inbox.acceptControl(offer, internalTaskFingerprint(offer))).toBe('processed');

    // Trigger RAISE(ROLLBACK, ...) causes SQLite to auto-rollback before catch runs.
    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_worker'));
    try {
      db.exec("CREATE TRIGGER force_auto_rollback BEFORE INSERT ON controls BEGIN SELECT RAISE(ROLLBACK, 'root_cause_sqlite_rollback'); END");
    } finally {
      db.close();
    }

    const nextOffer = makeEnvelope({ eventId: 'evt_tx_trigger', taskId: 'task_tx_trigger' });
    expect(() => inbox.acceptControl(nextOffer, internalTaskFingerprint(nextOffer))).toThrow('root_cause_sqlite_rollback');
  });

  it('blocks write replay when host clock rolls back more than 60s behind first_at while allowing small skew', async () => {
    const dir = makeDir();
    let now = 1_000_000;
    const provider: InternalTaskWireProvider = {
      write: vi.fn(async () => {
        throw new Error('uncertain_write');
      }),
    };
    const transport = new InternalTaskTransport(dir, transportConfig, provider, () => now);
    const offer = makeEnvelope({ eventId: 'evt_clock_rollback' });

    await expect(transport.sendEnvelope(offer)).rejects.toThrow('uncertain_write');
    expect(provider.write).toHaveBeenCalledTimes(1);

    // Small clock skew (<= 60s) still permits retry.
    now = 1_000_000 - 60_000;
    await expect(transport.sendEnvelope(offer)).rejects.toThrow('uncertain_write');
    expect(provider.write).toHaveBeenCalledTimes(2);

    // Clock rollback > 60s triggers uncertain receipt reconciliation guard without calling provider.
    now = 1_000_000 - 60_001;
    await expect(transport.sendEnvelope(offer)).rejects.toThrow('reconciliation required');
    expect(provider.write).toHaveBeenCalledTimes(2);
  });

  it('validates IDs and skips corrupt control rows in readInternalWorkerBindings', () => {
    const dir = makeDir();
    const inbox = new InternalTaskWorkerInbox(dir, 'cli_worker', { capacity: 2 });
    const goodOffer = makeEnvelope({ eventId: 'evt_bind_good', taskId: 'task_good', parentTaskId: 'parent_bind' });
    const corruptOffer = makeEnvelope({ eventId: 'evt_bind_corrupt', taskId: 'task_bad', parentTaskId: 'parent_bind' });
    expect(inbox.acceptControl(goodOffer, internalTaskFingerprint(goodOffer))).toBe('processed');
    expect(inbox.acceptControl(corruptOffer, internalTaskFingerprint(corruptOffer))).toBe('processed');

    const claims = inbox.claimOffers(1_000, 2);
    expect(claims).toHaveLength(2);
    const badClaim = claims.find(c => c.envelope.taskId === 'task_bad')!;

    const db = openDatabaseSyncOrThrow(dbPath(dir, 'cli_worker'));
    try {
      db.prepare("UPDATE controls SET envelope='{corrupt-json' WHERE id=?").run(badClaim.id);
    } finally {
      db.close();
    }

    // Invalid IDs are rejected before touching the filesystem.
    expect(() => readInternalWorkerBindings(dir, '../evil', 'cli_main', 'parent_bind')).toThrow('invalid_internal_execution_lookup');
    expect(() => readInternalWorkerBindings(dir, 'cli_worker', 'bad id', 'parent_bind')).toThrow('invalid_internal_execution_lookup');
    expect(() => readInternalWorkerBindings(dir, 'cli_worker', 'cli_main', '')).toThrow('invalid_internal_execution_lookup');

    // Valid call skips the corrupt row and returns the healthy binding cleanly.
    const bindings = readInternalWorkerBindings(dir, 'cli_worker', 'cli_main', 'parent_bind');
    expect(bindings).toHaveLength(1);
    expect(bindings[0].offer).toEqual(goodOffer);
  });
});
