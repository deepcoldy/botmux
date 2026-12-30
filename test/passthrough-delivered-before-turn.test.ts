import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  process.env.SESSION_DATA_DIR =
    `${process.env.TMPDIR ?? '/tmp'}/botmux-passthrough-delivered-${process.pid}`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  return {
    replyMessage: vi.fn(async () => 'om_reply'),
    updateSession: vi.fn(),
    rejectInput: false,
  };
});

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return { ...actual, replyMessage: (...args: any[]) => mocks.replyMessage(...args) };
});

vi.mock('../src/services/session-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/session-store.js')>();
  return { ...actual, updateSession: (...args: any[]) => mocks.updateSession(...args) };
});

vi.mock('../src/core/worker-pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/worker-pool.js')>();
  return { ...actual, sendWorkerSessionInput: (...args: Parameters<typeof actual.sendWorkerSessionInput>) =>
    mocks.rejectInput ? false : actual.sendWorkerSessionInput(...args) };
});

vi.mock('../src/bot-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return {
    ...actual,
    getBot: vi.fn(() => ({
      config: { larkAppId: 'app-passthrough-delivered', cliId: 'claude-code' },
      botName: 'TestBot',
      botOpenId: 'ou_bot',
      resolvedAllowedUsers: [],
    })),
  };
});

import { __testOnly_deliverPassthroughToExistingSession as deliverPassthrough } from '../src/daemon.js';
import { canAutoCloseMessageListenerSession, createMessageListenerAutoCloseScheduler, MESSAGE_LISTENER_CLOSE_DELAY_MS, recordMessageListenerTurnTerminal } from '../src/core/message-listener-auto-close.js';
import { rememberLastCliInput } from '../src/core/session-manager.js';
import { setFinalOutputOriginRecorder } from '../src/core/reply-target.js';
import { isSessionTransferring, setActiveSessionsRegistry, transferSession } from '../src/core/worker-pool.js';
import { sessionKey } from '../src/core/types.js';
import type { DaemonSession } from '../src/core/types.js';

function liveSession(): DaemonSession {
  const worker = Object.assign(new EventEmitter(), {
    killed: false, connected: true, exitCode: null, signalCode: null,
    send: vi.fn(() => true), kill: vi.fn(),
  }) as any;
  const ds = {
    session: {
      sessionId: 'session-passthrough-delivered', chatId: 'oc_x', rootMessageId: 'om_root',
      title: 't', status: 'active', createdAt: new Date().toISOString(), scope: 'thread',
      chatType: 'group', larkAppId: 'app-passthrough-delivered', ownerOpenId: 'ou_owner',
      workingDir: '/tmp', cliId: 'claude-code',
    },
    worker, workerPort: null, workerToken: null,
    larkAppId: 'app-passthrough-delivered', chatId: 'oc_x', chatType: 'group', scope: 'thread',
    spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(), hasHistory: true,
    workingDir: '/tmp', lastScreenStatus: 'idle',
  } as DaemonSession;
  setActiveSessionsRegistry(new Map([[sessionKey('om_root', ds.larkAppId), ds]]));
  return ds;
}

