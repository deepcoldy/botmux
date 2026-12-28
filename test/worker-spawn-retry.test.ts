import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('../src/core/worker-budget.js', async original => ({
  ...await original<typeof import('../src/core/worker-budget.js')>(),
  checkWorkerAdmission: () => ({ allowed: true, reasons: [], pressure: { totalMemoryBytes: 32 * 1024 ** 3, warnings: [] }, policy: {} }),
}));
// The fixture exercises the real fork/spawn/capacity state machines with a
// legacy IPC endpoint; native session-contract envelopes are covered elsewhere.
vi.mock('../src/core/session-controller.js', async original => ({
  ...await original<typeof import('../src/core/session-controller.js')>(),
  controllerForSession: () => undefined,
}));

import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { getBot, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { admitExecutionCapacity } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import * as pool from '../src/core/worker-pool.js';
import { MissingWorkingDirError } from '../src/core/working-dir-recovery.js';
import {
  isTransientWorkerSpawnError,
  withTransientWorkerSpawnRetry,
} from '../src/core/worker-spawn-retry.js';
import { logger } from '../src/utils/logger.js';

const APP = 'worker_spawn_retry_test';
const sessions = new Map<string, DaemonSession>();
const children: Array<ReturnType<typeof fakeWorker>> = [];
const spawn = vi.fn();
let nextPid = 510000;

function fakeWorker() {
  const sent: any[] = [];
  const worker = Object.assign(new EventEmitter(), {
    pid: nextPid++, killed: false, connected: true, exitCode: null, signalCode: null,
    stdout: new EventEmitter(), stderr: new EventEmitter(), sent,
    send: vi.fn((message: any) => { sent.push(message); return true; }),
    kill: vi.fn(() => { worker.killed = true; worker.connected = false; return true; }),
  });
  children.push(worker);
  return worker;
}

function spawnError(code: string, messageOnly = false): Error {
  const error = new Error(`${code}: unknown error, posix_spawn '/tmp/botmux-being-replaced'`);
  if (!messageOnly) Object.assign(error, { code });
  return error;
}

function makeSession(id: string): DaemonSession {
  const session = sessionStore.createSession(`oc_${id}`, `om_root_${id}`, id, 'group', 'thread');
  session.larkAppId = APP;
  session.creatorOpenId = 'ou_spawn_retry_creator';
  session.cliId = 'claude-code';
  session.workingDir = dataDir;
  session.cliSessionId = session.sessionId;
  sessionStore.updateSession(session);
  const ds = {
    session, worker: null, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
    workerPort: null, workerToken: null, hasHistory: true, lastScreenStatus: 'idle',
    spawnedAt: 0, lastMessageAt: 0, workingDir: dataDir,
  } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds);
  return ds;
}

function sentInit(worker: ChildProcess | null): any[] {
  return ((worker as unknown as ReturnType<typeof fakeWorker> | null)?.sent ?? [])
    .filter(message => message?.type === 'init');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-worker-spawn-retry-'));
  sessions.clear();
  children.splice(0);
  spawn.mockReset();
  spawn.mockImplementation(() => fakeWorker());
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', defaultWorkingDir: dataDir,
  });
  sessionStore.init(APP);
  pool.setActiveSessionsRegistry(sessions);
  pool.initWorkerPool({
    larkAppId: APP,
    sessionReply: async () => 'om_spawn_retry_notice',
    getSessionWorkingDir: (ds: DaemonSession) => ds.workingDir || dataDir,
    getActiveCount: () => sessions.size,
    closeSession: () => {},
  });
  pool.__testOnly_setWorkerSpawner(spawn as unknown as typeof import('../src/core/self-spawn.js').spawnWorker);
});

