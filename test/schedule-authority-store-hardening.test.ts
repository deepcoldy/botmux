import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ScheduleAuthorityStore, scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import * as bgPolicy from '../src/core/background-execution-policy.js';
import * as bytedcliHome from '../src/services/bytedcli-home.js';
import type { BackgroundExecutionRegistration } from '../src/core/background-execution-policy.js';
import type { ScheduledTask } from '../src/types.js';

const APP_A = 'cli_alpha';
const APP_B = 'cli_beta';
const BOOT_ID = '11111111-2222-3333-4444-555555555555';

function makeTask(id: string, patch: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id,
    name: `task-${id}`,
    schedule: 'every 30m',
    parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
    prompt: 'check status',
    workingDir: '/repo',
    chatId: 'oc_chat',
    scope: 'chat',
    executionPosition: 'top-level',
    larkAppId: APP_A,
    ownerOpenId: 'ou_owner',
    ownerUnionId: 'on_owner',
    enabled: true,
    createdAt: '2026-09-28T00:00:00.000Z',
    nextRunAt: '2026-09-28T00:30:00.000Z',
    ...patch,
  };
}

function makeJob(
  task: ScheduledTask,
  overrides: Partial<BackgroundExecutionRegistration> & { pid?: number; procStart?: string } = {},
): BackgroundExecutionRegistration {
  const { pid = 2000, procStart = `start-${pid}`, ...rest } = overrides;
  const id = rest.id ?? randomUUID();
  return {
    id,
    appId: task.larkAppId ?? APP_A,
    sessionId: 'session-1',
    taskId: task.id,
    turnId: `schedule:${task.id}:${id}`,
    root: rest.root ?? { pid, procStart },
    bootId: BOOT_ID,
    uid: 1000,
    openId: 'ou_owner',
    unionId: 'on_owner',
    authEpoch: 0,
    authorityKey: bgPolicy.backgroundAuthorityKey(task),
    credentialPolicyKey: 'policy-key',
    expiresAt: Date.now() + 3_600_000,
    ...rest,
  };
}

interface SimProcess {
  pid: number;
  procStart: string;
  parentPid?: number;
  uid?: number;
}

/** Deterministic process-tree oracle for cross-platform behavioral tests. */
function mockProcessTree(processes: Map<number, SimProcess>) {
  return vi.spyOn(bgPolicy, 'backgroundPeerBelongsToJob').mockImplementation((job, peer, _procRoot, now = Date.now()) => {
    if (job.bootId !== BOOT_ID || job.expiresAt <= now) return false;
    const rootProc = processes.get(job.root.pid);
    if (!rootProc || rootProc.procStart !== job.root.procStart) return false;
    if ((rootProc.uid ?? 1000) !== job.uid) return false;
    const peerProc = processes.get(peer.pid);
    if (!peerProc || peerProc.procStart !== peer.procStart) return false;
    let current: SimProcess | undefined = peerProc;
    const seen = new Set<number>();
    while (current && !seen.has(current.pid)) {
      seen.add(current.pid);
      if ((current.uid ?? 1000) !== job.uid) return false;
      if (current.pid === job.root.pid) return current.procStart === job.root.procStart;
      current = current.parentPid !== undefined ? processes.get(current.parentPid) : undefined;
    }
    return false;
  });
}

let tempRoots: string[] = [];
let openStores: ScheduleAuthorityStore[] = [];

function newTempDir(prefix = 'sched-auth-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function openStore(dir: string): ScheduleAuthorityStore {
  const store = ScheduleAuthorityStore.open(dir);
  openStores.push(store);
  return store;
}

