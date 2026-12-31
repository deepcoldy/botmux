import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { classifyExecutionCapacityRejection } from '../src/core/execution-capacity-rejection.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { reconcilePrincipalLaneRecovery } from '../src/core/principal-lane-recovery.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import * as workerPool from '../src/core/worker-pool.js';
import { __testOnly_activeSessions as activeSessions, __testOnly_driveNextPrincipalLaneTurn as drive } from '../src/daemon.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import * as larkClient from '../src/im/lark/client.js';
import { admitExecutionCapacity } from '../src/services/execution-capacity.js';
import * as sessionStore from '../src/services/session-store.js';

const state = vi.hoisted(() => ({ dataDir: process.env.SESSION_DATA_DIR! }));
let priorGlobalConfig: string | undefined;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return state.dataDir; } } } };
});

const APP_ID = 'app_pr6923_principal_regression';
const CONCURRENCY = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };
const poolReplies: unknown[][] = [];
let seq = 0;

function makeSession(): DaemonSession {
  const session = sessionStore.createSession(
    'oc_pr6923_principal', 'oc_pr6923_principal', 'principal capacity regression', 'group', 'chat',
  );
  session.larkAppId = APP_ID;
  session.cliId = 'antigravity';
  session.creatorOpenId = 'ou_pr6923';
  session.workingDir = state.dataDir;
  session.principalLane = { laneId: 'lane-pr6923' } as any;
  const turnId = `om_pr6923_turn_${++seq}`;
  session.principalLaneQueuedTurns = [{
    version: 1,
    turnId,
    userPrompt: 'queued user input',
    title: 'queued user input',
    cliInput: { content: 'queued user input' },
    createdAt: new Date().toISOString(),
    resume: true,
    dispatchState: 'queued',
  }];
  sessionStore.updateSession(session);
  const ds = {
    session, worker: null, workerPort: null, workerToken: null, workerReady: false, cliReady: false,
    larkAppId: APP_ID, chatId: session.chatId, chatType: 'group', scope: 'chat', spawnedAt: Date.now(),
    cliVersion: '1.0', lastMessageAt: Date.now(), hasHistory: true, displayMode: 'hidden',
    lastScreenContent: '', lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  activeSessions.set(activeSessionKey(ds), ds);
  return ds;
}

function fenceSessionForReconciliation(ds: DaemonSession): void {
  const admission = admitExecutionCapacity({
    botId: APP_ID,
    sessionId: ds.session.sessionId,
    policy: resolveExecutionConcurrencyPolicy(CONCURRENCY),
    bootId: workerPool.getDaemonBootId(),
    request: {
      id: `req-fence-${ds.session.sessionId}`,
      kind: 'fork',
      turnId: `turn-fence-${ds.session.sessionId}`,
      payload: { content: 'pending user turn' },
      state: 'prepared',
      admittedAt: Date.now(),
    },
  });
  expect(admission.kind).toBe('dispatch');
  sessionStore.mutateExecutionCapacity(APP_ID, (capacity, rows) => {
    const record = capacity.records[ds.session.sessionId]!;
    record.phase = 'reconciliation_required';
    record.reason = 'submission_outcome_unknown';
    record.sawWorking = true;
    record.spawnAttempted = true;
    const row = rows.get(ds.session.sessionId);
    if (row) row.executionCapacity = {
      ...row.executionCapacity,
      phase: 'reconciliation_required',
      reason: 'submission_outcome_unknown',
    };
  });
  const fresh = sessionStore.getSessionFresh(ds.session.sessionId);
  if (fresh?.executionCapacity) ds.session.executionCapacity = fresh.executionCapacity;
}

function clearRetry(ds: DaemonSession): void {
  if (ds.principalLaneDispatchRetry?.timer) clearTimeout(ds.principalLaneDispatchRetry.timer);
  ds.principalLaneDispatchRetry = undefined;
}

function imReplies(): unknown[][] {
  return [
    ...vi.mocked(larkClient.sendMessage).mock.calls,
    ...vi.mocked(larkClient.replyMessage).mock.calls,
  ] as unknown[][];
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 20; index++) await Promise.resolve();
  await vi.advanceTimersByTimeAsync(0);
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  state.dataDir = mkdtempSync(join(tmpdir(), 'pr6923-principal-regression-'));
  priorGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(state.dataDir, 'global-config.json');
  invalidateGlobalConfigCache();
  seq = 0;
  poolReplies.length = 0;
  activeSessions.clear();
  sessionStore.init(APP_ID);
  registerBot({ larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'antigravity', executionConcurrency: CONCURRENCY });
  vi.spyOn(larkClient, 'removeReaction').mockResolvedValue(undefined as never);
  vi.spyOn(larkClient, 'addReaction').mockResolvedValue('rx_done');
  vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_notice');
  vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_notice');
  vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('group');
  workerPool.setActiveSessionsRegistry(activeSessions);
  workerPool.initWorkerPool({
    larkAppId: APP_ID,
    sessionReply: vi.fn(async (...args: unknown[]) => { poolReplies.push(args); return 'om_pool_notice'; }),
    getSessionWorkingDir: () => state.dataDir,
    getActiveCount: () => activeSessions.size,
    closeSession: vi.fn(),
  } as any);
});