afterEach(async () => {
  pool.__testOnly_setWorkerSpawner();
  for (const worker of children) {
    if (worker.exitCode !== null) continue;
    worker.exitCode = 0;
    worker.connected = false;
    worker.killed = true;
    worker.emit('exit', 0, null);
  }
  await vi.advanceTimersByTimeAsync(0);
  pool.setActiveSessionsRegistry(undefined);
  pool.initWorkerPool({
    sessionReply: async () => 'om_fixture', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => 0, closeSession: () => {},
  });
  vi.clearAllTimers();
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('synchronous executable replacement retry', () => {
  it.each([
    { code: 'EBADMACHO', failures: 1, delays: [1], messageOnly: false },
    { code: 'ENOEXEC', failures: 2, delays: [1, 2], messageOnly: false },
    { code: 'ETXTBSY', failures: 2, delays: [1, 2], messageOnly: true },
  ])('delivers one init after transient $code failures (message-only=$messageOnly)', async ({ code, failures, delays, messageOnly }) => {
    const ds = makeSession(`success_${code}`);
    let calls = 0;
    spawn.mockImplementation(() => {
      calls++;
      if (calls <= failures) throw spawnError(code, messageOnly);
      return fakeWorker();
    });
    const admissions: string[] = [];
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds,
      `deliver ${code} exactly once`,
      { resume: true, turnId: `om_${code}` },
      { onAdmission: value => admissions.push(value) },
    ), { label: 'test', retryDelaysMs: delays });

    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(ds.worker).toBeNull();
    for (const delay of delays) await vi.advanceTimersByTimeAsync(delay);

    await expect(result).resolves.toBe(true);
    expect(spawn).toHaveBeenCalledTimes(failures + 1);
    expect(admissions).toEqual(['accepted']);
    ds.worker!.emit('message', { type: 'worker_ipc_ready' });
    await vi.advanceTimersByTimeAsync(0);
    const init = sentInit(ds.worker);
    expect(init).toHaveLength(1);
    expect(init[0]).toMatchObject({ prompt: `deliver ${code} exactly once`, turnId: `om_${code}` });
    expect(children).toHaveLength(1);
  });

  it('reserves the same prepared capacity request again without duplicating or leaking its slot', async () => {
    getBot(APP).config.executionConcurrency = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };
    const ds = makeSession('capacity_success');
    spawn.mockImplementationOnce(() => { throw spawnError('ENOEXEC'); })
      .mockImplementationOnce(() => { throw spawnError('ETXTBSY'); })
      .mockImplementation(() => fakeWorker());
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'capacity input exactly once', { resume: true, turnId: 'om_capacity_retry' },
    ), { label: 'capacity-test', retryDelaysMs: [1, 1] });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2);
    await expect(result).resolves.toBe(true);

    expect(spawn).toHaveBeenCalledTimes(3);
    const record = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
    expect(record.token).toBeDefined();
    expect(record.pending).toEqual([]);
    expect(record.inFlight.map(input => input.turnId)).toEqual(['om_capacity_retry']);
    expect(record.history.filter(input => input.turnId === 'om_capacity_retry')).toEqual([]);
    expect(sentInit(ds.worker)).toHaveLength(1);
  });

  it('keeps the 1s capacity drain behind the original ingress during a 2s backoff', async () => {
    getBot(APP).config.executionConcurrency = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };
    const ds = makeSession('capacity_drain_overlap');
    const admissions: string[] = [];
    spawn.mockImplementationOnce(() => { throw spawnError('ENOEXEC'); })
      .mockImplementation(() => fakeWorker());
    pool.resumeExecutionCapacityQueue();
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'single-flight capacity input', { resume: true, turnId: 'om_capacity_drain_overlap' },
      { onAdmission: value => admissions.push(value) },
    ), { label: 'capacity-drain-overlap', retryDelaysMs: [2_000] });
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(ds.worker).toBeNull();
    expect(admissions).toEqual([]);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(result).resolves.toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(admissions).toEqual(['accepted']);
    expect(sentInit(ds.worker)).toHaveLength(1);
  });

  it('leaves a directly dequeued capacity head retryable by the periodic drain', async () => {
    getBot(APP).config.executionConcurrency = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };
    const ds = makeSession('capacity_drain_direct');
    const policy = resolveExecutionConcurrencyPolicy({ enabled: true, defaultPerInitiator: 1, totalPerBot: 1 });
    const request = {
      id: 'cap-drain-direct-r1', kind: 'input' as const, turnId: 'om_capacity_drain_direct',
      payload: { content: 'queued input' }, admittedAt: Date.now(), state: 'prepared' as const,
    };
    const admission = admitExecutionCapacity({
      botId: APP, sessionId: ds.session.sessionId, request, policy,
      bootId: pool.getDaemonBootId(), forceQueue: true,
    });
    expect(admission.kind).toBe('waiting');

    spawn.mockImplementation(() => { throw spawnError('ETXTBSY'); });
    pool.resumeExecutionCapacityQueue();
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    let record = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
    expect(record.pending).toHaveLength(1);
    // A background drain owns no bounded retry: it must keep the legacy reason
    // so the same-boot drain can claim the head again on its next tick.
    expect(record.reason).not.toContain('transient_worker_spawn_retryable');
    expect(record.reason).toContain('worker_spawn_failed');

    spawn.mockImplementation(() => fakeWorker());
    pool.drainExecutionCapacityQueue();
    expect(spawn).toHaveBeenCalledTimes(2);
    record = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
    expect(record.token).toBeDefined();
    expect(record.inFlight.map(input => input.turnId)).toEqual(['om_capacity_drain_direct']);
  });

  it('bounds persistent failures, rolls back the live reservation and leaves the exact input retryable', async () => {
    getBot(APP).config.executionConcurrency = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };
    const ds = makeSession('capacity_exhausted');
    pool.resumeExecutionCapacityQueue();
    const lastError = spawnError('ETXTBSY');
    spawn.mockImplementationOnce(() => { throw spawnError('EBADMACHO'); })
      .mockImplementationOnce(() => { throw spawnError('ENOEXEC'); })
      .mockImplementation(() => { throw lastError; });
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'retained after bounded failure', { resume: true, turnId: 'om_capacity_exhausted' },
    ), { label: 'capacity-exhausted', retryDelaysMs: [1, 1] });
    const rejection = expect(result).rejects.toBe(lastError);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2);
    await rejection;

    expect(spawn).toHaveBeenCalledTimes(3);
    expect(ds.worker).toBeNull();
    const record = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
    expect(record.token).toBeUndefined();
    expect(record.inFlight).toEqual([]);
    expect(record.pending).toEqual([]);
    expect(record.history.filter(input => input.turnId === 'om_capacity_exhausted'))
      .toEqual([expect.objectContaining({ outcome: 'not_started' })]);
    expect(vi.mocked(logger.error).mock.calls.flat().join('\n')).toContain('ETXTBSY');
    expect(vi.mocked(logger.error).mock.calls.flat().join('\n')).toContain('3 attempts');

    // A later queue tick cannot execute the request after the original failure
    // was surfaced; only an explicit retry of the same turn can start it.
    spawn.mockReset();
    spawn.mockImplementation(() => fakeWorker());
    pool.drainExecutionCapacityQueue();
    expect(spawn).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    await expect(pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'retained after bounded failure', { resume: true, turnId: 'om_capacity_exhausted' },
    ), { label: 'capacity-explicit-retry', retryDelaysMs: [] })).resolves.toBe(true);
    expect(sentInit(ds.worker)).toHaveLength(1);
  });

  it('keeps the durable dequeue fence when final not_started settlement fails', async () => {
    getBot(APP).config.executionConcurrency = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };
    const ds = makeSession('capacity_settlement_failure');
    pool.resumeExecutionCapacityQueue();
    spawn.mockImplementation(() => { throw spawnError('ETXTBSY'); });
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'settlement failure must stay fenced', { resume: true, turnId: 'om_settlement_failure' },
    ), { label: 'capacity-settlement-failure', retryDelaysMs: [1] });
    const rejection = expect(result).rejects.toThrow('unstarted capacity request could not be settled');
    await vi.advanceTimersByTimeAsync(0);
    // The first real rollback has now created the capacity table and prepared
    // head. Fault only the final waiting -> idle settlement, not later retries.
    const db = openDatabaseSyncOrThrow(join(dataDir, 'session-stores', APP, 'sessions.db'));
    db.exec(`CREATE TRIGGER fail_transient_spawn_settlement
      BEFORE UPDATE ON execution_capacity_records
      WHEN NEW.session_id = '${ds.session.sessionId}'
        AND json_extract(OLD.row, '$.phase') = 'waiting_for_capacity'
        AND json_extract(OLD.row, '$.reason') LIKE 'transient_worker_spawn_retryable:%'
        AND json_extract(NEW.row, '$.phase') = 'idle'
      BEGIN SELECT RAISE(ABORT, 'injected transient settlement failure'); END;`);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    db.exec('DROP TRIGGER fail_transient_spawn_settlement');
    db.close();

    // The fault is gone: only the durable transient marker can prevent replay.
    spawn.mockClear();
    spawn.mockImplementation(() => fakeWorker());
    pool.drainExecutionCapacityQueue();
    expect(spawn).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    const fenced = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
    expect(fenced.pending.map(input => input.turnId)).toEqual(['om_settlement_failure']);
    expect(fenced.reason).toContain('transient_worker_spawn_retryable:ETXTBSY');

    await expect(pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'settlement failure must stay fenced', { resume: true, turnId: 'om_settlement_failure' },
    ), { label: 'capacity-settlement-explicit-retry', retryDelaysMs: [] })).resolves.toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(sentInit(ds.worker)).toHaveLength(1);
  });

  it.each(['EACCES', 'EINVAL', 'EAGAIN'])('fails %s immediately without a retry timer', async code => {
    const ds = makeSession(`permanent_${code}`);
    const error = spawnError(code);
    error.message += " (target path '/tmp/ENOEXEC/ETXTBSY')";
    spawn.mockImplementation(() => { throw error; });
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'must not retry permanent spawn errors', { resume: true, turnId: `om_${code}` },
    ), { label: 'permanent', retryDelaysMs: [1, 1] });
    await expect(result).rejects.toBe(error);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(ds.worker).toBeNull();
  });

  it('does not retry MissingWorkingDirError or call the spawner', async () => {
    const ds = makeSession('missing_workdir');
    ds.workingDir = join(dataDir, 'deleted');
    ds.session.workingDir = ds.workingDir;
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'missing cwd must keep its recovery path', { resume: true, turnId: 'om_missing_cwd' },
    ), { label: 'missing-cwd', retryDelaysMs: [1] });
    await expect(result).rejects.toBeInstanceOf(MissingWorkingDirError);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not trust transient-looking text thrown outside the marked spawn catch', async () => {
    const error = spawnError('ENOEXEC');
    const operation = vi.fn(() => { throw error; });
    const result = withTransientWorkerSpawnRetry(operation, { label: 'unmarked', retryDelaysMs: [1] });
    await expect(result).rejects.toBe(error);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(isTransientWorkerSpawnError(error)).toBe(false);
  });

  it('cancels a pending delay without another spawn', async () => {
    const ds = makeSession('aborted');
    const error = spawnError('EBADMACHO');
    spawn.mockImplementation(() => { throw error; });
    const controller = new AbortController();
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'cancel while the executable is still being written', { resume: true, turnId: 'om_aborted' },
    ), { label: 'aborted', retryDelaysMs: [10], signal: controller.signal });
    const rejection = expect(result).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    controller.abort();
    await rejection;
    await vi.advanceTimersByTimeAsync(20);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('settles an aborted capacity head before any later drain', async () => {
    getBot(APP).config.executionConcurrency = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };
    const ds = makeSession('aborted_capacity');
    pool.resumeExecutionCapacityQueue();
    const error = spawnError('EBADMACHO');
    spawn.mockImplementation(() => { throw error; });
    const controller = new AbortController();
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'abort must not leave a background execution', { resume: true, turnId: 'om_aborted_capacity' },
    ), { label: 'aborted-capacity', retryDelaysMs: [10], signal: controller.signal });
    const rejection = expect(result).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await rejection;

    const settled = sessionStore.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
    expect(settled.pending).toEqual([]);
    expect(settled.inFlight).toEqual([]);
    expect(settled.token).toBeUndefined();
    expect(settled.history.filter(input => input.turnId === 'om_aborted_capacity'))
      .toEqual([expect.objectContaining({ outcome: 'not_started' })]);
    spawn.mockClear();
    spawn.mockImplementation(() => fakeWorker());
    pool.drainExecutionCapacityQueue();
    await vi.advanceTimersByTimeAsync(20);
    expect(spawn).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();

    await expect(pool.withWorkerSpawnRetry(ds, () => pool.forkWorker(
      ds, 'abort must not leave a background execution', { resume: true, turnId: 'om_aborted_capacity' },
    ), { label: 'aborted-capacity-explicit-retry', retryDelaysMs: [] })).resolves.toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('uses the same guarded retry for adopt and sends one bridge init', async () => {
    getBot(APP).config.apiOnly = false;
    const ds = makeSession('adopt_success');
    ds.adoptedFrom = {
      source: 'tmux', cliId: 'claude-code', tmuxTarget: 'private-fixture:0', cwd: dataDir, sessionId: 'native-adopt',
    } as any;
    ds.session.adoptedFrom = ds.adoptedFrom;
    sessionStore.updateSession(ds.session);
    spawn.mockImplementationOnce(() => { throw spawnError('ENOEXEC'); })
      .mockImplementation(() => fakeWorker());
    const result = pool.withWorkerSpawnRetry(ds, () => pool.forkAdoptWorker(ds, {
      payload: { content: 'adopt input exactly once' }, turnId: 'om_adopt_retry',
    }), { label: 'adopt', retryDelaysMs: [1] });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('accepted');
    ds.worker!.emit('message', { type: 'worker_ipc_ready' });
    await vi.advanceTimersByTimeAsync(0);
    const init = sentInit(ds.worker);
    expect(init).toHaveLength(1);
    expect(init[0]).toMatchObject({ adoptMode: true, prompt: 'adopt input exactly once', turnId: 'om_adopt_retry' });
  });

  it('does not respawn or duplicate input when a worker already exists', async () => {
    const ds = makeSession('live_worker');
    ds.worker = fakeWorker();
    ds.workerGeneration = ds.session.workerGeneration = 1;
    await expect(pool.withWorkerSpawnRetry(ds, () => pool.sendWorkerInput(
      ds, 'existing worker input', 'om_existing_worker',
    ), { label: 'live', retryDelaysMs: [1] })).resolves.toBe(true);
    ds.worker.emit('message', { type: 'worker_ipc_ready' });
    await vi.advanceTimersByTimeAsync(0);
    expect(spawn).not.toHaveBeenCalled();
    expect(ds.worker.sent.filter((message: any) => message?.type === 'message' && message.content === 'existing worker input')).toHaveLength(1);
  });
});