beforeEach(() => {
  tempRoots = [];
  openStores = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const s of openStores.splice(0)) {
    try { s.close(); } catch { /* already closed */ }
  }
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ScheduleAuthorityStore.open symlink and permission hardening', () => {
  it('rejects a symlinked dataDir without creating files in the target directory', () => {
    const base = newTempDir();
    const externalDir = join(base, 'external-dir');
    mkdirSync(externalDir, { mode: 0o755 });
    const symlinkDir = join(base, 'data-link');
    symlinkSync(externalDir, symlinkDir);

    expect(() => ScheduleAuthorityStore.open(symlinkDir)).toThrow('schedule_authority_symlink_forbidden');
    expect(existsSync(scheduleAuthorityDbPath(externalDir))).toBe(false);
  });

  it.each(['', '-wal', '-shm', '-journal'] as const)(
    'rejects a symlinked database file (%s) without modifying the external target',
    suffix => {
      const base = newTempDir();
      const dataDir = join(base, 'data');
      mkdirSync(dataDir, { mode: 0o700 });
      const externalFile = join(base, 'sentinel.txt');
      writeFileSync(externalFile, 'untouched-sentinel', 'utf8');
      symlinkSync(externalFile, `${scheduleAuthorityDbPath(dataDir)}${suffix}`);

      expect(() => ScheduleAuthorityStore.open(dataDir)).toThrow('schedule_authority_symlink_forbidden');
      expect(readFileSync(externalFile, 'utf8')).toBe('untouched-sentinel');
    },
  );

  it('rejects non-directory dataDir and non-regular database file paths', () => {
    const base = newTempDir();
    const fileAsDir = join(base, 'not-a-dir');
    writeFileSync(fileAsDir, 'plain-file', 'utf8');
    expect(() => ScheduleAuthorityStore.open(fileAsDir)).toThrow('schedule_authority_invalid_path');

    const dataDir = join(base, 'data-with-dir-db');
    mkdirSync(dataDir, { mode: 0o700 });
    mkdirSync(scheduleAuthorityDbPath(dataDir), { mode: 0o700 });
    expect(() => ScheduleAuthorityStore.open(dataDir)).toThrow('schedule_authority_invalid_path');
  });

  it('tightens dataDir permissions to 0700 and sqlite files to 0600 on POSIX', () => {
    if (process.platform === 'win32') return;
    const base = newTempDir();
    const dataDir = join(base, 'loose-dir');
    mkdirSync(dataDir, { mode: 0o755 });
    chmodSync(dataDir, 0o755);

    const store = openStore(dataDir);
    store.initializeApp(APP_A, []);
    store.createDirect(makeTask('perm0001'));

    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    const dbPath = scheduleAuthorityDbPath(dataDir);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    for (const suffix of ['-wal', '-shm'] as const) {
      const companion = `${dbPath}${suffix}`;
      if (existsSync(companion)) {
        expect(statSync(companion).mode & 0o777).toBe(0o600);
      }
    }
  });
});

