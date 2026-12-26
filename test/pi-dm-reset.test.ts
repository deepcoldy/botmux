import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import {
  PI_DM_RESET_COMMAND,
  evaluatePiDmReset,
  isPiDmResetCommandText,
  isPiDmResetEnabled,
  type PiDmResetEvaluationInput,
} from '../src/core/pi-dm-reset.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { runSessionTurn } from '../src/core/session-turn-queue.js';
import { setActiveSessionsRegistry, type WorkerPoolCallbacks } from '../src/core/worker-pool.js';
import {
  __testOnly_activeSessions,
  __testOnly_executeThreadSlash,
  initWorkerPoolWithPiDmResetObservers,
  type ThreadSlashContext,
} from '../src/daemon.js';
import { t as translate, localeForBot } from '../src/i18n/index.js';
import * as sessionStore from '../src/services/session-store.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';

const APP_ID = 'app-pi-dm-reset';
const CHAT_ID = 'oc_pi_dm_reset';
const ROOT_ID = 'om_root_pi_dm_reset';
const OWNER_ID = 'ou_pi_dm_owner';

function resetText(key: string, params?: Record<string, string | number>): string {
  return translate(key, params, localeForBot(APP_ID));
}

/** Minimal flat-DM admission input: everything already satisfied, override per case. */
function baseInput(overrides: Partial<PiDmResetEvaluationInput> = {}): PiDmResetEvaluationInput {
  return {
    enabled: true,
    commandText: '/new',
    chatType: 'p2p',
    scope: 'chat',
    p2pMode: 'chat',
    cliId: 'pi',
    localInteractiveBackend: true,
    isBotSender: false,
    senderOpenId: OWNER_ID,
    ownerOpenId: OWNER_ID,
    hasAttachments: false,
    phase: 'running',
    idle: true,
    queued: false,
    inflight: false,
    hasPendingTurns: false,
    ...overrides,
  };
}

