import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CodexNotifierOutboxWorker,
  acquireCodexNotifierWorkerLease,
  createCodexNotifierEvent,
  emitCodexNotifierOutboxItem,
  enqueueCodexNotifierEvent,
  isCodexNotifierWorkerStateFresh,
  listCodexNotifierOutbox,
  materializeCodexNotifierOutboxEvent,
  parseCodexNotifierEvent,
  parseCodexNotifierOutboxItem,
  quarantineCodexNotifierOutboxItem,
  readCodexNotifierOutboxItem,
  readCodexNotifierWorkerState,
  runCodexNotifierWorkerSupervisor,
} from '../src/features/codex-notifier/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function newDataDir(): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'botmux-codex-outbox-'));
  tempDirs.push(dataDir);
  return dataDir;
}

function completionEvent(seed = '1') {
  return createCodexNotifierEvent({
    hook_event_name: 'Stop',
    session_id: `thread-${seed}`,
    turn_id: `turn-${seed}`,
    cwd: '/workspace/project',
    last_assistant_message: `完成 ${seed}`,
  }, {
    title: `任务 ${seed}`,
    completedAt: '2026-07-22T08:00:00.000Z',
  });
}

describe('Codex notifier outbox', () => {
  it('ignores an entry removed between directory scan and stat', () => {
    const dataDir = newDataDir();
    const directory = join(dataDir, 'codex-notifier', 'outbox');
    mkdirSync(directory, { recursive: true });
    symlinkSync(
      join(directory, 'already-removed'),
      join(directory, `${'a'.repeat(64)}.json`),
    );

    expect(listCodexNotifierOutbox(dataDir)).toEqual([]);
  });

  it('atomically freezes the first target and deduplicates by stable event id', () => {
    const dataDir = newDataDir();
    const event = completionEvent();
    const firstPath = enqueueCodexNotifierEvent(dataDir, 'cli_first', event);
    const secondPath = enqueueCodexNotifierEvent(dataDir, 'cli_second', event);

    expect(secondPath).toBe(firstPath);
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(1);
    expect(readCodexNotifierOutboxItem(firstPath)).toEqual({
      schemaVersion: 1,
      targetBotAppId: 'cli_first',
      event,
    });
    expect(statSync(firstPath).mode & 0o777).toBe(0o600);
  });

  it('rejects malformed targets and forged event identities', () => {
    expect(() => parseCodexNotifierOutboxItem({
      schemaVersion: 1,
      targetBotAppId: ' ',
      event: completionEvent(),
    })).toThrow('codex_notifier_outbox_target_invalid');
    expect(() => parseCodexNotifierOutboxItem({
      schemaVersion: 1,
      targetBotAppId: 'cli_target',
      event: { ...completionEvent(), eventId: 'forged' },
    })).toThrow('codex completion event id mismatch');
  });

  it('rejects extra envelope fields before inspecting their contents', () => {
    const oversized = { toJSON: () => { throw new Error('must not inspect'); } };
    expect(() => parseCodexNotifierOutboxItem({
      schemaVersion: 1,
      targetBotAppId: 'cli_target',
      event: completionEvent(),
      ignored: oversized,
    })).toThrow('codex_notifier_outbox_invalid');
  });

  it('quarantines a corrupt same-id file before rewriting the event', () => {
    const dataDir = newDataDir();
    const event = completionEvent();
    const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
    writeFileSync(path, '{broken');

    enqueueCodexNotifierEvent(dataDir, 'cli_target', event);

    expect(readCodexNotifierOutboxItem(path).event).toEqual(event);
    expect(readdirSync(join(dataDir, 'codex-notifier', 'dead-letter'))).toHaveLength(1);
  });

  it('tolerates another process winning the corrupt-file quarantine race', () => {
    const dataDir = newDataDir();
    const event = completionEvent();
    const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
    writeFileSync(path, '{broken');

    expect(quarantineCodexNotifierOutboxItem(dataDir, path)).not.toBeNull();
    expect(quarantineCodexNotifierOutboxItem(dataDir, path)).toBeNull();
  });

  it('does not quarantine a valid file that replaced the corrupt version just read', () => {
    const dataDir = newDataDir();
    const event = completionEvent();
    const path = enqueueCodexNotifierEvent(dataDir, 'cli_first', event);
    writeFileSync(path, '{broken');
    let readError: unknown;
    try {
      readCodexNotifierOutboxItem(path);
    } catch (error) {
      readError = error;
    }
    writeFileSync(path, JSON.stringify({
      schemaVersion: 1,
      targetBotAppId: 'cli_second',
      event,
    }));

    expect(quarantineCodexNotifierOutboxItem(dataDir, path, readError)).toBeNull();
    expect(readCodexNotifierOutboxItem(path).targetBotAppId).toBe('cli_second');
    expect(readdirSync(join(dataDir, 'codex-notifier', 'dead-letter'))).toHaveLength(0);
  });

  it('stores App provenance outside the strict v1 event for rolling compatibility', () => {
    const dataDir = newDataDir();
    const event = createCodexNotifierEvent({
      hook_event_name: 'Stop',
      session_id: '019f8d92-df7c-7572-83ca-b1e99f20204c',
      turn_id: 'turn-app',
      cwd: '/workspace/project',
    }, {
      clientSurface: 'codex-app',
      conversationKind: 'side',
      completedAt: '2026-07-22T08:00:00.000Z',
    });
    const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const item = readCodexNotifierOutboxItem(path);

    expect(raw.clientSurface).toBe('codex-app');
    expect(raw.conversationKind).toBe('side');
    expect(raw.event.clientSurface).toBeUndefined();
    expect(raw.event.conversationKind).toBeUndefined();
    expect(parseCodexNotifierEvent(raw.event)).toEqual(item.event);
    expect(item.clientSurface).toBe('codex-app');
    expect(item.conversationKind).toBe('side');
    expect(item.event.clientSurface).toBeUndefined();
    expect(item.event.conversationKind).toBeUndefined();
    expect(materializeCodexNotifierOutboxEvent(item)).toEqual(event);
  });

  it('normalizes legacy inner provenance and rejects conflicting provenance', () => {
    const event = createCodexNotifierEvent({
      hook_event_name: 'Stop',
      session_id: '019f8d92-df7c-7572-83ca-b1e99f20204c',
      turn_id: 'turn-app',
      cwd: '/workspace/project',
    }, {
      clientSurface: 'codex-app',
      completedAt: '2026-07-22T08:00:00.000Z',
    });

    expect(parseCodexNotifierOutboxItem({
      schemaVersion: 1,
      targetBotAppId: 'cli_target',
      event,
    })).toMatchObject({
      clientSurface: 'codex-app',
      event: { eventId: event.eventId },
    });
    expect(() => parseCodexNotifierOutboxItem({
      schemaVersion: 1,
      targetBotAppId: 'cli_target',
      clientSurface: 'codex-cli',
      event,
    })).toThrow('codex_notifier_outbox_client_surface_conflict');
  });
});

