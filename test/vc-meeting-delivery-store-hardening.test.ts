import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abandonVcMeetingDeliveryStream,
  acceptVcMeetingDelivery,
  applyVcMeetingMemberProjection,
  authorizeVcMeetingDeliveryManualRetry,
  completeVcMeetingDelivery,
  expireVcMeetingDeliveryLeases,
  failVcMeetingDelivery,
  findVcMeetingDeliveryByKey,
  getVcMeetingDeliveryReceipt,
  getVcMeetingMemberProjection,
  getVcMeetingReceiverStream,
  latestVcMeetingDeliveryForSession,
  listActiveVcMeetingDeliveriesForSession,
  listVcMeetingActiveProjectionsForReceiverSession,
  listVcMeetingMemberProjections,
  markVcMeetingDeliveryAmbiguous,
  markVcMeetingDeliveryDispatched,
  pruneVcMeetingDeliveryStates,
  reconcileVcMeetingDeliveriesOnBoot,
  type VcMeetingDeliveryAcceptInput,
  type VcMeetingMemberProjectionInput,
} from '../src/services/vc-meeting-delivery-store.js';
import { isStoreFileUnavailableError } from '../src/utils/json-file.js';
import { logger } from '../src/utils/logger.js';

const LISTENER = 'cli_listener';
const MEETING = '7657000000000000001';
const MEMBER = 'member-minutes';

function projection(overrides: Partial<VcMeetingMemberProjectionInput> = {}): VcMeetingMemberProjectionInput {
  return {
    listenerAppId: LISTENER,
    meetingId: MEETING,
    ownerBootId: 'boot-hub-1',
    ownerEpoch: 1,
    memberId: MEMBER,
    agentAppId: 'cli_agent',
    role: 'minutes',
    memberEpoch: 1,
    membershipGeneration: 1,
    status: 'active',
    responseMode: 'silent',
    capabilities: ['listener.output.request', 'meeting.read'],
    ownedSinks: [],
    sinkOwnerGeneration: 1,
    joinedAtIngestSeq: 0,
    receiverSessionId: 'sess-1',
    outputChatId: 'oc_listener',
    ...overrides,
  };
}

function delivery(overrides: Partial<VcMeetingDeliveryAcceptInput> = {}): VcMeetingDeliveryAcceptInput {
  return {
    listenerAppId: LISTENER,
    meetingId: MEETING,
    memberId: MEMBER,
    memberEpoch: 1,
    ownerBootId: 'boot-hub-1',
    ownerEpoch: 1,
    membershipGeneration: 1,
    deliveryKey: 'dk-1',
    inputHash: 'sha256:aaa',
    fromSeq: 1,
    toSeq: 3,
    responseMode: 'silent',
    receiverBootId: 'boot-rx-1',
    ...overrides,
  };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected function to throw');
}