describe('Pi DM controlled reset admission (pure)', () => {
  it('is opt-in via piDmReset and defaults off', () => {
    expect(isPiDmResetEnabled(undefined)).toBe(false);
    expect(isPiDmResetEnabled({})).toBe(false);
    expect(isPiDmResetEnabled({ piDmReset: false })).toBe(false);
    expect(isPiDmResetEnabled({ piDmReset: true })).toBe(true);
    expect(PI_DM_RESET_COMMAND).toBe('/new');
  });

  it('recognizes only /new-shaped text, including argument and multiline shapes the gate then rejects', () => {
    expect(isPiDmResetCommandText('/new')).toBe(true);
    expect(isPiDmResetCommandText('  /NEW  ')).toBe(true);
    expect(isPiDmResetCommandText('/new extra')).toBe(true);
    expect(isPiDmResetCommandText('/new\n/compact')).toBe(true);
    expect(isPiDmResetCommandText('/newer')).toBe(false);
    expect(isPiDmResetCommandText('/clear')).toBe(false);
    expect(isPiDmResetCommandText('new')).toBe(false);
  });

  it('allows an idle local Pi flat DM /new from the current owner', () => {
    expect(evaluatePiDmReset(baseInput())).toEqual({ kind: 'reset' });
    expect(evaluatePiDmReset(baseInput({ phase: 'ready' }))).toEqual({ kind: 'reset' });
  });

  it('leaves every non-opted-in surface untouched (disabled, other CLI, group/thread, remote or adopted backend)', () => {
    expect(evaluatePiDmReset(baseInput({ enabled: false }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ commandText: '/clear' }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ commandText: '/compact' }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ commandText: 'hello' }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ cliId: 'claude-code' }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ cliId: undefined }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ localInteractiveBackend: false }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ chatType: 'group' }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ scope: 'thread' }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ p2pMode: 'thread' }))).toEqual({ kind: 'not_applicable' });
    expect(evaluatePiDmReset(baseInput({ p2pMode: 'group' }))).toEqual({ kind: 'not_applicable' });
    // p2pMode unset falls back to the chat default.
    expect(evaluatePiDmReset(baseInput({ p2pMode: undefined }))).toEqual({ kind: 'reset' });
  });

  it('rejects other users and bot senders without rotating anything', () => {
    expect(evaluatePiDmReset(baseInput({ senderOpenId: 'ou_other' })))
      .toEqual({ kind: 'reject', reason: 'unauthorized' });
    expect(evaluatePiDmReset(baseInput({ senderOpenId: undefined })))
      .toEqual({ kind: 'reject', reason: 'unauthorized' });
    expect(evaluatePiDmReset(baseInput({ ownerOpenId: undefined })))
      .toEqual({ kind: 'reject', reason: 'unauthorized' });
    expect(evaluatePiDmReset(baseInput({ isBotSender: true })))
      .toEqual({ kind: 'reject', reason: 'unauthorized' });
  });

  it('rejects arguments, attachments and multiline forms as usage', () => {
    expect(evaluatePiDmReset(baseInput({ commandText: '/new my task' })))
      .toEqual({ kind: 'reject', reason: 'usage' });
    expect(evaluatePiDmReset(baseInput({ commandText: '/new\n/compact' })))
      .toEqual({ kind: 'reject', reason: 'usage' });
    expect(evaluatePiDmReset(baseInput({ hasAttachments: true })))
      .toEqual({ kind: 'reject', reason: 'usage' });
  });

  it('rejects while inflight, queued, working or with pending turns', () => {
    expect(evaluatePiDmReset(baseInput({ inflight: true })))
      .toEqual({ kind: 'reject', reason: 'inflight' });
    expect(evaluatePiDmReset(baseInput({ queued: true })))
      .toEqual({ kind: 'reject', reason: 'busy' });
    expect(evaluatePiDmReset(baseInput({ idle: false })))
      .toEqual({ kind: 'reject', reason: 'busy' });
    expect(evaluatePiDmReset(baseInput({ hasPendingTurns: true })))
      .toEqual({ kind: 'reject', reason: 'busy' });
    expect(evaluatePiDmReset(baseInput({ phase: 'dormant' })))
      .toEqual({ kind: 'reject', reason: 'busy' });
  });
});

function setupBot(overrides: {
  cliId?: string;
  piDmReset?: boolean;
  p2pMode?: 'thread' | 'chat' | 'group';
  disabledPassthroughCommands?: string[];
} = {}) {
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret-fixture',
    cliId: (overrides.cliId ?? 'pi') as any,
    lang: 'en',
    piDmReset: overrides.piDmReset ?? true,
    p2pMode: overrides.p2pMode ?? 'chat',
    disabledPassthroughCommands: overrides.disabledPassthroughCommands,
  });
  const bot = getBot(APP_ID);
  const replySpy = vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } }));
  (bot.client as any).im = {
    v1: { message: { reply: replySpy, create: replySpy } },
    message: { reply: replySpy, create: replySpy },
  };
  return { bot, replySpy };
}