describe('Codex notifier outbox worker', () => {
  it('treats only recent worker heartbeats as online', () => {
    const state = {
      schemaVersion: 1 as const,
      heartbeatAt: '2026-07-22T08:00:00.000Z',
      pendingCount: 0,
      lastDeliveredAt: null,
      lastDisposition: null,
      lastError: null,
      stats: { accepted: 0, duplicate: 0, failed: 0 },
    };

    expect(isCodexNotifierWorkerStateFresh(
      state,
      Date.parse('2026-07-22T08:01:29.000Z'),
    )).toBe(true);
    expect(isCodexNotifierWorkerStateFresh(
      state,
      Date.parse('2026-07-22T08:01:31.000Z'),
    )).toBe(false);
    expect(isCodexNotifierWorkerStateFresh(null)).toBe(false);
  });

  it('leaves pending files untouched while the feature is disabled', async () => {
    const dataDir = newDataDir();
    enqueueCodexNotifierEvent(dataDir, 'cli_target', completionEvent());
    const emit = vi.fn();
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      readConfig: () => ({ enabled: false, notifyWhen: 'locked_only' }),
    });

    expect(await worker.processOnce()).toEqual({
      accepted: 0,
      duplicate: 0,
      failed: 0,
      deferred: 0,
    });
    expect(emit).not.toHaveBeenCalled();
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(1);
  });

  it.each(['accepted', 'duplicate'] as const)('removes an event after daemon reports %s', async (disposition) => {
    const dataDir = newDataDir();
    const event = completionEvent();
    enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
    const emit = vi.fn(async () => disposition);
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      now: () => Date.parse('2026-07-22T08:01:00.000Z'),
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    expect(await worker.processOnce()).toMatchObject({ [disposition]: 1, failed: 0 });
    expect(emit).toHaveBeenCalledWith({
      schemaVersion: 1,
      targetBotAppId: 'cli_target',
      event,
    });
    expect(listCodexNotifierOutbox(dataDir)).toEqual([]);

    const state = JSON.parse(readFileSync(join(dataDir, 'codex-notifier', 'worker-state.json'), 'utf8'));
    expect(state.pendingCount).toBe(0);
    expect(state.stats[disposition]).toBe(1);
    expect(state.lastDisposition).toBe(disposition);
  });

  it('retains failed events and applies exponential retry before succeeding', async () => {
    const dataDir = newDataDir();
    enqueueCodexNotifierEvent(dataDir, 'cli_target', completionEvent());
    let now = Date.parse('2026-07-22T08:01:00.000Z');
    const emit = vi.fn()
      .mockRejectedValueOnce(new Error('daemon offline'))
      .mockResolvedValueOnce('accepted');
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      now: () => now,
      logger: { error: vi.fn() },
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    expect(await worker.processOnce()).toMatchObject({ failed: 1, deferred: 0 });
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(1);
    expect(await worker.processOnce()).toMatchObject({ failed: 0, deferred: 1 });
    expect(emit).toHaveBeenCalledTimes(1);

    now += 2_000;
    expect(await worker.processOnce()).toMatchObject({ accepted: 1, deferred: 0 });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(listCodexNotifierOutbox(dataDir)).toEqual([]);
  });

  it('does not let the first 50 deferred failures starve a later event', async () => {
    const dataDir = newDataDir();
    for (let index = 0; index < 51; index += 1) {
      enqueueCodexNotifierEvent(dataDir, 'cli_target', completionEvent(`fair-${index}`));
    }
    const files = listCodexNotifierOutbox(dataDir);
    const lastEventId = readCodexNotifierOutboxItem(files[50]!.path).event.eventId;
    const emit = vi.fn(async (item) => {
      if (item.event.eventId === lastEventId) return 'accepted' as const;
      throw new Error('permanently offline');
    });
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      now: () => Date.parse('2026-07-22T08:01:00.000Z'),
      logger: { error: vi.fn() },
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    expect(await worker.processOnce()).toMatchObject({ failed: 50, accepted: 0 });
    expect(await worker.processOnce()).toMatchObject({ deferred: 50, accepted: 1 });
    expect(emit).toHaveBeenCalledTimes(51);
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(50);
  });

  it('prioritizes fresh events ahead of due failing retries so retries never starve new arrivals', async () => {
    const dataDir = newDataDir();
    const oldIds = new Set<string>();
    const baseMtime = new Date('2026-07-22T08:00:00.000Z');
    for (let index = 0; index < 55; index += 1) {
      const event = completionEvent(`old-retry-${index}`);
      oldIds.add(event.eventId);
      const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
      const ts = new Date(baseMtime.getTime() + index * 10);
      utimesSync(path, ts, ts);
    }

    let now = Date.parse('2026-07-22T08:01:00.000Z');
    const deliveredFresh: string[] = [];
    const emit = vi.fn(async (item) => {
      if (oldIds.has(item.event.eventId)) {
        throw new Error('target daemon persistently unreachable');
      }
      deliveredFresh.push(item.event.eventId);
      return 'accepted' as const;
    });
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      now: () => now,
      logger: { error: vi.fn() },
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    // 先让全部 55 个旧事件至少失败一次进入重试队列。
    expect(await worker.processOnce()).toMatchObject({ failed: 50, accepted: 0 });
    expect(await worker.processOnce()).toMatchObject({ failed: 5, deferred: 50, accepted: 0 });

    // 推进时钟让 55 个旧重试全部到期，随后新入队 3 个时间戳更新的首次事件。
    now += 10_000;
    const freshIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const event = completionEvent(`fresh-arrival-${index}`);
      freshIds.push(event.eventId);
      const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
      const ts = new Date(baseMtime.getTime() + 60_000 + index * 10);
      utimesSync(path, ts, ts);
    }

    const summary = await worker.processOnce();
    expect(summary.accepted).toBe(3);
    expect(summary.failed).toBe(47);
    expect(deliveredFresh).toEqual(freshIds);
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(55);
  });

  it('delivers fresh arrivals before slow due retries exhaust the batch time budget', async () => {
    const dataDir = newDataDir();
    const slowIds = new Set<string>();
    const baseMtime = new Date('2026-07-22T08:00:00.000Z');
    for (let index = 0; index < 3; index += 1) {
      const event = completionEvent(`slow-retry-${index}`);
      slowIds.add(event.eventId);
      const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
      const ts = new Date(baseMtime.getTime() + index * 10);
      utimesSync(path, ts, ts);
    }

    let now = Date.parse('2026-07-22T08:01:00.000Z');
    const emit = vi.fn(async (item) => {
      if (slowIds.has(item.event.eventId)) {
        now += 15_000;
        throw new Error('slow daemon timeout');
      }
      now += 100;
      return 'accepted' as const;
    });
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      now: () => now,
      maxBatchMs: 25_000,
      logger: { error: vi.fn() },
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    // 第一轮前 2 个慢旧事件失败并耗尽 25s 预算（此时第 1 个已到期、第 2 个仍在退避），
    // 第二轮把第 3 个也打入重试，使 3 个慢旧事件全部处于重试队列中。
    expect(await worker.processOnce()).toMatchObject({ failed: 2, accepted: 0 });
    expect(await worker.processOnce()).toMatchObject({ failed: 2, deferred: 1, accepted: 0 });

    // 推进时钟让 3 个慢旧事件全部到期，再写入 2 个新事件。
    now += 60_000;
    const freshIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const event = completionEvent(`fast-fresh-${index}`);
      freshIds.push(event.eventId);
      const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
      const ts = new Date(baseMtime.getTime() + 120_000 + index * 10);
      utimesSync(path, ts, ts);
    }

    const emitCallsBefore = emit.mock.calls.length;
    const summary = await worker.processOnce();
    expect(summary.accepted).toBe(2);
    expect(emit.mock.calls.slice(emitCallsBefore, emitCallsBefore + 2).map(call => call[0].event.eventId))
      .toEqual(freshIds);
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(3);
  });

  it('interleaves due retries when fresh arrivals alone fill the 50-item batch cap', async () => {
    const dataDir = newDataDir();
    const baseMtime = new Date('2026-07-22T08:00:00.000Z');
    const retryEvent = completionEvent('interleaved-retry');
    const retryPath = enqueueCodexNotifierEvent(dataDir, 'cli_target', retryEvent);
    utimesSync(retryPath, baseMtime, baseMtime);

    let now = Date.parse('2026-07-22T08:01:00.000Z');
    let retryShouldFail = true;
    const delivered: string[] = [];
    const emit = vi.fn(async (item) => {
      if (item.event.eventId === retryEvent.eventId && retryShouldFail) {
        throw new Error('temporary failure');
      }
      delivered.push(item.event.eventId);
      return 'accepted' as const;
    });
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      now: () => now,
      logger: { error: vi.fn() },
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    expect(await worker.processOnce()).toMatchObject({ failed: 1, accepted: 0 });

    now += 5_000;
    retryShouldFail = false;
    for (let index = 0; index < 55; index += 1) {
      const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', completionEvent(`burst-fresh-${index}`));
      const ts = new Date(baseMtime.getTime() + 10_000 + index * 10);
      utimesSync(path, ts, ts);
    }

    const summary = await worker.processOnce();
    expect(summary.accepted).toBe(50);
    expect(delivered).toContain(retryEvent.eventId);
  });

  it('stops emitting immediately when the worker lease is lost mid-batch', async () => {
    const dataDir = newDataDir();
    const lease = acquireCodexNotifierWorkerLease(dataDir);
    expect(lease.acquired).toBe(true);
    expect(lease.isHeld()).toBe(true);

    for (let index = 0; index < 3; index += 1) {
      enqueueCodexNotifierEvent(dataDir, 'cli_target', completionEvent(`fence-${index}`));
    }

    const emittedIds: string[] = [];
    const emit = vi.fn(async (item) => {
      emittedIds.push(item.event.eventId);
      if (emittedIds.length === 1) {
        // 模拟另一进程接管了 worker.lock，导致当前 lease 失效。
        writeFileSync(lease.path, `${JSON.stringify({
          pid: process.pid,
          token: 'new-owner-token',
          createdAt: new Date().toISOString(),
        })}\n`);
      }
      return 'accepted' as const;
    });
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      isLeaseHeld: () => lease.isHeld(),
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    const summary = await worker.processOnce();
    expect(summary).toEqual({ accepted: 1, duplicate: 0, failed: 0, deferred: 0 });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(2);
    expect(lease.isHeld()).toBe(false);
    // 失锁后不得覆盖新主的锁文件，也不得写入 worker-state。
    lease.release();
    expect(JSON.parse(readFileSync(lease.path, 'utf8')).token).toBe('new-owner-token');
    expect(existsSync(join(dataDir, 'codex-notifier', 'worker-state.json'))).toBe(false);
  });

  it('ends a failing batch within its time budget so heartbeat can refresh', async () => {
    const dataDir = newDataDir();
    for (let index = 0; index < 5; index += 1) {
      enqueueCodexNotifierEvent(dataDir, 'cli_target', completionEvent(`budget-${index}`));
    }
    let now = Date.parse('2026-07-22T08:01:00.000Z');
    const emit = vi.fn(async () => {
      now += 15_000;
      throw new Error('daemon request timed out');
    });
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      now: () => now,
      maxBatchMs: 25_000,
      logger: { error: vi.fn() },
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    expect(await worker.processOnce()).toMatchObject({ failed: 2 });
    expect(emit).toHaveBeenCalledTimes(2);
    expect(readCodexNotifierWorkerState(dataDir)?.heartbeatAt)
      .toBe(new Date(now).toISOString());
  });

  it('quarantines a malformed file instead of retrying it forever', async () => {
    const dataDir = newDataDir();
    const event = completionEvent();
    const path = enqueueCodexNotifierEvent(dataDir, 'cli_target', event);
    writeFileSync(path, '{broken');
    const emit = vi.fn();
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      emit,
      logger: { error: vi.fn() },
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
    });

    expect(await worker.processOnce()).toMatchObject({ failed: 1, deferred: 0 });
    expect(emit).not.toHaveBeenCalled();
    expect(listCodexNotifierOutbox(dataDir)).toEqual([]);
    expect(readdirSync(join(dataDir, 'codex-notifier', 'dead-letter'))).toHaveLength(1);
  });
});