describe('passthrough delivery is reported at the worker-accept boundary', () => {
  beforeEach(() => { mocks.updateSession.mockReset(); mocks.rejectInput = false; });

  it.each(['thread', 'chat'] as const)('only closes a %s listener on its latest accepted input, including raw commands', scope => {
    const ds = liveSession();
    ds.scope = ds.session.scope = scope;
    ds.session.messageListenerAutoClose = true;
    rememberLastCliInput(ds, 'first task', 'first task', 'om_business');
    const complete = (turnId: string, workerGeneration = ds.workerGeneration) =>
      recordMessageListenerTurnTerminal(ds, { turnId, status: 'completed' }, workerGeneration);
    const submit = (messageId: string) => deliverPassthrough(ds, '/effort', '/effort high', 'om_root', ds.larkAppId, {
      messageId, replyRootId: 'om_root', senderOpenId: 'ou_owner', senderIsBot: false, substitute: false,
    });

    expect(submit('om_raw')).toBe(true);
    expect(canAutoCloseMessageListenerSession(ds, 'om_raw')).toBe(false);
    expect(complete('om_business')).toBe(false);
    expect(complete('om_raw')).toBe(true);
    expect(canAutoCloseMessageListenerSession(ds, 'om_raw')).toBe(true);
    expect(ds.session.lastCliInputTurnId).toBe('om_business');
    expect(ds.session.lastCliInput).toBe('first task');

    mocks.rejectInput = true;
    expect(submit('om_rejected')).toBe(false);
    expect(complete('om_rejected')).toBe(false);
    expect(canAutoCloseMessageListenerSession(ds, 'om_raw')).toBe(true);

    ds.currentTurnId = 'om_presentation_only';
    expect(complete('om_raw')).toBe(false);
    expect(canAutoCloseMessageListenerSession(ds, 'om_raw')).toBe(false);
    ds.currentTurnId = 'om_raw';
    ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
    expect(complete('om_raw')).toBe(false);
    expect(canAutoCloseMessageListenerSession(ds, 'om_raw')).toBe(false);

    // A real successor can be submitted before its presentation advances.
    rememberLastCliInput(ds, 'next task', 'next task', 'om_next');
    expect(complete('om_raw')).toBe(false);
    expect(canAutoCloseMessageListenerSession(ds, 'om_raw')).toBe(false);
    expect(complete('om_next')).toBe(true);
  });

  it.each(['thread', 'chat'] as const)('keeps a %s listener open while background work is still running', scope => {
    // A turn that ended while a background task keeps running is idle (the
    // model processes nothing), but the background work dies with the CLI —
    // the session must not be closed out from under it.
    const ds = liveSession();
    ds.scope = ds.session.scope = scope;
    ds.session.messageListenerAutoClose = true;
    rememberLastCliInput(ds, 'first task', 'first task', 'om_business');
    expect(recordMessageListenerTurnTerminal(ds, { turnId: 'om_business', status: 'completed' }, ds.workerGeneration)).toBe(true);
    expect(canAutoCloseMessageListenerSession(ds, 'om_business')).toBe(true);

    ds.backgroundTaskCount = 1;
    expect(canAutoCloseMessageListenerSession(ds, 'om_business')).toBe(false);

    ds.backgroundTaskCount = 0;
    expect(canAutoCloseMessageListenerSession(ds, 'om_business')).toBe(true);
  });

  it.each(['thread', 'chat'] as const)('rejects a historical raw completion when a %s listener reuses its turn ID on a new worker', scope => {
    const ds = liveSession();
    ds.scope = ds.session.scope = scope;
    ds.session.messageListenerAutoClose = true;
    rememberLastCliInput(ds, 'first task', 'first task', 'om_business');
    const submit = () => deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
      // The non-ACP compact card uses its stable card message ID on every click.
      messageId: 'om_compact_card', replyRootId: 'om_root', senderOpenId: 'ou_owner', senderIsBot: false, substitute: false,
    });
    const complete = (workerGeneration: number) => recordMessageListenerTurnTerminal(
      ds, { turnId: 'om_compact_card', status: 'completed' }, workerGeneration,
    );

    ds.workerGeneration = 1;
    expect(submit()).toBe(true);
    ds.workerGeneration = 2;
    expect(submit()).toBe(true);
    expect(complete(1)).toBe(false);
    expect(canAutoCloseMessageListenerSession(ds, 'om_compact_card')).toBe(false);
    expect(complete(2)).toBe(true);
    expect(canAutoCloseMessageListenerSession(ds, 'om_compact_card')).toBe(true);
  });

  it.each(['thread', 'chat'] as const)('does not let maintenance compact close a %s listener after its business turn failed', scope => {
    const ds = liveSession();
    ds.scope = ds.session.scope = scope;
    ds.session.messageListenerAutoClose = true;
    rememberLastCliInput(ds, 'first task', 'first task', 'om_business');
    expect(recordMessageListenerTurnTerminal(ds, { turnId: 'om_business', status: 'failed' }, ds.workerGeneration)).toBe(true);
    expect(canAutoCloseMessageListenerSession(ds, 'om_business')).toBe(false);

    expect(deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
      messageId: 'om_root', replyRootId: 'om_root', senderIsBot: true, substitute: false,
      turnId: 'auto-compact:probe', requireSafeComposer: true,
    })).toBe(true);
    expect(recordMessageListenerTurnTerminal(ds, { turnId: 'auto-compact:probe', status: 'completed' }, ds.workerGeneration)).toBe(false);
    expect(canAutoCloseMessageListenerSession(ds, 'auto-compact:probe')).toBe(false);
  });

  it.each(['thread', 'chat'] as const)('maintenance compact inherits an existing successful %s close across a long mutation', async scope => {
    vi.useFakeTimers();
    let releaseMutation = () => {};
    try {
      const ds = liveSession();
      ds.scope = ds.session.scope = scope;
      ds.session.messageListenerAutoClose = true;
      rememberLastCliInput(ds, 'first task', 'first task', 'om_business');
      expect(recordMessageListenerTurnTerminal(ds, { turnId: 'om_business', status: 'completed' }, ds.workerGeneration)).toBe(true);

      let announceMutation = () => {};
      const mutationStarted = new Promise<void>(resolve => { announceMutation = resolve; });
      const mutationHold = new Promise<void>(resolve => { releaseMutation = resolve; });
      let blockFirstMutation = true;
      const closeCompletedSession = vi.fn(async () => {});
      const onError = vi.fn();
      const schedule = createMessageListenerAutoCloseScheduler({
        mutate: async (_ds, action) => {
          if (blockFirstMutation) {
            blockFirstMutation = false;
            announceMutation();
            await mutationHold;
          }
          await action();
        },
        isCurrent: () => true, closeCompletedSession, onError,
      });
      schedule(ds);
      await vi.advanceTimersByTimeAsync(MESSAGE_LISTENER_CLOSE_DELAY_MS);
      await mutationStarted;

      expect(deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
        messageId: 'om_root', replyRootId: 'om_root', senderIsBot: true, substitute: false,
        turnId: 'auto-compact:probe', requireSafeComposer: true,
      })).toBe(true);
      expect(ds.messageListenerCompletedTurnId).toBeUndefined();
      expect(recordMessageListenerTurnTerminal(ds, { turnId: 'auto-compact:probe', status: 'completed' }, ds.workerGeneration)).toBe(true);
      schedule(ds);
      releaseMutation();
      await vi.advanceTimersByTimeAsync(0);
      expect(closeCompletedSession).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(MESSAGE_LISTENER_CLOSE_DELAY_MS);
      expect(closeCompletedSession).toHaveBeenCalledExactlyOnceWith(ds);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      releaseMutation();
      vi.useRealTimers();
    }
  });

  it('recognizes the replacement completion of a raw command buffered during transfer', async () => {
    const ds = liveSession();
    ds.session.messageListenerAutoClose = true;
    rememberLastCliInput(ds, 'first task', 'first task', 'om_business');
    ds.worker = null;
    ds.workerGeneration = ds.session.workerGeneration = 1;
    let releaseDetach!: (completed: boolean) => void;
    const detach = vi.fn(() => new Promise<boolean>(resolve => { releaseDetach = resolve; }));
    const replacementSend = vi.fn();
    const replacement = Object.assign(new EventEmitter(), {
      killed: false, connected: true, exitCode: null, signalCode: null, send: replacementSend, kill: vi.fn(),
    }) as any;
    const replacementFork = vi.fn(() => {
      ds.worker = replacement;
      ds.workerGeneration = ds.session.workerGeneration = 2;
    });
    const moving = transferSession(ds.session.sessionId, 'oc_target', 'om_target', 'group', 'chat', {
      detachWorkerImpl: detach, forkWorkerImpl: replacementFork as any,
    });
    await vi.waitFor(() => expect(detach).toHaveBeenCalledOnce());
    expect(isSessionTransferring(ds)).toBe(true);
    expect(deliverPassthrough(ds, '/effort', '/effort high', 'om_root', ds.larkAppId, {
      messageId: 'om_buffered_raw', replyRootId: 'om_root', senderOpenId: 'ou_owner', senderIsBot: false, substitute: false,
    })).toBe(true);
    expect(ds.messageListenerPassthrough?.workerGeneration).toBe(1);

    releaseDetach(true);
    await expect(moving).resolves.toMatchObject({ ok: true });
    expect(replacementSend).toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input', turnId: 'om_buffered_raw' }));
    expect(ds.messageListenerPassthrough?.workerGeneration).toBe(2);
    expect(recordMessageListenerTurnTerminal(ds, { turnId: 'om_buffered_raw', status: 'completed' }, 1)).toBe(false);
    expect(recordMessageListenerTurnTerminal(ds, { turnId: 'om_buffered_raw', status: 'completed' }, 2)).toBe(true);
    expect(canAutoCloseMessageListenerSession(ds, 'om_buffered_raw')).toBe(true);
  });

  it.each(['thread', 'chat-root', 'chat-rootless'])('restores the full reply binding when IPC rejects %s', scope => {
    const ds = liveSession();
    if (scope !== 'thread') ds.scope = ds.session.scope = 'chat';
    ds.session.quoteTargetId = 'om_business';
    ds.session.quoteTargetSenderOpenId = 'ou_business';
    ds.session.quoteTargetSenderIsBot = false;
    ds.session.lastCallerOpenId = 'ou_business';
    ds.session.replyTargets = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`turn-${i}`, { updatedAt: '2026-01-01T00:00:00.000Z' }]));
    ds.session.turnReplyContexts = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`turn-${i}`, { target: { mode: 'plain', chatId: ds.chatId } }])) as any;
    ds.session.replyTargetsPrunedThrough = '2025-01-01T00:00:00.000Z';
    ds.session.replyTargetsEvictedAt = { 'turn-old': '2024-12-31T23:59:59.000Z' };
    ds.replyThreadAliases = ds.session.replyThreadAliases = { om_previous: { createdAt: '2026-01-01', lastUsedAt: '2026-01-01' } };
    ds.currentReplyTarget = ds.session.currentReplyTarget = { rootMessageId: 'om_previous', turnId: 'business', updatedAt: '2026-01-01' };
    const before = structuredClone(ds.session);
    const aliases = ds.replyThreadAliases;
    const current = ds.currentReplyTarget;
    let saved: unknown;
    mocks.updateSession.mockImplementation((session: unknown) => { saved = structuredClone(session); });
    // External IPC rejects the enqueue; daemon and reply-binding code stay real.
    mocks.rejectInput = true;
    const onDelivered = vi.fn();
    const accepted = deliverPassthrough(ds, '/model', '/model sonnet', 'om_root', ds.larkAppId, {
      messageId: 'om_picker', replyRootId: scope === 'chat-rootless' ? undefined : 'om_new_root',
      senderOpenId: 'ou_operator', senderIsBot: true, substitute: false, turnId: 'model-new', onDelivered,
    });
    expect(accepted).toBe(false);
    expect(onDelivered).not.toHaveBeenCalled();
    expect(ds.session).toEqual(before);
    expect(saved).toEqual(before);
    expect(ds.replyThreadAliases).toBe(aliases);
    expect(ds.currentReplyTarget).toBe(current);
  });

  it('restores absent binding fields when persistence fails before sending', () => {
    const ds = liveSession();
    const before = structuredClone(ds.session);
    mocks.updateSession.mockImplementationOnce(() => { throw new Error('disk full'); });
    expect(() => deliverPassthrough(ds, '/model', '/model sonnet', 'om_root', ds.larkAppId, {
      messageId: 'om_picker', senderOpenId: 'ou_operator', senderIsBot: false, substitute: false,
    })).toThrow('disk full');
    expect(ds.session).toEqual(before);
    expect(Object.hasOwn(ds.session, 'quoteTargetSenderIsBot')).toBe(false);
    expect((ds.worker as any).send).not.toHaveBeenCalled();
  });

  it('calls onDelivered even when the post-send turn bookkeeping throws', () => {
    const ds = liveSession();
    // Fail only the persistence that happens after the worker accepted the input.
    mocks.updateSession.mockImplementation(() => {
      if ((ds.worker as any).send.mock.calls.length > 0) throw new Error('transient store error');
    });
    const onDelivered = vi.fn();
    let thrown: unknown;
    try {
      deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
        messageId: 'om_root', replyRootId: 'om_root', senderIsBot: true,
        substitute: false, inThread: true, turnId: 'turn-1', onDelivered,
      });
    } catch (err) { thrown = err; }
    expect((ds.worker as any).send).toHaveBeenCalled();
    expect(onDelivered).toHaveBeenCalledOnce();
    // The bookkeeping failure must actually have happened for this test to mean anything.
    expect(thrown).toBeInstanceOf(Error);
  });

  it('persists a real turn\'s retry invalidation before worker admission', () => {
    const ds = liveSession();
    ds.session.idleAutoCompact = {
      enabled: true, idleSince: 1000,
      retry: { stretch: 1000, attempts: 1, reason: 'unconfirmed' },
    };
    const saves: unknown[] = [];
    mocks.updateSession.mockImplementation((session: unknown) => { saves.push(structuredClone(session)); });
    expect(deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
      messageId: 'om_root', senderIsBot: false, substitute: false, turnId: 'om_real_turn',
    })).toBe(true);
    expect((ds.worker as any).send).toHaveBeenCalled();
    expect(ds.session.idleAutoCompact.retry).toBeUndefined();
    expect(ds.session.idleAutoCompact.handledIdleSince).toBe(1000);
    const saved = saves.at(-1) as DaemonSession['session'];
    expect(saved.idleAutoCompact?.retry).toBeUndefined();
    expect(saved.idleAutoCompact?.handledIdleSince).toBe(1000);
  });

  it('invalidates an older in-flight compact before worker admission', () => {
    const ds = liveSession();
    ds.session.idleAutoCompact = {
      enabled: true, idleSince: 1000, handledIdleSince: 1000,
      inFlight: { turnId: 'auto-compact:idle:old', since: 900, idleMinutes: 55, stretch: 1000, attempt: 1 },
    };
    const saves: Array<DaemonSession['session']> = [];
    mocks.updateSession.mockImplementation((session: DaemonSession['session']) => { saves.push(structuredClone(session)); });
    (ds.worker as any).send.mockImplementation(() => {
      // At the actual admission boundary the durable cancellation must already
      // exist; deleting it later in beginNewTurn would pass only the final check.
      expect(ds.session.idleAutoCompact.inFlight).toBeUndefined();
      expect(saves.at(-1)?.idleAutoCompact?.inFlight).toBeUndefined();
      return true;
    });
    expect(deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
      messageId: 'om_root', senderIsBot: false, substitute: false, turnId: 'om_real_turn',
    })).toBe(true);
    expect(ds.session.idleAutoCompact.inFlight).toBeUndefined();
    expect(saves.at(-1)?.idleAutoCompact?.inFlight).toBeUndefined();
  });

  it('does not admit a real turn when its retry invalidation cannot be saved', () => {
    const ds = liveSession();
    const retry = { stretch: 1000, attempts: 1, reason: 'unconfirmed' as const };
    ds.session.idleAutoCompact = {
      enabled: true, idleSince: 1000, retry: { ...retry },
      inFlight: { turnId: 'auto-compact:idle:old', since: 900, idleMinutes: 55, stretch: 1000, attempt: 1 },
    };
    let writes = 0;
    mocks.updateSession.mockImplementation(() => {
      writes += 1;
      if (writes === 2) throw new Error('injected retry-invalidation write failure');
    });
    const onDelivered = vi.fn();
    expect(() => deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
      messageId: 'om_root', senderIsBot: false, substitute: false, turnId: 'om_real_turn', onDelivered,
    })).toThrow('injected retry-invalidation write failure');
    expect((ds.worker as any).send).not.toHaveBeenCalled();
    expect(onDelivered).not.toHaveBeenCalled();
    expect(ds.session.idleAutoCompact.retry).toEqual(retry);
    expect(ds.session.idleAutoCompact.inFlight?.turnId).toBe('auto-compact:idle:old');
  });

  it('a local CLI command preserves the retry in memory and in every saved row', () => {
    const ds = liveSession();
    const retry = { stretch: 1000, attempts: 1, reason: 'unconfirmed' as const };
    ds.session.idleAutoCompact = { enabled: true, idleSince: 1000, retry: { ...retry } };
    const saves: Array<DaemonSession['session']> = [];
    mocks.updateSession.mockImplementation((session: DaemonSession['session']) => { saves.push(structuredClone(session)); });
    expect(deliverPassthrough(ds, '/cost', '/cost', 'om_root', ds.larkAppId, {
      messageId: 'om_root', senderIsBot: false, substitute: false, turnId: 'om_cost',
    })).toBe(true);
    expect(ds.session.idleAutoCompact.retry).toEqual(retry);
    expect(ds.session.idleAutoCompact.handledIdleSince).toBeUndefined();
    expect(saves.length).toBeGreaterThan(0);
    for (const saved of saves) {
      expect(saved.idleAutoCompact?.retry).toEqual(retry);
      expect(saved.idleAutoCompact?.handledIdleSince).toBeUndefined();
    }
  });

  it('marks local CLI commands and /compact noAnswerRequired while keeping model-answering passthroughs answer-eligible', () => {
    const ds = liveSession();
    const recorded: Array<{ turnId: string; noAnswerRequired?: true }> = [];
    setFinalOutputOriginRecorder((_ds, turnId, _ctx, opts) => {
      recorded.push({ turnId, noAnswerRequired: opts?.noAnswerRequired });
    });
    try {
      expect(deliverPassthrough(ds, '/clear', '/clear', 'om_root', ds.larkAppId, {
        messageId: 'om_clear_1', senderOpenId: 'ou_user', senderIsBot: false, substitute: false,
      })).toBe(true);
      // A `/compact` round rewrites the CLI transcript and produces NO assistant
      // reply: Claude writes a `compact_boundary` + `isCompactSummary` pair, and
      // the transcript bridge deliberately treats that pair as a NON-turn (see
      // `manualCompactPending` in services/bridge-turn-queue.ts). Marking it
      // answer-eligible would make the daemon downgrade its completed terminal
      // to "failed" (core/turn-reply-card.ts `cardTerminalForRequiredReply`),
      // so the round card would report a failed task for a compaction that
      // actually succeeded.
      expect(deliverPassthrough(ds, '/compact', '/compact', 'om_root', ds.larkAppId, {
        messageId: 'om_compact_1', senderOpenId: 'ou_user', senderIsBot: false, substitute: false,
      })).toBe(true);
      // A passthrough that DOES answer with content stays answer-eligible.
      expect(deliverPassthrough(ds, '/review', '/review', 'om_root', ds.larkAppId, {
        messageId: 'om_review_1', senderOpenId: 'ou_user', senderIsBot: false, substitute: false,
      })).toBe(true);
    } finally {
      setFinalOutputOriginRecorder(undefined);
    }
    expect(recorded).toEqual([
      { turnId: 'om_clear_1', noAnswerRequired: true },
      { turnId: 'om_compact_1', noAnswerRequired: true },
      { turnId: 'om_review_1', noAnswerRequired: undefined },
    ]);
  });
});