function makePiDmSession(overrides: {
  sessionId?: string;
  chatId?: string;
  ownerOpenId?: string;
  cliSessionId?: string;
  cliId?: string;
  cliReady?: boolean;
  workerReady?: boolean;
  lastScreenStatus?: DaemonSession['lastScreenStatus'];
  status?: DaemonSession['session']['status'];
  queued?: boolean;
  backendType?: string;
} = {}): DaemonSession {
  const chatId = overrides.chatId ?? CHAT_ID;
  const worker = Object.assign(new EventEmitter(), {
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn(() => true),
    kill: vi.fn(),
  }) as any;
  return {
    session: {
      sessionId: overrides.sessionId ?? 'sess-pi-dm-reset',
      chatId,
      rootMessageId: ROOT_ID,
      title: 'pi-dm-reset-test',
      status: overrides.status ?? 'active',
      createdAt: new Date().toISOString(),
      scope: 'chat',
      chatType: 'p2p',
      larkAppId: APP_ID,
      ownerOpenId: overrides.ownerOpenId ?? OWNER_ID,
      workingDir: '/tmp',
      cliId: overrides.cliId ?? 'pi',
      cliSessionId: overrides.cliSessionId ?? 'pi_native_old',
      backendType: overrides.backendType ?? 'pty',
      queued: overrides.queued,
    },
    initConfig: { cliId: overrides.cliId ?? 'pi', backendType: overrides.backendType ?? 'pty' },
    worker,
    workerReady: overrides.workerReady ?? true,
    cliReady: overrides.cliReady ?? true,
    workerGeneration: 1,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId,
    chatType: 'p2p',
    scope: 'chat',
    spawnedAt: Date.now(),
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: '/tmp',
    lastScreenStatus: overrides.lastScreenStatus ?? 'idle',
  } as unknown as DaemonSession;
}

function registerSession(ds: DaemonSession): void {
  __testOnly_activeSessions.set(sessionKey(ROOT_ID, APP_ID), ds);
  setActiveSessionsRegistry(new Map([[sessionKey(ROOT_ID, APP_ID), ds]]));
}

function threadSlashContext(
  messageId: string,
  text = '/new',
  overrides: {
    senderOpenId?: string;
    isBotSenderType?: boolean;
    resources?: ThreadSlashContext['resources'];
  } = {},
): ThreadSlashContext {
  const senderOpenId = overrides.senderOpenId ?? OWNER_ID;
  return {
    ctx: {
      chatId: CHAT_ID,
      messageId,
      chatType: 'p2p',
      scope: 'chat',
      anchor: ROOT_ID,
      larkAppId: APP_ID,
    } as ThreadSlashContext['ctx'],
    data: {
      sender: { sender_id: { open_id: senderOpenId }, sender_type: overrides.isBotSenderType ? 'app' : 'user' },
      message: {
        message_id: messageId,
        chat_id: CHAT_ID,
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
      },
    },
    larkAppId: APP_ID,
    scope: 'chat',
    anchor: ROOT_ID,
    replyRootId: ROOT_ID,
    parsed: {
      messageId,
      content: text,
      senderId: senderOpenId,
      mentions: [],
      senderType: overrides.isBotSenderType ? 'app' : 'user',
    } as ThreadSlashContext['parsed'],
    resources: overrides.resources ?? [],
    cmdContent: text,
    routingChatId: CHAT_ID,
    chatType: 'p2p',
    chatId: CHAT_ID,
    senderOpenId,
    senderUnionId: undefined,
    teamTrustUnionId: undefined,
    teamTrustAppId: undefined,
    isBotSenderType: overrides.isBotSenderType ?? false,
    isForeignBotSender: false,
    substituteTrigger: undefined,
    getThreadSender: async () => ({ openId: senderOpenId, type: 'user' as const }),
  };
}

function replyLog(replySpy: ReturnType<typeof vi.fn>): string {
  return JSON.stringify(replySpy.mock.calls);
}