describe('Codex notifier worker lease', () => {
  it('allows only one dashboard process to own the outbox and releases cleanly', () => {
    const dataDir = newDataDir();
    const first = acquireCodexNotifierWorkerLease(dataDir);
    const second = acquireCodexNotifierWorkerLease(dataDir);

    expect(first.acquired).toBe(true);
    expect(first.isHeld()).toBe(true);
    expect(statSync(first.path).mode & 0o777).toBe(0o600);
    expect(second.acquired).toBe(false);
    expect(second.isHeld()).toBe(false);
    // 原子硬链接发布后不残留临时文件。
    expect(readdirSync(join(dataDir, 'codex-notifier'))).toEqual(['worker.lock']);

    first.release();
    expect(first.isHeld()).toBe(false);
    expect(readdirSync(join(dataDir, 'codex-notifier'))).toEqual([]);

    const third = acquireCodexNotifierWorkerLease(dataDir);
    expect(third.acquired).toBe(true);
    expect(third.isHeld()).toBe(true);
    third.release();
  });

  it('falls back safely when the filesystem does not support hard links', () => {
    const dataDir = newDataDir();
    const unsupportedLink = () => {
      const error = new Error('operation not supported') as NodeJS.ErrnoException;
      error.code = 'EOPNOTSUPP';
      throw error;
    };

    const first = acquireCodexNotifierWorkerLease(dataDir, process.pid, {
      linkFile: unsupportedLink,
    });
    const second = acquireCodexNotifierWorkerLease(dataDir, process.pid, {
      linkFile: unsupportedLink,
    });

    expect(first.acquired).toBe(true);
    expect(first.isHeld()).toBe(true);
    expect(statSync(first.path).mode & 0o777).toBe(0o600);
    expect(second.acquired).toBe(false);
    expect(readdirSync(join(dataDir, 'codex-notifier'))).toEqual(['worker.lock']);

    first.release();
    expect(existsSync(first.path)).toBe(false);
  });

  it('prevents split-brain when two contenders race to reclaim the same dead-PID lock', () => {
    const dataDir = newDataDir();
    const rootDir = join(dataDir, 'codex-notifier');
    const lockPath = join(rootDir, 'worker.lock');
    mkdirSync(rootDir, { recursive: true });
    writeFileSync(lockPath, `${JSON.stringify({
      pid: 999_999,
      token: 'stale-dead-token',
      createdAt: '2026-07-22T08:00:00.000Z',
    })}\n`);

    const alivePids = new Set<number>([1001, 1002]);
    const isProcessAlive = (pid: number) => alivePids.has(pid);

    let winner: ReturnType<typeof acquireCodexNotifierWorkerLease> | undefined;
    let winnerToken = '';

    // 竞争者 A 观察到死锁后、进入回收临界区前，竞争者 B 抢先完成回收并发布活锁。
    const loser = acquireCodexNotifierWorkerLease(dataDir, 1001, {
      isProcessAlive,
      onBeforeReclaimLock: () => {
        winner = acquireCodexNotifierWorkerLease(dataDir, 1002, { isProcessAlive });
        winnerToken = JSON.parse(readFileSync(lockPath, 'utf8')).token;
      },
    });

    expect(winner?.acquired).toBe(true);
    expect(loser.acquired).toBe(false);
    expect(loser.isHeld()).toBe(false);
    expect(winner?.isHeld()).toBe(true);
    // 败者绝不会误删胜者刚发布的活锁，且不留回收哨兵。
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toMatchObject({
      pid: 1002,
      token: winnerToken,
    });
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);

    loser.release();
    expect(winner?.isHeld()).toBe(true);
    winner?.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('respects a live or freshly initializing reclaim sentinel and recovers a dead sentinel', () => {
    const dataDir = newDataDir();
    const rootDir = join(dataDir, 'codex-notifier');
    const lockPath = join(rootDir, 'worker.lock');
    const sentinelPath = `${lockPath}.reclaim`;
    mkdirSync(rootDir, { recursive: true });
    writeFileSync(lockPath, `${JSON.stringify({
      pid: 999_999,
      token: 'stale-lock',
      createdAt: '2026-07-22T08:00:00.000Z',
    })}\n`);

    const alivePids = new Set<number>([2001, 2002]);
    const isProcessAlive = (pid: number) => alivePids.has(pid);

    // 1. 新鲜 0 字节哨兵（宽限期内）：绝不删除哨兵与目标锁。
    writeFileSync(sentinelPath, '');
    expect(acquireCodexNotifierWorkerLease(dataDir, 2001, { isProcessAlive }).acquired).toBe(false);
    expect(existsSync(sentinelPath)).toBe(true);
    expect(existsSync(lockPath)).toBe(true);

    // 2. 活 PID 哨兵：另一进程正在回收中，不能越权回收。
    writeFileSync(sentinelPath, `${JSON.stringify({
      pid: 2002,
      token: 'live-sentinel',
      createdAt: new Date().toISOString(),
    })}\n`);
    expect(acquireCodexNotifierWorkerLease(dataDir, 2001, { isProcessAlive }).acquired).toBe(false);
    expect(JSON.parse(readFileSync(sentinelPath, 'utf8')).token).toBe('live-sentinel');

    // 3. 死 PID 哨兵：安全清理死哨兵并完成死锁回收。
    writeFileSync(sentinelPath, `${JSON.stringify({
      pid: 888_888,
      token: 'dead-sentinel',
      createdAt: '2026-07-22T08:00:00.000Z',
    })}\n`);
    const reclaimed = acquireCodexNotifierWorkerLease(dataDir, 2001, { isProcessAlive });
    expect(reclaimed.acquired).toBe(true);
    expect(reclaimed.isHeld()).toBe(true);
    expect(existsSync(sentinelPath)).toBe(false);
    reclaimed.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it('does not delete another owner lock when release() is called after ownership changed', () => {
    const dataDir = newDataDir();
    const alivePids = new Set<number>([3001, 3002]);
    const isProcessAlive = (pid: number) => alivePids.has(pid);

    const first = acquireCodexNotifierWorkerLease(dataDir, 3001, { isProcessAlive });
    expect(first.acquired).toBe(true);

    // 模拟 3001 停顿后被判死，3002 回收并成为新锁持有者。
    alivePids.delete(3001);
    const second = acquireCodexNotifierWorkerLease(dataDir, 3002, { isProcessAlive });
    expect(second.acquired).toBe(true);
    expect(second.isHeld()).toBe(true);
    expect(first.isHeld()).toBe(false);
    const secondToken = JSON.parse(readFileSync(second.path, 'utf8')).token;

    // 3001 苏醒后调用 release() 绝不能删除 3002 的锁。
    first.release();
    expect(existsSync(second.path)).toBe(true);
    expect(second.isHeld()).toBe(true);
    expect(JSON.parse(readFileSync(second.path, 'utf8'))).toMatchObject({
      pid: 3002,
      token: secondToken,
    });

    second.release();
    expect(existsSync(second.path)).toBe(false);
  });

  it('does not reclaim a fresh lock while its first writer is still initializing it', () => {
    const dataDir = newDataDir();
    const lockPath = join(dataDir, 'codex-notifier', 'worker.lock');
    mkdirSync(join(dataDir, 'codex-notifier'), { recursive: true });
    writeFileSync(lockPath, '');

    const lease = acquireCodexNotifierWorkerLease(dataDir);

    expect(lease.acquired).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  it('reclaims an unparseable lock only after its initialization grace period', () => {
    const dataDir = newDataDir();
    const lockPath = join(dataDir, 'codex-notifier', 'worker.lock');
    mkdirSync(join(dataDir, 'codex-notifier'), { recursive: true });
    writeFileSync(lockPath, '{');
    const stale = new Date(Date.now() - 10_000);
    utimesSync(lockPath, stale, stale);

    const lease = acquireCodexNotifierWorkerLease(dataDir);

    expect(lease.acquired).toBe(true);
    lease.release();
  });

  it('removes each poll abort listener after the timer settles', async () => {
    const dataDir = newDataDir();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      signal: controller.signal,
      emit: vi.fn(async () => 'accepted'),
      readConfig: () => ({ enabled: false, notifyWhen: 'locked_only' }),
      pollIntervalMs: 1,
    });

    const running = worker.run();
    const deadline = Date.now() + 500;
    while (add.mock.calls.length < 20 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    expect(add.mock.calls.length).toBeGreaterThanOrEqual(20);
    expect(remove.mock.calls.length).toBeGreaterThanOrEqual(add.mock.calls.length - 1);

    controller.abort();
    await running;
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });

  it('runs and aborts the completion producer under the single worker lease', async () => {
    const dataDir = newDataDir();
    const controller = new AbortController();
    let producerSignal: AbortSignal | undefined;
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const runProducer = vi.fn((signal: AbortSignal) => {
      producerSignal = signal;
      markStarted?.();
      return new Promise<void>(resolve => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    });
    const worker = new CodexNotifierOutboxWorker({
      dataDir,
      signal: controller.signal,
      emit: vi.fn(async () => 'accepted'),
      runProducer,
      readConfig: () => ({ enabled: false, notifyWhen: 'locked_only' }),
      pollIntervalMs: 1,
    });

    const running = worker.run();
    await started;
    expect(runProducer).toHaveBeenCalledOnce();
    expect(producerSignal?.aborted).toBe(false);

    controller.abort();
    await running;
    expect(producerSignal?.aborted).toBe(true);
  });

  it('keeps retrying after a rolling restart leaves the old dashboard lease alive', async () => {
    const dataDir = newDataDir();
    const controller = new AbortController();
    const release = vi.fn();
    const acquireLease = vi.fn()
      .mockReturnValueOnce({
        acquired: false,
        path: '/tmp/worker.lock',
        isHeld: () => false,
        release: vi.fn(),
      })
      .mockImplementationOnce(() => {
        setTimeout(() => controller.abort(), 5);
        return {
          acquired: true,
          path: '/tmp/worker.lock',
          isHeld: () => true,
          release,
        };
      });
    const unavailable = vi.fn();

    await runCodexNotifierWorkerSupervisor({
      dataDir,
      signal: controller.signal,
      emit: vi.fn(async () => 'accepted'),
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
      acquireLease,
      leaseRetryMs: 1,
      pollIntervalMs: 1,
      onLeaseUnavailable: unavailable,
    });

    expect(acquireLease).toHaveBeenCalledTimes(2);
    expect(unavailable).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it('aborts the active supervisor worker and retries acquisition when its lease is stolen', async () => {
    const dataDir = newDataDir();
    const controller = new AbortController();
    for (let index = 0; index < 3; index += 1) {
      enqueueCodexNotifierEvent(dataDir, 'cli_target', completionEvent(`sup-fence-${index}`));
    }

    let firstLeaseHeld = true;
    const firstRelease = vi.fn();
    const secondRelease = vi.fn();
    const acquireLease = vi.fn()
      .mockReturnValueOnce({
        acquired: true,
        path: join(dataDir, 'codex-notifier', 'worker.lock'),
        isHeld: () => firstLeaseHeld,
        release: firstRelease,
      })
      .mockImplementationOnce(() => {
        controller.abort();
        return {
          acquired: false,
          path: join(dataDir, 'codex-notifier', 'worker.lock'),
          isHeld: () => false,
          release: secondRelease,
        };
      });

    const emit = vi.fn(async () => {
      firstLeaseHeld = false;
      return 'accepted' as const;
    });

    await runCodexNotifierWorkerSupervisor({
      dataDir,
      signal: controller.signal,
      emit,
      readConfig: () => ({ enabled: true, targetBotAppId: 'cli_target', notifyWhen: 'locked_only' }),
      acquireLease,
      leaseRetryMs: 1,
      pollIntervalMs: 1,
    });

    expect(emit).toHaveBeenCalledTimes(1);
    expect(firstRelease).toHaveBeenCalledOnce();
    expect(acquireLease).toHaveBeenCalledTimes(2);
    expect(listCodexNotifierOutbox(dataDir)).toHaveLength(2);
  });
});

describe('Codex notifier emitter', () => {
  it('sends the frozen target envelope to the selected daemon', async () => {
    const item = {
      schemaVersion: 1 as const,
      targetBotAppId: 'cli_target',
      event: completionEvent(),
    };
    const fetchDaemon = vi.fn(async () => new Response(JSON.stringify({ status: 'accepted' }), {
      status: 200,
    }));

    expect(await emitCodexNotifierOutboxItem(item, {
      findDaemon: vi.fn(() => ({ larkAppId: 'cli_target', ipcPort: 4321 })),
      fetchDaemon: fetchDaemon as never,
    })).toBe('accepted');
    expect(fetchDaemon).toHaveBeenCalledWith(
      4321,
      '/api/codex-notifier/events',
      expect.objectContaining({
        body: JSON.stringify(item),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it('aborts a hung daemon request so later outbox items can retry', async () => {
    const item = {
      schemaVersion: 1 as const,
      targetBotAppId: 'cli_target',
      event: completionEvent(),
    };
    const fetchDaemon = vi.fn(async (_port: number, _path: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));

    await expect(emitCodexNotifierOutboxItem(item, {
      findDaemon: vi.fn(() => ({ larkAppId: 'cli_target', ipcPort: 4321 })),
      fetchDaemon: fetchDaemon as never,
      timeoutMs: 5,
    })).rejects.toBeTruthy();
  });
});