describe('background execution cross-session/cross-app lease uniqueness and resilience', () => {
  it('blocks a live root (active or revoked tombstone) from re-registering across sessions or apps', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);
    store.initializeApp(APP_B, []);
    const taskA = makeTask('bg000001', { larkAppId: APP_A });
    const taskB = makeTask('bg000002', { larkAppId: APP_B });
    store.createDirect(taskA);
    store.createDirect(taskB);

    const procs = new Map<number, SimProcess>([
      [2001, { pid: 2001, procStart: 'start-2001' }],
      [2002, { pid: 2002, procStart: 'start-2002', parentPid: 2001 }],
      [2000, { pid: 2000, procStart: 'start-2000' }],
    ]);
    procs.get(2001)!.parentPid = 2000;
    mockProcessTree(procs);

    const first = makeJob(taskA, { sessionId: 'session-1', pid: 2001, procStart: 'start-2001' });
    store.registerBackgroundExecution(first);

    // Same live root cannot redirect to another session of the same app or another app.
    expect(() => store.registerBackgroundExecution(
      makeJob(taskA, { sessionId: 'session-2', pid: 2001, procStart: 'start-2001' }),
    )).toThrow('background_registration_conflict');
    expect(() => store.registerBackgroundExecution(
      makeJob(taskB, { appId: APP_B, sessionId: 'session-b', pid: 2001, procStart: 'start-2001' }),
    )).toThrow('background_registration_conflict');

    // Descendant and ancestor processes in the same process tree cannot bypass via another session/app.
    expect(() => store.registerBackgroundExecution(
      makeJob(taskA, { sessionId: 'session-2', pid: 2002, procStart: 'start-2002' }),
    )).toThrow('background_registration_conflict');
    expect(() => store.registerBackgroundExecution(
      makeJob(taskB, { appId: APP_B, sessionId: 'session-b', pid: 2000, procStart: 'start-2000' }),
    )).toThrow('background_registration_conflict');

    // After revoking the lease while the root stays alive, tombstone still blocks cross-session/cross-app replay.
    store.revokeBackgroundExecution(first.id);
    expect(() => store.registerBackgroundExecution(
      makeJob(taskA, { sessionId: 'session-3', pid: 2001, procStart: 'start-2001' }),
    )).toThrow('background_registration_conflict');
    expect(() => store.registerBackgroundExecution(
      makeJob(taskB, { appId: APP_B, sessionId: 'session-b2', pid: 2001, procStart: 'start-2001' }),
    )).toThrow('background_registration_conflict');
    expect(() => store.registerBackgroundExecution(
      makeJob(taskB, { appId: APP_B, sessionId: 'session-b3', pid: 2002, procStart: 'start-2002' }),
    )).toThrow('background_registration_conflict');
  });

  it('enforces the 64-lease quota independently per (appId, sessionId) and frees quota on revoke()', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);
    store.initializeApp(APP_B, []);

    const procs = new Map<number, SimProcess>();
    for (let pid = 3000; pid < 3070; pid++) {
      procs.set(pid, { pid, procStart: `start-${pid}` });
    }
    mockProcessTree(procs);

    const tasks: ScheduledTask[] = [];
    const jobs: BackgroundExecutionRegistration[] = [];
    for (let i = 0; i < 66; i++) {
      const t = makeTask(`quota${String(i).padStart(3, '0')}`, { larkAppId: APP_A });
      store.createDirect(t);
      tasks.push(t);
    }
    for (let i = 0; i < 64; i++) {
      const j = makeJob(tasks[i], { sessionId: 'session-full', pid: 3000 + i, procStart: `start-${3000 + i}` });
      store.registerBackgroundExecution(j);
      jobs.push(j);
    }

    // 65th live root in the same session hits the 64 limit.
    expect(() => store.registerBackgroundExecution(
      makeJob(tasks[64], { sessionId: 'session-full', pid: 3064, procStart: 'start-3064' }),
    )).toThrow('background_registration_conflict');

    // A different session retains its own independent 64-slot quota.
    const otherSessionJob = makeJob(tasks[64], { sessionId: 'session-other', pid: 3064, procStart: 'start-3064' });
    expect(() => store.registerBackgroundExecution(otherSessionJob)).not.toThrow();
    expect(store.backgroundExecutions(APP_A, 'session-other')).toHaveLength(1);

    // Revoking task 0 marks its background execution revoked=1 atomically and frees one slot in session-full.
    expect(store.revoke(APP_A, tasks[0].id)).toBe(true);
    const db = new DatabaseSync(scheduleAuthorityDbPath(dir));
    try {
      expect(db.prepare('SELECT revoked FROM schedule_background_executions WHERE id = ?').get(jobs[0].id))
        .toEqual({ revoked: 1 });
    } finally {
      db.close();
    }

    // Now a 65th independent live root can register in session-full.
    const replacement = makeJob(tasks[65], { sessionId: 'session-full', pid: 3065, procStart: 'start-3065' });
    expect(() => store.registerBackgroundExecution(replacement)).not.toThrow();
    expect(store.backgroundExecutions(APP_A, 'session-full')).toHaveLength(64);

    // Yet the revoked task's still-live root process remains blocked by its tombstone.
    expect(() => store.registerBackgroundExecution(
      makeJob(tasks[65], { sessionId: 'session-other', pid: 3000, procStart: 'start-3000' }),
    )).toThrow('background_registration_conflict');
  });

  it('does not execute redundant writes or cleanups on already-revoked rows during backgroundExecutions()', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);
    const taskA = makeTask('read0001', { larkAppId: APP_A });
    store.createDirect(taskA);

    const procs = new Map<number, SimProcess>([[4001, { pid: 4001, procStart: 'start-4001' }]]);
    mockProcessTree(procs);
    const job = makeJob(taskA, { sessionId: 'session-ro', pid: 4001, procStart: 'start-4001' });
    store.registerBackgroundExecution(job);
    expect(store.revoke(APP_A, taskA.id)).toBe(true);

    // Install a trigger that aborts any UPDATE on schedule_background_executions.
    const db = new DatabaseSync(scheduleAuthorityDbPath(dir));
    const cleanupSpy = vi.spyOn(bytedcliHome, 'cleanupBackgroundJobHome').mockImplementation(() => {});
    try {
      db.exec(`CREATE TRIGGER forbid_bg_update BEFORE UPDATE ON schedule_background_executions
        BEGIN SELECT RAISE(ABORT, 'unexpected_write_on_read'); END;`);
      expect(store.backgroundExecutions(APP_A, 'session-ro')).toEqual([]);
      expect(cleanupSpy).not.toHaveBeenCalled();
    } finally {
      db.exec('DROP TRIGGER IF EXISTS forbid_bg_update;');
      db.close();
    }
  });

  it('tolerates post-COMMIT home cleanup errors without rollback-masking or aborting subsequent cleanups', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);
    const taskA = makeTask('clean001', { larkAppId: APP_A });
    store.createDirect(taskA);

    const procs = new Map<number, SimProcess>([
      [5001, { pid: 5001, procStart: 'start-5001' }],
      [5002, { pid: 5002, procStart: 'start-5002' }],
      [5003, { pid: 5003, procStart: 'start-5003' }],
    ]);
    mockProcessTree(procs);

    const dead1 = makeJob(taskA, { sessionId: 'session-c', pid: 5001, procStart: 'start-5001' });
    const dead2 = makeJob(taskA, { sessionId: 'session-c', pid: 5002, procStart: 'start-5002' });
    store.registerBackgroundExecution(dead1);
    store.registerBackgroundExecution(dead2);

    // Both earlier roots die before a new registration triggers retirement.
    procs.delete(5001);
    procs.delete(5002);

    const cleaned: string[] = [];
    vi.spyOn(bytedcliHome, 'cleanupBackgroundJobHome').mockImplementation(id => {
      cleaned.push(id);
      if (cleaned.length === 1) throw new Error('simulated_cleanup_error');
    });

    const fresh = makeJob(taskA, { sessionId: 'session-c', pid: 5003, procStart: 'start-5003' });
    expect(() => store.registerBackgroundExecution(fresh)).not.toThrow();
    expect(cleaned).toEqual(expect.arrayContaining([dead1.id, dead2.id]));
    expect(cleaned).toHaveLength(2);
    expect(store.backgroundExecutions(APP_A, 'session-c')).toEqual([fresh]);
  });

  it('fails closed when registration_json in schedule_background_executions is corrupt', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);
    const taskA = makeTask('corrupt1', { larkAppId: APP_A });
    store.createDirect(taskA);

    const procs = new Map<number, SimProcess>([[6001, { pid: 6001, procStart: 'start-6001' }]]);
    mockProcessTree(procs);

    const db = new DatabaseSync(scheduleAuthorityDbPath(dir));
    try {
      db.prepare(`INSERT INTO schedule_background_executions
        (id, app_id, session_id, task_id, registration_json, revoked)
        VALUES (?, ?, ?, ?, ?, 0)`).run(randomUUID(), APP_A, 'session-corrupt', taskA.id, '{bad-json');
    } finally {
      db.close();
    }

    expect(() => store.backgroundExecutions(APP_A, 'session-corrupt')).toThrow('background_registration_corrupt');
    expect(() => store.registerBackgroundExecution(
      makeJob(taskA, { sessionId: 'session-other', pid: 6001, procStart: 'start-6001' }),
    )).toThrow('background_registration_corrupt');
  });
});

