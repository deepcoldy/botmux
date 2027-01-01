import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBot } from '../src/bot-registry.js';
import { reconcileResumedStreamingCard } from '../src/core/resume-streaming-card.js';
import { resumeSession } from '../src/core/session-manager.js';
import type { DaemonSession } from '../src/core/types.js';
import { closeSession, forkWorker, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { deleteMessage, updateMessage } from '../src/im/lark/client.js';
import * as sessionStore from '../src/services/session-store.js';

vi.mock('../src/core/worker-pool.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/worker-pool.js')>(),
  forkWorker: vi.fn(),
}));

vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  deleteMessage: vi.fn(async () => undefined),
  updateMessage: vi.fn(async () => undefined),
}));

const appId = 'cli_resume_quota';
let dataDir: string;
let active: Map<string, DaemonSession>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-resume-quota-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  sessionStore.init(appId);
  registerBot({ larkAppId: appId, larkAppSecret: 'test', cliId: 'claude-code', allowedUsers: [] });
  active = new Map();
  setActiveSessionsRegistry(active);
});

afterEach(() => {
  sessionStore.__testOnly_setBeforeRowPersist(undefined);
  setActiveSessionsRegistry(undefined);
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function closedWithLimit(delay: number, cliId: 'claude-code' | 'remote-runner' = 'claude-code') {
  const row = sessionStore.createSession('oc_group', 'om_root', 'Limited session', 'group');
  row.cliId = cliId;
  row.larkAppId = appId;
  row.streamCardId = 'om_closed';
  row.streamCardNonce = 'old_nonce';
  row.webPort = 7777;
  row.usageLimit = {
    limited: true, kind: 'usage', retryReady: false, retryAtMs: Date.now() + delay, retryLabel: '15:05',
  };
  sessionStore.updateSession(row);
  sessionStore.closeSession(row.sessionId);
  return row.sessionId;
}

async function resume(id: string) {
  const result = await resumeSession(id, active);
  if (!result.ok) throw new Error(result.error);
  return result.ds;
}

describe('manual resume of a persisted usage limit', () => {
  it('preserves a conflicted owner-DM card after a real resume without touching its identity', async () => {
    const id = closedWithLimit(1_000);
    const row = sessionStore.getSession(id)!;
    row.ownerDmStreamCard = {
      messageId: 'om_closed', turnId: 'om_owner_turn', ownerOpenId: 'ou_owner', nonce: 'proof_nonce',
    };
    sessionStore.updateSession(row);

    const result = await resumeSession(id, active);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const post = vi.fn(async () => 'om_must_not_post');
    await expect(reconcileResumedStreamingCard(result.ds, 'om_closed', post))
      .resolves.toEqual({ status: 'preserved' });

    expect(post).not.toHaveBeenCalled();
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
    expect(sessionStore.getSessionFresh(id)).toMatchObject({
      status: 'active', streamCardId: 'om_closed', streamCardNonce: 'old_nonce',
      ownerDmStreamCard: { messageId: 'om_closed', nonce: 'proof_nonce' },
    });
  });

  it('keeps the prior card durable across a quota deadline inside a failed POST', async () => {
    const id = closedWithLimit(1_000);
    const ds = await resume(id);
    await expect(reconcileResumedStreamingCard(ds, 'om_closed', async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sessionStore.getSessionFresh(id)).toMatchObject({
        streamCardId: 'om_closed', streamCardNonce: 'old_nonce', usageLimit: { retryReady: true },
      });
      throw new Error('POST failed');
    })).rejects.toThrow('POST failed');
    expect(ds.streamCardId).toBe('om_closed');
    expect(ds.streamCardNonce).toBe('old_nonce');
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it.each(['retry', 'close'] as const)('fences a failed workerless quota PATCH across %s', async action => {
    const id = closedWithLimit(1_000);
    const ds = await resume(id);
    await reconcileResumedStreamingCard(ds, 'om_closed', async () => 'om_resumed');
    vi.mocked(updateMessage).mockRejectedValueOnce(new Error('transport temporarily unavailable'));
    await vi.advanceTimersByTimeAsync(1_000);
    const readyPatches = () => vi.mocked(updateMessage).mock.calls.filter(([, target, json]) =>
      target === 'om_resumed' && json.includes('retry_last_task'));
    expect(readyPatches()).toHaveLength(1);
    if (action === 'close') await closeSession(id, { awaitWorkerExit: false });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readyPatches()).toHaveLength(action === 'retry' ? 2 : 1);
  });

  it.each(['before', 'during', 'after'] as const)('enables retry when the deadline is %s card publication', async phase => {
    const id = closedWithLimit(phase === 'before' ? -1 : 1_000);
    const ds = await resume(id);
    const post = vi.fn(async (json: string) => {
      expect(json.includes('retry_last_task')).toBe(phase === 'before');
      if (phase !== 'before') expect(json).toContain('15:05');
      if (phase === 'during') await vi.advanceTimersByTimeAsync(1_000);
      return 'om_resumed';
    });
    await expect(reconcileResumedStreamingCard(ds, 'om_closed', post)).resolves.toMatchObject({ status: 'committed' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.worker).toBeNull();
    expect(sessionStore.getSessionFresh(id)?.usageLimit?.retryReady).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    const patches = vi.mocked(updateMessage).mock.calls.map(([, target, json]) => [target, json]);
    expect(patches).toEqual(phase === 'before' ? [] : [['om_resumed', expect.stringContaining('retry_last_task')]]);
  });

  it.each(['expired', 'pending'] as const)('recovers an unavailable quota write with no worker frames (%s)', async state => {
    const id = closedWithLimit(state === 'expired' ? -1 : 1_000);
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      if ([...active.values()].some(ds => ds.usageLimit?.retryReady)) throw new Error('quota write unavailable');
    });
    const ds = await resume(id);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ds.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(id)?.usageLimit?.retryReady).toBe(false);
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(id)?.usageLimit?.retryReady).toBe(true);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('patches a published retry-ready successor even when its final identity write fails', async () => {
    const id = closedWithLimit(1_000);
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      if ([...active.values()].some(candidate => candidate.usageLimit?.retryReady)) {
        throw new Error('quota write unavailable');
      }
    });
    const ds = await resume(id);
    let posted = '';
    await expect(reconcileResumedStreamingCard(ds, 'om_closed', async json => {
      posted = json;
      // The deadline write fails while the POST is in flight; the successor
      // commit below fails too because the outage spans both writes.
      await vi.advanceTimersByTimeAsync(1_000);
      return 'om_resumed';
    })).rejects.toThrow('quota write unavailable');
    expect(posted).not.toContain('retry_last_task');
    expect(ds.streamCardId).toBe('om_resumed');
    expect(ds.lastPublishedStreamingCardIdentity?.messageId).toBe('om_resumed');

    // Publication already crossed its commit fence, so the latest-state PATCH
    // is owed immediately; it must not depend on another worker frame or on the
    // persistence retry producing a second retryReady edge.
    expect(vi.mocked(updateMessage).mock.calls.filter(([, target, json]) =>
      target === 'om_resumed' && json.includes('retry_last_task'))).toHaveLength(1);
    expect(deleteMessage).not.toHaveBeenCalled();

    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(id)).toMatchObject({
      streamCardId: 'om_resumed', usageLimit: { retryReady: true },
    });
    expect(vi.mocked(updateMessage).mock.calls.filter(([, target, json]) =>
      target === 'om_resumed' && json.includes('retry_last_task'))).toHaveLength(1);
    expect(deleteMessage).toHaveBeenCalledWith(appId, 'om_closed');
  });

  it('retries successor identity and predecessor cleanup without any future deadline', async () => {
    const id = closedWithLimit(-1);
    const ds = await resume(id);
    expect(ds.usageLimit?.retryReady).toBe(true);
    expect(ds.usageLimitRetryTimer).toBeUndefined();
    let failOnce = true;
    sessionStore.__testOnly_setBeforeRowPersist(() => {
      if (failOnce && ds.streamCardId === 'om_resumed') {
        failOnce = false;
        throw new Error('identity write unavailable');
      }
    });
    await expect(reconcileResumedStreamingCard(ds, 'om_closed', async () => 'om_resumed'))
      .rejects.toThrow('identity write unavailable');
    expect(ds.streamCardId).toBe('om_resumed');
    expect(sessionStore.getSessionFresh(id)?.streamCardId).toBe('om_closed');
    expect(deleteMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(id)).toMatchObject({
      status: 'active', streamCardId: 'om_resumed', usageLimit: { retryReady: true },
    });
    expect(deleteMessage).toHaveBeenCalledWith(appId, 'om_closed');
    // The original POST already carried retryReady=true, so no extra PATCH is
    // needed; recovery owes durable identity and predecessor withdrawal only.
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('retiring a provisional remote rebuild cancels the retry before the same ID is resumed again', async () => {
    const id = closedWithLimit(1_000, 'remote-runner');
    let rollback: (() => void) | undefined;
    vi.mocked(forkWorker).mockImplementationOnce((ds, _input, _resume, options) => {
      ds.worker = { killed: false } as NonNullable<DaemonSession['worker']>;
      options?.onAdmission?.('accepted');
      rollback = options?.onPreReadyExit;
      return true;
    });
    const first = await resume(id);
    expect(first.usageLimit?.retryReady).toBe(false);
    expect(rollback).toBeTypeOf('function');
    rollback!();
    expect(sessionStore.getSessionFresh(id)?.status).toBe('closed');
    // The next rebuild is rejected before admission, so neither generation
    // may write through its old timer or update the canonical closed card.
    vi.mocked(forkWorker).mockReturnValueOnce(false);
    expect(await resumeSession(id, active)).toMatchObject({ ok: false, error: 'resume_start_failed' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(id)).toMatchObject({ status: 'closed', usageLimit: { retryReady: false } });
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('retiring the resumed session cancels its pending deadline', async () => {
    const id = closedWithLimit(1_000);
    await resume(id);
    await closeSession(id, { awaitWorkerExit: false });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sessionStore.getSessionFresh(id)).toMatchObject({ status: 'closed' });
    expect(sessionStore.getSessionFresh(id)?.usageLimit).toBeUndefined();
    expect(updateMessage).not.toHaveBeenCalledWith(appId, 'om_closed', expect.stringContaining('retry_last_task'), expect.anything());
  });
});