async function waitForCondition(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

/** Drive the real production observer registration through the actual pool IPC branch. */
function loadPiPersistenceHandler(
  ds: DaemonSession,
  options: { workerGeneration?: number; updateSession?: () => void } = {},
) {
  let registered: WorkerPoolCallbacks | undefined;
  initWorkerPoolWithPiDmResetObservers({} as WorkerPoolCallbacks, callbacks => { registered = callbacks; });
  expect(registered?.onCliSessionIdPersisted).toBeTypeOf('function');
  expect(registered?.onCliSessionIdPersistenceFailed).toBeTypeOf('function');
  return loadWorkerPoolMessageHandlers(['cli_session_id'], {
    ds,
    workerGeneration: options.workerGeneration ?? ds.workerGeneration,
    effectiveCliId: 'pi',
    isLocalCliOpenReady: () => false,
    sessionStore: { updateSession: options.updateSession ?? (() => {}) },
    recordOwnershipForDaemonSession: vi.fn(),
    noteProjectAssociationChanged: vi.fn(),
    managedAuxUiSuppressed: () => true,
    syncAntigravityGroupTitle: vi.fn(),
    cb: registered,
  });
}

function persistPiNativeId(ds: DaemonSession, cliSessionId: string, turnId: string): void {
  loadPiPersistenceHandler(ds)({ type: 'cli_session_id', cliSessionId, turnId });
}

describe('executeThreadSlash controlled Pi DM reset wiring', () => {
  beforeEach(() => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __testOnly_activeSessions.clear();
    setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
  });

  it('rotates Pi onto the new native session on /new while keeping the BotMux session and DM history', async () => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession();
    registerSession(ds);
    const createSession = vi.spyOn(sessionStore, 'createSession');
    const closeSession = vi.spyOn(sessionStore, 'closeSession');

    const handledPromise = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_ok'));
    const sendMock = ds.worker!.send as ReturnType<typeof vi.fn>;
    await waitForCondition(() => sendMock.mock.calls.length > 0, 'reset delivery to worker');

    expect(sendMock.mock.calls[0]![0]).toMatchObject({
      type: 'raw_input',
      content: '/new',
      turnId: 'om_pi_reset_ok',
    });
    // No success reply before the new native id is durably persisted.
    expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));

    persistPiNativeId(ds, 'pi_native_new', 'om_pi_reset_ok');
    expect(await handledPromise).toBe(true);

    const log = replyLog(replySpy);
    expect(log).toContain(resetText('cmd.pi.reset_done'));
    expect(log).not.toContain(resetText('cmd.pi.reset_failed'));
    // The BotMux session record (identity, owner, chat binding) is preserved —
    // only the native Pi conversation rotated.
    expect(createSession).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
    expect(ds.session.sessionId).toBe('sess-pi-dm-reset');
    expect(ds.session.chatId).toBe(CHAT_ID);
    expect(ds.session.rootMessageId).toBe(ROOT_ID);
    expect(ds.session.ownerOpenId).toBe(OWNER_ID);
    expect(ds.session.cliSessionId).toBe('pi_native_new');
  });

  it('keeps the previous session binding and reports failure when persistence fails', async () => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession();
    registerSession(ds);

    const handledPromise = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_persist_fail'));
    const sendMock = ds.worker!.send as ReturnType<typeof vi.fn>;
    await waitForCondition(() => sendMock.mock.calls.length > 0, 'reset delivery to worker');

    const error = new Error('disk full');
    const handle = loadPiPersistenceHandler(ds, {
      updateSession: () => {
        // Match the real store: a failed durable write restores the live row.
        ds.session.cliSessionId = 'pi_native_old';
        throw error;
      },
    });
    expect(() => handle({ type: 'cli_session_id', cliSessionId: 'pi_native_new', turnId: 'om_pi_reset_persist_fail' })).toThrow(error);
    expect(await handledPromise).toBe(true);

    const log = replyLog(replySpy);
    expect(log).toContain(resetText('cmd.pi.reset_failed'));
    expect(log).not.toContain(resetText('cmd.pi.reset_done'));
    expect(ds.session.sessionId).toBe('sess-pi-dm-reset');
    expect(ds.session.cliSessionId).toBe('pi_native_old');
  });

  it('allows the controlled /new even when generic passthrough for /new is disabled', async () => {
    const { replySpy } = setupBot({ disabledPassthroughCommands: ['/new'] });
    const ds = makePiDmSession();
    registerSession(ds);

    const handledPromise = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_deny_generic'));
    const sendMock = ds.worker!.send as ReturnType<typeof vi.fn>;
    await waitForCondition(() => sendMock.mock.calls.length > 0, 'reset delivery to worker');

    expect(sendMock.mock.calls[0]![0]).toMatchObject({ type: 'raw_input', content: '/new' });
    persistPiNativeId(ds, 'pi_native_new', 'om_pi_reset_deny_generic');
    expect(await handledPromise).toBe(true);
    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_done'));
  });

  it.each([
    ['another user', { senderOpenId: 'ou_other' }, 'cmd.pi.reset_unauthorized'],
    ['a bot sender', { isBotSenderType: true }, 'cmd.pi.reset_unauthorized'],
  ] as const)('rejects /new from %s without delivering anything to the model', async (_label, override, replyKey) => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession();
    registerSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_unauth', '/new', override));

    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(replyLog(replySpy)).toContain(resetText(replyKey));
  });

  it('rejects /new with arguments or attachments instead of forwarding it as a normal question', async () => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession();
    registerSession(ds);

    const handledArgs = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_args', '/new my task'));
    expect(handledArgs).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_usage'));

    const handledAttachments = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_att', '/new', {
      resources: [{ type: 'image', key: 'img_key', name: 'shot.png', messageId: 'om_pi_reset_att' }] as never,
    }));
    expect(handledAttachments).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_usage'));
  });

  it.each([
    ['the worker is still working', { lastScreenStatus: 'working' as const }],
    ['the CLI is not ready', { cliReady: false }],
    ['a turn is queued', { queued: true }],
  ] as const)('rejects /new while %s and keeps the old binding', async (_label, override) => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession(override);
    registerSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_busy'));

    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_busy'));
  });

  it('rejects /new while a session turn is queued or running in the turn queue', async () => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession();
    registerSession(ds);
    let releaseTurn: () => void = () => {};
    const turn = runSessionTurn(ds.session.sessionId, () => new Promise<void>(resolve => { releaseTurn = resolve; }));
    try {
      const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_turn_queue'));
      expect(handled).toBe(true);
      expect(ds.worker!.send).not.toHaveBeenCalled();
      expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_busy'));
    } finally {
      releaseTurn();
      await turn;
    }
  });

  it('rejects a grant-only session owner through the ordinary slash restriction', async () => {
    const { bot, replySpy } = setupBot();
    bot.resolvedAllowedUsers = ['ou_real_admin'];
    bot.config.restrictGrantCommands = true;
    bot.config.globalGrants = [OWNER_ID];
    const ds = makePiDmSession();
    registerSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_grant_only'));
    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(replyLog(replySpy)).toContain(resetText('cmd.grant_restricted', { cmd: '/new' }));
    expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
  });

  it.each(['listener', 'completion', 'commandTrigger'] as const)('does not treat %s content as an explicit reset command', async kind => {
    setupBot();
    const ds = makePiDmSession();
    registerSession(ds);
    const slash = threadSlashContext(`om_pi_reset_synthetic_${kind}`);
    if (kind === 'listener') {
      slash.ctx.messageListener = {
        execution: { turnId: `om_pi_reset_synthetic_${kind}`, revision: 'listener-one' },
        name: 'listener', prompt: 'observe only', messageText: '/new', msgType: 'text',
        senderOpenId: OWNER_ID, senderType: 'user', replyMode: 'thread',
      } as any;
    } else if (kind === 'completion') {
      slash.ctx.completionProposalContinuation = true;
    } else {
      slash.ctx.commandTrigger = {} as any;
    }

    await __testOnly_executeThreadSlash(slash);
    expect(ds.worker!.send).not.toHaveBeenCalled();
  });

  it.each([
    ['a cascade is in flight', { cascadeInFlight: true }],
    ['cascade items are deferred', { cascadeDeferred: [{}] }],
  ] as const)('rejects /new while %s', async (_label, override) => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession();
    Object.assign(ds, override);
    registerSession(ds);

    const handled = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_cascade_busy'));
    expect(handled).toBe(true);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_busy'));
  });

  it.each([
    ['replacement worker generation', { workerGeneration: 2, currentWorkerGeneration: 2, previousCliSessionId: 'pi_native_old' }],
    ['stale worker after replacement', { workerGeneration: 1, currentWorkerGeneration: 2, previousCliSessionId: 'pi_native_old' }],
    ['previous native binding', { workerGeneration: 1, currentWorkerGeneration: 1, previousCliSessionId: 'pi_unrelated_previous' }],
  ] as const)('does not settle success from an unrelated %s observation', async (_label, unrelated) => {
    vi.useFakeTimers();
    try {
      const { replySpy } = setupBot();
      const ds = makePiDmSession();
      registerSession(ds);
      const handledPromise = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_unrelated'));
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.worker!.send).toHaveBeenCalledTimes(1);

      ds.session.cliSessionId = unrelated.previousCliSessionId;
      ds.workerGeneration = unrelated.currentWorkerGeneration;
      ds.session.workerGeneration = unrelated.currentWorkerGeneration;
      loadPiPersistenceHandler(ds, { workerGeneration: unrelated.workerGeneration })({
        type: 'cli_session_id', cliSessionId: 'pi_unrelated_resumed_conversation', turnId: 'om_pi_reset_unrelated',
      });
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await handledPromise).toBe(true);
      expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_timeout', { seconds: 8 }));
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not settle from a same-worker same-baseline terminal /resume', async () => {
    vi.useFakeTimers();
    try {
      const { replySpy } = setupBot();
      const ds = makePiDmSession();
      registerSession(ds);
      const handledPromise = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_competing_turn'));
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.worker!.send).toHaveBeenCalledTimes(1);

      loadPiPersistenceHandler(ds)({
        type: 'cli_session_id', cliSessionId: 'pi_terminal_resume_not_blank', turnId: 'om_terminal_resume',
      });
      expect(ds.session.cliSessionId).toBe('pi_terminal_resume_not_blank');
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await handledPromise).toBe(true);
      expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_timeout', { seconds: 8 }));
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let the first attempt\'s late ID settle a second reset', async () => {
    vi.useFakeTimers();
    try {
      const { replySpy } = setupBot();
      const ds = makePiDmSession();
      registerSession(ds);
      const first = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_attempt_1'));
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.worker!.send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await first).toBe(true);

      ds.rawInputFence = undefined;
      ds.lastScreenStatus = 'idle';
      ds.cliReady = true;
      ds.workerReady = true;
      const second = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_attempt_2'));
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.worker!.send).toHaveBeenCalledTimes(2);

      loadPiPersistenceHandler(ds)({
        type: 'cli_session_id', cliSessionId: 'pi_late_id_from_attempt_1', turnId: 'om_pi_reset_attempt_1',
      });
      expect(ds.session.cliSessionId).toBe('pi_late_id_from_attempt_1');
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await second).toBe(true);
      expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_timeout', { seconds: 8 }));
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an indeterminate timeout and allows a late durable ID without claiming rollback', async () => {
    vi.useFakeTimers();
    try {
      const { replySpy } = setupBot();
      const ds = makePiDmSession();
      registerSession(ds);
      const handledPromise = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_timeout'));
      await vi.advanceTimersByTimeAsync(0);
      expect(ds.worker!.send).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(8_000);
      expect(await handledPromise).toBe(true);
      expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_timeout', { seconds: 8 }));
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_failed'));

      persistPiNativeId(ds, 'pi_late_after_timeout', 'om_pi_reset_timeout');
      expect(ds.session.cliSessionId).toBe('pi_late_after_timeout');
      expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a second /new while the first reset is awaiting persistence', async () => {
    const { replySpy } = setupBot();
    const ds = makePiDmSession();
    registerSession(ds);
    const sendMock = ds.worker!.send as ReturnType<typeof vi.fn>;

    const first = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_first'));
    await waitForCondition(() => sendMock.mock.calls.length === 1, 'first reset delivery');

    const second = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_second'));
    expect(second).toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_inflight'));

    persistPiNativeId(ds, 'pi_native_new', 'om_pi_reset_first');
    expect(await first).toBe(true);
    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_done'));
  });

  it('leaves default behavior untouched when the opt-in is off and for non-reset commands', async () => {
    const { replySpy } = setupBot({ piDmReset: false });
    const ds = makePiDmSession();
    registerSession(ds);

    await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_off'));
    expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
    expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_busy'));

    // With the opt-in on, /clear still follows the ordinary passthrough path.
    const { replySpy: enabledReplySpy } = setupBot({ piDmReset: true });
    __testOnly_activeSessions.clear();
    const dsClear = makePiDmSession();
    registerSession(dsClear);
    const handledClear = await __testOnly_executeThreadSlash(threadSlashContext('om_pi_clear_normal', '/clear'));
    expect(handledClear).toBe(true);
    expect(replyLog(enabledReplySpy)).not.toContain(resetText('cmd.pi.reset_done'));
    expect(replyLog(enabledReplySpy)).not.toContain(resetText('cmd.pi.reset_busy'));
  });

  it('keeps another CLI on its ordinary passthrough route even when the Pi opt-in is on', async () => {
    const { replySpy } = setupBot({ cliId: 'claude-code', piDmReset: true });
    const ds = makePiDmSession({ cliId: 'claude-code' });
    registerSession(ds);

    await __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_other_cli'));
    expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_done'));
    expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_busy'));
    expect(replyLog(replySpy)).not.toContain(resetText('cmd.pi.reset_unauthorized'));
  });

  it('does not affect another user\'s session in the same bot', async () => {
    const { replySpy } = setupBot();
    const ownerDs = makePiDmSession({ sessionId: 'sess-pi-owner', chatId: CHAT_ID, cliSessionId: 'pi_owner_old' });
    registerSession(ownerDs);
    const otherDs = makePiDmSession({
      sessionId: 'sess-pi-other',
      chatId: 'oc_pi_dm_other',
      ownerOpenId: 'ou_other_owner',
      cliSessionId: 'pi_other_old',
    });

    const handledPromise = __testOnly_executeThreadSlash(threadSlashContext('om_pi_reset_scoped'));
    const sendMock = ownerDs.worker!.send as ReturnType<typeof vi.fn>;
    await waitForCondition(() => sendMock.mock.calls.length > 0, 'owner reset delivery');
    persistPiNativeId(ownerDs, 'pi_owner_new', 'om_pi_reset_scoped');
    expect(await handledPromise).toBe(true);

    expect(replyLog(replySpy)).toContain(resetText('cmd.pi.reset_done'));
    expect(otherDs.worker!.send).not.toHaveBeenCalled();
    expect(otherDs.session.sessionId).toBe('sess-pi-other');
    expect(otherDs.session.cliSessionId).toBe('pi_other_old');
    expect(otherDs.session.ownerOpenId).toBe('ou_other_owner');
  });
});

