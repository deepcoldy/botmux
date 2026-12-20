/**
 * Behavioral coverage for the async-HTTP "settle-on-terminal" fix (core-only
 * completion bug #70).
 *
 * A turn the worker's bridge gate suppressed as GENUINE SILENCE (model
 * terminated with a bare nothing-to-send sentinel, no `botmux send`) emits
 * `turn_terminal` but NO `final_output`. Without a settle path the async-trigger
 * result stays `pending` and the HTTP poller hangs `running` until timeout.
 *
 * The fix settles such a turn to completed-with-empty-output — but ONLY on the
 * worker's explicit positive evidence `outputDisposition: 'nothing_to_send'`,
 * never on a bare `completed` terminal (the RPC-hydration timeout path emits a
 * bare `completed` with no final_output while the real answer is still
 * materializing; settling that empty would mask a lost reply).
 *
 * These drive the real worker-pool IPC handler via __testOnly_setupWorkerHandlers
 * + a fake worker (mirrors bridge-final-output-retry.test.ts) so the guards are
 * exercised, not just pinned in source.
 *
 * Run:  pnpm vitest run test/async-terminal-settle.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(async () => {}),
  addReaction: vi.fn(async () => 'reaction_id'),
  removeReaction: vi.fn(async () => {}),
  sendUserMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
  getChatInfo: vi.fn(),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  },
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{}'),
  buildSessionCard: vi.fn(() => '{}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  getCliDisplayName: vi.fn(() => 'Codex'),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'codex' },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_bot',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => undefined),
  resolveBrandLabel: vi.fn(() => undefined),
  resolveUsageDisplay: vi.fn(() => 'footer'),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'pty', cliId: 'codex' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  updateSessionPid: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

// Spy the durable store so we assert persistence intent without touching disk.
const sessionReplyMock = vi.fn(async () => 'om_reply');
const recordCompletedMock = vi.fn();
const recordCompletedStrictMock = vi.fn(() => 'completed');
const recordTerminalFailureStrictMock = vi.fn(() => 'written_failed');
const recordInterruptedStrictMock = vi.fn(() => 'written_failed');
const lookupMock = vi.fn();
const lookupStrictMock = vi.fn();
const bindGatewayAbsorptionsStrictMock = vi.hoisted(() => vi.fn());
vi.mock('../src/services/async-trigger-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/async-trigger-store.js')>();
  bindGatewayAbsorptionsStrictMock.mockImplementation(actual.bindGatewayAbsorptionsStrict);
  return {
    ...actual,
    bindGatewayAbsorptionsStrict: (...args: any[]) => bindGatewayAbsorptionsStrictMock(...args),
    recordCompleted: (...args: any[]) => recordCompletedMock(...args),
    recordCompletedStrict: (...args: any[]) => recordCompletedStrictMock(...args),
    recordTerminalFailureStrict: (...args: any[]) => recordTerminalFailureStrictMock(...args),
    recordInterruptedStrict: (...args: any[]) => recordInterruptedStrictMock(...args),
    lookup: (...args: any[]) => lookupMock(...args),
    lookupStrict: (...args: any[]) => lookupStrictMock(...args),
  };
});

import { initWorkerPool, interruptExactWorkerTurn, cancelQueuedWorkerTurn, syncGatewayAbsorptions, __testOnly_setupWorkerHandlers } from '../src/core/worker-pool.js';
import { beginDelivery, deliveryRows, observeDelivery } from '../src/core/message-delivery.js';
import { resolveAsyncTriggerState } from '../src/services/async-trigger-state.js';
import { absorbedHostForTurn, recordTurnAbsorption } from '../src/core/turn-absorption-state.js';
import { NATIVE_GATEWAY_MERGED_TURNS_ENV } from '../src/core/runtime-mode.js';
import type { DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';

function makeDs(): DaemonSession {
  const fakeWorker = new EventEmitter() as any;
  fakeWorker.killed = false;
  fakeWorker.send = vi.fn();
  fakeWorker.kill = vi.fn();
  fakeWorker.pid = 99999;
  fakeWorker.stdout = new EventEmitter();
  fakeWorker.stderr = new EventEmitter();
  const ds: DaemonSession = {
    session: {
      sessionId: 'sid-async-settle',
      rootMessageId: 'om_root',
      chatId: 'oc_chat',
      title: 'fixture',
      status: 'active' as any,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
      cliId: 'claude-code',
    },
    worker: fakeWorker,
    workerPort: 0,
    workerToken: 'tok',
    larkAppId: 'app_test',
    chatId: 'oc_chat',
    chatType: 'group',
    spawnedAt: Date.now(),
    cliVersion: '1',
    lastMessageAt: Date.now(),
    hasHistory: false,
  } as any;
  return ds;
}

describe('interruptExactWorkerTurn', () => {
  it.each(['queued_removed', 'restart_required', 'not_found', 'timeout', 'replaced', 'retry', 'writing'] as const)(
    'projects cancellation only on exact queue removal (%s)', async outcome => {
      const ds = makeDs();
      ds.session.cliId = 'codex-app';
      ds.workerGeneration = ds.session.workerGeneration = 1;
      ds.lastScreenStatus = 'working';
      ds.streamCardReplyTargetKey = 'plain:oc_chat';
      const admit = (id: string) => beginDelivery(ds, { type: 'message', turnId: 'om_pending',
        content: 'queued', codexAppDispatchId: id }, 'plain:oc_chat');
      admit('first');
      const worker = ds.worker as any;
      const pending = cancelQueuedWorkerTurn(ds, 'om_pending', outcome === 'timeout' ? 10 : 1000);
      const { requestId, turnId } = worker.send.mock.calls[0][0];
      const ack = { type: 'queued_turn_cancel_result', requestId, turnId, status: 'queued_removed' };
      worker.emit('message', { ...ack, requestId: 'wrong' });
      worker.emit('message', { ...ack, turnId: 'other' });
      expect(deliveryRows(ds)?.[0].state).toBe('pending');
      if (outcome === 'replaced') ds.worker = makeDs().worker;
      if (outcome === 'retry') admit('retry');
      if (outcome === 'writing') observeDelivery(ds, { type: 'type_ahead_queued', turnId, writeId: 'w' });
      if (outcome !== 'timeout') worker.emit('message', { ...ack, status:
        outcome === 'replaced' || outcome === 'retry' || outcome === 'writing' ? 'queued_removed' : outcome });
      await expect(pending).resolves.toBe(outcome === 'replaced' ? 'no_worker'
        : outcome === 'retry' || outcome === 'writing' ? 'queued_removed' : outcome);
      worker.emit('message', ack);
      expect(deliveryRows(ds)?.[0].state).toBe(outcome === 'queued_removed' ? 'cancelled' : 'pending');
    });

  it('waits for the worker acknowledgement rather than treating IPC send as success', async () => {
    const ds = makeDs();
    const pending = interruptExactWorkerTurn(ds, 'turn-exact', 1_000);
    expect((ds.worker as any).send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'interrupt_turn', turnId: 'turn-exact', requestId: expect.any(String),
    }));
    const sent = (ds.worker as any).send.mock.calls[0][0];
    (ds.worker as any).emit('message', {
      type: 'turn_interrupt_result', requestId: sent.requestId, turnId: 'turn-exact',
      delivered: false, reason: 'stale_turn',
    });
    await expect(pending).resolves.toEqual({ ok: false, reason: 'stale_turn' });
  });

  it('cancels a pre-ready turn without binding the previous activeRuntime', async () => {
    const ds = makeDs();
    const pending = cancelQueuedWorkerTurn(ds, 'turn-pre-ready', 1_000);
    const sent = (ds.worker as any).send.mock.calls[0][0];
    expect(sent).toMatchObject({ type: 'cancel_queued_turn', turnId: 'turn-pre-ready',
      sessionCommand: { version: 2 } });
    expect(sent.sessionCommand.runtime).toBeUndefined();
    (ds.worker as any).emit('message', {
      type: 'queued_turn_cancel_result', requestId: sent.requestId,
      turnId: 'turn-pre-ready', status: 'queued_removed',
    });
    await expect(pending).resolves.toBe('queued_removed');
  });
});

function terminalMsg(
  turnId: string,
  extra: Partial<Extract<WorkerToDaemon, { type: 'turn_terminal' }>> = {},
): Extract<WorkerToDaemon, { type: 'turn_terminal' }> {
  return {
    type: 'turn_terminal',
    sessionId: 'sid-async-settle',
    turnId,
    status: 'completed',
    ...extra,
  };
}

describe('async-HTTP settle-on-terminal (daemon turn_terminal handler)', () => {
  beforeEach(() => {
    recordCompletedMock.mockClear();
    recordCompletedStrictMock.mockClear();
    recordCompletedStrictMock.mockReturnValue('completed');
    recordTerminalFailureStrictMock.mockClear();
    recordTerminalFailureStrictMock.mockReturnValue('written_failed');
    lookupMock.mockReset();
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
  });
  afterEach(() => { vi.clearAllMocks(); });

  it('settles a native cancellation as interrupted without fabricating completed output', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-cancelled', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-cancelled', { workerGeneration: 1 } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', terminalMsg('turn-cancelled', { status: 'cancelled', errorCode: 'cancelled' }));
    await vi.waitFor(() => expect(recordInterruptedStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'turn-cancelled', expect.any(Number), 'app_test',
    ));
    expect(ds.asyncTriggerResults.get('turn-cancelled')).toMatchObject({ status: 'interrupted', interruptedAt: expect.any(Number) });
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
    expect(ds.idempotentAsyncTurns.has('turn-cancelled')).toBe(false);
  });

  it('settles a pending async result to completed+empty on a nothing_to_send terminal', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-silent', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-silent', { ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1 } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-silent', { outputDisposition: 'nothing_to_send' }));

    await vi.waitFor(() => {
      const r = ds.asyncTriggerResults!.get('turn-silent')!;
      expect(r.status).toBe('completed');
      expect(r.content).toBe('');
    });
    // Durable persistence with EMPTY content.
    expect(recordCompletedStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'turn-silent', '', expect.any(Number), 'app_test',
    );
    // Worker-exit convergence entry dropped (by triggerId) so a later graceful exit can't retro-fail it.
    expect(ds.idempotentAsyncTurns!.get('turn-silent')).toBeUndefined();
  });

  it('does not retire a live request from a previous gateway receipt without opt-in', () => {
    vi.stubEnv('BOTMUX_CORE_ONLY', '1');
    vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
    vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, undefined);
    try {
      const ds = makeDs();
      ds.session.cliId = 'codex';
      ds.chatId = ds.session.chatId = 'http_async_fixture';
      ds.asyncTriggerResults = new Map([['trg_member', { status: 'pending', createdAt: 1 }]]);
      recordTurnAbsorption(ds, 'trg_member', 'trg_host');
      lookupMock.mockReturnValue({ ownerLarkAppId: ds.larkAppId,
        result: { status: 'completed', completedAt: 2, absorbedTurnIds: ['trg_member'] } });
      syncGatewayAbsorptions(ds, 'trg_host');
      expect(ds.asyncTriggerResults.get('trg_member')?.status).toBe('pending');
      expect(ds.settledHttpTerminalTurns?.has('trg_member')).toBeFalsy();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    'failed', 'cancelled', 'cold cancellation', 'ambiguous', 'disabled', 'failure notice', 'legacy notice first',
    'write failure', 'notice write failure', 'cold read failure', 'retry cancellation',
    'bind failure', 'bind retry cancellation', 'cold failure notice',
  ] as const)(
    'settles only definite gateway failures when all member IPCs are lost (%s)', async scenario => {
      vi.stubEnv('BOTMUX_CORE_ONLY', '1');
      vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
      vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, scenario === 'disabled' ? undefined : '1');
      const store = await vi.importActual<typeof import('../src/services/async-trigger-store.js')>('../src/services/async-trigger-store.js');
      const previous = config.session.dataDir;
      const dir = mkdtempSync(join(tmpdir(), 'gateway-terminal-'));
      config.session.dataDir = dir;
      const closeSession = vi.fn(async () => scenario !== 'retry cancellation' && scenario !== 'bind retry cancellation');
      initWorkerPool({ sessionReply: sessionReplyMock, getSessionWorkingDir: () => dir, getActiveCount: () => 1, closeSession } as any);
      try {
        const ds = makeDs();
        ds.session.cliId = 'codex';
        ds.chatId = ds.session.chatId = 'http_async_fixture';
        const sid = ds.session.sessionId;
        const members = ['trg_a', 'trg_b'];
        const ids = ['trg_host', ...members, 'trg_other'];
        for (const id of ids) store.recordPending(sid, id, 1, ds.larkAppId);
        ds.asyncTriggerResults = new Map(ids.map(id => [id, { status: 'pending', createdAt: 1 }]));
        ds.idempotentAsyncTurns = new Map(ids.map(key => [key, {
          key, kind: 'turn', ownerLarkAppId: ds.larkAppId, workerGeneration: 1,
        }]));
        lookupMock.mockImplementation(store.lookup);
        const cold = scenario === 'cold cancellation' || scenario === 'cold read failure';
        const coldFailureNotice = scenario === 'cold failure notice';
        if (cold) ds.asyncTriggerResults.delete('trg_host');
        if (coldFailureNotice) ds.asyncTriggerResults = new Map();
        if (scenario === 'cold read failure') lookupStrictMock.mockImplementationOnce(() => { throw new Error('EIO'); });
        lookupStrictMock.mockImplementation(store.lookupStrict);
        const bindError = scenario === 'bind failure' || scenario === 'bind retry cancellation';
        if (bindError) bindGatewayAbsorptionsStrictMock.mockImplementationOnce(() => { throw new Error('EIO'); });
        if (scenario === 'legacy notice first') {
          store.recordTerminalFailureStrict(sid, 'trg_host', 2, ds.larkAppId, 'worker_turn_failed');
          ds.asyncTriggerResults.get('trg_host')!.status = 'failed';
        }
        const cancelled = scenario === 'cancelled' || cold || scenario === 'retry cancellation'
          || scenario === 'bind retry cancellation';
        const notice = scenario === 'failure notice' || scenario === 'notice write failure' || coldFailureNotice;
        const writeError = scenario === 'write failure' || scenario === 'notice write failure';
        if (scenario === 'retry cancellation') recordInterruptedStrictMock.mockImplementationOnce(() => { throw new Error('EIO'); });
        if (writeError) recordTerminalFailureStrictMock.mockImplementationOnce(() => { throw new Error('EIO'); });
        else if (cancelled) recordInterruptedStrictMock.mockImplementationOnce(store.recordInterruptedStrict);
        else recordTerminalFailureStrictMock.mockImplementationOnce(store.recordTerminalFailureStrict);
        __testOnly_setupWorkerHandlers(ds, ds.worker as any);
        const status = cancelled ? 'cancelled' : scenario === 'ambiguous' ? 'ambiguous' : 'failed';
        if (scenario === 'failed') {
          store.recordTerminalFailureStrict(sid, 'trg_prior', 2, ds.larkAppId, 'own_failure');
          ds.asyncTriggerResults.set('trg_prior', { status: 'failed', createdAt: 1, terminalErrorCode: 'own_failure' });
        }
        const emitHost = () => (ds.worker as any).emit('message', notice ? {
          type: 'final_output', sessionId: sid, turnId: 'trg_host', lastUuid: 'trg_host', content: 'failure',
          turnFailed: true, turnFailureCode: 'provider_error', gatewayMergedTurnIds: members,
        } : terminalMsg('trg_host', { status, errorCode: 'provider_error',
          absorbedTurnIds: scenario === 'failed' ? [...members, 'trg_prior'] : members }));
        emitHost();
        if (writeError || scenario === 'cold read failure' || scenario === 'retry cancellation' || bindError) {
          await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith(ds));
          expect([...ds.idempotentAsyncTurns.keys()]).toEqual(ids);
          expect(store.lookupStrict(sid, 'trg_host')?.result.status).toBe('pending');
          if (bindError) {
            // A failed bind must not be followed by a host-only terminal write.
            expect(ds.asyncTriggerResults.get('trg_host')?.status).toBe('pending');
            expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
            expect(recordInterruptedStrictMock).not.toHaveBeenCalled();
          }
          if (scenario !== 'retry cancellation' && scenario !== 'bind retry cancellation') return;
          emitHost();
        }
        await vi.waitFor(() => expect(ds.idempotentAsyncTurns!.has('trg_host')).toBe(false));
        const expected = scenario === 'disabled' || scenario === 'ambiguous' ? 'pending'
          : cancelled ? 'interrupted' : 'failed';
        for (const id of members) {
          const receipt = store.lookupStrict(sid, id)?.result;
          expect(receipt?.status).toBe(expected);
          if (expected === 'failed') expect(receipt?.terminalErrorCode).toBe(
            scenario === 'legacy notice first' ? 'worker_turn_failed' : 'provider_error');
          if (!coldFailureNotice) {
            expect(ds.asyncTriggerResults.get(id)?.status).toBe(expected);
            expect(ds.asyncTriggerResults.get(id)?.terminalErrorCode).toBe(receipt?.terminalErrorCode);
          }
          expect(ds.idempotentAsyncTurns.has(id)).toBe(expected === 'pending');
        }
        expect(store.lookupStrict(sid, 'trg_other')?.result.status).toBe('pending');
        expect(ds.idempotentAsyncTurns.has('trg_other')).toBe(true);
        if (coldFailureNotice) {
          expect(bindGatewayAbsorptionsStrictMock).toHaveBeenCalledOnce();
          expect(store.lookupStrict(sid, 'trg_host')?.result).toMatchObject({
            status: 'failed', terminalErrorCode: 'provider_error', absorbedTurnIds: members,
          });
          expect(ds.asyncTriggerResults.get('trg_host')?.status).toBe('failed');
        }
        if (scenario === 'failed') {
          // A delayed member event is the same shared failure, not a new
          // provider error for the independently settled member.
          (ds.worker as any).emit('message', terminalMsg('trg_prior', {
            status, errorCode: 'provider_error', absorbedIntoTurnId: 'trg_host', absorbedCoverage: 'host_execution',
          }));
          await vi.waitFor(() => expect(ds.settledHttpTerminalTurns?.has('trg_prior')).toBe(true));
          expect(ds.asyncTriggerResults.get('trg_prior')?.terminalErrorCode).toBe('own_failure');
          expect(store.lookupStrict(sid, 'trg_prior')?.result.terminalErrorCode).toBe('own_failure');
        }
      } finally {
        lookupStrictMock.mockReset();
        recordTerminalFailureStrictMock.mockReset().mockReturnValue('written_failed');
        recordInterruptedStrictMock.mockReset().mockReturnValue('written_failed');
        config.session.dataDir = previous;
        rmSync(dir, { recursive: true, force: true });
        vi.unstubAllEnvs();
      }
    });

  it.each(['transcript', 'late transcript', 'nothing_to_send', 'explicit_final_delivered', 'interrupted', 'failed', 'no opt-in'] as const)(
    'only settles merged Codex members when the gateway opted in (%s)', async kind => {
    vi.stubEnv('BOTMUX_CORE_ONLY', '1');
    vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
    vi.stubEnv(NATIVE_GATEWAY_MERGED_TURNS_ENV, kind === 'no opt-in' ? undefined : '1');
    const store = await vi.importActual<typeof import('../src/services/async-trigger-store.js')>('../src/services/async-trigger-store.js');
    const originalDir = config.session.dataDir;
    const dir = mkdtempSync(join(tmpdir(), 'gateway-absorption-'));
    config.session.dataDir = dir;
    lookupMock.mockImplementation(store.lookup);
    recordCompletedStrictMock.mockImplementation(store.recordCompletedStrict);
    try {
      const ds = makeDs();
      ds.session.cliId = 'codex';
      ds.chatId = ds.session.chatId = 'http_async_fixture';
      const ids = ['trg_member', 'trg_second', 'trg_host', 'trg_other'];
      ids.forEach((id, i) => store.recordPending(ds.session.sessionId, id, i, ds.larkAppId));
      ds.idempotentAsyncTurns = new Map(ids.map(key => [key, {
        key, kind: 'turn', ownerLarkAppId: ds.larkAppId, workerGeneration: 1,
      }]));
      ds.asyncTriggerResults = new Map(ids.map(id => [id, { status: 'pending' as const, createdAt: Date.now() }]));
      __testOnly_setupWorkerHandlers(ds, ds.worker as any);
      const final = () => (ds.worker as any).emit('message', {
        type: 'final_output', sessionId: ds.session.sessionId, turnId: 'trg_host', lastUuid: 'trg_host', content: 'only answer',
        ...(kind === 'late transcript' ? {} : { gatewayMergedTurnIds: ids.slice(0, 2) }),
      });
      if (kind === 'interrupted' || kind === 'failed') {
        if (kind === 'interrupted') store.recordInterruptedStrict(ds.session.sessionId, 'trg_host', Date.now(), ds.larkAppId);
        else store.recordTerminalFailureStrict(ds.session.sessionId, 'trg_host', Date.now(), ds.larkAppId, 'worker_failed');
        ds.asyncTriggerResults.get('trg_host')!.status = kind;
        ds.idempotentAsyncTurns.delete('trg_host');
        final();
        await vi.waitFor(() => expect([...ds.idempotentAsyncTurns!.keys()]).toEqual(['trg_other']));
        for (const id of ids.slice(0, 3)) {
          expect(store.lookupStrict(ds.session.sessionId, id)?.result.status).toBe(kind);
          expect(ds.asyncTriggerResults.get(id)?.status).toBe(kind);
        }
        return;
      }
      if (kind === 'transcript' || kind === 'no opt-in') {
        final();
        await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('trg_host')?.status).toBe('completed'));
        // A crash here loses the terminal. The answer alone must carry its
        // group to disk and retire those exact worker-exit entries.
        if (kind === 'transcript') {
          for (const id of ids.slice(0, 2)) {
            expect(store.lookupGatewayAbsorption(ds.session.sessionId, ds.larkAppId, id)?.output.content).toBe('only answer');
            expect(ds.asyncTriggerResults.get(id)?.status).toBe('completed');
          }
          expect([...ds.idempotentAsyncTurns.keys()]).toEqual(['trg_other']);
        }
      }
      (ds.worker as any).emit('message', terminalMsg('trg_host', {
        absorbedTurnIds: ids.slice(0, 2),
        ...(kind === 'nothing_to_send' || kind === 'explicit_final_delivered' ? { outputDisposition: kind } : {}),
      }));
      if (kind === 'no opt-in') {
        // The normal live grouping still runs, even with a mixed-version
        // worker. It must not close a different HTTP request on disk.
        await vi.waitFor(() => expect(absorbedHostForTurn(ds, 'trg_member')?.hostTurnId).toBe('trg_host'));
        expect(ds.asyncTriggerResults!.get('trg_member')?.status).toBe('pending');
        expect(store.lookupStrict(ds.session.sessionId, 'trg_member')?.result.status).toBe('pending');
        expect(store.lookupStrict(ds.session.sessionId, 'trg_host')?.result.absorbedTurnIds).toBeUndefined();
        return;
      }
      if (kind === 'late transcript') {
        await vi.waitFor(() => expect(store.lookupStrict(ds.session.sessionId, 'trg_host')?.result.absorbedTurnIds).toEqual(ids.slice(0, 2)));
        expect(store.lookupStrict(ds.session.sessionId, 'trg_member')?.result.status).toBe('pending');
        final();
      }
      await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('trg_second')).toMatchObject({ status: 'completed', content: '' }));
      expect(absorbedHostForTurn(ds, 'trg_member')?.hostTurnId).toBe('trg_host');
      for (const id of ids.slice(0, 2)) {
        expect(store.lookupStrict(ds.session.sessionId, id)?.result).toMatchObject({
          status: 'completed', content: '', absorbedIntoTurnId: 'trg_host',
        });
        expect(store.lookupGatewayAbsorption(ds.session.sessionId, ds.larkAppId, id)).toEqual({
          absorbedIntoTurnId: 'trg_host', output: { content: kind.includes('transcript') ? 'only answer' : '' },
        });
      }
      expect(ds.asyncTriggerResults.get('trg_host')?.status).toBe('completed');
      expect(ds.asyncTriggerResults.get('trg_other')?.status).toBe('pending');
      expect(sessionReplyMock).not.toHaveBeenCalled();
    } finally {
      config.session.dataDir = originalDir;
      rmSync(dir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it('does NOT settle on a bare completed terminal (no disposition) — the RPC-hydration-timeout case', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-bare', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-bare', { ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1 } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // Bare completed: no outputDisposition. A real answer may still be materializing.
    (ds.worker as any).emit('message', terminalMsg('turn-bare'));

    // Give the async IPC handler a tick to run.
    await new Promise(r => setTimeout(r, 20));
    const r = ds.asyncTriggerResults!.get('turn-bare')!;
    expect(r.status).toBe('pending');          // untouched — must not fabricate empty output
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(ds.idempotentAsyncTurns!.get('turn-bare')).toBeDefined(); // convergence entry intact
  });

  it.each(['codex', 'traex', 'claude-code'])('settles %s failed fallback as failure, never completed text', async cliId => {
    const ds = makeDs(); ds.session.cliId = cliId;
    ds.asyncTriggerResults = new Map([['failure', { status: 'pending' } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId, turnId: 'failure', lastUuid: 'failure',
      content: 'redacted diagnostic', turnFailed: true, turnFailureCode: 'codex_quota_exceeded',
    });
    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('failure')?.status).toBe('failed'));
    expect(recordTerminalFailureStrictMock).toHaveBeenCalledWith(ds.session.sessionId, 'failure', expect.any(Number), 'app_test', 'codex_quota_exceeded');
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(ds.failedIdleTurnId).toBe('failure');
    (ds.worker as any).emit('message', { type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'failure', lastUuid: 'late-output', content: 'late output' });
    await Promise.resolve();
    expect(ds.asyncTriggerResults!.get('failure')?.status).toBe('failed');
    expect(recordCompletedMock).not.toHaveBeenCalled();
  });

  it('keeps a failed result closed after its in-process terminal tombstone is evicted', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['old-failure', { status: 'pending' } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', terminalMsg('old-failure', { status: 'failed', errorCode: 'provider_unexpected_eof' }));
    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('old-failure')?.status).toBe('failed'));
    for (let index = 0; index < 256; index++) {
      const turnId = `later-${index}`;
      ds.asyncTriggerResults.set(turnId, { status: 'pending' } as any);
      (ds.worker as any).emit('message', terminalMsg(turnId, { status: 'failed', errorCode: 'provider_unexpected_eof' }));
    }
    await vi.waitFor(() => expect(ds.settledHttpTerminalTurns?.size).toBe(256));
    expect(ds.settledHttpTerminalTurns?.has('old-failure')).toBe(false);
    (ds.worker as any).emit('message', { type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'old-failure', lastUuid: 'late-after-eviction', content: 'must never become a successful answer' });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ds.asyncTriggerResults.get('old-failure')).toMatchObject({ status: 'failed', terminalErrorCode: 'provider_unexpected_eof' });
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('retains failure semantics for an older worker without a structured failure code', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['legacy-failure', { status: 'pending' } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId, turnId: 'legacy-failure',
      lastUuid: 'legacy-failure', content: 'diagnostic', turnFailed: true,
    });
    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('legacy-failure')?.status).toBe('failed'));
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(recordTerminalFailureStrictMock).toHaveBeenCalledWith(
      ds.session.sessionId, 'legacy-failure', expect.any(Number), 'app_test', 'worker_turn_failed',
    );
  });

  it('rejects wait-mode failed fallback without returning a successful response', async () => {
    const ds = makeDs(); const resolve = vi.fn(), reject = vi.fn();
    ds.pendingWaitPromises = new Map([['failure', { resolve, reject }]]);
    ds.currentTurnId = 'newer'; ds.replyCardRunningTurnId = 'newer';
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', { type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'failure', lastUuid: 'failure', content: 'diagnostic', turnFailed: true, turnFailureCode: 'codex_connection_failed' });
    await vi.waitFor(() => expect(reject).toHaveBeenCalled());
    expect(resolve).not.toHaveBeenCalled(); expect(ds.failedIdleTurnId).toBeUndefined();
  });

  it.each([0, 1, 2])('does not leak late output after rejecting an HTTP waiter (%s delayed input ACKs)', async ackCount => {
    const ds = makeDs();
    ds.workerGeneration = ds.session.workerGeneration = 1;
    const reject = vi.fn();
    const sessionReply = vi.fn(async () => 'om_reply');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
    ds.pendingWaitPromises = new Map([['wait-failure', { resolve: vi.fn(), reject }]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any, undefined, 1);
    const emit = (msg: any) => (ds.worker as any).emit('message', {
      type: 'final_output', sessionId: ds.session.sessionId, turnId: 'wait-failure', ...msg,
    });
    emit({ lastUuid: 'failure', content: 'diagnostic', turnFailed: true });
    await vi.waitFor(() => expect(reject).toHaveBeenCalledOnce());
    // Codex can acknowledge after the adapter returns, while transcript output
    // has already settled this turn. An input receipt cannot reopen that result.
    for (let i = 0; i < ackCount; i++) {
      (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'wait-failure' });
    }
    emit({ lastUuid: 'late-final', content: 'late model output' });
    emit({ lastUuid: 'late-diagnostic', content: 'diagnostic', turnFailed: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(sessionReply).not.toHaveBeenCalled();
    expect(ds.failedIdleTurnId).toBe('wait-failure');

    const resolveNext = vi.fn();
    ds.pendingWaitPromises.set('next-turn', { resolve: resolveNext });
    (ds.worker as any).emit('message', { type: 'turn_input_committed', turnId: 'next-turn' });
    (ds.worker as any).emit('message', { type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'next-turn', lastUuid: 'next-output', content: 'next answer' });
    await vi.waitFor(() => expect(resolveNext).toHaveBeenCalledExactlyOnceWith('next answer'));
    expect(ds.failedIdleTurnId).toBeUndefined();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it.each(['completed', 'interrupted'])('preserves an already %s result and its idle label', async status => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['settled', { status } as any]]);
    ds.completedIdleTurnId = status === 'completed' ? 'settled' : undefined;
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', { type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'settled', lastUuid: 'late-failure', content: 'diagnostic', turnFailed: true });
    await Promise.resolve();
    expect(ds.asyncTriggerResults.get('settled')?.status).toBe(status);
    expect(ds.failedIdleTurnId).toBeUndefined();
    expect(ds.completedIdleTurnId).toBe(status === 'completed' ? 'settled' : undefined);
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
  });

  it('does not mark a card failed when durable completion won the race', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['settled', { status: 'pending' } as any]]);
    recordTerminalFailureStrictMock.mockReturnValueOnce('already_completed');
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', { type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'settled', lastUuid: 'late-failure', content: 'diagnostic', turnFailed: true });
    await vi.waitFor(() => expect(recordTerminalFailureStrictMock).toHaveBeenCalled());
    expect(ds.asyncTriggerResults.has('settled')).toBe(false);
    expect(ds.failedIdleTurnId).toBeUndefined();
  });

  it('settles native failed terminals even when no fallback text is emitted', async () => {
    const ds = makeDs(); ds.session.cliId = 'codex';
    ds.asyncTriggerResults = new Map([['native-failed', { status: 'pending' } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', terminalMsg('native-failed', { status: 'failed', errorCode: 'codex_quota_exceeded' }));
    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('native-failed')?.status).toBe('failed'));
    expect(recordCompletedMock).not.toHaveBeenCalled();
  });

  it('settles a failed terminal immediately and persists its provider code', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-failed', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([[
      'turn-failed',
      { ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1 } as any,
    ]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-failed', {
      status: 'failed', errorCode: 'provider_unexpected_eof', retryable: true,
    }));

    await vi.waitFor(() => {
      expect(ds.asyncTriggerResults!.get('turn-failed')).toMatchObject({
        status: 'failed',
        errorCode: 'trigger_failed',
        terminalErrorCode: 'provider_unexpected_eof',
      });
    });
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(recordTerminalFailureStrictMock).toHaveBeenCalledWith(
      'sid-async-settle',
      'turn-failed',
      expect.any(Number),
      'app_test',
      'provider_unexpected_eof',
    );
    expect(ds.idempotentAsyncTurns!.has('turn-failed')).toBe(false);
  });

  it('rejects an HTTP wait immediately with the structured provider failure', async () => {
    const ds = makeDs();
    ds.chatId = 'http_wait_fixture';
    const resolve = vi.fn();
    const reject = vi.fn();
    ds.pendingWaitPromises = new Map([['turn-wait', { resolve, reject }]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-wait', {
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    }));

    await vi.waitFor(() => expect(reject).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Claude turn failed: provider_server_error' }),
    ));
    expect(resolve).not.toHaveBeenCalled();
    expect(ds.pendingWaitPromises.has('turn-wait')).toBe(false);
  });

  it('does NOT clobber a final_output-completed result (pending-only guard)', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([[
      'turn-done', { status: 'completed', content: 'real answer' } as any,
    ]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-done', { outputDisposition: 'nothing_to_send' }));

    await new Promise(r => setTimeout(r, 20));
    const r = ds.asyncTriggerResults!.get('turn-done')!;
    expect(r.status).toBe('completed');
    expect(r.content).toBe('real answer');       // NOT overwritten with ''
    expect(recordCompletedMock).not.toHaveBeenCalled();
  });

  it('keeps final_output completion stronger than a later failed terminal', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([[
      'turn-output-won',
      { status: 'completed', content: 'real answer', completedAt: Date.now() } as any,
    ]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-output-won', {
      status: 'failed', errorCode: 'provider_server_error', retryable: true,
    }));

    await new Promise(r => setTimeout(r, 20));
    expect(ds.asyncTriggerResults.get('turn-output-won')).toMatchObject({
      status: 'completed',
      content: 'real answer',
    });
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
  });

  it('is a no-op for a Feishu turn (no asyncTriggerResults entry)', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map();          // Feishu turn: no async entry
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-feishu', { outputDisposition: 'nothing_to_send' }));

    await new Promise(r => setTimeout(r, 20));
    expect(ds.asyncTriggerResults!.has('turn-feishu')).toBe(false);
    expect(recordCompletedMock).not.toHaveBeenCalled();
  });

  it('settles a pending async result fail-closed on an unobserved transcript boundary', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-unobserved', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-unobserved', {
      ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1,
    } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-unobserved', {
      outputDisposition: 'boundary_unobserved',
    }));

    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('turn-unobserved')?.status).toBe('failed'));
    expect(ds.asyncTriggerResults!.get('turn-unobserved')).toMatchObject({
      status: 'failed',
      errorCode: 'trigger_failed',
      terminalErrorCode: 'turn_ended_unobserved',
    });
    // Durable persistence keeps the same fail-closed classification across restarts.
    expect(recordTerminalFailureStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'turn-unobserved', expect.any(Number), 'app_test', 'turn_ended_unobserved',
    );
    expect(recordCompletedMock).not.toHaveBeenCalled();
    // Late output may never fall through to IM for a turn settled here.
    expect(ds.settledHttpTerminalTurns?.has('turn-unobserved')).toBe(true);
    // Worker-exit convergence entry dropped (by triggerId).
    expect(ds.idempotentAsyncTurns!.get('turn-unobserved')).toBeUndefined();
  });

  it('keeps a final_output completion stronger than an unobserved boundary', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([[
      'turn-partial', { status: 'completed', content: 'partial answer' } as any,
    ]]);
    ds.idempotentAsyncTurns = new Map([['turn-partial', {
      ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1,
    } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-partial', {
      outputDisposition: 'boundary_unobserved',
    }));

    await new Promise(r => setTimeout(r, 20));
    expect(ds.asyncTriggerResults!.get('turn-partial')).toMatchObject({
      status: 'completed',
      content: 'partial answer',
    });
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
    // Known output wins, but the convergence entry is still released.
    expect(ds.idempotentAsyncTurns!.get('turn-partial')).toBeUndefined();
  });

  it('settles a durable pending trigger after the in-memory projection is gone', async () => {
    const ds = makeDs();
    ds.chatId = 'http_async_fixture';             // daemon restarted: no in-memory entry
    ds.asyncTriggerResults = new Map();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-restart', {
      outputDisposition: 'boundary_unobserved',
    }));

    await vi.waitFor(() => expect(recordTerminalFailureStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'turn-restart', expect.any(Number), 'app_test', 'turn_ended_unobserved',
    ));
    expect(recordCompletedMock).not.toHaveBeenCalled();
  });

  it('fail-closes the session and keeps the convergence stamp when the durable strict write throws', async () => {
    // EIO/ENOSPC on the durable write: the in-memory projection still fails so
    // this daemon's polling terminates, but the durable record stays `pending`.
    // Neither the projection nor the retained convergence stamp survives an
    // unclean daemon exit, so the session row itself must become durably
    // `closed`: trigger-result's closed-branch then resolves `failed` after a
    // restart instead of stranding the poller on `running`.
    const closeSession = vi.fn(async () => true);
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    } as any);
    recordTerminalFailureStrictMock.mockImplementationOnce(() => { throw new Error('EIO'); });
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-eio', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-eio', {
      ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1,
    } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-eio', {
      outputDisposition: 'boundary_unobserved',
    }));

    await vi.waitFor(() => expect(recordTerminalFailureStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'turn-eio', expect.any(Number), 'app_test', 'turn_ended_unobserved',
    ));
    // Live polling still terminates on the in-memory failed projection.
    expect(ds.asyncTriggerResults!.get('turn-eio')).toMatchObject({
      status: 'failed',
      errorCode: 'trigger_failed',
      terminalErrorCode: 'turn_ended_unobserved',
    });
    // The stamp is retained as the in-process worker-exit backstop.
    expect(ds.idempotentAsyncTurns!.has('turn-eio')).toBe(true);
    // The late-output fallthrough guard still armed despite the write failure.
    expect(ds.settledHttpTerminalTurns?.has('turn-eio')).toBe(true);
    // The durable fail-close that survives an unclean restart.
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith(ds));

    // Restart observability with the REAL resolver: while the durable trigger
    // record is still `pending`, an `open` session row resolves `running` (the
    // stranded shape), while the fail-closed `closed` row resolves `failed`.
    const persistedPending = {
      triggerId: 'turn-eio',
      result: { status: 'pending' as const, createdAt: Date.now() },
    };
    const stranded = resolveAsyncTriggerState({
      sessionId: 'sid-async-settle', liveActive: false, chatId: 'http_async_fixture',
      persisted: persistedPending, storedStatus: 'open',
    });
    expect(stranded.state).toBe('running');
    const failClosed = resolveAsyncTriggerState({
      sessionId: 'sid-async-settle', liveActive: false, chatId: 'http_async_fixture',
      persisted: persistedPending, storedStatus: 'closed',
    });
    expect(failClosed.state).toBe('failed');
    expect(failClosed.errorCode).toBe('no_output');
  });

  it('does not fail-close the session when the durable strict write succeeds', async () => {
    const closeSession = vi.fn(async () => true);
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    } as any);
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-ok', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-ok', {
      ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1,
    } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-ok', {
      outputDisposition: 'boundary_unobserved',
    }));

    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('turn-ok')?.status).toBe('failed'));
    await new Promise(r => setTimeout(r, 20));
    expect(closeSession).not.toHaveBeenCalled();
    expect(ds.idempotentAsyncTurns!.has('turn-ok')).toBe(false);
  });

  it('does not overwrite an earlier stronger failure or interrupt on an unobserved boundary', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([
      ['turn-already-failed', {
        status: 'failed', errorCode: 'trigger_failed', terminalErrorCode: 'provider_server_error',
      } as any],
      ['turn-interrupted', { status: 'interrupted', interruptedAt: Date.now() } as any],
    ]);
    ds.idempotentAsyncTurns = new Map([
      ['turn-already-failed', { ownerLarkAppId: 'app_test', key: 'k1', kind: 'turn', workerGeneration: 1 } as any],
    ]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-already-failed', {
      outputDisposition: 'boundary_unobserved',
    }));
    (ds.worker as any).emit('message', terminalMsg('turn-interrupted', {
      outputDisposition: 'boundary_unobserved',
    }));

    await new Promise(r => setTimeout(r, 20));
    expect(ds.asyncTriggerResults!.get('turn-already-failed')).toMatchObject({
      status: 'failed',
      terminalErrorCode: 'provider_server_error',
    });
    expect(ds.asyncTriggerResults!.get('turn-interrupted')).toMatchObject({
      status: 'interrupted',
    });
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
    // Do not drop any convergence stamp retained by the earlier failure.
    expect(ds.idempotentAsyncTurns!.has('turn-already-failed')).toBe(true);
  });

  it('rejects a Wait Mode HTTP turn fail-closed on an unobserved boundary', async () => {
    const ds = makeDs();
    ds.chatId = 'http_wait_fixture';
    const resolve = vi.fn();
    const reject = vi.fn();
    ds.pendingWaitPromises = new Map([['turn-wait-unobserved', { resolve, reject }]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-wait-unobserved', {
      outputDisposition: 'boundary_unobserved',
    }));

    await vi.waitFor(() => expect(reject).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'Worker turn failed: turn_ended_unobserved' }),
    ));
    expect(resolve).not.toHaveBeenCalled();
    expect(ds.pendingWaitPromises.has('turn-wait-unobserved')).toBe(false);
    expect(ds.settledHttpTerminalTurns?.has('turn-wait-unobserved')).toBe(true);
  });

  it('ignores synthesised local and scheduled turns on restarted virtual http_async sessions', async () => {
    const ds = makeDs();
    ds.chatId = 'headless_hl_fixture';
    ds.asyncTriggerResults = new Map();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('local-synthetic-1', {
      outputDisposition: 'boundary_unobserved',
    }));
    (ds.worker as any).emit('message', terminalMsg('scheduled-synthetic-1', {
      outputDisposition: 'boundary_unobserved',
    }));

    await new Promise(r => setTimeout(r, 20));
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
  });

  it('settles an async trigger completed-empty when the answer was explicitly delivered over IM', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-im', { status: 'pending', createdAt: Date.now() } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-im', {
      ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1,
    } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-im', {
      outputDisposition: 'explicit_final_delivered',
    }));

    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('turn-im')?.status).toBe('completed'));
    expect(ds.asyncTriggerResults!.get('turn-im')).toMatchObject({
      status: 'completed',
      content: '',
    });
    // STRICT throwing API: a lost durable write must be observable, unlike the
    // best-effort recordCompleted that swallows disk errors.
    expect(recordCompletedStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'turn-im', '', expect.any(Number), 'app_test',
    );
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
    // Convergence stamp released after the durable completion landed.
    expect(ds.idempotentAsyncTurns!.has('turn-im')).toBe(false);
    // The late-output guard is armed, and the turn is not failed.
    expect(ds.settledHttpTerminalTurns?.has('turn-im')).toBe(true);
  });

  it('resolves a Wait Mode turn (empty content) on explicit IM delivery instead of waiting for timeout', async () => {
    const ds = makeDs();
    let settled: unknown;
    ds.pendingWaitPromises = new Map([['turn-wait', {
      createdAt: Date.now(),
      resolve: (text: string) => { settled = { resolved: text }; },
      reject: (err: Error) => { settled = { rejected: err.message }; },
    } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-wait', {
      outputDisposition: 'explicit_final_delivered',
    }));

    await vi.waitFor(() => expect(settled).toBeDefined());
    expect(settled).toEqual({ resolved: '' });
    expect(ds.pendingWaitPromises!.has('turn-wait')).toBe(false);
  });

  it('releases the stamp only when the durable record is already terminal on explicit IM delivery', async () => {
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([
      ['turn-durable-failed', { status: 'failed', errorCode: 'trigger_failed', terminalErrorCode: 'provider_x' } as any],
    ]);
    ds.idempotentAsyncTurns = new Map([['turn-durable-failed', {
      ownerLarkAppId: 'app_test', key: 'k1', kind: 'turn', workerGeneration: 1,
    } as any]]);
    // The durable record already carries the earlier failure: durable proof
    // backs the in-memory terminality, so the stamp is safe to release.
    lookupMock.mockReturnValue({
      result: { status: 'failed', errorCode: 'trigger_failed', reason: 'turn_terminal' },
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-durable-failed', {
      outputDisposition: 'explicit_final_delivered',
    }));
    await new Promise(r => setTimeout(r, 30));

    expect(ds.asyncTriggerResults!.get('turn-durable-failed')).toMatchObject({
      status: 'failed', terminalErrorCode: 'provider_x',
    });
    expect(recordCompletedStrictMock).not.toHaveBeenCalled();
    expect(ds.idempotentAsyncTurns!.has('turn-durable-failed')).toBe(false);
  });

  it('retains the stamp and fail-closes when an in-memory terminal has no durable proof', async () => {
    // Round-6 issue 2: in-memory failed/interrupted is NOT durable proof. If the
    // strict write for that earlier terminal failed, the durable record stays
    // `pending`; deleting the stamp here would leave an uncleanly restarted
    // daemon with no backstop and the poller would resolve `running`.
    const closeSession = vi.fn(async () => true);
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    } as any);
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([
      ['turn-orphan', { status: 'failed', errorCode: 'trigger_failed', terminalErrorCode: 'provider_x' } as any],
    ]);
    ds.idempotentAsyncTurns = new Map([['turn-orphan', {
      ownerLarkAppId: 'app_test', key: 'k2', kind: 'turn', workerGeneration: 1,
    } as any]]);
    // Durable record is still pending — the earlier failure was never persisted.
    lookupMock.mockReturnValue({ result: { status: 'pending' } });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-orphan', {
      outputDisposition: 'explicit_final_delivered',
    }));

    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith(ds));
    // In-memory terminality is preserved, but the convergence backstop survives.
    expect(ds.asyncTriggerResults!.get('turn-orphan')?.status).toBe('failed');
    expect(ds.idempotentAsyncTurns!.has('turn-orphan')).toBe(true);
    expect(recordCompletedStrictMock).not.toHaveBeenCalled();
    // A restarted resolver against the fail-closed row returns failed, not running.
    const restarted = resolveAsyncTriggerState({
      sessionId: 'sid-async-settle', liveActive: false, chatId: 'http_async_fixture',
      persisted: { triggerId: 'turn-orphan', result: { status: 'pending' as const, createdAt: 1 } },
      storedStatus: 'closed',
    });
    expect(restarted.state).toBe('failed');
  });

  it('ignores synthesised local/scheduled turns for explicit IM delivery on restarted virtual sessions', async () => {
    const ds = makeDs();
    ds.chatId = 'http_async_fixture';
    ds.asyncTriggerResults = new Map();
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('local-headless-1', {
      outputDisposition: 'explicit_final_delivered',
    }));
    (ds.worker as any).emit('message', terminalMsg('scheduled-hidden-1', {
      outputDisposition: 'explicit_final_delivered',
    }));

    await new Promise(r => setTimeout(r, 20));
    expect(recordCompletedStrictMock).not.toHaveBeenCalled();
  });

  it('fail-closes the session when the explicit-delivery durable strict completion write throws', async () => {
    const closeSession = vi.fn(async () => true);
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession,
    } as any);
    recordCompletedStrictMock.mockImplementationOnce(() => { throw new Error('EIO'); });
    const ds = makeDs();
    ds.asyncTriggerResults = new Map([['turn-eio-im', { status: 'pending' } as any]]);
    ds.idempotentAsyncTurns = new Map([['turn-eio-im', {
      ownerLarkAppId: 'app_test', key: 'k', kind: 'turn', workerGeneration: 1,
    } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('turn-eio-im', {
      outputDisposition: 'explicit_final_delivered',
    }));

    await vi.waitFor(() => expect(recordCompletedStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'turn-eio-im', '', expect.any(Number), 'app_test',
    ));
    await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith(ds));
    // In-memory projection still completes for this daemon's pollers.
    expect(ds.asyncTriggerResults!.get('turn-eio-im')?.status).toBe('completed');
    // The convergence stamp is retained as the worker-exit/boot backstop.
    expect(ds.idempotentAsyncTurns!.has('turn-eio-im')).toBe(true);
  });
});

describe('a failed terminal\'s raw error and screen tail (daemon turn_terminal handler)', () => {
  beforeEach(() => {
    recordTerminalFailureStrictMock.mockClear();
    recordTerminalFailureStrictMock.mockReturnValue('written_failed');
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
  });
  afterEach(() => { vi.clearAllMocks(); });

  /** The session of the last settle(), for terminals that follow it. */
  let settled: DaemonSession | undefined;

  async function settle(extra: Partial<Extract<WorkerToDaemon, { type: 'turn_terminal' }>>, cliId = 'claude-code') {
    const ds = makeDs(); ds.session.cliId = cliId;
    settled = ds;
    ds.asyncTriggerResults = new Map([['t-diag', { status: 'pending' } as any]]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);
    (ds.worker as any).emit('message', terminalMsg('t-diag', { status: 'failed', errorCode: 'provider_permission_denied', ...extra }));
    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('t-diag')?.status).toBe('failed'));
    return ds.asyncTriggerResults!.get('t-diag')!;
  }

  it('keeps both on the in-memory result, masked again (an older worker may not have), never in the durable record', async () => {
    const result = await settle({
      errorDetail: 'Access denied for model x; Authorization: Bearer abcdefghij0123456789',
      screenTail: '$ claude\n  ⎿  API Error: 403 api_key=zyxwvut98765 Access denied for model x\n❯',
    });
    expect(result.terminalErrorDetail).toContain('Access denied for model x');
    expect(result.terminalScreenTail).toContain('Access denied for model x');
    expect(JSON.stringify(result)).not.toMatch(/abcdefghij0123456789|zyxwvut98765/);
    expect(recordTerminalFailureStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 't-diag', expect.any(Number), 'app_test', 'provider_permission_denied');
  });

  it('a CLI with no error text leaves only the screen tail', async () => {
    const result = await settle({ errorCode: 'grok_turn_error', screenTail: 'grok> request failed: upstream 502' }, 'grok');
    expect(result.terminalErrorDetail).toBeUndefined();
    expect(result.terminalScreenTail).toBe('grok> request failed: upstream 502');
  });

  it('an older worker\'s terminal (neither field) settles exactly as before', async () => {
    const result = await settle({});
    expect(result).toMatchObject({ status: 'failed', errorCode: 'trigger_failed', terminalErrorCode: 'provider_permission_denied' });
    expect('terminalErrorDetail' in result).toBe(false);
    expect('terminalScreenTail' in result).toBe(false);
  });

  it('a later terminal of the turn (another attempt) brings its own text, or none — never its code under the earlier one\'s', async () => {
    const result = await settle({
      status: 'ambiguous', errorCode: 'write_input_threw', dispatchAttempt: 1,
      errorDetail: 'ATTEMPT-1 DETAIL', screenTail: 'ATTEMPT-1 SCREEN',
    });
    expect(result).toMatchObject({ terminalErrorDetail: 'ATTEMPT-1 DETAIL', terminalScreenTail: 'ATTEMPT-1 SCREEN' });
    const ds = settled!;

    // The next attempt fails with no provider text and no screen.
    (ds.worker as any).emit('message', terminalMsg('t-diag', { status: 'failed', errorCode: 'provider_server_error', dispatchAttempt: 2 }));
    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('t-diag')?.terminalErrorCode).toBe('provider_server_error'));
    const second = ds.asyncTriggerResults!.get('t-diag')!;
    expect('terminalErrorDetail' in second).toBe(false);
    expect('terminalScreenTail' in second).toBe(false);

    // One that has only a screen brings the screen, and still no stale text.
    (ds.worker as any).emit('message', terminalMsg('t-diag', {
      status: 'failed', errorCode: 'provider_rate_limited', dispatchAttempt: 3, screenTail: 'ATTEMPT-3 SCREEN',
    }));
    await vi.waitFor(() => expect(ds.asyncTriggerResults!.get('t-diag')?.terminalErrorCode).toBe('provider_rate_limited'));
    const third = ds.asyncTriggerResults!.get('t-diag')!;
    expect(third.terminalScreenTail).toBe('ATTEMPT-3 SCREEN');
    expect('terminalErrorDetail' in third).toBe(false);
  });
});