describe('vc-meeting-delivery-store hardening', () => {
  let dir: string;
  let outsideDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-vc-deliv-harden-'));
    outsideDir = mkdtempSync(join(tmpdir(), 'botmux-vc-deliv-outside-'));
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Ensure chmod 0o000 directories can be cleaned up cleanly.
    const storeDir = join(dir, 'vc-meeting-delivery');
    try {
      if (existsSync(storeDir)) chmodSync(storeDir, 0o700);
    } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  // ─── 1. 单射路径编码与租户/会议隔离 ─────────────────────────────────────

  describe('injective path encoding and tenant/meeting isolation', () => {
    it('isolates underscore delimiter collisions: (a__b, c) vs (a, b__c)', () => {
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: 'a__b',
        meetingId: 'c',
        receiverSessionId: 'sess-ab-c',
      }), 1_000)).toMatchObject({ ok: true });

      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: 'a',
        meetingId: 'b__c',
        receiverSessionId: 'sess-a-bc',
      }), 2_000)).toMatchObject({ ok: true });

      const storeDir = join(dir, 'vc-meeting-delivery');
      const jsonFiles = readdirSync(storeDir).filter((f) => f.endsWith('.json')).sort();
      expect(jsonFiles).toHaveLength(2);
      for (const file of jsonFiles) {
        // Double underscore appears strictly once as the listener/meeting delimiter.
        expect(file.split('__')).toHaveLength(2);
      }

      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: 'a__b', meetingId: 'c', memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-ab-c');
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: 'a', meetingId: 'b__c', memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-a-bc');
    });

    it('eliminates unpadded hex collisions: \\x01 + "0" vs \\x10', () => {
      const idA = 'app\u00010';
      const idB = 'app\u0010';
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: idA,
        meetingId: 'm1',
        receiverSessionId: 'sess-010',
      }), 1_000)).toMatchObject({ ok: true });
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: idB,
        meetingId: 'm1',
        receiverSessionId: 'sess-10',
      }), 2_000)).toMatchObject({ ok: true });

      const jsonFiles = readdirSync(join(dir, 'vc-meeting-delivery')).filter((f) => f.endsWith('.json'));
      expect(jsonFiles).toHaveLength(2);
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: idA, meetingId: 'm1', memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-010');
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: idB, meetingId: 'm1', memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-10');
    });

    it('encodes UTF-8 multi-byte and path traversal characters safely without escaping store dir', () => {
      const listener = '../escape/%2F/租户';
      const meeting = '../../会议/α';
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: listener,
        meetingId: meeting,
        receiverSessionId: 'sess-utf8',
      }), 1_000)).toMatchObject({ ok: true });

      const files = readdirSync(join(dir, 'vc-meeting-delivery')).filter((f) => f.endsWith('.json'));
      expect(files).toHaveLength(1);
      expect(files[0]).not.toContain('/');
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: listener, meetingId: meeting, memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-utf8');
    });

    it('truncates overlong ids with SHA-256 suffix to prevent ENAMETOOLONG while preserving uniqueness', () => {
      const longBase = 'x'.repeat(300);
      const id1 = `${longBase}-1`;
      const id2 = `${longBase}-2`;
      const meeting1 = `${'m'.repeat(300)}-a`;
      const meeting2 = `${'m'.repeat(300)}-b`;

      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: id1, meetingId: meeting1, receiverSessionId: 'sess-long-1',
      }), 1_000)).toMatchObject({ ok: true });
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: id2, meetingId: meeting2, receiverSessionId: 'sess-long-2',
      }), 2_000)).toMatchObject({ ok: true });

      const files = readdirSync(join(dir, 'vc-meeting-delivery')).filter((f) => f.endsWith('.json'));
      expect(files).toHaveLength(2);
      for (const file of files) {
        expect(Buffer.byteLength(file, 'utf8')).toBeLessThanOrEqual(200);
      }

      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: id1, meetingId: meeting1, memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-long-1');
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: id2, meetingId: meeting2, memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-long-2');
    });

    it('rejects identity mismatch on single-meeting read and quarantines on mutation', () => {
      // Write state for meeting-A, then copy its JSON into meeting-B's file path.
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: 'listener-a',
        meetingId: 'meeting-a',
        receiverSessionId: 'sess-a',
      }), 1_000)).toMatchObject({ ok: true });
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: 'listener-b',
        meetingId: 'meeting-b',
        receiverSessionId: 'sess-b',
      }), 1_000)).toMatchObject({ ok: true });

      const storeDir = join(dir, 'vc-meeting-delivery');
      const fileA = readdirSync(storeDir).find((f) => f.includes('meeting-a') && f.endsWith('.json'))!;
      const fileB = readdirSync(storeDir).find((f) => f.includes('meeting-b') && f.endsWith('.json'))!;
      writeFileSync(join(storeDir, fileB), readFileSync(join(storeDir, fileA), 'utf8'), { mode: 0o600 });

      // Single-meeting reads must refuse mismatched identity.
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: 'listener-b', meetingId: 'meeting-b', memberId: MEMBER, memberEpoch: 1,
      })).toBeUndefined();
      expect(listVcMeetingMemberProjections(dir, {
        listenerAppId: 'listener-b', meetingId: 'meeting-b',
      })).toEqual([]);
      expect(() => listVcMeetingMemberProjections(dir, {
        listenerAppId: 'listener-b', meetingId: 'meeting-b',
      }, { ioErrors: 'throw' })).toThrow(/identity mismatch/);

      // Mutation treats mismatched file as corrupt, quarantines it, and rebuilds cleanly.
      expect(applyVcMeetingMemberProjection(dir, projection({
        listenerAppId: 'listener-b',
        meetingId: 'meeting-b',
        receiverSessionId: 'sess-b-rebuilt',
      }), 2_000)).toMatchObject({ ok: true });

      expect(readdirSync(storeDir).some((f) => f.startsWith(`${fileB}.corrupt.`))).toBe(true);
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: 'listener-b', meetingId: 'meeting-b', memberId: MEMBER, memberEpoch: 1,
      })?.receiverSessionId).toBe('sess-b-rebuilt');
    });
  });

  // ─── 2. 软链拒绝、权限收敛与同毫秒隔离去重 ────────────────────────────────

  describe('symlink rejection, directory/file permissions, and quarantine dedup', () => {
    it('creates store dir with 0700 and tightens an existing 0755 store dir to 0700', () => {
      const storeDir = join(dir, 'vc-meeting-delivery');
      mkdirSync(storeDir, { mode: 0o755 });
      chmodSync(storeDir, 0o755);
      expect(statSync(storeDir).mode & 0o777).toBe(0o755);

      expect(applyVcMeetingMemberProjection(dir, projection(), 1_000)).toMatchObject({ ok: true });
      expect(statSync(storeDir).mode & 0o777).toBe(0o700);
      const [file] = readdirSync(storeDir).filter((f) => f.endsWith('.json'));
      expect(statSync(join(storeDir, file)).mode & 0o777).toBe(0o600);
    });

    it('refuses a symlinked store directory on write, read, and every scanner', () => {
      // Seed a valid state file inside outsideDir and symlink vc-meeting-delivery -> outsideDir.
      expect(applyVcMeetingMemberProjection(outsideDir, projection({
        receiverSessionId: 'sess-outside',
      }), 1_000)).toMatchObject({ ok: true });
      const outsideStore = join(outsideDir, 'vc-meeting-delivery');
      const outsideFilesBefore = readdirSync(outsideStore);

      symlinkSync(outsideStore, join(dir, 'vc-meeting-delivery'));

      expect(isStoreFileUnavailableError(captureError(() =>
        applyVcMeetingMemberProjection(dir, projection({ meetingId: 'new-meeting' }), 2_000)))).toBe(true);
      expect(readdirSync(outsideStore)).toEqual(outsideFilesBefore);

      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, memberId: MEMBER, memberEpoch: 1,
      })).toBeUndefined();
      expect(isStoreFileUnavailableError(captureError(() =>
        listVcMeetingMemberProjections(dir, { listenerAppId: LISTENER, meetingId: MEETING }, { ioErrors: 'throw' }))))
        .toBe(true);

      expect(findVcMeetingDeliveryByKey(dir, 'dk-1')).toBeUndefined();
      expect(listActiveVcMeetingDeliveriesForSession(dir, 'sess-outside')).toEqual([]);
      expect(latestVcMeetingDeliveryForSession(dir, 'sess-outside')).toBeUndefined();
      expect(listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-outside')).toEqual([]);
      expect(isStoreFileUnavailableError(captureError(() =>
        listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-outside', { ioErrors: 'throw' })))).toBe(true);
      expect(reconcileVcMeetingDeliveriesOnBoot(dir, { receiverBootId: 'boot-2', agentAppId: 'cli_agent' })).toEqual([]);
      expect(expireVcMeetingDeliveryLeases(dir, { agentAppId: 'cli_agent', leaseMs: 1 }, 99_000)).toEqual([]);
      expect(pruneVcMeetingDeliveryStates(dir, { maxAgeMs: 0, now: 99_000 })).toEqual({
        removed: 0, skipped: 0, files: [],
      });
    });

    it('rejects a symlinked state file without following, locking, or modifying its target', () => {
      // Create a healthy meeting first so we know its exact filename, and a second healthy sibling.
      expect(applyVcMeetingMemberProjection(dir, projection({ meetingId: 'healthy-m' }), 1_000)).toMatchObject({ ok: true });
      expect(acceptVcMeetingDelivery(dir, delivery({ meetingId: 'healthy-m', deliveryKey: 'dk-healthy' }), 1_000))
        .toMatchObject({ kind: 'accepted' });
      expect(markVcMeetingDeliveryDispatched(
        dir,
        { listenerAppId: LISTENER, meetingId: 'healthy-m', memberId: MEMBER, memberEpoch: 1, deliveryKey: 'dk-healthy' },
        { receiverBootId: 'boot-old', workerGeneration: 1 },
        1_000,
      )).toMatchObject({ ok: true });

      // Seed outside target with valid state for a different delivery key.
      expect(applyVcMeetingMemberProjection(outsideDir, projection({
        meetingId: 'target-m', receiverSessionId: 'sess-target',
      }), 1_000)).toMatchObject({ ok: true });
      expect(acceptVcMeetingDelivery(outsideDir, delivery({
        meetingId: 'target-m', deliveryKey: 'dk-target',
      }), 1_000)).toMatchObject({ kind: 'accepted' });
      expect(markVcMeetingDeliveryDispatched(
        outsideDir,
        { listenerAppId: LISTENER, meetingId: 'target-m', memberId: MEMBER, memberEpoch: 1, deliveryKey: 'dk-target' },
        { receiverBootId: 'boot-old', workerGeneration: 1 },
        1_000,
      )).toMatchObject({ ok: true });

      const outsideStore = join(outsideDir, 'vc-meeting-delivery');
      const [outsideFile] = readdirSync(outsideStore).filter((f) => f.endsWith('.json'));
      const targetPath = join(outsideStore, outsideFile);
      const targetBefore = readFileSync(targetPath, 'utf8');

      // Plant symlink in dir's store at the exact path for (LISTENER, 'target-m').
      const storeDir = join(dir, 'vc-meeting-delivery');
      const symlinkPath = join(storeDir, outsideFile);
      symlinkSync(targetPath, symlinkPath);

      // Direct mutation must reject symlink and leave target untouched.
      expect(isStoreFileUnavailableError(captureError(() =>
        applyVcMeetingMemberProjection(dir, projection({ meetingId: 'target-m', membershipGeneration: 2 }), 2_000))))
        .toBe(true);
      expect(readFileSync(targetPath, 'utf8')).toBe(targetBefore);
      expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);

      // Direct reads reject/skip symlink without leaking target data.
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: LISTENER, meetingId: 'target-m', memberId: MEMBER, memberEpoch: 1,
      })).toBeUndefined();
      expect(isStoreFileUnavailableError(captureError(() =>
        listVcMeetingMemberProjections(dir, { listenerAppId: LISTENER, meetingId: 'target-m' }, { ioErrors: 'throw' }))))
        .toBe(true);

      // Scanners skip symlink (no leak, no target mutation) and still process healthy sibling.
      expect(findVcMeetingDeliveryByKey(dir, 'dk-target')).toBeUndefined();
      expect(findVcMeetingDeliveryByKey(dir, 'dk-healthy')).toBeDefined();
      expect(listActiveVcMeetingDeliveriesForSession(dir, 'sess-target')).toEqual([]);
      expect(latestVcMeetingDeliveryForSession(dir, 'sess-target')).toBeUndefined();
      expect(listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-target')).toEqual([]);
      expect(isStoreFileUnavailableError(captureError(() =>
        listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-target', { ioErrors: 'throw' })))).toBe(true);

      const reconciled = reconcileVcMeetingDeliveriesOnBoot(dir, { receiverBootId: 'boot-new', agentAppId: 'cli_agent' }, 5_000);
      expect(reconciled.map((r) => r.deliveryKey)).toEqual(['dk-healthy']);
      expect(readFileSync(targetPath, 'utf8')).toBe(targetBefore);
      expect(existsSync(`${symlinkPath}.lock`)).toBe(false);

      // Re-dispatch healthy-m so lease sweep also verifies symlink skipping + target untouched.
      expect(markVcMeetingDeliveryDispatched(
        dir,
        { listenerAppId: LISTENER, meetingId: 'healthy-m', memberId: MEMBER, memberEpoch: 1, deliveryKey: 'dk-healthy' },
        { receiverBootId: 'boot-new', workerGeneration: 2 },
        6_000,
      )).toMatchObject({ ok: true });
      const expired = expireVcMeetingDeliveryLeases(dir, { agentAppId: 'cli_agent', leaseMs: 1_000 }, 20_000);
      expect(expired.map((r) => r.deliveryKey)).toEqual(['dk-healthy']);
      expect(readFileSync(targetPath, 'utf8')).toBe(targetBefore);
    });

    it('preserves multiple corrupt state files quarantined in the same millisecond', () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      try {
        expect(applyVcMeetingMemberProjection(dir, projection(), 1_000)).toMatchObject({ ok: true });
        const storeDir = join(dir, 'vc-meeting-delivery');
        const [file] = readdirSync(storeDir).filter((f) => f.endsWith('.json'));
        const fp = join(storeDir, file);

        writeFileSync(fp, '{ corrupt-payload-1', { mode: 0o600 });
        expect(applyVcMeetingMemberProjection(dir, projection(), 2_000)).toMatchObject({ ok: true });

        writeFileSync(fp, '{ corrupt-payload-2', { mode: 0o600 });
        expect(applyVcMeetingMemberProjection(dir, projection(), 3_000)).toMatchObject({ ok: true });

        const corruptFiles = readdirSync(storeDir)
          .filter((f) => f.startsWith(`${file}.corrupt.1700000000000`))
          .sort();
        expect(corruptFiles).toHaveLength(2);
        const contents = corruptFiles.map((f) => readFileSync(join(storeDir, f), 'utf8')).sort();
        expect(contents).toEqual(['{ corrupt-payload-1', '{ corrupt-payload-2']);
      } finally {
        nowSpy.mockRestore();
      }
    });
  });

  // ─── 3. 状态机与 Fencing 完整性加固 ──────────────────────────────────────

  describe('state machine and fencing integrity', () => {
    const key = { listenerAppId: LISTENER, meetingId: MEETING, memberId: MEMBER, memberEpoch: 1 };
    const rk = { ...key, deliveryKey: 'dk-1' };

    beforeEach(() => {
      applyVcMeetingMemberProjection(dir, projection(), 1_000);
      acceptVcMeetingDelivery(dir, delivery(), 1_000);
    });

    it('blocks markVcMeetingDeliveryDispatched on a poisoned stream until manual retry is authorized', () => {
      expect(markVcMeetingDeliveryDispatched(dir, rk, { receiverBootId: 'boot-rx-1', workerGeneration: 1 }, 1_100))
        .toMatchObject({ ok: true });
      expect(failVcMeetingDelivery(dir, rk, {
        kind: 'terminal',
        errorCode: 'retry_budget_exhausted',
        workerGeneration: 1,
        dispatchAttempt: 1,
        pauseStream: true,
      }, 1_200)).toMatchObject({ ok: true });

      // Poisoned stream must block direct dispatch with 'stream_poisoned'.
      const blocked = markVcMeetingDeliveryDispatched(
        dir,
        rk,
        { receiverBootId: 'boot-rx-1', workerGeneration: 2 },
        1_300,
      );
      expect(blocked).toMatchObject({
        ok: false,
        reason: 'stream_poisoned',
        receipt: { status: 'failed_terminal', dispatchAttempt: 1 },
      });
      expect(getVcMeetingReceiverStream(dir, key)?.poisoned).toBeDefined();

      // After operator authorization, dispatch proceeds.
      expect(authorizeVcMeetingDeliveryManualRetry(dir, rk, 1_400)).toMatchObject({ ok: true });
      expect(markVcMeetingDeliveryDispatched(
        dir,
        rk,
        { receiverBootId: 'boot-rx-1', workerGeneration: 2 },
        1_500,
      )).toMatchObject({ ok: true, receipt: { status: 'dispatched', dispatchAttempt: 2 } });
    });

    it('validates receiverBootId and workerGeneration in markVcMeetingDeliveryDispatched', () => {
      for (const bad of [
        { receiverBootId: '', workerGeneration: 1 },
        { receiverBootId: '   ', workerGeneration: 1 },
        { receiverBootId: 'boot-rx-1', workerGeneration: -1 },
        { receiverBootId: 'boot-rx-1', workerGeneration: 1.5 },
        { receiverBootId: 'boot-rx-1', workerGeneration: Number.NaN },
        { receiverBootId: 'boot-rx-1', workerGeneration: Number.POSITIVE_INFINITY },
      ]) {
        expect(markVcMeetingDeliveryDispatched(dir, rk, bad, 1_100))
          .toMatchObject({ ok: false, reason: 'invalid_transition' });
      }
      expect(getVcMeetingDeliveryReceipt(dir, key, 'dk-1')?.receipt.status).toBe('accepted');

      // Non-negative integer 0 is valid.
      expect(markVcMeetingDeliveryDispatched(dir, rk, { receiverBootId: 'boot-rx-1', workerGeneration: 0 }, 1_200))
        .toMatchObject({ ok: true, receipt: { status: 'dispatched', workerGeneration: 0, dispatchAttempt: 1 } });
    });

    it('clears stream.poisoned when abandoning a poisoned stream', () => {
      markVcMeetingDeliveryDispatched(dir, rk, { receiverBootId: 'boot-rx-1', workerGeneration: 1 }, 1_100);
      failVcMeetingDelivery(dir, rk, {
        kind: 'terminal',
        errorCode: 'retry_budget_exhausted',
        workerGeneration: 1,
        dispatchAttempt: 1,
        pauseStream: true,
      }, 1_200);
      expect(getVcMeetingReceiverStream(dir, key)?.poisoned).toBeDefined();

      const abandoned = abandonVcMeetingDeliveryStream(dir, key, { reason: 'operator abandon' }, 1_300);
      expect(abandoned).toMatchObject({ ok: true });
      if (abandoned.ok) {
        expect(abandoned.stream.abandoned).toEqual({ at: 1_300, reason: 'operator abandon' });
        expect(abandoned.stream.poisoned).toBeUndefined();
      }
      // Re-read from disk to confirm durable cleanup.
      const persisted = getVcMeetingReceiverStream(dir, key);
      expect(persisted?.abandoned).toBeDefined();
      expect(persisted?.poisoned).toBeUndefined();
    });

    it('never regresses receiverCommittedThrough in completeVcMeetingDelivery', () => {
      markVcMeetingDeliveryDispatched(dir, rk, { receiverBootId: 'boot-rx-1', workerGeneration: 1 }, 1_100);

      // Simulate a state where cursor is already ahead of a late receipt's toSeq (e.g. cursor=10, receipt toSeq=3).
      const storeDir = join(dir, 'vc-meeting-delivery');
      const [file] = readdirSync(storeDir).filter((f) => f.endsWith('.json'));
      const fp = join(storeDir, file);
      const state = JSON.parse(readFileSync(fp, 'utf8'));
      state.streams[`${MEMBER}:1`].receiverCommittedThrough = 10;
      writeFileSync(fp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });

      const completed = completeVcMeetingDelivery(dir, rk, { workerGeneration: 1, dispatchAttempt: 1 }, 1_200);
      expect(completed).toMatchObject({ ok: true, receiverCommittedThrough: 10 });
      expect(getVcMeetingReceiverStream(dir, key)?.receiverCommittedThrough).toBe(10);
    });

    it('rejects NaN, non-integer, and non-positive fencing numbers in acceptVcMeetingDelivery', () => {
      // Complete dk-1 so [4..5] is the exact next contiguous batch that WOULD be accepted if NaN bypassed fencing.
      expect(markVcMeetingDeliveryDispatched(dir, rk, { receiverBootId: 'boot-rx-1', workerGeneration: 1 }, 1_050))
        .toMatchObject({ ok: true });
      expect(completeVcMeetingDelivery(dir, rk, { workerGeneration: 1, dispatchAttempt: 1 }, 1_060))
        .toMatchObject({ ok: true, receiverCommittedThrough: 3 });

      // Advance ownerEpoch=2 and membershipGeneration=2 so NaN would have bypassed fencing before fix.
      expect(applyVcMeetingMemberProjection(dir, projection({
        ownerEpoch: 2,
        membershipGeneration: 2,
      }), 1_100)).toMatchObject({ ok: true });

      for (const badOverrides of [
        { ownerEpoch: Number.NaN },
        { ownerEpoch: 0 },
        { ownerEpoch: -1 },
        { ownerEpoch: 1.5 },
        { ownerEpoch: Number.POSITIVE_INFINITY },
        { memberEpoch: Number.NaN },
        { memberEpoch: 0 },
        { memberEpoch: -2 },
        { memberEpoch: 1.2 },
        { membershipGeneration: Number.NaN },
        { membershipGeneration: 0 },
        { membershipGeneration: -1 },
        { membershipGeneration: 2.5 },
      ]) {
        expect(acceptVcMeetingDelivery(dir, delivery({
          deliveryKey: 'dk-bad-fence',
          fromSeq: 4,
          toSeq: 5,
          ownerEpoch: 2,
          membershipGeneration: 2,
          ...badOverrides,
        }), 1_200)).toEqual({ kind: 'conflict', reason: 'invalid' });
      }
    });
  });

  // ─── 4. 原型链键隔离、完整结构校验与 readdirSync 异常隔离 ─────────────────

  describe('prototype-chain key isolation, full shape validation, and readdirSync isolation', () => {
    it('isolates prototype-chain keys (__proto__, constructor, prototype, toString) safely', () => {
      // Unregistered prototype keys must never hit Object.prototype.
      for (const protoKey of ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']) {
        expect(getVcMeetingMemberProjection(dir, {
          listenerAppId: LISTENER, meetingId: MEETING, memberId: protoKey, memberEpoch: 1,
        })).toBeUndefined();
        expect(findVcMeetingDeliveryByKey(dir, protoKey)).toBeUndefined();
      }

      // Registering and delivering under prototype-chain keys works end-to-end without polluting Object.prototype.
      for (const [idx, protoKey] of (['__proto__', 'constructor', 'prototype', 'toString'] as const).entries()) {
        const sessionId = `sess-proto-${idx}`;
        expect(applyVcMeetingMemberProjection(dir, projection({
          memberId: protoKey,
          receiverSessionId: sessionId,
        }), 1_000 + idx)).toMatchObject({ ok: true });

        expect(getVcMeetingMemberProjection(dir, {
          listenerAppId: LISTENER, meetingId: MEETING, memberId: protoKey, memberEpoch: 1,
        })?.memberId).toBe(protoKey);

        // Before accepting protoKey delivery, lookup must NOT falsely match Object.prototype.
        expect(getVcMeetingDeliveryReceipt(dir, {
          listenerAppId: LISTENER, meetingId: MEETING, memberId: protoKey, memberEpoch: 1,
        }, protoKey)).toBeUndefined();

        expect(acceptVcMeetingDelivery(dir, delivery({
          memberId: protoKey,
          deliveryKey: protoKey,
          fromSeq: 1,
          toSeq: 2,
        }), 2_000 + idx)).toMatchObject({ kind: 'accepted', receipt: { deliveryKey: protoKey } });

        expect(findVcMeetingDeliveryByKey(dir, protoKey)?.receipt.deliveryKey).toBe(protoKey);
        expect(markVcMeetingDeliveryDispatched(
          dir,
          { listenerAppId: LISTENER, meetingId: MEETING, memberId: protoKey, memberEpoch: 1, deliveryKey: protoKey },
          { receiverBootId: 'boot-rx-1', workerGeneration: 1 },
          3_000 + idx,
        )).toMatchObject({ ok: true });
        expect(completeVcMeetingDelivery(
          dir,
          { listenerAppId: LISTENER, meetingId: MEETING, memberId: protoKey, memberEpoch: 1, deliveryKey: protoKey },
          { workerGeneration: 1, dispatchAttempt: 1 },
          4_000 + idx,
        )).toMatchObject({ ok: true, receiverCommittedThrough: 2 });
      }

      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it.each([
      ['owner is null', { schemaVersion: 1, listenerAppId: LISTENER, meetingId: MEETING, owner: null, members: {}, streams: {}, createdAt: 1, updatedAt: 1 }],
      ['owner is an array', { schemaVersion: 1, listenerAppId: LISTENER, meetingId: MEETING, owner: [], members: {}, streams: {}, createdAt: 1, updatedAt: 1 }],
      ['members is an array', { schemaVersion: 1, listenerAppId: LISTENER, meetingId: MEETING, owner: { ownerEpoch: 1, ownerBootId: 'b' }, members: [], streams: {}, createdAt: 1, updatedAt: 1 }],
      ['streams is an array', { schemaVersion: 1, listenerAppId: LISTENER, meetingId: MEETING, owner: { ownerEpoch: 1, ownerBootId: 'b' }, members: {}, streams: [], createdAt: 1, updatedAt: 1 }],
      ['stream.receipts is null', {
        schemaVersion: 1,
        listenerAppId: LISTENER,
        meetingId: MEETING,
        owner: { ownerEpoch: 1, ownerBootId: 'b' },
        members: {},
        streams: {
          'm:1': {
            listenerAppId: LISTENER,
            meetingId: MEETING,
            memberId: 'm',
            memberEpoch: 1,
            receiverSessionId: 's1',
            receiverCommittedThrough: 0,
            receipts: null,
            createdAt: 1,
            updatedAt: 1,
          },
        },
        createdAt: 1,
        updatedAt: 1,
      }],
    ])('rejects and quarantines malformed state when %s', (_label, malformedPayload) => {
      // Create valid file to obtain exact filename, then overwrite with malformed JSON.
      expect(applyVcMeetingMemberProjection(dir, projection(), 1_000)).toMatchObject({ ok: true });
      const storeDir = join(dir, 'vc-meeting-delivery');
      const [file] = readdirSync(storeDir).filter((f) => f.endsWith('.json'));
      const fp = join(storeDir, file);
      writeFileSync(fp, JSON.stringify(malformedPayload), { mode: 0o600 });

      // Soft read returns undefined / empty without throwing TypeError.
      expect(getVcMeetingMemberProjection(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, memberId: MEMBER, memberEpoch: 1,
      })).toBeUndefined();
      expect(findVcMeetingDeliveryByKey(dir, 'dk-1')).toBeUndefined();

      // Strict read throws.
      expect(() => listVcMeetingMemberProjections(
        dir,
        { listenerAppId: LISTENER, meetingId: MEETING },
        { ioErrors: 'throw' },
      )).toThrow(/malformed/);
      expect(() => listVcMeetingActiveProjectionsForReceiverSession(
        dir,
        'sess-1',
        { ioErrors: 'throw' },
      )).toThrow(/malformed/);

      // Mutation quarantines the malformed file and rebuilds cleanly instead of crashing.
      expect(applyVcMeetingMemberProjection(dir, projection(), 2_000)).toMatchObject({ ok: true });
      expect(readdirSync(storeDir).some((f) => f.startsWith(`${file}.corrupt.`))).toBe(true);
    });

    it('isolates ENOTDIR across all directory scanners and throws StoreFileUnavailableError when ioErrors=throw', () => {
      writeFileSync(join(dir, 'vc-meeting-delivery'), 'not-a-dir', { mode: 0o600 });

      expect(findVcMeetingDeliveryByKey(dir, 'dk-1')).toBeUndefined();
      expect(listActiveVcMeetingDeliveriesForSession(dir, 'sess-1')).toEqual([]);
      expect(latestVcMeetingDeliveryForSession(dir, 'sess-1')).toBeUndefined();
      expect(listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-1')).toEqual([]);
      expect(reconcileVcMeetingDeliveriesOnBoot(dir, { receiverBootId: 'boot-2', agentAppId: 'cli_agent' })).toEqual([]);
      expect(expireVcMeetingDeliveryLeases(dir, { agentAppId: 'cli_agent', leaseMs: 1 }, 99_000)).toEqual([]);
      expect(pruneVcMeetingDeliveryStates(dir, { maxAgeMs: 0, now: 99_000 })).toEqual({
        removed: 0, skipped: 0, files: [],
      });

      const err = captureError(() =>
        listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-1', { ioErrors: 'throw' }));
      expect(isStoreFileUnavailableError(err)).toBe(true);
    });

    it('isolates EACCES on readdirSync across scanners and throws StoreFileUnavailableError when ioErrors=throw', () => {
      if (process.platform === 'win32' || process.getuid?.() === 0) return;
      const storeDir = join(dir, 'vc-meeting-delivery');
      mkdirSync(storeDir, { mode: 0o700 });
      chmodSync(storeDir, 0o000);
      try {
        expect(findVcMeetingDeliveryByKey(dir, 'dk-1')).toBeUndefined();
        expect(listActiveVcMeetingDeliveriesForSession(dir, 'sess-1')).toEqual([]);
        expect(latestVcMeetingDeliveryForSession(dir, 'sess-1')).toBeUndefined();
        expect(listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-1')).toEqual([]);
        expect(reconcileVcMeetingDeliveriesOnBoot(dir, { receiverBootId: 'boot-2', agentAppId: 'cli_agent' })).toEqual([]);
        expect(expireVcMeetingDeliveryLeases(dir, { agentAppId: 'cli_agent', leaseMs: 1 }, 99_000)).toEqual([]);
        expect(pruneVcMeetingDeliveryStates(dir, { maxAgeMs: 0, now: 99_000 })).toEqual({
          removed: 0, skipped: 0, files: [],
        });

        const err = captureError(() =>
          listVcMeetingActiveProjectionsForReceiverSession(dir, 'sess-1', { ioErrors: 'throw' }));
        expect(isStoreFileUnavailableError(err)).toBe(true);
      } finally {
        chmodSync(storeDir, 0o700);
      }
    });
  });

  // ─── 5. 有界裁剪（Receipt 窗口保留 + 过期终态会议文件清理）──────────────────

  describe('bounded receipt pruning and stale terminal state cleanup', () => {
    it('prunes completed receipts to the default 256-entry window while preserving the latest completed receipt', () => {
      const key = { listenerAppId: LISTENER, meetingId: MEETING, memberId: MEMBER, memberEpoch: 1 };
      expect(applyVcMeetingMemberProjection(dir, projection(), 1_000)).toMatchObject({ ok: true });

      const total = 270;
      for (let i = 1; i <= total; i += 1) {
        const dk = `dk-${String(i).padStart(4, '0')}`;
        const ts = 2_000 + i * 10;
        expect(acceptVcMeetingDelivery(dir, delivery({
          deliveryKey: dk,
          inputHash: `sha256:h-${i}`,
          fromSeq: i,
          toSeq: i,
        }), ts)).toMatchObject({ kind: 'accepted' });
        expect(markVcMeetingDeliveryDispatched(
          dir,
          { ...key, deliveryKey: dk },
          { receiverBootId: 'boot-rx-1', workerGeneration: 1 },
          ts + 1,
        )).toMatchObject({ ok: true });
        expect(completeVcMeetingDelivery(
          dir,
          { ...key, deliveryKey: dk },
          { workerGeneration: 1, dispatchAttempt: 1 },
          ts + 2,
        )).toMatchObject({ ok: true, receiverCommittedThrough: i });
      }

      const stream = getVcMeetingReceiverStream(dir, key)!;
      expect(stream.receiverCommittedThrough).toBe(total);
      expect(Object.keys(stream.receipts)).toHaveLength(256);
      // Oldest 14 pruned; newest 256 retained.
      expect(stream.receipts['dk-0001']).toBeUndefined();
      expect(stream.receipts['dk-0014']).toBeUndefined();
      expect(stream.receipts['dk-0015']).toBeDefined();
      expect(stream.receipts['dk-0270']).toBeDefined();

      // Latest completed receipt remains queryable for post-turn managed output.
      expect(latestVcMeetingDeliveryForSession(dir, 'sess-1')?.receipt.deliveryKey).toBe('dk-0270');
    });

    it('always preserves activeDeliveryKey, poisoned.deliveryKey, and latest completed receipt during pruning', () => {
      const key = { listenerAppId: LISTENER, meetingId: MEETING, memberId: MEMBER, memberEpoch: 1 };
      expect(applyVcMeetingMemberProjection(dir, projection(), 1_000)).toMatchObject({ ok: true });

      // Complete 5 receipts first.
      for (let i = 1; i <= 5; i += 1) {
        const dk = `dk-${i}`;
        expect(acceptVcMeetingDelivery(dir, delivery({
          deliveryKey: dk, inputHash: `sha256:${i}`, fromSeq: i, toSeq: i,
        }), 1_000 + i * 10)).toMatchObject({ kind: 'accepted' });
        expect(markVcMeetingDeliveryDispatched(
          dir, { ...key, deliveryKey: dk }, { receiverBootId: 'boot-rx-1', workerGeneration: 1 }, 1_000 + i * 10 + 1,
        )).toMatchObject({ ok: true });
        expect(completeVcMeetingDelivery(
          dir, { ...key, deliveryKey: dk }, { workerGeneration: 1, dispatchAttempt: 1 }, 1_000 + i * 10 + 2,
        )).toMatchObject({ ok: true });
      }

      // Inject a synthetic poisoned/active reference on an older completed receipt + a 6th dispatched receipt
      // to confirm pruning respects protected keys even with a tiny retention window (2).
      const storeDir = join(dir, 'vc-meeting-delivery');
      const [file] = readdirSync(storeDir).filter((f) => f.endsWith('.json'));
      const fp = join(storeDir, file);
      expect(acceptVcMeetingDelivery(dir, delivery({
        deliveryKey: 'dk-6', inputHash: 'sha256:6', fromSeq: 6, toSeq: 6,
      }), 2_000)).toMatchObject({ kind: 'accepted' });
      expect(markVcMeetingDeliveryDispatched(
        dir, { ...key, deliveryKey: 'dk-6' }, { receiverBootId: 'boot-rx-1', workerGeneration: 1 }, 2_010,
      )).toMatchObject({ ok: true });
      const raw = JSON.parse(readFileSync(fp, 'utf8'));
      raw.streams[`${MEMBER}:1`].poisoned = { deliveryKey: 'dk-1', at: 1_500, reason: 'pinned-poison' };
      writeFileSync(fp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });

      expect(completeVcMeetingDelivery(
        dir,
        { ...key, deliveryKey: 'dk-6' },
        { workerGeneration: 1, dispatchAttempt: 1, maxRetainedCompletedReceipts: 2 },
        2_020,
      )).toMatchObject({ ok: true, receiverCommittedThrough: 6 });

      const stream = getVcMeetingReceiverStream(dir, key)!;
      expect(stream.receipts['dk-6']).toBeDefined(); // latest completed
      expect(stream.receipts['dk-5']).toBeDefined(); // within window of 2
      expect(stream.receipts['dk-1']).toBeDefined(); // protected by poisoned.deliveryKey
      expect(stream.receipts['dk-2']).toBeUndefined();
      expect(stream.receipts['dk-3']).toBeUndefined();
      expect(stream.receipts['dk-4']).toBeUndefined();
    });

    it('pruneVcMeetingDeliveryStates removes only expired terminal files and keeps active, paused, in-flight, recent, corrupt, and symlink files', () => {
      // 1. Expired + terminal (epoch 1 active -> epoch 2 removed, all deliveries completed) -> SHOULD REMOVE.
      applyVcMeetingMemberProjection(dir, projection({ meetingId: 'm-expired-terminal' }), 1_000);
      acceptVcMeetingDelivery(dir, delivery({ meetingId: 'm-expired-terminal', deliveryKey: 'dk-et' }), 1_100);
      markVcMeetingDeliveryDispatched(
        dir,
        { listenerAppId: LISTENER, meetingId: 'm-expired-terminal', memberId: MEMBER, memberEpoch: 1, deliveryKey: 'dk-et' },
        { receiverBootId: 'boot-1', workerGeneration: 1 },
        1_200,
      );
      completeVcMeetingDelivery(
        dir,
        { listenerAppId: LISTENER, meetingId: 'm-expired-terminal', memberId: MEMBER, memberEpoch: 1, deliveryKey: 'dk-et' },
        { workerGeneration: 1, dispatchAttempt: 1 },
        1_300,
      );
      applyVcMeetingMemberProjection(dir, projection({
        meetingId: 'm-expired-terminal', memberEpoch: 2, membershipGeneration: 2, receiverSessionId: 'sess-2',
      }), 1_400);
      applyVcMeetingMemberProjection(dir, projection({
        meetingId: 'm-expired-terminal', memberEpoch: 2, membershipGeneration: 3, receiverSessionId: 'sess-2', status: 'removed',
      }), 1_500);

      // 2. Recent + terminal (not older than maxAgeMs) -> KEEP.
      applyVcMeetingMemberProjection(dir, projection({ meetingId: 'm-recent-terminal', status: 'removed' }), 9_500);

      // 3. Expired + active member -> KEEP.
      applyVcMeetingMemberProjection(dir, projection({ meetingId: 'm-expired-active', status: 'active' }), 1_000);

      // 4. Expired + paused member -> KEEP.
      applyVcMeetingMemberProjection(dir, projection({ meetingId: 'm-expired-paused', status: 'paused' }), 1_000);

      // 5. Expired + member removed, but non-terminal activeDeliveryKey still in flight -> KEEP.
      applyVcMeetingMemberProjection(dir, projection({ meetingId: 'm-expired-inflight' }), 1_000);
      acceptVcMeetingDelivery(dir, delivery({ meetingId: 'm-expired-inflight', deliveryKey: 'dk-inf' }), 1_100);
      applyVcMeetingMemberProjection(dir, projection({
        meetingId: 'm-expired-inflight', membershipGeneration: 2, status: 'removed',
      }), 1_200);

      // 6. Corrupt file -> KEEP (forensic evidence).
      const storeDir = join(dir, 'vc-meeting-delivery');
      writeFileSync(join(storeDir, 'corrupt__entry.json'), '{bad json', { mode: 0o600 });

      // 7. Symlink file -> SKIP (never unlink symlink or target).
      const outsideTarget = join(outsideDir, 'keep-me.json');
      writeFileSync(outsideTarget, JSON.stringify({
        schemaVersion: 1, listenerAppId: LISTENER, meetingId: 'outside',
        owner: { ownerEpoch: 1, ownerBootId: 'b' }, members: {}, streams: {}, createdAt: 1, updatedAt: 1,
      }), { mode: 0o600 });
      symlinkSync(outsideTarget, join(storeDir, 'symlink__entry.json'));

      // Invalid maxAgeMs does nothing.
      expect(pruneVcMeetingDeliveryStates(dir, { maxAgeMs: -1, now: 10_000 })).toEqual({
        removed: 0, skipped: 0, files: [],
      });

      const result = pruneVcMeetingDeliveryStates(dir, { maxAgeMs: 5_000, now: 10_000 });
      expect(result.removed).toBe(1);
      expect(result.files).toHaveLength(1);
      expect(result.files[0]).toContain('m-expired-terminal');
      expect(result.skipped).toBe(6);

      // Verify remaining files on disk.
      const remaining = readdirSync(storeDir).filter((f) => f.endsWith('.json'));
      expect(remaining.some((f) => f.includes('m-expired-terminal'))).toBe(false);
      expect(remaining.some((f) => f.includes('m-recent-terminal'))).toBe(true);
      expect(remaining.some((f) => f.includes('m-expired-active'))).toBe(true);
      expect(remaining.some((f) => f.includes('m-expired-paused'))).toBe(true);
      expect(remaining.some((f) => f.includes('m-expired-inflight'))).toBe(true);
      expect(remaining).toContain('corrupt__entry.json');
      expect(remaining).toContain('symlink__entry.json');
      expect(existsSync(outsideTarget)).toBe(true);
      expect(lstatSync(join(storeDir, 'symlink__entry.json')).isSymbolicLink()).toBe(true);
    });
  });
});