describe('cli_session_id persistence observer bridge', () => {
  it('registers both persistence observers through the production initWorkerPool wrapper', () => {
    const base = { larkAppId: APP_ID } as WorkerPoolCallbacks;
    let registered: WorkerPoolCallbacks | undefined;
    initWorkerPoolWithPiDmResetObservers(base, callbacks => { registered = callbacks; });
    expect(registered).not.toBe(base);
    expect(registered?.larkAppId).toBe(APP_ID);
    expect(registered?.onCliSessionIdPersisted).toBeTypeOf('function');
    expect(registered?.onCliSessionIdPersistenceFailed).toBeTypeOf('function');
  });

  function loadCliSessionIdHandler(
    callbacks: {
      onCliSessionIdPersisted?: (ds: unknown, context: unknown) => void;
      onCliSessionIdPersistenceFailed?: (ds: unknown, context: unknown) => void;
    },
    updateSession: () => void = () => {},
  ) {
    const ds: any = {
      larkAppId: APP_ID,
      session: { sessionId: 'sess-pi-dm-reset', cliSessionId: 'pi_native_old', workerGeneration: 1 },
      initConfig: undefined,
    };
    const handle = loadWorkerPoolMessageHandlers(['cli_session_id'], {
      ds,
      workerGeneration: 1,
      effectiveCliId: 'pi',
      isLocalCliOpenReady: () => false,
      sessionStore: { updateSession },
      recordOwnershipForDaemonSession: vi.fn(),
      noteProjectAssociationChanged: vi.fn(),
      managedAuxUiSuppressed: () => true,
      syncAntigravityGroupTitle: vi.fn(),
      cb: callbacks,
    });
    return { ds, handle };
  }

  it('notifies onCliSessionIdPersisted only after the durable write succeeds', () => {
    const persisted = vi.fn();
    const failed = vi.fn();
    const { ds, handle } = loadCliSessionIdHandler({
      onCliSessionIdPersisted: persisted,
      onCliSessionIdPersistenceFailed: failed,
    });

    handle({ type: 'cli_session_id', cliSessionId: 'pi_native_new', turnId: 'om_bridge_success' });

    expect(persisted).toHaveBeenCalledTimes(1);
    expect(persisted.mock.calls[0]![0]).toBe(ds);
    expect(persisted.mock.calls[0]![1]).toMatchObject({
      cliSessionId: 'pi_native_new',
      previousCliSessionId: 'pi_native_old',
      workerGeneration: 1,
      turnId: 'om_bridge_success',
    });
    expect(failed).not.toHaveBeenCalled();
  });

  it('notifies onCliSessionIdPersistenceFailed with the error and rethrows', () => {
    const persisted = vi.fn();
    const failed = vi.fn();
    const error = new Error('disk full');
    const updateSession = vi.fn(() => { throw error; });
    const { handle } = loadCliSessionIdHandler({
      onCliSessionIdPersisted: persisted,
      onCliSessionIdPersistenceFailed: failed,
    }, updateSession);

    expect(() => handle({ type: 'cli_session_id', cliSessionId: 'pi_native_new', turnId: 'om_bridge_failure' })).toThrow(error);
    expect(persisted).not.toHaveBeenCalled();
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0]![1]).toMatchObject({
      cliSessionId: 'pi_native_new',
      previousCliSessionId: 'pi_native_old',
      workerGeneration: 1,
      turnId: 'om_bridge_failure',
    });
    expect((failed.mock.calls[0]![1] as { error: unknown }).error).toBe(error);
  });
});

describe('Pi reset production observer wiring', () => {
  // 源码结构护栏(K3)：observer 工厂与 worker-pool 的 cli_session_id 分支都有行为测试，
  // 但 startDaemon 必须经 initWorkerPoolWithPiDmResetObservers 把它们挂进生产回调。
  // 把该调用换回普通 initWorkerPool 时行为测试仍全绿（reset 只会走到 8s 超时），
  // 属于「消息丢失/假失败」高危接线，故钉住 call-site 不变量。
  it('startDaemon registers the persistence observers through the Pi wrapper', () => {
    const source = readFileSync(new URL('../src/daemon.ts', import.meta.url), 'utf8');
    const startDaemon = source.indexOf('export async function startDaemon');
    const wrapperCall = source.indexOf('initWorkerPoolWithPiDmResetObservers({', startDaemon);
    expect(startDaemon).toBeGreaterThan(-1);
    expect(wrapperCall, 'startDaemon must call initWorkerPoolWithPiDmResetObservers').toBeGreaterThan(startDaemon);
  });
});
