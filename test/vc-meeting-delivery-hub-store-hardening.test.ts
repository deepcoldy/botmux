// Must stay the first import (this file injects targeted node:fs faults behind the data-dir fence).
import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fsHooks = vi.hoisted(() => ({
  rename: new Map<string, string>(),
  stat: new Map<string, string>(),
  afterOpen: new Map<string, () => void>(),
  afterTmpOpen: undefined as ((path: string) => void) | undefined,
  fsyncCalls: 0,
}));

function errnoError(code: string, syscall: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected ${syscall} failure, ${syscall} '${path}'`), {
    code,
    syscall,
    path,
  });
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const renameSync = ((oldPath: unknown, newPath: unknown) => {
    const code = typeof oldPath === 'string' ? fsHooks.rename.get(oldPath) : undefined;
    if (code) throw errnoError(code, 'rename', oldPath as string);
    return (actual.renameSync as (...args: unknown[]) => unknown)(oldPath, newPath);
  }) as typeof actual.renameSync;
  const statSyncPatched = ((path: unknown, ...rest: unknown[]) => {
    const code = typeof path === 'string' ? fsHooks.stat.get(path) : undefined;
    if (code) throw errnoError(code, 'stat', path as string);
    return (actual.statSync as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof actual.statSync;
  const openSync = ((path: unknown, ...rest: unknown[]) => {
    const fd = (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
    if (typeof path === 'string') {
      const hook = fsHooks.afterOpen.get(path);
      if (hook) {
        fsHooks.afterOpen.delete(path);
        hook();
      }
      if (fsHooks.afterTmpOpen && path.endsWith('.tmp')) {
        const tmpHook = fsHooks.afterTmpOpen;
        fsHooks.afterTmpOpen = undefined;
        tmpHook(path);
      }
    }
    return fd;
  }) as typeof actual.openSync;
  const fsyncSync = ((fd: number) => {
    fsHooks.fsyncCalls += 1;
    return actual.fsyncSync(fd);
  }) as typeof actual.fsyncSync;
  const patched = { ...actual, renameSync, statSync: statSyncPatched, openSync, fsyncSync };
  return { ...patched, default: patched };
});

import {
  applyVcMeetingHubMemberProjection,
  freezeVcMeetingHubDeliveryAssignment,
  getVcMeetingHubCloseState,
  getVcMeetingHubDeliveryAssignment,
  getVcMeetingHubMember,
  listVcMeetingHubMembers,
  observeVcMeetingHubReceiverReceipt,
  updateVcMeetingHubCloseState,
  type VcMeetingHubDeliveryEntryRef,
  type VcMeetingHubFreezeInput,
  type VcMeetingHubMemberProjectionInput,
  type VcMeetingHubReceiptObservationInput,
} from '../src/services/vc-meeting-delivery-hub-store.js';
import { isStoreFileUnavailableError } from '../src/utils/json-file.js';
import { logger } from '../src/utils/logger.js';

const LISTENER = 'cli_listener';
const MEETING = '7657000000000000999';
const MEMBER = 'minutes';
const KEY = { listenerAppId: LISTENER, meetingId: MEETING, memberId: MEMBER, memberEpoch: 1 };

function hash(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

function deliveryKey(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return `vc_${hex.slice(0, 47)}`;
}

function projection(
  overrides: Partial<VcMeetingHubMemberProjectionInput> = {},
): VcMeetingHubMemberProjectionInput {
  return {
    listenerAppId: LISTENER,
    meetingId: MEETING,
    memberId: MEMBER,
    memberEpoch: 1,
    ownerBootId: 'hub-boot-a',
    ownerEpoch: 1,
    agentAppId: 'cli_agent',
    role: 'minutes',
    deliveryProfileHash: hash('profile:minutes'),
    membershipGeneration: 1,
    status: 'active',
    responseMode: 'silent',
    capabilities: ['listener.output.request', 'meeting.read'],
    ownedSinks: [],
    sinkOwnerGeneration: 1,
    joinedAtIngestSeq: 0,
    receiverSessionId: 'receiver-session-1',
    outputChatId: 'oc_listener',
    ...overrides,
  };
}

function makeItemEntry(deliverySeq: number, ingestSeq: number, key = `item-${ingestSeq}:r1`): VcMeetingHubDeliveryEntryRef {
  return {
    deliverySeq,
    ingestSeq,
    itemVersionKey: key,
    contentHash: hash(`content:${key}`),
    renderedTextHash: hash(`render:${key}`),
    kind: 'item',
  };
}

function assignment(overrides: Partial<VcMeetingHubFreezeInput> = {}): VcMeetingHubFreezeInput {
  return {
    ...KEY,
    ownerBootId: 'hub-boot-a',
    ownerEpoch: 1,
    membershipGeneration: 1,
    deliveryKey: deliveryKey('batch-1'),
    inputHash: hash('envelope-1'),
    fromSeq: 1,
    toSeq: 3,
    batchId: 'batch-1',
    final: false,
    entries: [
      makeItemEntry(1, 11),
      makeItemEntry(2, 12),
      makeItemEntry(3, 13),
    ],
    renderContext: { timeZone: 'Asia/Singapore', authorizedActorIds: ['alice', 'owner'] },
    instructionVersion: 'vc-delivery-v1',
    target: { sessionId: 'receiver-session-1', chatId: 'oc_listener' },
    ...overrides,
  };
}

function observation(
  overrides: Partial<VcMeetingHubReceiptObservationInput> = {},
): VcMeetingHubReceiptObservationInput {
  return {
    ...KEY,
    ownerBootId: 'hub-boot-a',
    ownerEpoch: 1,
    deliveryKey: deliveryKey('batch-1'),
    inputHash: hash('envelope-1'),
    fromSeq: 1,
    toSeq: 3,
    status: 'completed',
    receiverCommittedThrough: 3,
    ...overrides,
  };
}

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected call to throw');
}

describe('vc meeting delivery hub store hardening', () => {
  let dir: string;
  let outsideDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-vc-hub-hardening-'));
    outsideDir = mkdtempSync(join(tmpdir(), 'botmux-vc-hub-outside-'));
    fsHooks.rename.clear();
    fsHooks.stat.clear();
    fsHooks.afterOpen.clear();
    fsHooks.afterTmpOpen = undefined;
    fsHooks.fsyncCalls = 0;
  });

  afterEach(() => {
    fsHooks.rename.clear();
    fsHooks.stat.clear();
    fsHooks.afterOpen.clear();
    fsHooks.afterTmpOpen = undefined;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  describe('path bijection, scope binding, and input validation', () => {
    it('isolates underscore-delimiter collisions and control-character encodings into distinct files', () => {
      const pairs: Array<[string, string, string]> = [
        ['cli_a', 'b__c', 'session-a-bc'],
        ['cli_a__b', 'c', 'session-ab-c'],
        ['cli_a_', 'b', 'session-a_-b'],
        ['cli_a', '_b', 'session-a-_b'],
        ['cli_a', '%5f', 'session-percent'],
        ['cli_a', '_', 'session-underscore'],
        ['\x010', 'm', 'session-ctrl-010'],
        ['\x10', 'm', 'session-ctrl-10'],
        [LISTENER, MEETING, 'session-legacy'],
      ];

      for (const [listenerAppId, meetingId, receiverSessionId] of pairs) {
        expect(applyVcMeetingHubMemberProjection(dir, projection({
          listenerAppId,
          meetingId,
          receiverSessionId,
        }), 1_000)).toMatchObject({ ok: true });
      }

      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      const jsonFiles = readdirSync(storeDir).filter((name) => name.endsWith('.json'));
      expect(jsonFiles).toHaveLength(pairs.length);
      // Conventional IDs keep the historical filename for backward compatibility.
      expect(jsonFiles).toContain(`${LISTENER}__${MEETING}.json`);

      for (const [listenerAppId, meetingId, receiverSessionId] of pairs) {
        expect(getVcMeetingHubMember(dir, {
          listenerAppId,
          meetingId,
          memberId: MEMBER,
          memberEpoch: 1,
        })).toMatchObject({ listenerAppId, meetingId, receiverSessionId });
      }

      // Closing ("cli_a__b", "c") must never affect ("cli_a", "b__c").
      expect(updateVcMeetingHubCloseState(dir, {
        listenerAppId: 'cli_a__b',
        meetingId: 'c',
        ownerBootId: 'hub-boot-a',
        ownerEpoch: 1,
        phase: 'data_closing',
      }, 2_000)).toMatchObject({ ok: true, close: { phase: 'data_closing' } });

      expect(getVcMeetingHubCloseState(dir, {
        listenerAppId: 'cli_a',
        meetingId: 'b__c',
      })).toMatchObject({ phase: 'active' });
    });

    it('fails closed and quarantines a state file whose internal scope mismatches the requested scope', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        listenerAppId: 'cli_other',
        meetingId: 'meeting_other',
      }), 1_000)).toMatchObject({ ok: true });

      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      const validOtherPayload = readFileSync(join(storeDir, 'cli_other__meeting_other.json'), 'utf8');
      const mismatchedPath = join(storeDir, 'cli_target__meeting_target.json');
      writeFileSync(mismatchedPath, validOtherPayload, { mode: 0o600 });

      expect(() => getVcMeetingHubMember(dir, {
        listenerAppId: 'cli_target',
        meetingId: 'meeting_target',
        memberId: MEMBER,
        memberEpoch: 1,
      })).toThrow(/hub state is corrupt/);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('state scope mismatch'));
      expect(existsSync(mismatchedPath)).toBe(false);
      expect(readdirSync(storeDir).some((name) => name.startsWith('cli_target__meeting_target.json.corrupt.'))).toBe(true);

      // Re-plant mismatch and verify mutation path also refuses cross-meeting write.
      rmSync(join(storeDir, readdirSync(storeDir).find((n) => n.startsWith('cli_target__meeting_target.json.corrupt.'))!));
      writeFileSync(mismatchedPath, validOtherPayload, { mode: 0o600 });
      expect(() => updateVcMeetingHubCloseState(dir, {
        listenerAppId: 'cli_target',
        meetingId: 'meeting_target',
        ownerBootId: 'hub-boot-a',
        ownerEpoch: 1,
        phase: 'data_closing',
      }, 2_000)).toThrow(/hub state is corrupt/);
    });

    it('rejects empty, padded, and dot-segment scope identifiers without touching disk', () => {
      const badScopes = [
        { listenerAppId: '', meetingId: MEETING },
        { listenerAppId: '  ', meetingId: MEETING },
        { listenerAppId: LISTENER, meetingId: '' },
        { listenerAppId: '.', meetingId: MEETING },
        { listenerAppId: '..', meetingId: MEETING },
        { listenerAppId: LISTENER, meetingId: '..' },
      ];

      for (const scope of badScopes) {
        expect(getVcMeetingHubMember(dir, { ...scope, memberId: MEMBER, memberEpoch: 1 })).toBeUndefined();
        expect(getVcMeetingHubDeliveryAssignment(dir, { ...scope, memberId: MEMBER, memberEpoch: 1 })).toBeUndefined();
        expect(listVcMeetingHubMembers(dir, scope)).toEqual([]);
        expect(getVcMeetingHubCloseState(dir, scope)).toBeUndefined();
        expect(applyVcMeetingHubMemberProjection(dir, projection(scope))).toMatchObject({ ok: false, reason: 'invalid' });
        expect(updateVcMeetingHubCloseState(dir, {
          ...scope,
          ownerBootId: 'hub-boot-a',
          ownerEpoch: 1,
          phase: 'data_closing',
        })).toMatchObject({ ok: false, reason: 'invalid' });
      }

      // Invalid scopes must never create the state directory or any lock artifacts.
      expect(existsSync(join(dir, 'vc-meeting-delivery-hub'))).toBe(false);
    });
  });

  describe('symlink isolation and crash-durable atomic writes', () => {
    it('rejects a symlinked state directory on both reads and writes without touching the target', () => {
      const sentinel = join(outsideDir, 'sentinel.txt');
      writeFileSync(sentinel, 'DO_NOT_TOUCH', { mode: 0o644 });
      symlinkSync(outsideDir, join(dir, 'vc-meeting-delivery-hub'));

      for (const fn of [
        () => getVcMeetingHubMember(dir, KEY),
        () => listVcMeetingHubMembers(dir, { listenerAppId: LISTENER, meetingId: MEETING }),
        () => getVcMeetingHubCloseState(dir, { listenerAppId: LISTENER, meetingId: MEETING }),
        () => applyVcMeetingHubMemberProjection(dir, projection(), 1_000),
        () => updateVcMeetingHubCloseState(dir, {
          listenerAppId: LISTENER,
          meetingId: MEETING,
          ownerBootId: 'hub-boot-a',
          ownerEpoch: 1,
          phase: 'data_closing',
        }, 1_000),
      ]) {
        const err = captureError(fn);
        expect(isStoreFileUnavailableError(err)).toBe(true);
        expect((err as { op?: string }).op).toBe('stat');
      }

      expect(readdirSync(outsideDir)).toEqual(['sentinel.txt']);
      expect(readFileSync(sentinel, 'utf8')).toBe('DO_NOT_TOUCH');
    });

    it('rejects a symlinked target state file (existing or dangling) and leaves sentinel content and mode untouched', () => {
      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const sentinel = join(outsideDir, 'secret-target.json');
      writeFileSync(sentinel, '{"sentinel":true}\n', { mode: 0o644 });
      chmodSync(sentinel, 0o644);

      const storeFile = join(storeDir, `${LISTENER}__${MEETING}.json`);
      symlinkSync(sentinel, storeFile);

      for (const fn of [
        () => getVcMeetingHubMember(dir, KEY),
        () => getVcMeetingHubCloseState(dir, { listenerAppId: LISTENER, meetingId: MEETING }),
        () => applyVcMeetingHubMemberProjection(dir, projection(), 1_000),
      ]) {
        const err = captureError(fn);
        expect(isStoreFileUnavailableError(err)).toBe(true);
        expect((err as { op?: string }).op).toBe('stat');
      }

      expect(readFileSync(sentinel, 'utf8')).toBe('{"sentinel":true}\n');
      expect(statSync(sentinel).mode & 0o777).toBe(0o644);
      expect(lstatSync(storeFile).isSymbolicLink()).toBe(true);

      // Dangling symlink must also be rejected rather than followed or overwritten.
      const danglingTarget = join(outsideDir, 'dangling-nonexistent.json');
      const danglingFile = join(storeDir, `${LISTENER}__dangling.json`);
      symlinkSync(danglingTarget, danglingFile);
      const danglingErr = captureError(() => applyVcMeetingHubMemberProjection(dir, projection({
        meetingId: 'dangling',
      }), 1_000));
      expect(isStoreFileUnavailableError(danglingErr)).toBe(true);
      expect(existsSync(danglingTarget)).toBe(false);
    });

    it('aborts commit via preRename if the target leaf is swapped to a symlink mid-write', () => {
      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      const storeFile = join(storeDir, `${LISTENER}__${MEETING}.json`);
      const sentinel = join(outsideDir, 'toctou-sentinel.json');
      writeFileSync(sentinel, 'ORIGINAL_SENTINEL', { mode: 0o644 });
      chmodSync(sentinel, 0o644);

      fsHooks.afterTmpOpen = (tmpPath) => {
        if (basename(tmpPath).startsWith(`${LISTENER}__${MEETING}.json.`)) {
          symlinkSync(sentinel, storeFile);
        }
      };

      const err = captureError(() => applyVcMeetingHubMemberProjection(dir, projection(), 1_000));
      expect(isStoreFileUnavailableError(err)).toBe(true);
      expect(readFileSync(sentinel, 'utf8')).toBe('ORIGINAL_SENTINEL');
      expect(statSync(sentinel).mode & 0o777).toBe(0o644);
      // Temp file must be cleaned up on abort.
      expect(readdirSync(storeDir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    it('rejects a symlinked lock file and performs crash-durable fsyncs on writes', () => {
      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const lockSentinel = join(outsideDir, 'lock-target');
      writeFileSync(lockSentinel, 'LOCK_SENTINEL', { mode: 0o644 });
      symlinkSync(lockSentinel, join(storeDir, `${LISTENER}__locktest.json.lock`));

      const lockErr = captureError(() => applyVcMeetingHubMemberProjection(dir, projection({
        meetingId: 'locktest',
      }), 1_000));
      expect(isStoreFileUnavailableError(lockErr)).toBe(true);
      expect(readFileSync(lockSentinel, 'utf8')).toBe('LOCK_SENTINEL');

      fsHooks.fsyncCalls = 0;
      expect(applyVcMeetingHubMemberProjection(dir, projection(), 1_000)).toMatchObject({ ok: true });
      // On POSIX, durable atomic write fsyncs both the temp file and its containing directory.
      if (process.platform !== 'win32') {
        expect(fsHooks.fsyncCalls).toBeGreaterThanOrEqual(2);
      }
    });
  });

  describe('quarantine collision protection and error propagation', () => {
    it('preserves both forensic quarantine files when two corruptions occur within the same millisecond', () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_123);

      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const storeFile = join(storeDir, `${LISTENER}__${MEETING}.json`);

      writeFileSync(storeFile, '{"corrupt":1}\n', { mode: 0o600 });
      expect(() => getVcMeetingHubMember(dir, KEY)).toThrow(/hub state is corrupt/);

      // A second corrupt file written and discovered in the exact same millisecond.
      writeFileSync(storeFile, '{"corrupt":2}\n', { mode: 0o600 });
      expect(() => getVcMeetingHubMember(dir, KEY)).toThrow(/hub state is corrupt/);

      const quarantined = readdirSync(storeDir)
        .filter((name) => name.startsWith(`${LISTENER}__${MEETING}.json.corrupt.`))
        .sort();
      expect(quarantined).toEqual([
        `${LISTENER}__${MEETING}.json.corrupt.1700000000123.${process.pid}`,
        `${LISTENER}__${MEETING}.json.corrupt.1700000000123.${process.pid}.1`,
      ]);
      expect(readFileSync(join(storeDir, quarantined[0]!), 'utf8')).toBe('{"corrupt":1}\n');
      expect(readFileSync(join(storeDir, quarantined[1]!), 'utf8')).toBe('{"corrupt":2}\n');
    });

    it('propagates renameSync errors as StoreFileUnavailableError and never logs false moved-aside messages', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const storeFile = join(storeDir, `${LISTENER}__${MEETING}.json`);
      writeFileSync(storeFile, '{not-json', { mode: 0o600 });

      fsHooks.rename.set(storeFile, 'EACCES');
      const err = captureError(() => getVcMeetingHubMember(dir, KEY));
      expect(isStoreFileUnavailableError(err)).toBe(true);
      expect((err as { op?: string; code?: string }).op).toBe('quarantine');
      expect((err as { op?: string; code?: string }).code).toBe('EACCES');
      expect(warn).not.toHaveBeenCalled();
      expect(readFileSync(storeFile, 'utf8')).toBe('{not-json');
    });

    it('propagates statSync errors during quarantine fallback without falsely claiming moved-aside', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      mkdirSync(storeDir, { recursive: true, mode: 0o700 });
      const storeFile = join(storeDir, `${LISTENER}__${MEETING}.json`);
      writeFileSync(storeFile, '{not-json', { mode: 0o600 });

      // After openSync succeeds, inject EIO on statSync so quarantineStoreFileIfUnchanged
      // returns false and the fallback storeFileExistsStrict hits EIO instead of existsSync swallowing it.
      fsHooks.afterOpen.set(storeFile, () => {
        fsHooks.stat.set(storeFile, 'EIO');
      });

      const err = captureError(() => getVcMeetingHubMember(dir, KEY));
      expect(isStoreFileUnavailableError(err)).toBe(true);
      expect((err as { op?: string }).op).toBe('quarantine');
      expect(warn).not.toHaveBeenCalled();
      fsHooks.stat.clear();
      expect(readFileSync(storeFile, 'utf8')).toBe('{not-json');
    });

    it('never quarantines a corrupt file that was concurrently repaired before rename', () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      expect(applyVcMeetingHubMemberProjection(dir, projection(), 1_000)).toMatchObject({ ok: true });
      const storeDir = join(dir, 'vc-meeting-delivery-hub');
      const storeFile = join(storeDir, `${LISTENER}__${MEETING}.json`);
      const validPayload = readFileSync(storeFile, 'utf8');

      writeFileSync(storeFile, '{broken', { mode: 0o600 });
      fsHooks.afterOpen.set(storeFile, () => {
        writeFileSync(`${storeFile}.repaired`, validPayload, { mode: 0o600 });
        // Replace atomically with a new inode containing valid state.
        renameSync(`${storeFile}.repaired`, storeFile);
      });

      const err = captureError(() => getVcMeetingHubMember(dir, KEY));
      expect(isStoreFileUnavailableError(err)).toBe(true);
      expect((err as { op?: string }).op).toBe('quarantine');
      expect(warn).not.toHaveBeenCalled();
      expect(readdirSync(storeDir).some((name) => name.includes('.corrupt.'))).toBe(false);
      // Repaired file remains intact and readable.
      expect(getVcMeetingHubMember(dir, KEY)).toMatchObject({ memberId: MEMBER, memberEpoch: 1 });
    });
  });

  describe('fencing state machine and persisted invariants', () => {
    it('blocks post-close mutations via a removed member with residual inFlight while keeping already_acked idempotent', () => {
      // Member A completes final normally.
      expect(applyVcMeetingHubMemberProjection(dir, projection(), 100)).toMatchObject({ ok: true });
      const finalAssign = assignment({
        deliveryKey: deliveryKey('final-a'),
        inputHash: hash('final-a'),
        fromSeq: 1,
        toSeq: 1,
        batchId: 'final-a',
        final: true,
        entries: [{ deliverySeq: 1, kind: 'final', renderedTextHash: hash('final-render') }],
      });
      expect(freezeVcMeetingHubDeliveryAssignment(dir, finalAssign, 150)).toMatchObject({ kind: 'frozen' });
      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        deliveryKey: deliveryKey('final-a'),
        inputHash: hash('final-a'),
        fromSeq: 1,
        toSeq: 1,
        receiverCommittedThrough: 1,
      }), 175)).toMatchObject({ ok: true, kind: 'acked' });

      // Member B freezes an in-flight batch, then is projected as removed (retaining residual inFlight).
      const memberBKey = { listenerAppId: LISTENER, meetingId: MEETING, memberId: 'actions', memberEpoch: 1 };
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        memberId: 'actions',
        agentAppId: 'cli_actions',
        role: 'actions',
        receiverSessionId: 'receiver-actions',
      }), 200)).toMatchObject({ ok: true });
      const bAssign = assignment({
        ...memberBKey,
        deliveryKey: deliveryKey('b-batch'),
        inputHash: hash('b-envelope'),
        target: { sessionId: 'receiver-actions', chatId: 'oc_listener' },
      });
      expect(freezeVcMeetingHubDeliveryAssignment(dir, bAssign, 220)).toMatchObject({ kind: 'frozen' });
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        memberId: 'actions',
        agentAppId: 'cli_actions',
        role: 'actions',
        receiverSessionId: 'receiver-actions',
        membershipGeneration: 2,
        status: 'removed',
      }), 240)).toMatchObject({ ok: true });

      // Transition meeting to closed (removed member B does not block close).
      for (const [phase, at] of [['data_closing', 300], ['finalizing', 350], ['closed', 400]] as const) {
        expect(updateVcMeetingHubCloseState(dir, {
          listenerAppId: LISTENER,
          meetingId: MEETING,
          ownerBootId: 'hub-boot-a',
          ownerEpoch: 1,
          phase,
          ...(phase === 'closed' ? { reason: 'meeting ended' } : {}),
        }, at)).toMatchObject({ ok: true, close: { phase } });
      }

      const storeFile = join(dir, 'vc-meeting-delivery-hub', `${LISTENER}__${MEETING}.json`);
      const closedSnapshot = readFileSync(storeFile, 'utf8');

      // Residual inFlight on removed member B must not be observable or ACKable after close.
      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        ...memberBKey,
        deliveryKey: deliveryKey('b-batch'),
        inputHash: hash('b-envelope'),
        status: 'dispatched',
        receiverCommittedThrough: 1,
      }), 500)).toMatchObject({ ok: false, reason: 'meeting_closed' });

      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        ...memberBKey,
        deliveryKey: deliveryKey('b-batch'),
        inputHash: hash('b-envelope'),
        status: 'completed',
        receiverCommittedThrough: 3,
      }), 510)).toMatchObject({ ok: false, reason: 'meeting_closed' });

      // Already-acked replay on member A stays idempotent and read-only.
      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        deliveryKey: deliveryKey('final-a'),
        inputHash: hash('final-a'),
        fromSeq: 1,
        toSeq: 1,
        status: 'completed',
        receiverCommittedThrough: 1,
      }), 520)).toMatchObject({ ok: true, kind: 'already_acked', senderAckedThrough: 1 });

      // Disk state must remain byte-for-byte immutable after close.
      expect(readFileSync(storeFile, 'utf8')).toBe(closedSnapshot);
    });

    it('keeps closed state immutable against metadata edits while allowing exact idempotent re-entry', () => {
      expect(applyVcMeetingHubMemberProjection(dir, projection(), 100)).toMatchObject({ ok: true });
      const finalAssign = assignment({
        deliveryKey: deliveryKey('close-imm'),
        inputHash: hash('close-imm'),
        fromSeq: 1,
        toSeq: 1,
        final: true,
        entries: [{ deliverySeq: 1, kind: 'final', renderedTextHash: hash('final-imm') }],
      });
      freezeVcMeetingHubDeliveryAssignment(dir, finalAssign, 120);
      observeVcMeetingHubReceiverReceipt(dir, observation({
        deliveryKey: deliveryKey('close-imm'),
        inputHash: hash('close-imm'),
        fromSeq: 1,
        toSeq: 1,
        receiverCommittedThrough: 1,
      }), 130);

      updateVcMeetingHubCloseState(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, ownerBootId: 'hub-boot-a', ownerEpoch: 1,
        phase: 'data_closing', finalizationDeadlineAt: 9_000,
      }, 200);
      updateVcMeetingHubCloseState(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, ownerBootId: 'hub-boot-a', ownerEpoch: 1,
        phase: 'finalizing',
      }, 250);
      expect(updateVcMeetingHubCloseState(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, ownerBootId: 'hub-boot-a', ownerEpoch: 1,
        phase: 'closed', reason: 'final committed',
      }, 300)).toMatchObject({
        ok: true,
        close: { phase: 'closed', closedAt: 300, updatedAt: 300, reason: 'final committed', finalizationDeadlineAt: 9_000 },
      });

      const storeFile = join(dir, 'vc-meeting-delivery-hub', `${LISTENER}__${MEETING}.json`);
      const snapshot = readFileSync(storeFile, 'utf8');

      // Mutating reason or finalizationDeadlineAt on a closed meeting must be rejected.
      expect(updateVcMeetingHubCloseState(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, ownerBootId: 'hub-boot-a', ownerEpoch: 1,
        phase: 'closed', reason: 'tampered reason',
      }, 400)).toMatchObject({ ok: false, reason: 'meeting_closed' });

      expect(updateVcMeetingHubCloseState(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, ownerBootId: 'hub-boot-a', ownerEpoch: 1,
        phase: 'closed', finalizationDeadlineAt: 99_999,
      }, 410)).toMatchObject({ ok: false, reason: 'meeting_closed' });

      // Exact idempotent re-entry succeeds without mutating updatedAt or rewriting disk.
      expect(updateVcMeetingHubCloseState(dir, {
        listenerAppId: LISTENER, meetingId: MEETING, ownerBootId: 'hub-boot-a', ownerEpoch: 1,
        phase: 'closed', reason: 'final committed',
      }, 500)).toMatchObject({
        ok: true,
        close: { phase: 'closed', closedAt: 300, updatedAt: 300, reason: 'final committed', finalizationDeadlineAt: 9_000 },
      });
      expect(readFileSync(storeFile, 'utf8')).toBe(snapshot);
    });

    it('rejects non-terminal receiverCommittedThrough cursor regressions against lastObservation', () => {
      expect(applyVcMeetingHubMemberProjection(dir, projection(), 100)).toMatchObject({ ok: true });
      expect(freezeVcMeetingHubDeliveryAssignment(dir, assignment(), 150)).toMatchObject({ kind: 'frozen' });

      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        status: 'dispatched',
        receiverCommittedThrough: 2,
      }), 200)).toMatchObject({
        ok: true,
        kind: 'observed',
        assignment: { lastObservation: { status: 'dispatched', receiverCommittedThrough: 2 } },
      });

      // Out-of-order older non-terminal receipt must not regress lastObservation cursor from 2 back to 1.
      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        status: 'accepted',
        receiverCommittedThrough: 1,
      }), 210)).toMatchObject({ ok: false, reason: 'receiver_cursor_regression' });

      expect(getVcMeetingHubDeliveryAssignment(dir, KEY)?.lastObservation).toMatchObject({
        status: 'dispatched',
        receiverCommittedThrough: 2,
        observedAt: 200,
      });

      // Equal or advancing cursor remains valid.
      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        status: 'failed_retryable',
        receiverCommittedThrough: 2,
      }), 220)).toMatchObject({ ok: true, kind: 'observed' });
      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        status: 'completed',
        receiverCommittedThrough: 3,
      }), 230)).toMatchObject({ ok: true, kind: 'acked', senderAckedThrough: 3 });
    });

    it('quarantines persisted states violating owner retiredBootIds and final assignment invariants', () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const storeDir = join(dir, 'vc-meeting-delivery-hub');

      const cases: Array<{
        meetingId: string;
        setup: (meetingId: string) => void;
        tamper: (state: Record<string, any>) => void;
      }> = [
        {
          meetingId: 'inv-retired-contains-current',
          setup: (meetingId) => {
            applyVcMeetingHubMemberProjection(dir, projection({ meetingId }), 100);
          },
          tamper: (state) => {
            state.owner.retiredBootIds = ['hub-boot-a'];
          },
        },
        {
          meetingId: 'inv-retired-over-limit',
          setup: (meetingId) => {
            applyVcMeetingHubMemberProjection(dir, projection({ meetingId }), 100);
          },
          tamper: (state) => {
            state.owner.retiredBootIds = Array.from({ length: 129 }, (_, idx) => `old-boot-${idx}`);
          },
        },
        {
          meetingId: 'inv-inflight-final-missing-seq',
          setup: (meetingId) => {
            applyVcMeetingHubMemberProjection(dir, projection({ meetingId }), 100);
            freezeVcMeetingHubDeliveryAssignment(dir, assignment({
              meetingId,
              deliveryKey: deliveryKey('inv-f1'),
              inputHash: hash('inv-f1'),
              fromSeq: 1,
              toSeq: 1,
              final: true,
              entries: [{ deliverySeq: 1, kind: 'final', renderedTextHash: hash('inv-f1-r') }],
            }), 150);
          },
          tamper: (state) => {
            delete state.members[MEMBER].epochs['1'].finalAssignedSeq;
          },
        },
        {
          meetingId: 'inv-acked-final-missing-acked-at',
          setup: (meetingId) => {
            applyVcMeetingHubMemberProjection(dir, projection({ meetingId }), 100);
            freezeVcMeetingHubDeliveryAssignment(dir, assignment({
              meetingId,
              deliveryKey: deliveryKey('inv-f2'),
              inputHash: hash('inv-f2'),
              fromSeq: 1,
              toSeq: 1,
              final: true,
              entries: [{ deliverySeq: 1, kind: 'final', renderedTextHash: hash('inv-f2-r') }],
            }), 150);
            observeVcMeetingHubReceiverReceipt(dir, observation({
              meetingId,
              deliveryKey: deliveryKey('inv-f2'),
              inputHash: hash('inv-f2'),
              fromSeq: 1,
              toSeq: 1,
              receiverCommittedThrough: 1,
            }), 160);
          },
          tamper: (state) => {
            delete state.members[MEMBER].epochs['1'].finalAckedAt;
          },
        },
      ];

      for (const testCase of cases) {
        testCase.setup(testCase.meetingId);
        const fp = join(storeDir, `${LISTENER}__${testCase.meetingId}.json`);
        const parsed = JSON.parse(readFileSync(fp, 'utf8')) as Record<string, any>;
        testCase.tamper(parsed);
        writeFileSync(fp, JSON.stringify(parsed), { mode: 0o600 });

        expect(() => getVcMeetingHubMember(dir, {
          listenerAppId: LISTENER,
          meetingId: testCase.meetingId,
          memberId: MEMBER,
          memberEpoch: 1,
        })).toThrow(/hub state is corrupt/);
        expect(existsSync(fp)).toBe(false);
      }
    });
  });

  describe('bounded pruning and O(1) dedup scaling', () => {
    it('bounds same-epoch retiredBootIds at 128 without forgetting retired boots, and resets on ownerEpoch advance', () => {
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        ownerEpoch: 1,
        ownerBootId: 'boot-0',
      }), 100)).toMatchObject({ ok: true });

      // Rotate 128 times within ownerEpoch 1 -> retiredBootIds reaches length 128.
      for (let i = 1; i <= 128; i += 1) {
        expect(applyVcMeetingHubMemberProjection(dir, projection({
          ownerEpoch: 1,
          ownerBootId: `boot-${i}`,
        }), 100 + i)).toMatchObject({ ok: true });
      }

      // Previously retired boot-0 must still be fenced.
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        ownerEpoch: 1,
        ownerBootId: 'boot-0',
      }), 300)).toMatchObject({ ok: false, reason: 'stale_owner_boot' });

      // 129th same-epoch rotation is rejected to prevent unbounded growth without weakening fencing.
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        ownerEpoch: 1,
        ownerBootId: 'boot-129',
      }), 301)).toMatchObject({ ok: false, reason: 'retired_boot_limit' });

      // Current active ownerBootId (boot-128) can still perform updates.
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        ownerEpoch: 1,
        ownerBootId: 'boot-128',
        membershipGeneration: 2,
        status: 'paused',
      }), 302)).toMatchObject({ ok: true });

      // Advancing ownerEpoch resets retiredBootIds cleanly.
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        ownerEpoch: 2,
        ownerBootId: 'boot-epoch2-0',
        membershipGeneration: 3,
        status: 'active',
      }), 303)).toMatchObject({ ok: true });

      const storeFile = join(dir, 'vc-meeting-delivery-hub', `${LISTENER}__${MEETING}.json`);
      const persisted = JSON.parse(readFileSync(storeFile, 'utf8')) as {
        owner: { ownerEpoch: number; ownerBootId: string; retiredBootIds: string[] };
      };
      expect(persisted.owner).toEqual({
        ownerEpoch: 2,
        ownerBootId: 'boot-epoch2-0',
        retiredBootIds: [],
      });
    });

    it('prunes oldest superseded member epochs beyond retention cap while preserving invariants and fencing', () => {
      for (let epoch = 1; epoch <= 14; epoch += 1) {
        expect(applyVcMeetingHubMemberProjection(dir, projection({
          memberEpoch: epoch,
          membershipGeneration: epoch,
          receiverSessionId: `receiver-session-${epoch}`,
        }), 1_000 + epoch)).toMatchObject({ ok: true });
      }

      const listed = listVcMeetingHubMembers(dir, { listenerAppId: LISTENER, meetingId: MEETING });
      expect(listed).toHaveLength(8);
      expect(listed.map((record) => record.memberEpoch)).toEqual([7, 8, 9, 10, 11, 12, 13, 14]);

      // Pruned old epochs are gone from disk, yet still fenced by maxKnownEpoch = 14.
      expect(getVcMeetingHubMember(dir, { ...KEY, memberEpoch: 1 })).toBeUndefined();
      expect(getVcMeetingHubMember(dir, { ...KEY, memberEpoch: 14 })).toMatchObject({
        memberEpoch: 14,
        membershipGeneration: 14,
        receiverSessionId: 'receiver-session-14',
      });
      expect(applyVcMeetingHubMemberProjection(dir, projection({
        memberEpoch: 1,
        membershipGeneration: 15,
        receiverSessionId: 'receiver-session-1',
      }), 2_000)).toMatchObject({ ok: false, reason: 'stale_member_epoch' });
    });

    it('detects item_already_acked and acked_item_conflict accurately and quickly across 2,000+ acked items', () => {
      expect(applyVcMeetingHubMemberProjection(dir, projection(), 100)).toMatchObject({ ok: true });

      const batchSize = 500;
      const totalBatches = 4; // 2,000 acked items
      let seq = 1;
      for (let b = 0; b < totalBatches; b += 1) {
        const entries: VcMeetingHubDeliveryEntryRef[] = [];
        for (let i = 0; i < batchSize; i += 1) {
          entries.push(makeItemEntry(seq, seq));
          seq += 1;
        }
        const fromSeq = entries[0]!.deliverySeq;
        const toSeq = entries[entries.length - 1]!.deliverySeq;
        const key = deliveryKey(`scale-batch-${b}`);
        const inHash = hash(`scale-envelope-${b}`);
        expect(freezeVcMeetingHubDeliveryAssignment(dir, assignment({
          deliveryKey: key,
          inputHash: inHash,
          fromSeq,
          toSeq,
          batchId: `scale-batch-${b}`,
          entries,
        }), 1_000 + b * 2)).toMatchObject({ kind: 'frozen' });

        expect(observeVcMeetingHubReceiverReceipt(dir, observation({
          deliveryKey: key,
          inputHash: inHash,
          fromSeq,
          toSeq,
          status: 'completed',
          receiverCommittedThrough: toSeq,
        }), 1_001 + b * 2)).toMatchObject({ ok: true, kind: 'acked', senderAckedThrough: toSeq });
      }

      const startMs = performance.now();
      // Exact duplicate of an already-acked item -> item_already_acked.
      expect(freezeVcMeetingHubDeliveryAssignment(dir, assignment({
        deliveryKey: deliveryKey('dup-check'),
        inputHash: hash('dup-check'),
        fromSeq: seq,
        toSeq: seq,
        batchId: 'dup-check',
        entries: [makeItemEntry(seq, 1, 'item-1:r1')],
      }), 5_000)).toMatchObject({ kind: 'conflict', reason: 'item_already_acked' });

      // Same itemVersionKey with mismatched contentHash -> acked_item_conflict.
      expect(freezeVcMeetingHubDeliveryAssignment(dir, assignment({
        deliveryKey: deliveryKey('conflict-check'),
        inputHash: hash('conflict-check'),
        fromSeq: seq,
        toSeq: seq,
        batchId: 'conflict-check',
        entries: [{
          deliverySeq: seq,
          ingestSeq: 1,
          itemVersionKey: 'item-1:r1',
          contentHash: hash('tampered-content'),
          renderedTextHash: hash('tampered-render'),
          kind: 'item',
        }],
      }), 5_001)).toMatchObject({ kind: 'conflict', reason: 'acked_item_conflict' });

      // Fresh 200-item batch freeze + ACK against 2,000 existing ackedItemVersions.
      const freshEntries: VcMeetingHubDeliveryEntryRef[] = [];
      for (let i = 0; i < 200; i += 1) {
        freshEntries.push(makeItemEntry(seq + i, seq + i));
      }
      const freshKey = deliveryKey('fresh-200');
      const freshHash = hash('fresh-200');
      expect(freezeVcMeetingHubDeliveryAssignment(dir, assignment({
        deliveryKey: freshKey,
        inputHash: freshHash,
        fromSeq: seq,
        toSeq: seq + 199,
        batchId: 'fresh-200',
        entries: freshEntries,
      }), 5_002)).toMatchObject({ kind: 'frozen' });
      expect(observeVcMeetingHubReceiverReceipt(dir, observation({
        deliveryKey: freshKey,
        inputHash: freshHash,
        fromSeq: seq,
        toSeq: seq + 199,
        status: 'completed',
        receiverCommittedThrough: seq + 199,
      }), 5_003)).toMatchObject({ ok: true, kind: 'acked', senderAckedThrough: seq + 199 });

      const elapsedMs = performance.now() - startMs;
      expect(elapsedMs).toBeLessThan(2_000);
      expect(getVcMeetingHubMember(dir, KEY)?.ackedItemVersions).toHaveLength(2_200);
    });
  });
});
