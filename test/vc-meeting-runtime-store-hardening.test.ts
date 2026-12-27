import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fsHooks = vi.hoisted(() => ({
  failRenameTo: new Map<string, string>(),
  failRenameFrom: new Map<string, string>(),
  beforeOpenOnce: new Map<string, () => void>(),
  openCounts: new Map<string, number>(),
  trackOpen: false,
}));

function makeErrno(code: string, syscall: string, path: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected ${syscall} failure, ${syscall} '${path}'`), {
    code,
    syscall,
    path,
  });
}

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const openSync = ((path: unknown, ...rest: unknown[]) => {
    if (typeof path === 'string') {
      const hook = fsHooks.beforeOpenOnce.get(path);
      if (hook) {
        fsHooks.beforeOpenOnce.delete(path);
        hook();
      }
      if (fsHooks.trackOpen) {
        fsHooks.openCounts.set(path, (fsHooks.openCounts.get(path) ?? 0) + 1);
      }
    }
    return (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
  }) as typeof actual.openSync;
  const renameSync = ((oldPath: unknown, newPath: unknown) => {
    if (typeof oldPath === 'string') {
      const code = fsHooks.failRenameFrom.get(oldPath);
      if (code) throw makeErrno(code, 'rename', oldPath);
    }
    if (typeof newPath === 'string') {
      const code = fsHooks.failRenameTo.get(newPath);
      if (code) throw makeErrno(code, 'rename', newPath);
    }
    return actual.renameSync(oldPath as string, newPath as string);
  }) as typeof actual.renameSync;
  const patched = { ...actual, openSync, renameSync };
  return { ...patched, default: patched };
});

import { isStoreFileUnavailableError } from '../src/utils/json-file.js';
import {
  hasVcMeetingEndedTombstone,
  listVcMeetingRuntimeSessions,
  listVcMeetingRuntimeSessionsByListenerAndAgent,
  pruneExpiredVcMeetingRuntimeSessions,
  recordVcMeetingEndedTombstone,
  recordVcMeetingRuntimeSession,
  removeVcMeetingRuntimeSession,
  type VcMeetingRuntimeSelectedAgent,
} from '../src/services/vc-meeting-runtime-store.js';
import { logger } from '../src/utils/logger.js';

const STORE_FILE = 'vc-meeting-runtime-sessions.json';
const TOMBSTONE_FILE = 'vc-meeting-ended-tombstones.json';

function makeActiveAgent(overrides: Partial<VcMeetingRuntimeSelectedAgent> = {}): VcMeetingRuntimeSelectedAgent {
  return {
    profileId: 'minutes',
    memberId: 'minutes_member',
    agentAppId: 'cli_agent',
    role: 'minutes_writer',
    status: 'active',
    responseMode: 'silent',
    listenerPlacement: 'auto',
    capabilities: ['meeting.read'],
    ownedSinks: [],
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

describe('vc meeting runtime store hardening', () => {
  let dir: string;
  let outsideDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-vc-rt-hardening-'));
    outsideDir = mkdtempSync(join(tmpdir(), 'botmux-vc-rt-outside-'));
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    fsHooks.failRenameTo.clear();
    fsHooks.failRenameFrom.clear();
    fsHooks.beforeOpenOnce.clear();
    fsHooks.openCounts.clear();
    fsHooks.trackOpen = false;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });

  describe('symlink / non-regular file containment and atomic write cleanup', () => {
    it('fails closed on symlinks pointing to sensitive, valid, corrupt, or dangling targets without reading or quarantining', () => {
      const sensitiveFile = join(outsideDir, 'secret.txt');
      writeFileSync(sensitiveFile, 'TOP_SECRET_CONTENT_DO_NOT_READ', 'utf-8');
      const runtimeFp = join(dir, STORE_FILE);
      symlinkSync(sensitiveFile, runtimeFp);

      for (const action of [
        () => listVcMeetingRuntimeSessions(dir, 'cli_a', 1_000),
        () => listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
          listenerChatId: 'oc_1',
          agentAppId: 'cli_agent',
        }, 1_000),
        () => pruneExpiredVcMeetingRuntimeSessions(dir, 1_000),
        () => removeVcMeetingRuntimeSession(dir, 'cli_a', 'm1'),
        () => recordVcMeetingRuntimeSession(dir, {
          larkAppId: 'cli_a',
          meeting: { id: 'm1' },
          listenerChatId: 'oc_1',
        }, 1_000),
      ]) {
        const err = captureError(action);
        expect(isStoreFileUnavailableError(err)).toBe(true);
      }

      // Neither quarantined nor modified the symlink target.
      expect(readdirSync(dir).some(name => name.includes('.corrupt.'))).toBe(false);
      expect(readFileSync(sensitiveFile, 'utf-8')).toBe('TOP_SECRET_CONTENT_DO_NOT_READ');

      // Also test dangling symlink on runtime store and symlink to valid JSON on tombstone store.
      const danglingDir = mkdtempSync(join(dir, 'dangling-'));
      const danglingTarget = join(outsideDir, 'non-existent.json');
      symlinkSync(danglingTarget, join(danglingDir, STORE_FILE));
      expect(isStoreFileUnavailableError(captureError(() =>
        recordVcMeetingRuntimeSession(danglingDir, {
          larkAppId: 'cli_a',
          meeting: { id: 'm1' },
          listenerChatId: 'oc_1',
        }, 1_000)))).toBe(true);
      expect(existsSync(danglingTarget)).toBe(false);

      const validTarget = join(outsideDir, 'valid-tombstones.json');
      writeFileSync(validTarget, '{}\n', 'utf-8');
      symlinkSync(validTarget, join(dir, TOMBSTONE_FILE));
      expect(isStoreFileUnavailableError(captureError(() =>
        hasVcMeetingEndedTombstone(dir, 'cli_a', 'm1', 1_000)))).toBe(true);
      expect(isStoreFileUnavailableError(captureError(() =>
        recordVcMeetingEndedTombstone(dir, { larkAppId: 'cli_a', meetingId: 'm1' }, 1_000)))).toBe(true);
      expect(readFileSync(validTarget, 'utf-8')).toBe('{}\n');
      expect(readdirSync(dir).some(name => name.includes('.corrupt.'))).toBe(false);
    });

    it('rejects directories and FIFO named pipes immediately without blocking', () => {
      const dirCase = mkdtempSync(join(dir, 'as-dir-'));
      mkdirSync(join(dirCase, STORE_FILE));
      expect(isStoreFileUnavailableError(captureError(() =>
        listVcMeetingRuntimeSessions(dirCase, 'cli_a', 1_000)))).toBe(true);
      expect(isStoreFileUnavailableError(captureError(() =>
        recordVcMeetingRuntimeSession(dirCase, {
          larkAppId: 'cli_a',
          meeting: { id: 'm1' },
          listenerChatId: 'oc_1',
        }, 1_000)))).toBe(true);

      const fifoDir = mkdtempSync(join(dir, 'as-fifo-'));
      const fifoPath = join(fifoDir, STORE_FILE);
      const mkfifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf-8' });
      if (mkfifo.status === 0) {
        expect(isStoreFileUnavailableError(captureError(() =>
          listVcMeetingRuntimeSessions(fifoDir, 'cli_a', 1_000)))).toBe(true);
        expect(isStoreFileUnavailableError(captureError(() =>
          listVcMeetingRuntimeSessionsByListenerAndAgent(fifoDir, {
            listenerChatId: 'oc_1',
            agentAppId: 'cli_agent',
          }, 1_000)))).toBe(true);
      }
    });

    it('cleans up temporary files when atomic rename fails and preserves prior persisted state', () => {
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_a',
        meeting: { id: 'm1' },
        listenerChatId: 'oc_1',
      }, 1_000);
      const fp = join(dir, STORE_FILE);
      const before = readFileSync(fp, 'utf-8');

      fsHooks.failRenameTo.set(fp, 'EACCES');
      expect(() => recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_b',
        meeting: { id: 'm2' },
        listenerChatId: 'oc_2',
      }, 2_000)).toThrow(/EACCES/);

      expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([]);
      expect(readFileSync(fp, 'utf-8')).toBe(before);
    });
  });

  describe('bijective key encoding and cross-meeting / cross-chat isolation', () => {
    it('isolates colon- and percent-containing session keys while staying byte-compatible for plain IDs', () => {
      const policyA = { rawMessages: false, finalSummary: true, allowSummarySharing: false };
      const policyB = { rawMessages: true, finalSummary: false, allowSummarySharing: true };

      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'a:b',
        meeting: { id: 'c', topic: 'Meeting A' },
        listenerChatId: 'oc_a',
        listenerPolicy: policyA,
      }, 1_000);
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'a',
        meeting: { id: 'b:c', topic: 'Meeting B' },
        listenerChatId: 'oc_b',
        listenerPolicy: policyB,
      }, 2_000);
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'a%3Ab',
        meeting: { id: 'c', topic: 'Meeting C' },
        listenerChatId: 'oc_c',
      }, 3_000);
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_plain',
        meeting: { id: 'm_plain' },
        listenerChatId: 'oc_plain',
      }, 4_000);

      const [recA] = listVcMeetingRuntimeSessions(dir, 'a:b', 5_000);
      const [recB] = listVcMeetingRuntimeSessions(dir, 'a', 5_000);
      const [recC] = listVcMeetingRuntimeSessions(dir, 'a%3Ab', 5_000);

      expect(recA?.meeting.topic).toBe('Meeting A');
      expect(recA?.createdAt).toBe(1_000);
      expect(recA?.listenerPolicy).toEqual(policyA);

      expect(recB?.meeting.topic).toBe('Meeting B');
      expect(recB?.createdAt).toBe(2_000);
      expect(recB?.listenerPolicy).toEqual(policyB);

      expect(recC?.meeting.topic).toBe('Meeting C');
      expect(recC?.createdAt).toBe(3_000);

      const raw = JSON.parse(readFileSync(join(dir, STORE_FILE), 'utf-8')) as Record<string, unknown>;
      expect(raw).toHaveProperty('cli_plain:m_plain');

      // Removing (a, b:c) must not touch (a:b, c) or (a%3Ab, c).
      removeVcMeetingRuntimeSession(dir, 'a', 'b:c');
      expect(listVcMeetingRuntimeSessions(dir, 'a', 5_000)).toEqual([]);
      expect(listVcMeetingRuntimeSessions(dir, 'a:b', 5_000)).toHaveLength(1);
      expect(listVcMeetingRuntimeSessions(dir, 'a%3Ab', 5_000)).toHaveLength(1);
    });

    it('migrates legacy unencoded colon keys on read and quarantines duplicate colliding keys', () => {
      const legacyDir = mkdtempSync(join(dir, 'legacy-colon-'));
      writeFileSync(join(legacyDir, STORE_FILE), JSON.stringify({
        'a:b:c': {
          schemaVersion: 3,
          larkAppId: 'a:b',
          meeting: { id: 'c' },
          listenerChatId: 'oc_legacy',
          selectedAgents: [],
          createdAt: 1_000,
          updatedAt: 1_000,
          expiresAt: 100_000,
        },
      }), 'utf-8');

      expect(listVcMeetingRuntimeSessions(legacyDir, 'a:b', 2_000)).toHaveLength(1);

      const conflictDir = mkdtempSync(join(dir, 'conflict-colon-'));
      const entry = {
        schemaVersion: 3,
        larkAppId: 'a:b',
        meeting: { id: 'c' },
        listenerChatId: 'oc_conflict',
        selectedAgents: [],
        createdAt: 1_000,
        updatedAt: 1_000,
        expiresAt: 100_000,
      };
      writeFileSync(join(conflictDir, STORE_FILE), JSON.stringify({
        'a:b:c': entry,
        'a%3Ab:c': entry,
      }), 'utf-8');

      expect(() => listVcMeetingRuntimeSessions(conflictDir, 'a:b', 2_000))
        .toThrow(/runtime session store is corrupt/);
    });

    it('prevents cross-meeting ended tombstone collisions and cross-chat listener-agent routing bleed', () => {
      recordVcMeetingEndedTombstone(dir, { larkAppId: 'a:b', meetingId: 'c' }, 1_000, 60_000);
      expect(hasVcMeetingEndedTombstone(dir, 'a:b', 'c', 2_000)).toBe(true);
      expect(hasVcMeetingEndedTombstone(dir, 'a', 'b:c', 2_000)).toBe(false);

      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_1',
        meeting: { id: 'm1' },
        listenerChatId: 'c',
        consumerMode: 'agent',
        selectedAgents: [makeActiveAgent({ agentAppId: 'a:b' })],
      }, 1_000);
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_2',
        meeting: { id: 'm2' },
        listenerChatId: 'b:c',
        consumerMode: 'agent',
        selectedAgents: [makeActiveAgent({ agentAppId: 'a' })],
      }, 2_000);

      const res1 = listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
        listenerChatId: 'c',
        agentAppId: 'a:b',
      }, 3_000);
      const res2 = listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
        listenerChatId: 'b:c',
        agentAppId: 'a',
      }, 3_000);

      expect(res1.map(r => r.meeting.id)).toEqual(['m1']);
      expect(res2.map(r => r.meeting.id)).toEqual(['m2']);
    });
  });

  describe('write-path validation, fencing monotonicity, deliverable invariants, and timestamp bounds', () => {
    it('normalizes blank optional strings and rejects invalid control fields before persisting', () => {
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_a',
        meeting: { id: 'm1', meetingNo: '   ', topic: '\t\n' },
        listenerChatId: 'oc_1',
        attentionTargetOpenId: '   ',
        consumerCardMessageId: '  ',
        listenerRejoinNonce: ' ',
        listenerRejoinCardMessageId: ' ',
        preparationMeetingNo: ' ',
        qaAgentAppId: ' ',
      }, 1_000);

      // Must remain readable without quarantining the store.
      const [saved] = listVcMeetingRuntimeSessions(dir, 'cli_a', 1_500);
      expect(saved).toBeDefined();
      expect(saved?.meeting).toEqual({ id: 'm1' });
      expect(saved).not.toHaveProperty('attentionTargetOpenId');
      expect(saved).not.toHaveProperty('consumerCardMessageId');

      const badInputs: Array<[string, Record<string, unknown>, number?]> = [
        ['syncIntervalMs=0', { syncIntervalMs: 0 }],
        ['syncIntervalMs=NaN', { syncIntervalMs: Number.NaN }],
        ['non-integer generation', { listenerPresenceGeneration: 1.5 }],
        ['negative generation', { listenerPresenceGeneration: -1 }],
        ['invalid consumerMode', { consumerMode: 'bogus' }],
        ['invalid textOutputPolicy', { textOutputPolicy: 'always' }],
        ['invalid inviterManagers', { inviterManagers: [{ openId: 'bad' }] }],
        ['negative finalization deadline', { consumerFinalizationDeadlineAt: -10 }],
        ['NaN now', {}, Number.NaN],
        ['Infinity now', {}, Number.POSITIVE_INFINITY],
      ];

      for (const [label, extra, nowVal] of badInputs) {
        expect(() => recordVcMeetingRuntimeSession(dir, {
          larkAppId: 'cli_b',
          meeting: { id: 'm_bad' },
          listenerChatId: 'oc_bad',
          ...(extra as Record<string, never>),
        }, nowVal ?? 2_000), label).toThrow();
      }

      // Existing store stays healthy and unquarantined.
      expect(listVcMeetingRuntimeSessions(dir, 'cli_a', 2_500)).toHaveLength(1);
      expect(readdirSync(dir).some(name => name.includes('.corrupt.'))).toBe(false);
    });

    it('enforces monotonic listenerPresenceGeneration and non-extendable close resolution deadline', () => {
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_listener',
        meeting: { id: 'm_fence' },
        listenerChatId: 'oc_listener',
        consumerClosePhase: 'finalizing',
        consumerCloseResolutionDeadlineAt: 50_000,
        listenerPresenceStale: true,
        listenerPresenceChangedAtMs: 10_000,
        listenerPresenceGeneration: 7,
        listenerRejoinNonce: 'nonce_7',
        listenerRejoinCardMessageId: 'om_card_7',
      }, 10_000);

      // Out-of-order stale write with older generation 6 must not regress generation or clear stale fence,
      // and a larger closeResolutionDeadlineAt must be clamped to the earlier hard stop.
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_listener',
        meeting: { id: 'm_fence' },
        listenerChatId: 'oc_listener',
        consumerClosePhase: 'finalizing',
        consumerCloseResolutionDeadlineAt: 90_000,
        listenerPresenceChangedAtMs: 9_000,
        listenerPresenceGeneration: 6,
      }, 11_000);

      let [rec] = listVcMeetingRuntimeSessions(dir, 'cli_listener', 11_500);
      expect(rec).toMatchObject({
        listenerPresenceGeneration: 7,
        listenerPresenceStale: true,
        listenerPresenceChangedAtMs: 10_000,
        listenerRejoinNonce: 'nonce_7',
        listenerRejoinCardMessageId: 'om_card_7',
        consumerCloseResolutionDeadlineAt: 50_000,
      });

      // Generation-less or same-generation write cannot silently erase stale fence.
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_listener',
        meeting: { id: 'm_fence' },
        listenerChatId: 'oc_listener',
        consumerClosePhase: 'finalizing',
      }, 12_000);
      [rec] = listVcMeetingRuntimeSessions(dir, 'cli_listener', 12_500);
      expect(rec).toMatchObject({
        listenerPresenceGeneration: 7,
        listenerPresenceStale: true,
        listenerRejoinNonce: 'nonce_7',
        consumerCloseResolutionDeadlineAt: 50_000,
      });

      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_listener',
        meeting: { id: 'm_fence' },
        listenerChatId: 'oc_listener',
        listenerPresenceGeneration: 7,
      }, 13_000);
      [rec] = listVcMeetingRuntimeSessions(dir, 'cli_listener', 13_500);
      expect(rec?.listenerPresenceStale).toBe(true);

      // Advancing generation to 8 legitimately clears the stale fence and rejoin capabilities.
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_listener',
        meeting: { id: 'm_fence' },
        listenerChatId: 'oc_listener',
        listenerPresenceChangedAtMs: 14_000,
        listenerPresenceGeneration: 8,
      }, 14_000);
      [rec] = listVcMeetingRuntimeSessions(dir, 'cli_listener', 14_500);
      expect(rec?.listenerPresenceGeneration).toBe(8);
      expect(rec).not.toHaveProperty('listenerPresenceStale');
      expect(rec).not.toHaveProperty('listenerRejoinNonce');
      expect(rec).not.toHaveProperty('listenerRejoinCardMessageId');
    });

    it('rejects active status combined with removalPending or disabledFrozen on both write and read', () => {
      expect(() => recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_a',
        meeting: { id: 'm1' },
        listenerChatId: 'oc_1',
        consumerMode: 'agent',
        selectedAgents: [makeActiveAgent({ status: 'active', removalPending: true })],
      }, 1_000)).toThrow('invalid vc meeting runtime selectedAgents');

      expect(() => recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_a',
        meeting: { id: 'm2' },
        listenerChatId: 'oc_1',
        consumerMode: 'agent',
        selectedAgents: [makeActiveAgent({ status: 'active', disabledFrozen: true })],
      }, 1_000)).toThrow('invalid vc meeting runtime selectedAgents');

      // On-disk tampering that sets status='active' alongside removalPending=true must be quarantined.
      const tamperedDir = mkdtempSync(join(dir, 'tampered-agent-'));
      writeFileSync(join(tamperedDir, STORE_FILE), JSON.stringify({
        'cli_a:m1': {
          schemaVersion: 3,
          larkAppId: 'cli_a',
          meeting: { id: 'm1' },
          listenerChatId: 'oc_1',
          consumerMode: 'agent',
          selectedAgents: [makeActiveAgent({ status: 'active', disabledFrozen: true })],
          createdAt: 1_000,
          updatedAt: 1_000,
          expiresAt: 100_000,
        },
      }), 'utf-8');
      expect(() => listVcMeetingRuntimeSessionsByListenerAndAgent(tamperedDir, {
        listenerChatId: 'oc_1',
        agentAppId: 'cli_agent',
      }, 2_000)).toThrow(/runtime session store is corrupt/);
    });

    it('rejects NaN / negative / infinite timestamps instead of wiping valid sessions or tombstones', () => {
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_a',
        meeting: { id: 'm1' },
        listenerChatId: 'oc_1',
      }, 1_000);
      recordVcMeetingEndedTombstone(dir, { larkAppId: 'cli_a', meetingId: 'm_ended' }, 1_000, 60_000);

      for (const badNow of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
        expect(() => pruneExpiredVcMeetingRuntimeSessions(dir, badNow)).toThrow();
        expect(() => listVcMeetingRuntimeSessions(dir, 'cli_a', badNow)).toThrow();
        expect(() => listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
          listenerChatId: 'oc_1',
          agentAppId: 'cli_agent',
        }, badNow)).toThrow();
        expect(() => hasVcMeetingEndedTombstone(dir, 'cli_a', 'm_ended', badNow)).toThrow();
        expect(() => recordVcMeetingEndedTombstone(dir, { larkAppId: 'cli_a', meetingId: 'm_new' }, badNow)).toThrow();
      }
      expect(() => recordVcMeetingEndedTombstone(dir, { larkAppId: 'cli_a', meetingId: 'm_new' }, 1_000, -5)).toThrow();
      expect(() => recordVcMeetingEndedTombstone(dir, { larkAppId: 'cli_a', meetingId: 'm_new' }, 1_000, Number.NaN)).toThrow();

      // Valid session and ended tombstone remain intact.
      expect(listVcMeetingRuntimeSessions(dir, 'cli_a', 2_000)).toHaveLength(1);
      expect(hasVcMeetingEndedTombstone(dir, 'cli_a', 'm_ended', 2_000)).toBe(true);
    });
  });

  describe('quarantine safety, index cache consistency, deep cloning, and zero-side-effect absent paths', () => {
    it('generates distinct quarantine filenames within the same millisecond without overwriting prior evidence', () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      const fp = join(dir, STORE_FILE);

      writeFileSync(fp, '{first_corrupt', 'utf-8');
      expect(() => listVcMeetingRuntimeSessions(dir, 'cli_a', 1_000)).toThrow(/store is corrupt/);

      writeFileSync(fp, '{second_corrupt', 'utf-8');
      expect(() => listVcMeetingRuntimeSessions(dir, 'cli_a', 1_000)).toThrow(/store is corrupt/);

      const corruptFiles = readdirSync(dir)
        .filter(name => name.startsWith(`${STORE_FILE}.corrupt.`))
        .sort();
      expect(corruptFiles).toHaveLength(2);
      const contents = corruptFiles.map(name => readFileSync(join(dir, name), 'utf-8')).sort();
      expect(contents).toEqual(['{first_corrupt', '{second_corrupt']);
    });

    it('surfaces StoreFileUnavailableError when quarantine rename fails with EACCES instead of falsely reporting quarantine success', () => {
      const fp = join(dir, STORE_FILE);
      writeFileSync(fp, '{broken', 'utf-8');
      fsHooks.failRenameFrom.set(fp, 'EACCES');

      const err = captureError(() => listVcMeetingRuntimeSessions(dir, 'cli_a', 1_000));
      expect(isStoreFileUnavailableError(err)).toBe(true);
      expect(existsSync(fp)).toBe(true);
      expect(readdirSync(dir).some(name => name.includes('.corrupt.'))).toBe(false);
    });

    it('returns deep clones from the listener-agent cache so caller mutations cannot poison subsequent reads', () => {
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_listener',
        meeting: { id: 'm1', topic: 'Original Topic' },
        listenerChatId: 'oc_listener',
        consumerMode: 'agent',
        inviterManagers: [{
          openId: 'ou_inviter',
          eventId: 'evt_1',
          invitedAt: 1_000,
          policyEnabledAt: 500,
          memberReady: true,
        }],
        temporaryInstructionOpenIds: ['ou_temp'],
        selectedAgents: [makeActiveAgent({
          agentAppId: 'cli_agent',
          capabilities: ['meeting.read'],
          filter: { activityTypes: ['chat_received'] },
        })],
      }, 1_000);

      const first = listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
        listenerChatId: 'oc_listener',
        agentAppId: 'cli_agent',
      }, 2_000);
      expect(first).toHaveLength(1);
      first[0]!.meeting.topic = 'MUTATED';
      first[0]!.listenerChatId = 'oc_hijacked';
      first[0]!.selectedAgents[0]!.status = 'paused';
      first[0]!.selectedAgents[0]!.capabilities.push('evil.cap');
      first[0]!.selectedAgents[0]!.filter!.activityTypes!.push('transcript_received');
      first[0]!.inviterManagers![0]!.memberReady = false;
      first[0]!.temporaryInstructionOpenIds!.push('ou_evil');

      const second = listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
        listenerChatId: 'oc_listener',
        agentAppId: 'cli_agent',
      }, 2_500);
      expect(second).toHaveLength(1);
      expect(second[0]!.meeting.topic).toBe('Original Topic');
      expect(second[0]!.listenerChatId).toBe('oc_listener');
      expect(second[0]!.selectedAgents[0]!.status).toBe('active');
      expect(second[0]!.selectedAgents[0]!.capabilities).toEqual(['meeting.read']);
      expect(second[0]!.selectedAgents[0]!.filter?.activityTypes).toEqual(['chat_received']);
      expect(second[0]!.inviterManagers?.[0]?.memberReady).toBe(true);
      expect(second[0]!.temporaryInstructionOpenIds).toEqual(['ou_temp']);
    });

    it('keeps the listener-agent index cached even when expired agent sessions remain unpruned on disk', () => {
      const fp = join(dir, STORE_FILE);
      writeFileSync(fp, JSON.stringify({
        'cli_old:m_expired': {
          schemaVersion: 3,
          larkAppId: 'cli_old',
          meeting: { id: 'm_expired' },
          listenerChatId: 'oc_listener',
          consumerMode: 'agent',
          selectedAgents: [makeActiveAgent({ agentAppId: 'cli_agent' })],
          createdAt: 1_000,
          updatedAt: 1_000,
          expiresAt: 1_500,
        },
        'cli_live:m_live': {
          schemaVersion: 3,
          larkAppId: 'cli_live',
          meeting: { id: 'm_live' },
          listenerChatId: 'oc_listener',
          consumerMode: 'agent',
          selectedAgents: [makeActiveAgent({ agentAppId: 'cli_agent' })],
          createdAt: 1_000,
          updatedAt: 2_000,
          expiresAt: 100_000,
        },
      }), 'utf-8');

      fsHooks.trackOpen = true;
      for (let i = 0; i < 5; i++) {
        const rows = listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
          listenerChatId: 'oc_listener',
          agentAppId: 'cli_agent',
        }, 5_000 + i);
        expect(rows.map(r => r.meeting.id)).toEqual(['m_live']);
      }
      expect(fsHooks.openCounts.get(fp)).toBe(1);
    });

    it('binds cache metadata to the locked read snapshot rather than a stale pre-lock stat', () => {
      const fp = join(dir, STORE_FILE);
      recordVcMeetingRuntimeSession(dir, {
        larkAppId: 'cli_a',
        meeting: { id: 'm_v1' },
        listenerChatId: 'oc_listener',
        consumerMode: 'agent',
        selectedAgents: [makeActiveAgent({ agentAppId: 'cli_agent' })],
      }, 1_000);

      // Between pre-lock stat and locked open, another writer replaces the file with m_v2.
      fsHooks.beforeOpenOnce.set(fp, () => {
        const tmpReplace = `${fp}.concurrent-writer`;
        writeFileSync(tmpReplace, JSON.stringify({
          'cli_a:m_v2': {
            schemaVersion: 3,
            larkAppId: 'cli_a',
            meeting: { id: 'm_v2' },
            listenerChatId: 'oc_listener',
            consumerMode: 'agent',
            selectedAgents: [makeActiveAgent({ agentAppId: 'cli_agent' })],
            createdAt: 2_000,
            updatedAt: 2_000,
            expiresAt: 100_000,
          },
        }), 'utf-8');
        // Replace atomically via a separate rename (does not fail because no hook for tmpReplace).
        renameSync(tmpReplace, fp);
      });

      fsHooks.trackOpen = true;
      const first = listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
        listenerChatId: 'oc_listener',
        agentAppId: 'cli_agent',
      }, 3_000);
      expect(first.map(r => r.meeting.id)).toEqual(['m_v2']);

      // Subsequent lookup sees the exact locked-read inode/stats already cached -> 0 extra disk reads.
      const second = listVcMeetingRuntimeSessionsByListenerAndAgent(dir, {
        listenerChatId: 'oc_listener',
        agentAppId: 'cli_agent',
      }, 3_100);
      expect(second.map(r => r.meeting.id)).toEqual(['m_v2']);
      expect(fsHooks.openCounts.get(fp)).toBe(1);
    });

    it('does not create missing directories or lock files when pruning or removing on an absent store', () => {
      const missingDir = join(dir, 'never-created-dir');
      expect(pruneExpiredVcMeetingRuntimeSessions(missingDir, 1_000)).toBe(0);
      removeVcMeetingRuntimeSession(missingDir, 'cli_a', 'm1');
      expect(existsSync(missingDir)).toBe(false);

      const emptyDir = mkdtempSync(join(dir, 'empty-dir-'));
      expect(pruneExpiredVcMeetingRuntimeSessions(emptyDir, 1_000)).toBe(0);
      removeVcMeetingRuntimeSession(emptyDir, 'cli_a', 'm1');
      expect(readdirSync(emptyDir)).toEqual([]);
    });
  });
});