afterEach(() => {
  for (const ds of activeSessions.values()) clearRetry(ds);
  vi.clearAllTimers();
  activeSessions.clear();
  workerPool.setActiveSessionsRegistry(undefined);
  __testOnly_resetBotRegistry();
  if (priorGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  else process.env.BOTMUX_GLOBAL_CONFIG_FILE = priorGlobalConfig;
  invalidateGlobalConfigCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('execution capacity rejection classification', () => {
  it.each([
    'capacity_queue_full',
    'session_input_queue_full',
    'execution_disabled_by_limit',
  ])('keeps %s retryable', reason => {
    expect(classifyExecutionCapacityRejection(reason)).toEqual({ reason, retryable: true });
  });

  it.each([
    'submission_requires_reconciliation',
    'input_too_large',
    'session_closed_or_missing',
    'creator_receiver_mismatch',
    'execution_subject_changed',
    'input_id_conflict',
    'future_structural_refusal',
  ])('fails closed for permanent/structural refusal %s', reason => {
    expect(classifyExecutionCapacityRejection(reason)).toEqual({ reason, retryable: false });
  });
});

describe('principal-lane execution capacity rejection regression', () => {
  it('terminalizes a permanent refusal and sends exactly one notice across retries and restart recovery', async () => {
    const ds = makeSession();
    fenceSessionForReconciliation(ds);

    expect(drive(ds)).toBe(false);
    await flushMicrotasks();
    expect(imReplies()).toHaveLength(1);
    expect(poolReplies).toHaveLength(0);
    expect(String(imReplies()[0]![2])).toContain('/close');
    expect(ds.session.principalLaneQueuedTurns).toBeUndefined();
    expect(ds.session.principalLaneCapacityRejectionNotices).toBeUndefined();
    expect(ds.principalLaneDispatchRetry).toBeUndefined();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(imReplies()).toHaveLength(1);
    const fresh = sessionStore.getSessionFresh(ds.session.sessionId)!;
    expect(fresh.principalLaneQueuedTurns).toBeUndefined();
    expect(fresh.principalLaneCapacityRejectionNotices).toBeUndefined();
    expect(reconcilePrincipalLaneRecovery(fresh, new Date().toISOString())).toMatchObject({
      changed: false,
      notices: [],
    });
  });

  it('guides a non-operator principal-lane caller to contact an admin instead of /close', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      executionConcurrency: CONCURRENCY,
    });

    const guest = makeSession();
    guest.session.principalLaneQueuedTurns![0]!.caller = {
      requestUserOpenId: 'ou_guest_user',
      requestLarkAppId: APP_ID,
      senderType: 'user',
    } as any;
    sessionStore.updateSession(guest.session);
    fenceSessionForReconciliation(guest);

    expect(drive(guest)).toBe(false);
    await flushMicrotasks();
    expect(imReplies()).toHaveLength(1);
    const guestText = String(imReplies()[0]![2]);
    expect(guestText).not.toContain('/close');
    expect(guestText).toMatch(/管理员|administrator/i);
  });

  it('still gives the /close guidance to an operator principal-lane caller on a restricted bot', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      executionConcurrency: CONCURRENCY,
    });

    const admin = makeSession();
    admin.session.principalLaneQueuedTurns![0]!.caller = {
      requestUserOpenId: 'ou_admin_only',
      requestLarkAppId: APP_ID,
      senderType: 'user',
    } as any;
    sessionStore.updateSession(admin.session);
    fenceSessionForReconciliation(admin);

    expect(drive(admin)).toBe(false);
    await flushMicrotasks();
    expect(imReplies()).toHaveLength(1);
    expect(String(imReplies()[0]![2])).toContain('/close');
  });

  it('releases a permanent head and drives the durable follower without reusing its notice', async () => {
    const ds = makeSession();
    const head = ds.session.principalLaneQueuedTurns![0]!;
    const follower = { ...structuredClone(head), turnId: 'om_pr6923_follower' };
    ds.session.principalLaneQueuedTurns = [head, follower];
    sessionStore.updateSession(ds.session);
    fenceSessionForReconciliation(ds);

    expect(drive(ds)).toBe(false);
    await flushMicrotasks();
    expect(imReplies()).toHaveLength(2);
    const providerUuids = imReplies().map(call => call[4]);
    expect(new Set(providerUuids).size).toBe(2);
    expect(ds.session.principalLaneQueuedTurns).toBeUndefined();
    expect(ds.session.principalLaneCapacityRejectionNotices).toBeUndefined();
    expect(ds.principalLaneDispatchRetry).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(imReplies()).toHaveLength(2);
  });

  it('retains a retryable refusal without reposting after bounded retries or a simulated daemon restart', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      executionConcurrency: { enabled: true, totalPerBot: 0, defaultPerInitiator: 0 },
    });
    const ds = makeSession();
    const turnId = ds.session.principalLaneQueuedTurns![0]!.turnId;

    expect(drive(ds)).toBe(false);
    await flushMicrotasks();
    expect(imReplies()).toHaveLength(1);
    expect(ds.session.principalLaneQueuedTurns?.[0]).toMatchObject({
      turnId,
      dispatchState: 'queued',
      capacityRejectionNotice: {
        reason: 'execution_disabled_by_limit',
        noticePending: false,
      },
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(imReplies()).toHaveLength(1);
    expect(ds.principalLaneDispatchRetry?.attempt).toBeGreaterThan(2);
    expect(ds.session.principalLaneQueuedTurns?.[0]?.dispatchState).toBe('queued');

    clearRetry(ds);
    activeSessions.clear();
    const restored = {
      ...ds,
      session: sessionStore.getSessionFresh(ds.session.sessionId)!,
      worker: null,
      principalLaneDispatchRetry: undefined,
    } as DaemonSession;
    activeSessions.set(activeSessionKey(restored), restored);
    expect(drive(restored)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(imReplies()).toHaveLength(1);
    expect(restored.session.principalLaneQueuedTurns?.[0]).toMatchObject({
      turnId,
      dispatchState: 'queued',
      capacityRejectionNotice: { noticePending: false },
    });
    expect(poolReplies).toHaveLength(0);
  });

  it('preserves and subsequently delivers a terminal notice when an older retryable reply is slow', async () => {
    let resolveFirst!: (messageId: string) => void;
    const firstReply = new Promise<string>(resolve => { resolveFirst = resolve; });
    vi.mocked(larkClient.sendMessage).mockImplementationOnce(() => firstReply).mockResolvedValue('om_terminal_notice');
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      executionConcurrency: { enabled: true, totalPerBot: 0, defaultPerInitiator: 0 },
    });
    const ds = makeSession();
    expect(drive(ds)).toBe(false);
    await flushMicrotasks();
    expect(larkClient.sendMessage).toHaveBeenCalledTimes(1);
    expect(ds.session.principalLaneQueuedTurns?.[0]?.capacityRejectionNotice?.noticePending).toBe(true);

    clearRetry(ds);
    fenceSessionForReconciliation(ds);
    expect(drive(ds)).toBe(false);
    await flushMicrotasks();
    expect(larkClient.sendMessage).toHaveBeenCalledTimes(1);
    expect(ds.session.principalLaneQueuedTurns).toBeUndefined();
    expect(ds.session.principalLaneCapacityRejectionNotices).toMatchObject([
      { reason: 'submission_requires_reconciliation', noticePending: true },
    ]);

    resolveFirst('om_retryable_notice');
    await flushMicrotasks();
    expect(imReplies()).toHaveLength(2);
    expect(String(imReplies()[0]![2])).toContain('配额');
    expect(String(imReplies()[1]![2])).toContain('/close');
    expect(imReplies()[0]![4]).not.toBe(imReplies()[1]![4]);
    expect(ds.session.principalLaneCapacityRejectionNotices).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(imReplies()).toHaveLength(2);
  });

  it('adds an actionable terminal notice when a delivered retryable refusal becomes permanent', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      executionConcurrency: { enabled: true, totalPerBot: 0, defaultPerInitiator: 0 },
    });
    const ds = makeSession();
    expect(drive(ds)).toBe(false);
    await flushMicrotasks();
    expect(imReplies()).toHaveLength(1);
    expect(ds.session.principalLaneQueuedTurns?.[0]?.capacityRejectionNotice?.noticePending).toBe(false);

    clearRetry(ds);
    fenceSessionForReconciliation(ds);
    expect(drive(ds)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(imReplies()).toHaveLength(2);
    expect(String(imReplies()[0]![2])).toContain('配额');
    expect(String(imReplies()[1]![2])).toContain('/close');
    expect(imReplies()[0]![4]).not.toBe(imReplies()[1]![4]);
    expect(ds.session.principalLaneQueuedTurns).toBeUndefined();
    expect(ds.session.principalLaneCapacityRejectionNotices).toBeUndefined();
    expect(ds.principalLaneDispatchRetry).toBeUndefined();
  });
});