describe('commitDelegated cross-app grant isolation and poison-pill prevention', () => {
  it('blocks a different app from hijacking an existing grantId with a different or same requestHash', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);
    store.initializeApp(APP_B, []);

    const baseA = {
      appId: APP_A,
      grantId: 'grant-shared-1',
      requestHash: 'sha256:req-a1',
      task: makeTask('del00001', { larkAppId: APP_A, ownerOpenId: undefined, ownerUnionId: undefined }),
      control: { openId: 'ou_ctrl', unionId: 'on_ctrl', runScopes: ['bytedcli'] as const },
      sourceMessageId: 'om_1',
      sourceSessionId: 's_1',
      targetTurnId: 'om_1',
      targetGeneration: 1,
      maxTasksPerTurn: 10,
    };

    expect(store.commitDelegated(baseA)).toMatchObject({ ok: true, replay: false });

    // Cross-app hijack attempt with a DIFFERENT requestHash must return grant_conflict.
    expect(store.commitDelegated({
      ...baseA,
      appId: APP_B,
      requestHash: 'sha256:req-b2',
      task: makeTask('del00002', { larkAppId: APP_B, ownerOpenId: undefined, ownerUnionId: undefined }),
    })).toEqual({ ok: false, error: 'grant_conflict' });

    // Cross-app hijack attempt with the SAME requestHash must also return grant_conflict.
    expect(store.commitDelegated({
      ...baseA,
      appId: APP_B,
      task: makeTask('del00003', { larkAppId: APP_B, ownerOpenId: undefined, ownerUnionId: undefined }),
    })).toEqual({ ok: false, error: 'grant_conflict' });

    expect(store.listRecords(APP_B)).toEqual([]);

    // Original app keeps full idempotent replay and multi-task grant capacity.
    expect(store.commitDelegated(baseA)).toMatchObject({ ok: true, replay: true });
    expect(store.commitDelegated({
      ...baseA,
      requestHash: 'sha256:req-a2',
      task: makeTask('del00004', { larkAppId: APP_A, ownerOpenId: undefined, ownerUnionId: undefined }),
    })).toMatchObject({ ok: true, replay: false });
    expect(store.listTasks(APP_A).map(t => t.id)).toEqual(['del00001', 'del00004']);
  });

  it('rejects malformed delegated inputs at commit time so listRecords cannot be bricked', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);

    const valid = {
      appId: APP_A,
      grantId: 'grant-valid',
      requestHash: 'sha256:req-valid',
      task: makeTask('delgood1', { larkAppId: APP_A, ownerOpenId: undefined, ownerUnionId: undefined }),
      control: { openId: 'ou_ctrl', unionId: 'on_ctrl', runScopes: ['bytedcli'] as const },
      sourceMessageId: 'om_1',
      sourceSessionId: 's_1',
      targetTurnId: 'om_1',
      targetGeneration: 1,
      maxTasksPerTurn: 10,
    };
    expect(store.commitDelegated(valid)).toMatchObject({ ok: true, replay: false });

    // Mismatched task.larkAppId
    expect(() => store.commitDelegated({
      ...valid,
      grantId: 'grant-bad-app',
      requestHash: 'sha256:bad-app',
      task: makeTask('delbad01', { larkAppId: APP_B }),
    })).toThrow('schedule_authority_app_mismatch');

    // Duplicate runScopes
    expect(() => store.commitDelegated({
      ...valid,
      grantId: 'grant-dup-scope',
      requestHash: 'sha256:dup-scope',
      task: makeTask('delbad02', { larkAppId: APP_A }),
      control: { openId: 'ou_ctrl', unionId: 'on_ctrl', runScopes: ['bytedcli', 'bytedcli'] as const },
    })).toThrow('schedule_authority_run_scopes_unsupported');

    // Unsupported runScope
    expect(() => store.commitDelegated({
      ...valid,
      grantId: 'grant-bad-scope',
      requestHash: 'sha256:bad-scope',
      task: makeTask('delbad03', { larkAppId: APP_A }),
      control: { openId: 'ou_ctrl', unionId: 'on_ctrl', runScopes: ['admin' as unknown as 'bytedcli'] },
    })).toThrow('schedule_authority_run_scopes_unsupported');

    // Mixed resultDelivery
    expect(() => store.commitDelegated({
      ...valid,
      grantId: 'grant-mixed-delivery',
      requestHash: 'sha256:mixed-delivery',
      task: makeTask('delbad04', { larkAppId: APP_A, resultDelivery: { users: ['ou_1'], chats: ['oc_1'] } }),
    })).toThrow('schedule_result_mixed_unsupported');

    // Empty grantId / requestHash / appId
    expect(() => store.commitDelegated({ ...valid, appId: '   ' })).toThrow('schedule_authority_app_required');
    expect(() => store.commitDelegated({ ...valid, grantId: '   ' })).toThrow('schedule_authority_invalid_delegation');
    expect(() => store.commitDelegated({ ...valid, requestHash: '' })).toThrow('schedule_authority_invalid_delegation');

    // Paused delegated task derives state via stateFor(task) rather than hardcoding 'active'.
    expect(store.commitDelegated({
      ...valid,
      grantId: 'grant-paused',
      requestHash: 'sha256:paused',
      task: makeTask('delpaus1', { larkAppId: APP_A, enabled: false, disabledReason: 'manual' }),
    })).toMatchObject({ ok: true, replay: false });
    expect(store.getRecord(APP_A, 'delpaus1')?.state).toBe('paused');

    // Whole app remains healthy and readable.
    expect(store.listRecords(APP_A).map(r => r.task.id)).toEqual(['delgood1', 'delpaus1']);
  });
});

