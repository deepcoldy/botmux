/**
 * Integration coverage for the daemon's limited-edge handoff wiring.
 *
 * Run: bun x vitest run --project unit test/quota-fallback-worker.test.ts
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveCurrent: vi.fn(),
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  replyMessage: vi.fn(async () => 'om_reply'),
}));

const lifecycleHooks = vi.hoisted(() => vi.fn());
const recoveryTerminals = vi.hoisted(() => vi.fn());
vi.mock('../src/services/session-lifecycle-hooks.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/session-lifecycle-hooks.js')>();
  return {
    ...actual,
    emitSessionLifecycleHook: (...args: Parameters<typeof actual.emitSessionLifecycleHook>) => {
      lifecycleHooks(args[1], args[2]);
      return actual.emitSessionLifecycleHook(...args);
    },
  };
});

vi.mock('../src/services/ordinary-turn-recovery.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/ordinary-turn-recovery.js')>();
  return {
    ...actual,
    handleOrdinaryTurnRecoveryTerminal: (...args: Parameters<typeof actual.handleOrdinaryTurnRecoveryTerminal>) => {
      recoveryTerminals((args[1] as { turnId?: string }).turnId);
      return actual.handleOrdinaryTurnRecoveryTerminal(...args);
    },
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    resolveCurrentChatBotOpenIdsByLarkAppIds: mocks.resolveCurrent,
    updateMessage: mocks.updateMessage,
    deleteMessage: mocks.deleteMessage,
    replyMessage: mocks.replyMessage,
  };
});

import { registerBot } from '../src/bot-registry.js';
import {
  __testOnly_setupWorkerHandlers,
  clearUsageLimitState,
  initWorkerPool,
  interruptCodexAppTurn,
  interruptExactWorkerTurn,
  sendWorkerSessionInput,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { handleCommand } from '../src/core/command-handler.js';
import { handleCardAction, noteCardStopBeforeAdmission } from '../src/im/lark/card-handler.js';
import { __testOnly_activeSessions as daemonActiveSessions, __testOnly_handleThreadReply as daemonHandleThreadReply } from '../src/daemon.js';
import { t } from '../src/i18n/index.js';
import { resolveSessionReplyTarget } from '../src/core/reply-target.js';
import { armSilentScheduledTurn } from '../src/core/silent-schedule-turns.js';
import type { CliUsageLimitState } from '../src/utils/cli-usage-limit.js';
import { __testOnly_resetQuotaFallbackEvents } from '../src/services/quota-fallback.js';
import { startQuotaFallbackChainSwitch } from '../src/core/quota-fallback-chain-switch.js';
import { withBotTurnAdmission, withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { replyCardKey } from '../src/core/turn-reply-card.js';
import { config } from '../src/config.js';
import { buildInitialCollabGate, writeCollabGate } from '../src/services/collab-gate-store.js';
import { placeCollabGroupInit } from '../src/services/collab-init-store.js';
import { collabCreatorAdmissionOperationId, collabSourceKey } from '../src/services/collab-group-config.js';
import { checkCollabGateAdmission } from '../src/core/collab-gate-admission.js';

const SOURCE = 'cli_qfsource';
const TARGET = 'cli_qftarget';
const TURN = 'om_human_turn';
const HUMAN = 'ou_human';
const TARGET_OPEN_ID = 'ou_backup';

function limit(kind: 'usage' | 'rate' = 'rate'): CliUsageLimitState {
  return {
    limited: true,
    kind,
    retryAtMs: Date.now() + 60_000,
    retryLabel: '5 min',
    retryReady: false,
  };
}

function fakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn();
  worker.pid = 4242;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  const session: any = {
    sessionId: `sess-${Math.random().toString(36).slice(2)}`,
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    status: 'active',
    ownerOpenId: 'ou_owner',
    backendType: 'tmux',
    replyTargets: {
      [TURN]: {
        senderOpenId: HUMAN,
        participants: [{ openId: HUMAN, isBot: false }],
        updatedAt: new Date().toISOString(),
      },
    },
  };
  return {
    session,
    larkAppId: SOURCE,
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'chat',
    currentTurnId: TURN,
    ...overrides,
  } as unknown as DaemonSession;
}

function setup(sessionReply: ReturnType<typeof vi.fn>): void {
  initWorkerPool({
    sessionReply,
    getSessionWorkingDir: () => '/repo',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0));
}

function fallbackReplies(sessionReply: ReturnType<typeof vi.fn>) {
  return sessionReply.mock.calls.filter(call => String(call[1]).includes(TARGET_OPEN_ID));
}

describe('daemon quota fallback handoff', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    __testOnly_resetQuotaFallbackEvents();
    process.env.SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-quota-fallback-'));
    sessionStore.init(SOURCE);
    registerBot({
      larkAppId: SOURCE,
      larkAppSecret: 'source-secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      disableStreamingCard: true,
      quotaFallbackBot: {
        enabled: true,
        targetAppId: TARGET,
        kinds: ['usage', 'rate'],
        message: 'Fixed daemon handoff.',
      },
    });
    registerBot({
      larkAppId: TARGET,
      larkAppSecret: 'target-secret',
      cliId: 'codex',
      allowedUsers: ['ou_owner'],
    });
    mocks.resolveCurrent.mockResolvedValue({
      ok: true,
      mappings: [{ larkAppId: TARGET, subjectOpenId: TARGET_OPEN_ID }],
    });
    mocks.updateMessage.mockResolvedValue('ok');
    mocks.deleteMessage.mockResolvedValue('ok');
  });

  it.each(['lark', 'http_wait', 'http_async', 'doc_comment'] as const)(
    'routes Codex App terminal fallback according to the accepted %s sink', async deliverySink => {
      const sessionReply = vi.fn(async () => 'om_out');
      setup(sessionReply);
      const worker = fakeWorker();
      const ds = makeDs({ worker, workerPort: 9999, lastCliInputTurnId: TURN });
      ds.session.cliId = 'codex-app';
      ds.session.codexAppDispatchLedger = [
        { dispatchId: 'dispatch-rate', turnId: TURN, content: 'check', state: 'prepared', deliverySink },
      ];
      __testOnly_setupWorkerHandlers(ds, worker);
      worker.emit('message', { type: 'screen_update', content: '', status: 'limited', turnId: TURN,
        structuredNativeGatewayLimit: true, usageLimit: { ...limit(), source: 'codex-app-terminal' } });
      await flush();
      expect(fallbackReplies(sessionReply)).toHaveLength(deliverySink === 'lark' ? 1 : 0);
    },
  );

  it.each(['current', 'old-attempt', 'missing-attempt', 'steered', 'wrong-steer-dispatch'] as const)(
    'requires exact Codex App limit ownership (%s)', async scenario => {
      const sessionReply = vi.fn(async () => 'om_out');
      setup(sessionReply);
      const worker = fakeWorker();
      const ds = makeDs({ worker, workerPort: 9999,
        turnDispatchAttemptHighWater: { turnId: TURN, dispatchAttempt: 2 } });
      const steered = scenario === 'steered' || scenario === 'wrong-steer-dispatch';
      const turnId = steered ? 'om_final_steer' : TURN;
      const dispatchAttempt = scenario === 'old-attempt' ? 1 : scenario === 'missing-attempt' ? undefined : 2;
      ds.session.cliId = 'codex-app';
      ds.session.codexAppDispatchLedger = [
        { dispatchId: 'dispatch-rate', turnId, dispatchAttempt, content: 'check', state: 'prepared', deliverySink: 'lark' },
      ];
      __testOnly_setupWorkerHandlers(ds, worker);
      worker.emit('message', {
        type: 'screen_update', content: '', status: 'limited', turnId, dispatchAttempt,
        codexAppSteerDispatchId: scenario === 'steered' ? 'dispatch-rate'
          : scenario === 'wrong-steer-dispatch' ? 'old-dispatch' : undefined,
        structuredNativeGatewayLimit: true, usageLimit: { ...limit(), source: 'codex-app-terminal' },
      });
      await flush();
      const accepted = scenario === 'current' || scenario === 'steered';
      expect(ds.usageLimit?.source).toBe(accepted ? 'codex-app-terminal' : undefined);
      expect(fallbackReplies(sessionReply)).toHaveLength(accepted ? 1 : 0);
    },
  );

  it.each([
    { scope: 'chat' as const, backendType: 'pty' as const, disableStreamingCard: true },
    { scope: 'thread' as const, backendType: 'tmux' as const, disableStreamingCard: false },
  ])('sends one real mention at the original $scope landing point on $backendType', async ({ scope, backendType, disableStreamingCard }) => {
    registerBot({
      larkAppId: SOURCE,
      larkAppSecret: 'source-secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      disableStreamingCard,
      quotaFallbackBot: {
        enabled: true,
        targetAppId: TARGET,
        kinds: ['usage', 'rate'],
        message: 'Fixed daemon handoff.',
      },
    });
    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999, scope });
    ds.session.backendType = backendType;
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'screen_update',
      content: '429',
      status: 'limited',
      usageLimit: limit(),
      turnId: TURN,
    });
    await flush();

    const replies = fallbackReplies(sessionReply);
    expect(replies).toHaveLength(1);
    expect(replies[0][1]).toBe(`<at id=${TARGET_OPEN_ID}></at> Fixed daemon handoff.`);
    const expectedAnchor = scope === 'thread' ? 'om_root' : 'oc_chat';
    expect(replies[0].slice(0, 5)).toEqual([expectedAnchor, replies[0][1], 'text', SOURCE, TURN]);
    // The handoff uses daemon transport only; it never injects text back into
    // the exhausted worker/model input channel.
    expect(worker.send).not.toHaveBeenCalled();
  });

  it('notifies the owner and fallback once when a screenshot carries the first frame of a new refusal', async () => {
    vi.useFakeTimers();
    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const expiry = 6 * 60_000;
    const first = { ...limit('usage'), retryAtMs: Date.now() + expiry, relativeResetKey: `usage:${expiry}:first`,
      source: 'antigravity-error-composer' as const };
    const emitFrame = async (type: 'screen_update' | 'screenshot_uploaded', usageLimit: CliUsageLimitState, captureRevision?: number) => {
      const content = type === 'screen_update' ? { content: 'native quota' } : { imageKey: 'img_quota', captureRevision };
      for (const listener of worker.listeners('message')) {
        await listener({ type, status: 'limited', usageLimit, turnId: TURN, ...content });
      }
      await vi.advanceTimersByTimeAsync(0);
    };
    await emitFrame('screen_update', first);
    expect(fallbackReplies(sessionReply)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(expiry);
    const second = { ...first, retryLabel: '1h', retryAtMs: Date.now() + 3_600_000, relativeResetKey: 'usage:3600000:second' };
    await emitFrame('screenshot_uploaded', second, 1);
    expect(ds.usageLimit?.relativeResetKey).toBe(first.relativeResetKey);
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
    await emitFrame('screenshot_uploaded', second);
    await emitFrame('screen_update', second);
    const ownerReplies = sessionReply.mock.calls.filter(call => String(call[1]).includes('<at id=ou_owner>'));
    expect(ownerReplies).toHaveLength(2);
    expect(String(ownerReplies.at(-1)?.[1])).toContain('1h');
    expect(fallbackReplies(sessionReply)).toHaveLength(2);
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(2);
  });

  it.each(['previous', 'current', 'previous with a silent successor'])('checks the active reply topic for a valid screenshot (%s)', async source => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    const oldTopic = { rootMessageId: 'om_old_topic', turnId: TURN, updatedAt: new Date().toISOString() };
    const currentTopic = { rootMessageId: 'om_current_topic', turnId: 'om_current_turn', updatedAt: oldTopic.updatedAt };
    ds.session.replyTargets = { [TURN]: oldTopic, [currentTopic.turnId]: currentTopic };
    __testOnly_setupWorkerHandlers(ds, worker);
    const turnId = source === 'current' ? currentTopic.turnId : TURN;
    if (source !== 'current') {
      worker.emit('message', { type: 'capture_identity', revision: 1, turnId });
      await flush();
    }
    ds.currentTurnId = currentTopic.turnId;
    ds.currentReplyTarget = currentTopic;
    if (source === 'previous with a silent successor') armSilentScheduledTurn(ds, currentTopic.turnId);
    if (source === 'current') {
      worker.emit('message', { type: 'capture_identity', revision: 1, turnId });
      await flush();
    }
    worker.emit('message', {
      type: 'screenshot_uploaded', imageKey: 'img_limit', captureRevision: 1,
      status: 'limited', usageLimit: limit(), turnId,
    });
    await flush();
    expect(ds.currentImageKey).toBe('img_limit');
    if (source === 'previous with a silent successor') {
      expect(sessionReply).not.toHaveBeenCalled();
      return;
    }
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
    const notices = sessionReply.mock.calls.filter(call => call[2] === 'text');
    expect(notices).toHaveLength(2);
    expect(notices.map(call => resolveSessionReplyTarget(ds, call[4] as string))).toEqual([
      { mode: 'thread', rootMessageId: currentTopic.rootMessageId },
      { mode: 'thread', rootMessageId: currentTopic.rootMessageId },
    ]);
  });

  it('deduplicates repeated frames and a same-bot event in another session for five minutes', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const state = limit();

    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(1);

    clearUsageLimitState(ds);
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(1);

    const otherWorker = fakeWorker();
    const other = makeDs({ worker: otherWorker, workerPort: 9998 });
    __testOnly_setupWorkerHandlers(other, otherWorker);
    otherWorker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(1);
  });

  it('drops a stale async lookup after its episode clears', async () => {
    let finishFirst!: (value: {
      ok: true;
      mappings: Array<{ larkAppId: string; subjectOpenId: string }>;
    }) => void;
    const firstLookup = new Promise<{
      ok: true;
      mappings: Array<{ larkAppId: string; subjectOpenId: string }>;
    }>(resolve => { finishFirst = resolve; });
    mocks.resolveCurrent
      .mockImplementationOnce(() => firstLookup)
      .mockResolvedValue({
        ok: true,
        mappings: [{ larkAppId: TARGET, subjectOpenId: TARGET_OPEN_ID }],
      });

    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const state = limit();

    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(1);

    clearUsageLimitState(ds);
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(0);

    finishFirst({
      ok: true,
      mappings: [{ larkAppId: TARGET, subjectOpenId: TARGET_OPEN_ID }],
    });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(0);
  });

  it('allows an acyclic bot-origin handoff to a second backup', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    ds.session.replyTargets![TURN] = {
      senderOpenId: 'ou_primary_bot',
      participants: [{ openId: 'ou_primary_bot', isBot: true }],
      updatedAt: new Date().toISOString(),
    };
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit(), turnId: TURN });
    await flush();

    expect(fallbackReplies(sessionReply)).toHaveLength(1);
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(1);
  });

  it('respects the configured limit kinds', async () => {
    registerBot({
      larkAppId: SOURCE,
      larkAppSecret: 'source-secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      disableStreamingCard: true,
      quotaFallbackBot: {
        enabled: true,
        targetAppId: TARGET,
        kinds: ['usage'],
        message: 'Fixed daemon handoff.',
      },
    });
    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit('rate'), turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(0);

    clearUsageLimitState(ds);
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: 'quota', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
  });

  it('fails closed on target resolution and attempts only once after send failure', async () => {
    mocks.resolveCurrent.mockResolvedValueOnce({
      ok: false,
      error: 'subject_lark_app_not_in_chat',
      message: 'not in chat',
    });
    let failFallbackSend = false;
    const sessionReply = vi.fn(async (_anchor: string, content: string) => {
      if (failFallbackSend && content.includes(TARGET_OPEN_ID)) throw new Error('send failed');
      return 'om_reply';
    });
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const state = limit();

    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(0);
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(1);

    // Re-project an edge without clearing the episode. The daemon-wide event
    // window still forbids another resolution/send.
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(mocks.resolveCurrent).toHaveBeenCalledTimes(1);

    clearUsageLimitState(ds);
    // Advance to a later dedupe window; this branch is about send-failure
    // behavior after a fresh claim, not the five-minute suppression itself.
    __testOnly_resetQuotaFallbackEvents();
    ds.lastScreenStatus = 'working';
    failFallbackSend = true;
    mocks.resolveCurrent.mockResolvedValue({
      ok: true,
      mappings: [{ larkAppId: TARGET, subjectOpenId: TARGET_OPEN_ID }],
    });
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: state, turnId: TURN });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
  });

  it.each(['screen_update', 'screenshot_uploaded'] as const)('keeps %s quiet during daemon restore', async type => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setup(sessionReply);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999, suppressRecoveryCard: true });
    __testOnly_setupWorkerHandlers(ds, worker);

    const evidence = type === 'screen_update' ? { content: '429' } : { imageKey: 'img_quota' };
    worker.emit('message', { type, ...evidence, status: 'limited', usageLimit: limit(), turnId: TURN });
    await flush();

    expect(sessionReply).not.toHaveBeenCalled();
    expect(mocks.resolveCurrent).not.toHaveBeenCalled();
  });
});

describe('same-bot quota fallback chain wiring', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    __testOnly_resetQuotaFallbackEvents();
    process.env.SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-quota-chain-'));
    sessionStore.init(SOURCE);
    registerBot({
      larkAppId: SOURCE,
      larkAppSecret: 'source-secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      disableStreamingCard: true,
      quotaFallbackBot: { enabled: true, targetAppId: TARGET, kinds: ['usage', 'rate'], message: 'Fixed daemon handoff.' },
    });
    registerBot({ larkAppId: TARGET, larkAppSecret: 'target-secret', cliId: 'codex', allowedUsers: ['ou_owner'] });
    mocks.resolveCurrent.mockResolvedValue({ ok: true, mappings: [{ larkAppId: TARGET, subjectOpenId: TARGET_OPEN_ID }] });
  });

  function setupChain(
    sessionReply: ReturnType<typeof vi.fn>,
    startSwitch: (ds: DaemonSession, trigger: any) => boolean,
    notifyOwner?: ReturnType<typeof vi.fn>,
  ): void {
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      startQuotaFallbackChainSwitch: startSwitch,
      ...(notifyOwner ? { notifyOwner } : {}),
    } as any);
  }

  function recordTerminalFailure(ds: DaemonSession): void {
    ds.lastUserPrompt = 'interrupted task';
    ds.lastCliInput = 'interrupted task';
    ds.lastCliInputTurnId = TURN;
    ds.session.lastFailedTurn = {
      turnId: TURN, failedAt: '2026-11-24T00:00:00.000Z', status: 'failed', retryCount: 0,
      userPrompt: 'interrupted task', cliInput: 'interrupted task',
    };
  }

  it('hands a limited edge to the chain before the owner notice and backup-bot handoff', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => true);
    const notifyOwner = vi.fn(async () => {});
    setupChain(sessionReply, chain, notifyOwner);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: '429', status: 'limited', usageLimit: limit('rate'), turnId: TURN });
    await flush();

    expect(chain).toHaveBeenCalledTimes(1);
    expect(chain.mock.calls[0]![1]).toMatchObject({ kind: 'rate', transient: false, sourceTurnId: TURN, worker });
    await chain.mock.calls[0]![1].notifyOwner('x');
    expect(notifyOwner).toHaveBeenCalledWith(SOURCE, 'x');
    expect(sessionReply.mock.calls.filter(call => String(call[1]).includes('<at id=ou_owner>'))).toHaveLength(0);
    expect(fallbackReplies(sessionReply)).toHaveLength(0);
  });

  it('settles the newer limit episode when the earlier in-flight switch declines', async () => {
    vi.useFakeTimers();
    registerBot({
      larkAppId: SOURCE,
      larkAppSecret: 'source-secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      disableStreamingCard: true,
      quotaFallbackBot: { enabled: true, targetAppId: TARGET, kinds: ['usage', 'rate'], message: 'Fixed daemon handoff.' },
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }] },
    });
    const sessionReply = vi.fn(async () => 'om_reply');
    setupChain(sessionReply, startQuotaFallbackChainSwitch);
    let releaseGate!: () => void;
    const holding = withBotTurnMutation(SOURCE, () => new Promise<void>(resolve => { releaseGate = resolve; }));
    await vi.advanceTimersByTimeAsync(0);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    ds.lastUserPrompt = 'interrupted task';
    ds.lastCliInput = 'interrupted task';
    ds.lastCliInputTurnId = TURN;
    ds.activeInteractiveTurn = {
      turnId: TURN,
      caller: { requestUserOpenId: HUMAN, requestLarkAppId: SOURCE, senderType: 'user' },
      userPrompt: 'interrupted task',
    };
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: 'quota A', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.quotaFallbackChainSwitching).toBe(true);
    clearUsageLimitState(ds);
    ds.lastScreenStatus = 'working';
    worker.emit('message', { type: 'screen_update', content: '429 B', status: 'limited', usageLimit: limit('rate'), turnId: TURN });
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(5_000);
    releaseGate();
    await holding;
    await vi.advanceTimersByTimeAsync(0);
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
    expect(fallbackReplies(sessionReply)[0][4]).toBe(TURN);
  });

  it('marks a rate limit without a provider reset time as transient', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => true);
    setupChain(sessionReply, chain);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'screen_update', content: '429', status: 'limited', turnId: TURN,
      usageLimit: { ...limit('rate'), retryLabel: '5-10 min' },
    });
    await flush();

    expect(chain.mock.calls[0]![1]).toMatchObject({ kind: 'rate', transient: true });
    // No owner DM wired: the switch must see that and keep its own fallback.
    expect(chain.mock.calls[0]![1].notifyOwner).toBeUndefined();
  });

  it('passes no owner DM on a TraeX quota terminal when the daemon wired none', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => true);
    setupChain(sessionReply, chain);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: TURN,
      status: 'failed', errorCode: 'traex_usage_limit_exceeded',
    });
    await flush();

    expect(chain).toHaveBeenCalledTimes(1);
    expect(chain.mock.calls[0]![1].notifyOwner).toBeUndefined();
  });

  it('keeps the existing notice and handoff when the chain declines', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn(() => false);
    setupChain(sessionReply, chain);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: 'quota', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
    await flush();

    expect(chain).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls.filter(call => String(call[1]).includes('<at id=ou_owner>'))).toHaveLength(1);
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
  });

  it('runs the handed-back notice only while the same limit is still active', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => true);
    setupChain(sessionReply, chain);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'screen_update', content: 'quota', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
    await flush();
    const ownerNotices = () => sessionReply.mock.calls.filter(call => String(call[1]).includes('<at id=ou_owner>'));

    const { fallThrough } = chain.mock.calls[0]![1];
    clearUsageLimitState(ds);
    ds.lastScreenStatus = 'working';
    fallThrough();
    await flush();
    expect(ownerNotices()).toHaveLength(0);
    expect(fallbackReplies(sessionReply)).toHaveLength(0);

    worker.emit('message', { type: 'screen_update', content: 'quota', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
    await flush();
    chain.mock.calls.at(-1)![1].fallThrough();
    await flush();
    expect(ownerNotices()).toHaveLength(1);
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
  });

  it('cancels a waiting same-CLI retry when the user stops the turn', () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupChain(sessionReply, vi.fn(() => true));
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    const fired = vi.fn();
    ds.quotaFallbackChainRetries = { logicalTurnId: TURN, sourceTurnId: TURN, worker, attempts: 1, timer: setTimeout(fired, 60_000) };

    sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' } as any);

    expect(ds.quotaFallbackChainRetries).toBeUndefined();
  });

  it('treats a TraeX quota failure terminal as a usage limit', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => true);
    const notifyOwner = vi.fn(async () => {});
    setupChain(sessionReply, chain, notifyOwner);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: TURN,
      status: 'failed', errorCode: 'traex_usage_limit_exceeded',
    });
    await flush();

    expect(chain).toHaveBeenCalledTimes(1);
    expect(chain.mock.calls[0]![1]).toMatchObject({ kind: 'usage', sourceTurnId: TURN, worker });
    await chain.mock.calls[0]![1].notifyOwner('x');
    expect(notifyOwner).toHaveBeenCalledWith(SOURCE, 'x');
  });

  it('hands a TraeX quota terminal to the backup bot when the chain declines', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    setupChain(sessionReply, vi.fn(() => false));
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    recordTerminalFailure(ds);
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: TURN,
      status: 'failed', errorCode: 'traex_usage_limit_exceeded',
    });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
  });

  it('hands a TraeX quota terminal to the backup bot when the chain is exhausted', async () => {
    registerBot({
      larkAppId: SOURCE,
      larkAppSecret: 'source-secret',
      cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      disableStreamingCard: true,
      quotaFallbackBot: { enabled: true, targetAppId: TARGET, kinds: ['usage', 'rate'], message: 'Fixed daemon handoff.' },
      quotaFallbackChain: { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }] },
    });
    const sessionReply = vi.fn(async () => 'om_reply');
    setupChain(sessionReply, startQuotaFallbackChainSwitch);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    Object.assign(ds.session, {
      cliId: 'traex', model: 'GPT-6.1-Sol', cliSessionId: 'traex-thread-1',
      cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'traex', cliId: 'traex', model: 'GPT-6.1-Sol' },
      quotaFallback: { step: 1, cliId: 'traex', model: 'GPT-6.1-Sol' },
    });
    recordTerminalFailure(ds);
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: TURN,
      status: 'failed', errorCode: 'traex_usage_limit_exceeded',
    });
    await flush();
    expect(fallbackReplies(sessionReply)).toHaveLength(1);
  });

  function refusalTerminal(ds: DaemonSession, worker: any, extra: Record<string, unknown> = {}): void {
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: TURN,
      status: 'failed', errorCode: 'provider_invalid_request', retryable: false, safetyRefusal: true, ...extra,
    });
  }
  const interactiveReplies = (sessionReply: ReturnType<typeof vi.fn>) =>
    sessionReply.mock.calls.filter(call => (call as unknown[])[2] === 'interactive');

  function registerSource(replyCardMode: 'legacy' | 'unified'): void {
    registerBot({
      larkAppId: SOURCE, larkAppSecret: 'source-secret', cliId: 'claude-code', allowedUsers: ['ou_owner'],
      disableStreamingCard: replyCardMode === 'legacy', replyCardMode,
      quotaFallbackBot: { enabled: true, targetAppId: TARGET, kinds: ['usage', 'rate'], message: 'Fixed daemon handoff.' },
    } as any);
  }

  function refusalDs(chain: ReturnType<typeof vi.fn>, sessionReply: ReturnType<typeof vi.fn>, session: Record<string, unknown> = {}) {
    setupChain(sessionReply, chain as any);
    const worker = fakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    Object.assign(ds.session, { cliId: 'claude-code', ...session });
    recordTerminalFailure(ds);
    __testOnly_setupWorkerHandlers(ds, worker);
    return { ds, worker };
  }

  /** Everything the turn's failure leaves behind. */
  const failureTrace = (ds: DaemonSession, sessionReply: ReturnType<typeof vi.fn>) => {
    const card = new TurnReplyCardStore(config.session.dataDir).read(replyCardKey(ds, TURN));
    return {
      cards: interactiveReplies(sessionReply).length,
      cardPhase: card?.phase,
      lastTurn: ds.session.lastTurn ? { outcome: ds.session.lastTurn.outcome, errorCode: (ds.session.lastTurn as any).errorCode } : undefined,
      attention: ds.agentAttention?.kind,
      hooks: lifecycleHooks.mock.calls.filter(([event]) => event === 'session.requires_attention').map(([, body]) => body.reason),
      recoveryTerminals: recoveryTerminals.mock.calls.filter(([turnId]) => turnId === TURN).length,
    };
  };

  type FailureTrace = ReturnType<typeof failureTrace>;
  /** Waits for the failure handling to land instead of a fixed number of ticks. */
  const failedUsually = (mode: 'legacy' | 'unified') => (trace: FailureTrace) =>
    trace.lastTurn !== undefined && (mode === 'legacy' ? trace.cards >= 1 : trace.cardPhase === 'failed');
  async function settledTrace(ds: DaemonSession, sessionReply: ReturnType<typeof vi.fn>, until: (trace: FailureTrace) => boolean) {
    await vi.waitFor(() => expect(until(failureTrace(ds, sessionReply))).toBe(true), { timeout: 5_000, interval: 5 });
    await flush();
    return failureTrace(ds, sessionReply);
  }

  /** Run one refusal terminal through a chain stub; `settle` decides it. */
  let replacedDs: DaemonSession | undefined;
  async function runRefusal(
    replyCardMode: 'legacy' | 'unified',
    chainTakes: boolean,
    settle?: (trigger: any) => Promise<void> | void,
    onDs?: (ds: DaemonSession) => void,
    until: (trace: FailureTrace) => boolean = failedUsually(replyCardMode),
  ) {
    registerSource(replyCardMode);
    lifecycleHooks.mockClear();
    recoveryTerminals.mockClear();
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => chainTakes);
    const { ds, worker } = refusalDs(chain, sessionReply);
    onDs?.(ds);
    refusalTerminal(ds, worker);
    await flush();
    const held = failureTrace(ds, sessionReply);
    if (settle) await settle(chain.mock.calls[0]![1]);
    return { ds, chain, held, after: await settledTrace(ds, sessionReply, until) };
  }

  /** Hold a refusal, move the session to another worker, then fail the held turn. */
  async function replacedThenFailed(mode: 'legacy' | 'unified', meanwhile: (ds: DaemonSession) => void,
    until: (trace: FailureTrace) => boolean) {
    return runRefusal(mode, true, async trigger => {
      const ds = replacedDs!;
      ds.worker = fakeWorker() as any;
      ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
      ds.session.workerGeneration = ds.workerGeneration;
      meanwhile(ds);
      await trigger.settleRefusedTurn('failed');
    }, ds => { replacedDs = ds; }, until);
  }

  describe.each(['legacy', 'unified'] as const)('safety refusal with %s reply cards', mode => {
    it('a switch that does not go ahead leaves exactly what an untaken refusal leaves', async () => {
      const usual = await runRefusal(mode, false);
      expect(usual.after.lastTurn).toBeDefined();
      expect(usual.after.recoveryTerminals).toBe(1);
      expect(usual.after.cardPhase ?? 'legacy').toBe(mode === 'unified' ? 'failed' : 'legacy');
      if (mode === 'legacy') expect(usual.after).toMatchObject({ cards: 1, attention: 'blocked', hooks: ['claude_terminal_failure_unrecovered'] });

      const declined = await runRefusal(mode, true, trigger => trigger.settleRefusedTurn('failed'));
      // Held untouched until the switch decides.
      expect(declined.held).toMatchObject({ cards: 0, lastTurn: undefined, attention: undefined, hooks: [] });
      expect(declined.held.cardPhase).not.toBe('failed');
      expect(declined.after).toEqual(usual.after);
    });

    it('a held turn whose worker was replaced meanwhile (/restart, idle suspend…) fails exactly like an untaken refusal', async () => {
      const usual = await runRefusal(mode, false);
      const replaced = await replacedThenFailed(mode, () => {}, failedUsually(mode));
      expect(replaced.held).toMatchObject({ cards: 0, lastTurn: undefined, hooks: [] });
      expect(replaced.after).toEqual(usual.after);
    });

    it.each([
      ['already settled', { turnId: 'om_newer', outcome: 'delivered', at: 1 }],
      ['still running', undefined],
    ])('a held turn failed behind a newer turn that is %s shows its failure but leaves the session status alone', async (_name, newerLastTurn) => {
      const replaced = await replacedThenFailed(mode, ds => {
        ds.lastCliInputTurnId = 'om_newer';
        if (newerLastTurn) ds.session.lastTurn = { ...newerLastTurn, at: Date.now() } as any;
      }, trace => (mode === 'legacy' ? trace.cards >= 1 : trace.cardPhase === 'failed'));
      expect(replaced.after.lastTurn).toEqual(newerLastTurn ? { outcome: 'delivered', errorCode: undefined } : undefined);
      expect(replaced.ds.session.lastTurn?.turnId).toBe(newerLastTurn ? 'om_newer' : undefined);
      expect(replaced.after).toMatchObject({ attention: undefined, hooks: [] });
    });

    it('a held turn failed after /close neither raises attention nor fires the hook', async () => {
      const closed = await replacedThenFailed(mode, ds => {
        ds.worker = null as any;
        ds.session.status = 'closed' as any;
      }, trace => (mode === 'legacy' ? trace.cards >= 1 : true));
      expect(closed.after).toMatchObject({ attention: undefined, hooks: [] });
      if (mode === 'legacy') expect(closed.after.cards).toBe(1);
      else {
        // No card is filled in for a closed session.
        expect(closed.after.cards).toBe(closed.held.cards);
        expect(closed.after.cardPhase).not.toBe('failed');
      }
    });

    it('a switch that goes ahead retires the turn without a failure', async () => {
      const switched = await runRefusal(mode, true, trigger => trigger.settleRefusedTurn('switched'), undefined, () => true);
      expect(switched.chain.mock.calls[0]![1]).toMatchObject({ kind: 'refusal', sourceTurnId: TURN });
      expect(switched.after).toMatchObject({ lastTurn: undefined, attention: undefined, hooks: [], recoveryTerminals: 0 });
      expect(switched.after.cardPhase).not.toBe('failed');
      expect(switched.after.cards).toBe(switched.held.cards);
    });
  });

  it('settles the held turn once, even if the switch reports twice', async () => {
    const once = await runRefusal('legacy', true, async trigger => {
      await trigger.settleRefusedTurn('failed');
      await trigger.settleRefusedTurn('failed');
    });
    await flush();
    expect(once.after.cards).toBe(1);
  });

  it('settles a switch declined while the terminal is still being received', async () => {
    registerSource('legacy');
    lifecycleHooks.mockClear();
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((_ds: any, trigger: any) => { void trigger.settleRefusedTurn('failed'); return true; });
    const { ds, worker } = refusalDs(chain, sessionReply);
    refusalTerminal(ds, worker);
    expect(await settledTrace(ds, sessionReply, failedUsually('legacy'))).toMatchObject({ cards: 1, attention: 'blocked' });
  });

  it.each([
    ['an invalid request without the refusal flag', {}, { safetyRefusal: undefined }],
    ['a flagged terminal from another CLI', { cliId: 'traex' }, {}],
    ['a VC meeting receiver session', { vcMeetingReceiver: { meetingId: 'm1' } }, {}],
  ])('does not offer %s to the chain', async (_name, session, extra) => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => true);
    const { ds, worker } = refusalDs(chain, sessionReply, session);
    refusalTerminal(ds, worker, extra);
    await flush();
    expect(chain).not.toHaveBeenCalled();
  });

  it('ignores a replay mark sent over IPC: a stale worker cannot pass it off as a held turn', async () => {
    registerSource('legacy');
    const sessionReply = vi.fn(async () => 'om_reply');
    const { ds, worker } = refusalDs(vi.fn((..._args: any[]) => false), sessionReply);
    ds.worker = fakeWorker() as any;
    refusalTerminal(ds, worker, { botmuxRefusalReplay: 'failed' });
    await flush();
    expect(interactiveReplies(sessionReply)).toHaveLength(0);
    expect(ds.session.lastTurn).toBeUndefined();
  });

  it('settles an async HTTP caller with the failure instead of switching behind it', async () => {
    const sessionReply = vi.fn(async () => 'om_reply');
    const chain = vi.fn((..._args: any[]) => true);
    const { ds, worker } = refusalDs(chain, sessionReply);
    (ds as any).asyncTriggerResults = new Map([[TURN, { status: 'pending', createdAt: Date.now() }]]);
    refusalTerminal(ds, worker);
    await vi.waitFor(() => expect((ds as any).asyncTriggerResults.get(TURN).status).toBe('failed'), { timeout: 5_000, interval: 5 });
    expect(chain).not.toHaveBeenCalled();
    expect((ds as any).asyncTriggerResults.get(TURN)).toMatchObject({ status: 'failed', terminalErrorCode: 'provider_invalid_request' });
  });

  describe('stop cancels uncommitted quota fallback switch', () => {
    afterEach(() => {
      setActiveSessionsRegistry(undefined);
    });

    function registerSwitchBot(cliId: 'claude-code' | 'codex-app' = 'claude-code'): void {
      registerBot({
        larkAppId: SOURCE,
        larkAppSecret: 'source-secret',
        cliId,
        model: cliId === 'claude-code' ? 'claude-opus-5-5' : 'gpt-5-codex',
        allowedUsers: ['ou_owner'],
        disableStreamingCard: true,
        quotaFallbackBot: { enabled: true, targetAppId: TARGET, kinds: ['usage', 'rate'], message: 'Fixed daemon handoff.' },
        quotaFallbackChain: {
          enabled: true,
          kinds: cliId === 'claude-code' ? ['usage', 'rate', 'refusal'] : ['usage', 'rate'],
          steps: [{ cliId, model: 'gateway-model-a' }],
        },
      } as any);
    }

    function setupSwitchSession(sessionReply: ReturnType<typeof vi.fn>, cliId: 'claude-code' | 'codex-app' = 'claude-code') {
      registerSwitchBot(cliId);
      const prepareRawInputTurn = vi.fn(async () => {});
      initWorkerPool({
        sessionReply,
        getSessionWorkingDir: () => '/repo',
        getActiveCount: () => 1,
        closeSession: vi.fn(),
        prepareRawInputTurn,
        startQuotaFallbackChainSwitch,
      });
      const worker = fakeWorker();
      worker.connected = true;
      const ds = makeDs({ worker, workerPort: 9999, scope: 'thread' });
      Object.assign(ds.session, {
        cliId,
        model: cliId === 'claude-code' ? 'claude-opus-5-5' : 'gpt-5-codex',
        cliSessionId: 'native-1',
        agentFrozen: true,
      });
      ds.lastUserPrompt = 'interrupted task';
      ds.lastCliInput = 'interrupted task';
      ds.lastCliInputTurnId = TURN;
      ds.activeInteractiveTurn = {
        turnId: TURN,
        caller: { requestUserOpenId: HUMAN, requestLarkAppId: SOURCE, senderType: 'user' },
        userPrompt: 'interrupted task',
      };
      const activeMap = new Map([[sessionKey(ds.session.rootMessageId, SOURCE), ds]]);
      setActiveSessionsRegistry(activeMap);
      __testOnly_setupWorkerHandlers(ds, worker);
      return { ds, worker, activeMap, prepareRawInputTurn };
    }

    it.each(['ctrlc', 'esc'] as const)(
      'admitted term_action %s through sendWorkerSessionInput cancels a waiting quota switch and runs fallThrough',
      async key => {
        const sessionReply = vi.fn(async () => 'om_reply');
        const { ds, worker, prepareRawInputTurn } = setupSwitchSession(sessionReply);
        let releaseGate!: () => void;
        const holding = withBotTurnMutation(SOURCE, () => new Promise<void>(resolve => { releaseGate = resolve; }));
        await flush();

        worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
        await flush();
        expect(ds.quotaFallbackChainSwitching).toBe(true);

        expect(sendWorkerSessionInput(ds, { type: 'term_action', key })).toBe(true);
        expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'term_action', key }));

        releaseGate();
        await holding;
        await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });

        expect(prepareRawInputTurn).not.toHaveBeenCalled();
        expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'close' }));
        expect(worker.kill).not.toHaveBeenCalled();
        expect(fallbackReplies(sessionReply)).toHaveLength(1);
      },
    );

    it('admitted /stop cancels a waiting refusal switch and replays the held failure once', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker, activeMap, prepareRawInputTurn } = setupSwitchSession(sessionReply);
      lifecycleHooks.mockClear();
      recoveryTerminals.mockClear();

      let releaseAdmission!: () => void;
      const admissionGate = new Promise<void>(resolve => { releaseAdmission = resolve; });
      const stopCmd = withBotTurnAdmission(SOURCE, async () => {
        await admissionGate;
        await handleCommand(
          '/stop',
          ds.session.rootMessageId,
          {
            messageId: 'om_stop_cmd',
            rootId: ds.session.rootMessageId,
            chatId: ds.chatId,
            chatType: ds.chatType,
            senderId: HUMAN,
            senderType: 'user',
            content: '/stop',
            createTime: String(Date.now()),
            mentions: [],
          } as any,
          { activeSessions: activeMap, findSession: () => ds, sessionReply } as any,
          SOURCE,
        );
      });
      await flush();

      refusalTerminal(ds, worker);
      await flush();
      expect(ds.quotaFallbackChainSwitching).toBe(true);
      expect(failureTrace(ds, sessionReply)).toMatchObject({ cards: 0, lastTurn: undefined, hooks: [] });

      releaseAdmission();
      await stopCmd;
      await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
      const after = await settledTrace(ds, sessionReply, failedUsually('legacy'));

      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'term_action', key: 'ctrlc' }));
      expect(prepareRawInputTurn).not.toHaveBeenCalled();
      expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'close' }));
      expect(worker.kill).not.toHaveBeenCalled();
      expect(after).toMatchObject({ cards: 1, attention: 'blocked', recoveryTerminals: 1, hooks: ['claude_terminal_failure_unrecovered'] });
    });

    it('cancels on IPC backpressure (send() returning false) but not on non-stop keys, send throws, or disconnected worker', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker, prepareRawInputTurn } = setupSwitchSession(sessionReply);
      let releaseGate!: () => void;
      const holding = withBotTurnMutation(SOURCE, () => new Promise<void>(resolve => { releaseGate = resolve; }));
      await flush();

      worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
      await flush();
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Non-stop key must not cancel.
      expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'enter' })).toBe(true);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Synchronous IPC throw must not cancel.
      worker.send.mockImplementationOnce(() => { throw new Error('ERR_IPC_CHANNEL_CLOSED'); });
      expect(() => sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' })).toThrow('ERR_IPC_CHANNEL_CLOSED');
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Disconnected worker aborts delivery and must not cancel.
      worker.connected = false;
      expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' })).toBe(false);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // IPC backpressure (send() returning false) still delivers the message and MUST cancel.
      worker.connected = true;
      worker.send.mockReturnValueOnce(false);
      expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' })).toBe(true);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(true);

      releaseGate();
      await holding;
      await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
      expect(prepareRawInputTurn).not.toHaveBeenCalled();
      expect(worker.kill).not.toHaveBeenCalled();
      expect(fallbackReplies(sessionReply)).toHaveLength(1);
    });

    it('settles both held refusal failure and overlapping usage handoff when refusal switch is cancelled', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker, prepareRawInputTurn } = setupSwitchSession(sessionReply);
      lifecycleHooks.mockClear();
      recoveryTerminals.mockClear();

      let releaseGate!: () => void;
      const holding = withBotTurnMutation(SOURCE, () => new Promise<void>(resolve => { releaseGate = resolve; }));
      await flush();

      refusalTerminal(ds, worker);
      await flush();
      expect(ds.quotaFallbackChainSwitching).toBe(true);

      expect(sendWorkerSessionInput(ds, { type: 'term_action', key: 'ctrlc' })).toBe(true);
      // Overlapping usage limit absorbed while the refusal switch still holds the in-flight latch.
      worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
      await flush();

      releaseGate();
      await holding;
      await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
      const after = await settledTrace(ds, sessionReply, failedUsually('legacy'));

      expect(prepareRawInputTurn).not.toHaveBeenCalled();
      expect(worker.kill).not.toHaveBeenCalled();
      expect(after).toMatchObject({ cards: 1, attention: 'blocked', recoveryTerminals: 1 });
      expect(fallbackReplies(sessionReply)).toHaveLength(1);
    });

    it('cancels a switch already inside mutation preparation when /stop arrives late via daemon thread route, but ignores unauthorized senders', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker } = setupSwitchSession(sessionReply);
      const rootKey = sessionKey(ds.session.rootMessageId, SOURCE);
      let releasePrepare!: () => void;
      const prepareStarted = new Promise<void>(resolve => {
        initWorkerPool({
          sessionReply,
          getSessionWorkingDir: () => '/repo',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
          prepareRawInputTurn: () => {
            resolve();
            return new Promise<void>(done => { releasePrepare = done; });
          },
          startQuotaFallbackChainSwitch,
        });
      });
      daemonActiveSessions.set(rootKey, ds);
      try {
        worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
        await prepareStarted;
        expect(ds.quotaFallbackChainSwitching).toBe(true);
        expect(ds.quotaFallbackChainSwitch?.committed).toBe(false);

        const makeEvent = (senderOpenId: string, msgId: string) => ({
          sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
          message: {
            message_id: msgId,
            root_id: ds.session.rootMessageId,
            chat_id: ds.chatId,
            chat_type: ds.chatType,
            message_type: 'text',
            content: JSON.stringify({ text: '/stop' }),
            create_time: String(Date.now()),
          },
        });
        const makeCtx = (msgId: string) => ({
          larkAppId: SOURCE,
          chatId: ds.chatId,
          chatType: ds.chatType,
          scope: 'thread',
          anchor: ds.session.rootMessageId,
          replyRootId: ds.session.rootMessageId,
          messageId: msgId,
        } as any);

        // Unauthorized sender (not in allowedUsers) must NOT pre-cancel while mutation gate is held.
        const unauthPromise = daemonHandleThreadReply(makeEvent('ou_stranger', 'om_unauth_stop'), makeCtx('om_unauth_stop'));
        await flush();
        expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

        // Authorized operator (/stop) arrives while runSwitch is still paused inside mutation preparation:
        // must pre-cancel BEFORE commit instead of queuing behind forkWorker.
        const authPromise = daemonHandleThreadReply(makeEvent('ou_owner', 'om_auth_stop'), makeCtx('om_auth_stop'));
        await flush();
        expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(true);

        releasePrepare();
        await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
        await Promise.allSettled([unauthPromise, authPromise]);

        expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'close' }));
        expect(worker.kill).not.toHaveBeenCalled();
        expect(ds.session.quotaFallback).toBeUndefined();
      } finally {
        daemonActiveSessions.delete(rootKey);
      }
    });

    it('does not pre-cancel when the collaboration admission gate rejects the /stop', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker } = setupSwitchSession(sessionReply);
      const rootKey = sessionKey(ds.session.rootMessageId, SOURCE);
      let releasePrepare!: () => void;
      const prepareStarted = new Promise<void>(resolve => {
        initWorkerPool({
          sessionReply,
          getSessionWorkingDir: () => '/repo',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
          prepareRawInputTurn: () => {
            resolve();
            return new Promise<void>(done => { releasePrepare = done; });
          },
          startQuotaFallbackChainSwitch,
        });
      });
      // Active collaboration gate whose frozen policy rejects user tasks: the
      // real thread entry blocks this /stop with gate_not_open before it runs.
      const initId = 'c'.repeat(64);
      await placeCollabGroupInit({
        dataDir: config.session.dataDir,
        creatorAppId: SOURCE,
        dmChatId: ds.chatId,
        sourceKey: collabSourceKey(SOURCE, ds.chatId, 'om_collab_init'),
        initId,
        sourceMessageId: 'om_collab_init',
        configVersion: 'cv',
        configSnapshot: { gatePolicy: 'reject' } as any,
        sourceSenderOpenId: HUMAN,
        creatorAdmissionOperationId: collabCreatorAdmissionOperationId(initId),
        createAttempt: 0,
        now: Date.now(),
      });
      writeCollabGate(config.session.dataDir, buildInitialCollabGate({
        initId,
        configVersion: 'cv',
        creatorAppId: SOURCE,
        chatId: ds.chatId,
        participantAppIds: [SOURCE],
      }));
      // The seeded gate really denies an otherwise-authorized /stop.
      const gate = checkCollabGateAdmission({
        dataDir: config.session.dataDir,
        chatId: ds.chatId,
        botAppId: SOURCE,
        talk: { allowed: true } as any,
        slashDecision: { kind: 'daemon', cmd: '/stop', sessionPolicy: 'existingOnly' } as any,
        sourceMessageId: 'om_collab_stop',
      });
      expect(gate).toMatchObject({ kind: 'reject', reason: 'gate_not_open' });
      daemonActiveSessions.set(rootKey, ds);
      try {
        worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
        await prepareStarted;
        expect(ds.quotaFallbackChainSwitch?.committed).toBe(false);

        const event = {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
          message: {
            message_id: 'om_collab_stop',
            root_id: ds.session.rootMessageId,
            chat_id: ds.chatId,
            chat_type: ds.chatType,
            message_type: 'text',
            content: JSON.stringify({ text: '/stop' }),
            create_time: String(Date.now()),
          },
        };
        const ctx = {
          larkAppId: SOURCE,
          chatId: ds.chatId,
          chatType: ds.chatType,
          scope: 'thread',
          anchor: ds.session.rootMessageId,
          replyRootId: ds.session.rootMessageId,
          messageId: 'om_collab_stop',
        } as any;
        const stopPromise = daemonHandleThreadReply(event, ctx);
        await flush();
        // The collab gate denies this /stop in the real entry; the pre-admission
        // hook must not mutate the switch even though canRunDaemonCommand passes.
        expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

        releasePrepare();
        await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
        await Promise.allSettled([stopPromise]);
      } finally {
        daemonActiveSessions.delete(rootKey);
      }
    });

    it('cancels a switch already inside mutation preparation when an authorized stop_turn card arrives late, but ignores unauthorized or stale cards', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker, activeMap } = setupSwitchSession(sessionReply);
      let releasePrepare!: () => void;
      const prepareStarted = new Promise<void>(resolve => {
        initWorkerPool({
          sessionReply,
          getSessionWorkingDir: () => '/repo',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
          prepareRawInputTurn: () => {
            resolve();
            return new Promise<void>(done => { releasePrepare = done; });
          },
          startQuotaFallbackChainSwitch,
        });
      });

      worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
      await prepareStarted;
      expect(ds.quotaFallbackChainSwitching).toBe(true);

      const cardEvent = (operatorOpenId: string, extraValue: Record<string, unknown> = {}) => ({
        operator: { open_id: operatorOpenId },
        context: { open_message_id: 'om_stream_card' },
        action: {
          value: {
            action: 'stop_turn',
            cli_id: 'claude-code',
            root_id: ds.session.rootMessageId,
            session_id: ds.session.sessionId,
            ...extraValue,
          },
        },
      });

      // Unauthorized operator must NOT cancel.
      expect(noteCardStopBeforeAdmission(cardEvent('ou_stranger'), activeMap, SOURCE)).toBe(false);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Stale card from a previous CLI along the chain must NOT cancel the current CLI's switch.
      expect(noteCardStopBeforeAdmission(cardEvent('ou_owner', { cli_id: 'traex' }), activeMap, SOURCE)).toBe(false);
      expect(noteCardStopBeforeAdmission(cardEvent('ou_owner', { action: 'term_action', key: 'ctrlc', cli_id: 'traex' }), activeMap, SOURCE)).toBe(false);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Stale reply card (no matching TurnReplyCardStore record) must NOT cancel.
      expect(noteCardStopBeforeAdmission(cardEvent('ou_owner', { reply_card_turn_id: 'om_stale_turn' }), activeMap, SOURCE)).toBe(false);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Authorized live stop_turn card arriving while prepareRawInputTurn holds the mutation gate:
      // pre-cancels immediately, then runs handleCardAction once runSwitch declines and releases the gate.
      const stopEvent = cardEvent('ou_owner');
      expect(noteCardStopBeforeAdmission(stopEvent, activeMap, SOURCE)).toBe(true);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(true);
      const cardPromise = withBotTurnAdmission(SOURCE, () => handleCardAction(stopEvent, {
        activeSessions: activeMap,
        lastRepoScan: new Map(),
        sessionReply,
      } as any, SOURCE));

      releasePrepare();
      await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
      await cardPromise;

      expect(worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'term_action', key: 'ctrlc' }));
      expect(worker.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'close' }));
      expect(worker.kill).not.toHaveBeenCalled();
    });

    it('cancels a waiting switch only when interruptExactWorkerTurn confirms delivery for the matching turn', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker } = setupSwitchSession(sessionReply);
      let releaseGate!: () => void;
      const holding = withBotTurnMutation(SOURCE, () => new Promise<void>(resolve => { releaseGate = resolve; }));
      await flush();

      worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
      await flush();

      // Rejected interrupt does not cancel.
      worker.send.mockImplementationOnce((msg: any) => {
        queueMicrotask(() => worker.emit('message', {
          type: 'turn_interrupt_result', requestId: msg.requestId, turnId: msg.turnId, delivered: false, reason: 'stale_turn',
        }));
        return true;
      });
      const rejected = await interruptExactWorkerTurn(ds, TURN, 1_000);
      expect(rejected.ok).toBe(false);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Confirmed interrupt for a different turnId does not cancel.
      worker.send.mockImplementationOnce((msg: any) => {
        queueMicrotask(() => worker.emit('message', {
          type: 'turn_interrupt_result', requestId: msg.requestId, turnId: msg.turnId, delivered: true,
        }));
        return true;
      });
      const wrongTurn = await interruptExactWorkerTurn(ds, 'om_other_turn', 1_000);
      expect(wrongTurn.ok).toBe(true);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Confirmed interrupt for the matching turnId cancels the waiting switch.
      worker.send.mockImplementationOnce((msg: any) => {
        queueMicrotask(() => worker.emit('message', {
          type: 'turn_interrupt_result', requestId: msg.requestId, turnId: msg.turnId, delivered: true,
        }));
        return true;
      });
      const matched = await interruptExactWorkerTurn(ds, TURN, 1_000);
      expect(matched.ok).toBe(true);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(true);

      releaseGate();
      await holding;
      await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
      expect(worker.kill).not.toHaveBeenCalled();
    });

    it('cancels a waiting codex-app switch on delivered interruptCodexAppTurn or /stop, reports cancellation truthfully, and ignores stale card clicks', async () => {
      const sessionReply = vi.fn(async () => 'om_reply');
      const { ds, worker, activeMap } = setupSwitchSession(sessionReply, 'codex-app');
      let releaseGate!: () => void;
      const holding = withBotTurnMutation(SOURCE, () => new Promise<void>(resolve => { releaseGate = resolve; }));
      await flush();

      worker.emit('message', { type: 'screen_update', content: 'quota hit', status: 'limited', usageLimit: limit('usage'), turnId: TURN });
      await flush();

      // Stale codex-app card click (wrong nonce / missing target) must not cancel.
      ds.streamCardId = 'om_codex_card';
      ds.streamCardNonce = 'nonce-live';
      const staleCardEvent = {
        operator: { open_id: 'ou_owner' },
        context: { open_message_id: 'om_codex_card' },
        action: {
          value: {
            action: 'stop_turn',
            root_id: ds.session.rootMessageId,
            session_id: ds.session.sessionId,
            card_nonce: 'nonce-stale',
            codex_app_stop_target: 'gen-1:1',
          },
        },
      };
      expect(noteCardStopBeforeAdmission(staleCardEvent, activeMap, SOURCE)).toBe(false);
      await handleCardAction(staleCardEvent, { activeSessions: activeMap, lastRepoScan: new Map(), sessionReply } as any, SOURCE);
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(false);

      // Matching delivered codex-app interrupt cancels the switch.
      const target: NonNullable<DaemonSession['codexAppInterruptTarget']> = {
        generation: 'gen-1',
        turnEpoch: 1,
        replyTurnId: TURN,
      };
      ds.codexAppInterruptTarget = target;
      worker.send.mockImplementationOnce((msg: any) => {
        queueMicrotask(() => worker.emit('message', {
          type: 'codex_app_interrupt_result', requestId: msg.requestId, status: 'delivered',
        }));
        return true;
      });
      expect(await interruptCodexAppTurn(ds, target)).toBe('delivered');
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(true);

      releaseGate();
      await holding;
      await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
      expect(worker.kill).not.toHaveBeenCalled();

      // Topic /stop on codex-app cancels even when codexAppInterruptTarget is already cleared,
      // and replies with the fallback-cancelled copy instead of stale_turn retry copy.
      ds.codexAppInterruptTarget = undefined;
      clearUsageLimitState(ds);
      ds.lastScreenStatus = 'working';
      sessionReply.mockClear();
      let releaseGate2!: () => void;
      const holding2 = withBotTurnMutation(SOURCE, () => new Promise<void>(resolve => { releaseGate2 = resolve; }));
      await flush();

      worker.emit('message', { type: 'screen_update', content: 'quota hit 2', status: 'limited', usageLimit: limit('rate'), turnId: TURN });
      await flush();
      expect(ds.quotaFallbackChainSwitching).toBe(true);

      await handleCommand(
        '/stop',
        ds.session.rootMessageId,
        {
          messageId: 'om_stop_codex',
          rootId: ds.session.rootMessageId,
          chatId: ds.chatId,
          chatType: ds.chatType,
          senderId: HUMAN,
          senderType: 'user',
          content: '/stop',
          createTime: String(Date.now()),
          mentions: [],
        } as any,
        { activeSessions: activeMap, findSession: () => ds, sessionReply } as any,
        SOURCE,
      );
      expect(ds.quotaFallbackChainSwitch?.cancelled).toBe(true);
      const stopReplies = sessionReply.mock.calls.map(c => String(c[1]));
      expect(stopReplies).toContain(t('worker.quota_chain.stop_cancelled', undefined, 'zh'));
      expect(stopReplies).not.toContain(t('cmd.stop.app_stale_turn', undefined, 'zh'));

      releaseGate2();
      await holding2;
      await vi.waitFor(() => expect(ds.quotaFallbackChainSwitching).toBe(false), { timeout: 5_000, interval: 5 });
      expect(worker.kill).not.toHaveBeenCalled();
    });
  });
});