describe('folded HTTP merged-turn fanout settlement (PR #4444 R1 blocker)', () => {
  beforeEach(() => {
    recordCompletedMock.mockClear();
    recordCompletedStrictMock.mockClear();
    recordCompletedStrictMock.mockReturnValue('completed');
    recordTerminalFailureStrictMock.mockClear();
    recordTerminalFailureStrictMock.mockReturnValue('written_failed');
    lookupMock.mockReset();
    lookupStrictMock.mockReset();
    initWorkerPool({
      sessionReply: sessionReplyMock,
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    } as any);
  });
  afterEach(() => { vi.clearAllMocks(); });

  const finalOutputMsg = (turnId: string, content: string, lastUuid = 'a-shared'): Extract<WorkerToDaemon, { type: 'final_output' }> => ({
    type: 'final_output',
    sessionId: 'sid-async-settle',
    turnId,
    content,
    lastUuid,
  });

  const tick = () => new Promise(resolve => setTimeout(resolve, 10));

  it('settles both the host and a folded async member trigger with the shared answer', async () => {
    const ds = makeDs();
    ds.session.chatId = 'http_async_fixture';
    ds.chatId = 'http_async_fixture';
    ds.asyncTriggerResults = new Map([
      ['trg_host', { status: 'pending', createdAt: Date.now() } as any],
      ['trg_B', { status: 'pending', createdAt: Date.now() } as any],
    ]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    // Host's own shared final, then its bare terminal.
    (ds.worker as any).emit('message', finalOutputMsg('trg_host', 'shared answer'));
    await tick();
    (ds.worker as any).emit('message', terminalMsg('trg_host'));
    await tick();
    // Fixed worker fans the same content to the folded member with a
    // member-scoped dedupe token BEFORE its bare terminal.
    (ds.worker as any).emit('message', finalOutputMsg('trg_B', 'shared answer', 'a-shared#http-fanout:trg_B'));
    await tick();
    (ds.worker as any).emit('message', terminalMsg('trg_B'));

    await vi.waitFor(() => {
      expect(ds.asyncTriggerResults!.get('trg_B')).toMatchObject({
        status: 'completed', content: 'shared answer',
      });
    });
    expect(ds.asyncTriggerResults!.get('trg_host')).toMatchObject({
      status: 'completed', content: 'shared answer',
    });
    const memberStrictCalls = recordCompletedStrictMock.mock.calls.filter(call => call[1] === 'trg_B');
    expect(memberStrictCalls).toHaveLength(1);
    expect(memberStrictCalls[0][2]).toBe('shared answer');
    // The folded member must never be persisted as turn_ended_unobserved.
    expect(recordTerminalFailureStrictMock.mock.calls.filter(call => call[1] === 'trg_B')).toEqual([]);
  });

  it('resolves a folded http_wait member promise with the shared answer instead of rejecting', async () => {
    const ds = makeDs();
    ds.session.chatId = 'http_wait_fixture';
    ds.chatId = 'http_wait_fixture';
    const resolveMember = vi.fn();
    const rejectMember = vi.fn();
    ds.pendingWaitPromises = new Map([
      ['trg_wait_B', { resolve: resolveMember, reject: rejectMember } as any],
    ]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message',
      finalOutputMsg('trg_wait_B', 'shared answer', 'a-shared#http-fanout:trg_wait_B'));

    await vi.waitFor(() => expect(resolveMember).toHaveBeenCalledWith('shared answer'));
    expect(rejectMember).not.toHaveBeenCalled();
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
  });

  it('discards a shared answer after the folded HTTP wait closes instead of routing it to IM', async () => {
    const ds = makeDs();
    ds.session.chatId = ds.chatId = 'http_wait_fixture';
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', {
      ...finalOutputMsg('trg_expired', 'shared answer', 'a-shared#http-fanout:trg_expired'),
      httpOnly: true,
      persistAckRequestId: 'expired-fold-final',
    } satisfies WorkerToDaemon);
    await vi.waitFor(() => expect(ds.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'final_output_persisted', requestId: 'expired-fold-final', ok: true,
    })));
    expect(sessionReplyMock).not.toHaveBeenCalled();
    expect(recordCompletedStrictMock).not.toHaveBeenCalled();
  });

  it('settles a folded async member nothing_to_send terminal completed-empty', async () => {
    const ds = makeDs();
    ds.session.chatId = ds.chatId = 'http_async_fixture';
    ds.asyncTriggerResults = new Map([
      ['trg_silent_B', { status: 'pending', createdAt: Date.now() } as any],
    ]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('trg_silent_B', { outputDisposition: 'nothing_to_send' }));

    await vi.waitFor(() => {
      expect(ds.asyncTriggerResults!.get('trg_silent_B')).toMatchObject({
        status: 'completed', content: '',
      });
    });
    // #4284: the pending nothing_to_send settlement now goes through the strict
    // persistence contract (persistDerivedAsyncCompletion), not best-effort recordCompleted.
    expect(recordCompletedStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'trg_silent_B', '', expect.any(Number), 'app_test',
    );
    expect(recordCompletedMock).not.toHaveBeenCalled();
    expect(recordTerminalFailureStrictMock.mock.calls.filter(call => call[1] === 'trg_silent_B')).toEqual([]);
  });

  it('resolves a folded http_wait member nothing_to_send terminal with empty content', async () => {
    const ds = makeDs();
    ds.session.chatId = ds.chatId = 'http_wait_fixture';
    const resolveMember = vi.fn();
    const rejectMember = vi.fn();
    ds.pendingWaitPromises = new Map([
      ['trg_silent_wait_B', { resolve: resolveMember, reject: rejectMember } as any],
    ]);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('trg_silent_wait_B', { outputDisposition: 'nothing_to_send' }));

    await vi.waitFor(() => expect(resolveMember).toHaveBeenCalledWith(''));
    expect(rejectMember).not.toHaveBeenCalled();
    expect(ds.pendingWaitPromises!.has('trg_silent_wait_B')).toBe(false);
    expect(recordTerminalFailureStrictMock).not.toHaveBeenCalled();
  });

  it('durably settles a nothing_to_send member after daemon restart with no in-memory projection', async () => {
    const ds = makeDs();
    ds.session.chatId = ds.chatId = 'http_async_fixture';
    // Post-restart state: the in-memory projection Map is empty while the
    // durable async-trigger store still holds the pending row (recordPending
    // at dispatch). The nothing_to_send terminal must still write a strict
    // completed-empty terminal, otherwise the poller keeps returning running.
    ds.asyncTriggerResults = new Map();
    lookupStrictMock.mockReturnValue({
      triggerId: 'trg_silent_restart_B',
      result: { status: 'pending' },
      ownerLarkAppId: 'app_test',
    });
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg('trg_silent_restart_B', { outputDisposition: 'nothing_to_send' }));

    await vi.waitFor(() => expect(recordCompletedStrictMock).toHaveBeenCalledWith(
      'sid-async-settle', 'trg_silent_restart_B', '', expect.any(Number), 'app_test',
    ));
    expect(recordTerminalFailureStrictMock.mock.calls.filter(call => call[1] === 'trg_silent_restart_B')).toEqual([]);
  });

  it.each([
    ['scheduled-synthetic-r6', 'scheduled-'],
    ['local-synthetic-r6', 'local-'],
    ['trg-unknown-r6', 'trg-'],
  ])('does not fabricate a completed result for a non-pending/unknown turn %s', async turnId => {
    const ds = makeDs();
    ds.session.chatId = ds.chatId = 'http_async_fixture';
    ds.asyncTriggerResults = new Map();
    // Durable store has no such trigger (or the id is a synthetic local/scheduled
    // turn that never owned an HTTP trigger).
    lookupStrictMock.mockReturnValue(undefined);
    __testOnly_setupWorkerHandlers(ds, ds.worker as any);

    (ds.worker as any).emit('message', terminalMsg(turnId, { outputDisposition: 'nothing_to_send' }));
    await new Promise(resolve => setTimeout(resolve, 60));

    expect(recordCompletedStrictMock.mock.calls.filter(call => call[1] === turnId)).toEqual([]);
    expect(recordCompletedMock.mock.calls.filter(call => call[1] === turnId)).toEqual([]);
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });
});