describe('updateTask primary-key/app integrity and createDirect kind-confusion protection', () => {
  it('refuses updateTask mutations that alter task.id, larkAppId, or corrupt task structure', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    store.initializeApp(APP_A, []);
    const original = makeTask('upd00001', { larkAppId: APP_A });
    store.createDirect(original);

    expect(() => store.updateTask(APP_A, original.id, current => ({ ...current, id: 'tampered' })))
      .toThrow('schedule_task_id_conflict');
    expect(() => store.updateTask(APP_A, original.id, current => ({ ...current, larkAppId: APP_B })))
      .toThrow('schedule_authority_app_mismatch');
    expect(() => store.updateTask(APP_A, original.id, current => ({ ...current, chatId: 123 as unknown as string })))
      .toThrow('schedule_authority_corrupt_task');

    expect(store.getRecord(APP_A, original.id)?.task).toEqual(original);
    expect(store.listRecords(APP_A)).toHaveLength(1);
  });

  it('rejects createDirect replay against existing delegated or legacy tasks and malformed direct tasks', () => {
    const dir = newTempDir();
    const store = openStore(dir);
    const legacyTask = makeTask('leg00001', { larkAppId: APP_A });
    store.initializeApp(APP_A, [legacyTask]);

    // Same id + identical payload against a legacy row must not succeed as direct.
    expect(() => store.createDirect(legacyTask)).toThrow('schedule_task_id_conflict');

    // Same id + identical payload against a delegated row must not succeed as direct.
    const delegatedTask = makeTask('del00009', { larkAppId: APP_A, ownerOpenId: undefined, ownerUnionId: undefined });
    expect(store.commitDelegated({
      appId: APP_A,
      grantId: 'grant-kind-check',
      requestHash: 'sha256:kind-check',
      task: delegatedTask,
      control: { openId: 'ou_ctrl', unionId: 'on_ctrl' },
      sourceMessageId: 'om_1',
      sourceSessionId: 's_1',
      targetTurnId: 'om_1',
      targetGeneration: 1,
      maxTasksPerTurn: 10,
    })).toMatchObject({ ok: true, replay: false });
    expect(() => store.createDirect(delegatedTask)).toThrow('schedule_task_id_conflict');

    // Structurally corrupt task rejected before transaction.
    expect(() => store.createDirect(makeTask('bad00001', { chatId: null as unknown as string })))
      .toThrow('schedule_authority_corrupt_task');
  });
});
