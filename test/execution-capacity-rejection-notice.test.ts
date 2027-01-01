/**
 * Regression tests for user-facing feedback and ack-reaction cleanup when
 * execution-capacity rejects a turn (e.g. `submission_requires_reconciliation`,
 * `capacity_queue_full`, `execution_disabled_by_limit`, `input_too_large`),
 * plus `/stop` guidance on a workerless `reconciliation_required` session.
 */
import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import * as botRegistry from '../src/bot-registry.js';
import { handleCommand } from '../src/core/command-handler.js';
import { executionCapacityRejectionNoticeKey, principalLaneTerminalRejectionNoticeKey } from '../src/core/execution-capacity-rejection.js';
import { classifySlash } from '../src/core/command-router.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import * as workerPool from '../src/core/worker-pool.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import * as larkClient from '../src/im/lark/client.js';
import { canRunDaemonCommand, grantCommandRestriction } from '../src/im/lark/event-dispatcher.js';
import { admitExecutionCapacity } from '../src/services/execution-capacity.js';
import { writePeerCrossRef } from '../src/services/peer-cross-ref-store.js';
import * as sessionStore from '../src/services/session-store.js';
import { recordTeamBot } from '../src/services/team-bots-store.js';

let dataDir: string;
let priorGlobalConfig: string | undefined;

vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});

const APP_ID = 'app_capacity_reject_notice';
const CONCURRENCY = { enabled: true, defaultPerInitiator: 1, totalPerBot: 1 };

let seq = 0;
const sessionReplyMock = vi.fn(async () => 'om_reply');
const activeSessions = new Map<string, DaemonSession>();

function makeWorkerlessSession(extra?: { cliId?: string }): DaemonSession {
  const idx = ++seq;
  const session = sessionStore.createSession(
    'oc_chat_cap_reject',
    `om_root_cap_reject_${idx}`,
    'Capacity rejection notice regression',
    'group',
    'thread',
  );
  session.larkAppId = APP_ID;
  session.cliId = extra?.cliId ?? 'antigravity';
  session.creatorOpenId = 'ou_cap_reject_creator';
  session.workingDir = dataDir;
  sessionStore.updateSession(session);
  const ds = {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    workerReady: false,
    cliReady: false,
    larkAppId: APP_ID,
    chatId: session.chatId,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    displayMode: 'hidden',
    lastScreenContent: '',
    lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
  activeSessions.set(activeSessionKey(ds), ds);
  return ds;
}

function fenceSessionForReconciliation(ds: DaemonSession): void {
  const policy = resolveExecutionConcurrencyPolicy(CONCURRENCY);
  const admission = admitExecutionCapacity({
    botId: APP_ID,
    sessionId: ds.session.sessionId,
    policy,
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
  sessionStore.mutateExecutionCapacity(APP_ID, (state, rows) => {
    const record = state.records[ds.session.sessionId];
    record.phase = 'reconciliation_required';
    record.reason = 'submission_outcome_unknown';
    record.sawWorking = true;
    record.spawnAttempted = true;
    const row = rows.get(ds.session.sessionId);
    if (row) {
      row.executionCapacity = {
        ...row.executionCapacity,
        phase: 'reconciliation_required',
        reason: 'submission_outcome_unknown',
      };
    }
  });
  const fresh = sessionStore.getSessionFresh(ds.session.sessionId);
  if (fresh?.executionCapacity) ds.session.executionCapacity = fresh.executionCapacity;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cap-reject-notice-'));
  priorGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global-config.json');
  invalidateGlobalConfigCache();
  seq = 0;
  activeSessions.clear();
  sessionReplyMock.mockClear();
  sessionStore.init(APP_ID);
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret',
    cliId: 'antigravity',
    executionConcurrency: CONCURRENCY,
  });
  vi.spyOn(larkClient, 'removeReaction').mockResolvedValue(undefined as never);
  vi.spyOn(larkClient, 'addReaction').mockResolvedValue('rx_done');
  vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_notice');
  vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_notice');
  workerPool.setActiveSessionsRegistry(activeSessions);
  workerPool.initWorkerPool({
    larkAppId: APP_ID,
    sessionReply: sessionReplyMock,
    getSessionWorkingDir: () => dataDir,
    getActiveCount: () => activeSessions.size,
    closeSession: vi.fn(),
  } as any);
});

afterEach(() => {
  vi.restoreAllMocks();
  workerPool.setActiveSessionsRegistry(undefined);
  __testOnly_resetBotRegistry();
  if (priorGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  else process.env.BOTMUX_GLOBAL_CONFIG_FILE = priorGlobalConfig;
  invalidateGlobalConfigCache();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('execution capacity rejection user notice & ack reaction cleanup', () => {
  it('clears the pending GoGoGo ack reaction and notifies the user when forkWorker hits submission_requires_reconciliation', async () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);
    ds.pendingAckReactions = [
      { messageId: 'om_user_turn_1', reactionId: 'rx_gogogo_1', turnId: 'om_user_turn_1' },
      { messageId: 'om_unrelated_turn', reactionId: 'rx_other', turnId: 'om_unrelated_turn' },
    ];

    const accepted = workerPool.forkWorker(ds, 'continue working', {
      resume: true,
      turnId: 'om_user_turn_1',
    });

    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(larkClient.removeReaction).toHaveBeenCalledTimes(1);
    expect(larkClient.removeReaction).toHaveBeenCalledWith(APP_ID, 'om_user_turn_1', 'rx_gogogo_1');
    expect(larkClient.addReaction).not.toHaveBeenCalled();
    expect(ds.pendingAckReactions).toEqual([
      { messageId: 'om_unrelated_turn', reactionId: 'rx_other', turnId: 'om_unrelated_turn' },
    ]);

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const [rootId, text, msgType, appId, turnId] = sessionReplyMock.mock.calls[0] as unknown[];
    expect(rootId).toBe(ds.session.rootMessageId);
    expect(msgType).toBe('text');
    expect(appId).toBe(APP_ID);
    expect(turnId).toBe('om_user_turn_1');
    expect(String(text)).toContain('/close');
  });

  it('does not post a chat reply for internal empty-prompt forks with no turnId', async () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);

    const accepted = workerPool.forkWorker(ds, '', true);

    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('respects notifyRejection: false while still clearing the pending ack reaction', async () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);
    ds.pendingAckReactions = [
      { messageId: 'om_user_turn_suppressed', reactionId: 'rx_gogogo_2', turnId: 'om_user_turn_suppressed' },
    ];

    const accepted = workerPool.forkWorker(ds, 'hello', {
      resume: true,
      turnId: 'om_user_turn_suppressed',
    }, { notifyRejection: false });

    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(larkClient.removeReaction).toHaveBeenCalledWith(APP_ID, 'om_user_turn_suppressed', 'rx_gogogo_2');
    expect(larkClient.addReaction).not.toHaveBeenCalled();
    expect(sessionReplyMock).not.toHaveBeenCalled();
  });

  it('notifies and clears ack reaction when sendWorkerInput rejects on reconciliation_required or disabled quota', async () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);
    ds.pendingAckReactions = [
      { messageId: 'om_input_turn_1', reactionId: 'rx_input_1', turnId: 'om_input_turn_1' },
    ];

    const sent = workerPool.sendWorkerInput(ds, 'follow-up', 'om_input_turn_1');
    expect(sent).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(larkClient.removeReaction).toHaveBeenCalledWith(APP_ID, 'om_input_turn_1', 'rx_input_1');
    expect(larkClient.addReaction).not.toHaveBeenCalled();
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).toContain('/close');

    // Also verify execution_disabled_by_limit on a clean session via forkWorker.
    sessionReplyMock.mockClear();
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      executionConcurrency: { enabled: true, totalPerBot: 0, defaultPerInitiator: 0 },
    });
    const dsZero = makeWorkerlessSession();
    dsZero.pendingAckReactions = [
      { messageId: 'om_zero_turn', reactionId: 'rx_zero', turnId: 'om_zero_turn' },
    ];
    const zeroAccepted = workerPool.forkWorker(dsZero, 'blocked by zero quota', {
      resume: false,
      turnId: 'om_zero_turn',
    });
    expect(zeroAccepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(larkClient.removeReaction).toHaveBeenCalledWith(APP_ID, 'om_zero_turn', 'rx_zero');
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).toContain('0');
  });

  it('replies with reconciliation guidance instead of cmd.stop.no_worker when /stop targets a workerless reconciliation_required session', async () => {
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);

    await handleCommand(
      '/stop',
      ds.session.rootMessageId,
      {
        messageId: 'om_cmd_stop_1',
        chatId: ds.chatId,
        chatType: 'group',
        content: '/stop',
        senderId: 'ou_cap_reject_creator',
        msgType: 'text',
        createTime: String(Date.now()),
        mentions: [],
        rootId: ds.session.rootMessageId,
      } as any,
      {
        activeSessions,
        getActiveCount: () => activeSessions.size,
        lastRepoScan: new Map(),
        sessionReply: sessionReplyMock,
      } as any,
      APP_ID,
    );

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const replyText = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    expect(replyText).toContain('/close');
  });

  it('guides non-operator users to contact an administrator instead of suggesting /close when allowlist restricts /close', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      executionConcurrency: CONCURRENCY,
    });
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_guest_user';
    ds.session.lastCallerOpenId = 'ou_guest_user';
    fenceSessionForReconciliation(ds);

    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: 'om_guest_turn_1',
      trustedCaller: {
        requestUserOpenId: 'ou_guest_user',
        requestLarkAppId: APP_ID,
        senderType: 'user',
      },
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const guestReply = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    expect(guestReply).not.toContain('/close');

    // Operator on the same restricted bot still receives the /close guidance.
    sessionReplyMock.mockClear();
    const adminAccepted = workerPool.forkWorker(ds, 'admin follow-up', {
      resume: true,
      turnId: 'om_admin_turn_1',
      trustedCaller: {
        requestUserOpenId: 'ou_admin_only',
        requestLarkAppId: APP_ID,
        senderType: 'user',
      },
    });
    expect(adminAccepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).toContain('/close');

    // /stop by a non-operator (e.g. when /stop is in canTalkDaemonCommands but /close is not)
    // also guides contacting an administrator instead of /close.
    sessionReplyMock.mockClear();
    await handleCommand(
      '/stop',
      ds.session.rootMessageId,
      {
        messageId: 'om_cmd_stop_guest',
        chatId: ds.chatId,
        chatType: 'group',
        content: '/stop',
        senderId: 'ou_guest_user',
        msgType: 'text',
        createTime: String(Date.now()),
        mentions: [],
        rootId: ds.session.rootMessageId,
      } as any,
      {
        activeSessions,
        getActiveCount: () => activeSessions.size,
        lastRepoScan: new Map(),
        sessionReply: sessionReplyMock,
      } as any,
      APP_ID,
    );
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const guestStopReply = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    expect(guestStopReply).not.toContain('/close');
  });

  it('does not suggest /close to a grant-only user blocked by restrictGrantCommands even when /close is downgraded', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      canTalkDaemonCommands: ['/close'],
      restrictGrantCommands: true,
      globalGrants: ['ou_grant_user'],
      executionConcurrency: CONCURRENCY,
    });
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_grant_user';
    fenceSessionForReconciliation(ds);

    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: 'om_grant_turn_1',
      trustedCaller: {
        requestUserOpenId: 'ou_grant_user',
        requestLarkAppId: APP_ID,
        senderType: 'user',
      },
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const reply = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    expect(reply).not.toContain('/close');
  });

  it('keeps /close guidance for a grant-only user when /close is downgraded and grant restriction is off', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      canTalkDaemonCommands: ['/close'],
      globalGrants: ['ou_grant_user'],
      executionConcurrency: CONCURRENCY,
    });
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_grant_user';
    fenceSessionForReconciliation(ds);

    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: 'om_grant_turn_2',
      trustedCaller: {
        requestUserOpenId: 'ou_grant_user',
        requestLarkAppId: APP_ID,
        senderType: 'user',
      },
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).toContain('/close');
  });

  it('guides a grant-only bot to an administrator when restrictGrantCommands bars /close', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      canTalkDaemonCommands: ['/close'],
      restrictGrantCommands: true,
      globalGrants: ['ou_grant_bot'],
      executionConcurrency: CONCURRENCY,
    });
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_grant_bot';
    fenceSessionForReconciliation(ds);

    // This is the same bot-side restriction the real slash route applies first.
    expect(grantCommandRestriction(APP_ID, ds.chatId, 'ou_grant_bot', 'group', true))
      .toEqual({ blocked: true, reason: 'globalGrant' });

    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: 'om_grant_bot_turn',
      trustedCaller: {
        requestUserOpenId: 'ou_grant_bot',
        requestLarkAppId: APP_ID,
        senderType: 'bot',
      },
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const reply = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    expect(reply).not.toContain('/close');
  });

  it('does not suggest /close to a bot whose slash commands are disabled', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_trusted_bot'],
      acceptSlashFromBots: false,
      executionConcurrency: CONCURRENCY,
    });
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_trusted_bot';
    ds.session.lastCallerOpenId = 'ou_trusted_bot';
    fenceSessionForReconciliation(ds);

    expect(classifySlash({
      cliId: 'antigravity', text: '/close', context: 'thread', phase: 'ready',
      passthrough: new Set(), coldStartPassthrough: new Set(),
      senderIsBot: true, acceptSlashFromBots: false,
    })).toEqual({ kind: 'forward', reason: 'bot_gated' });

    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: 'om_slash_opt_out_bot',
      trustedCaller: {
        requestUserOpenId: 'ou_trusted_bot',
        requestLarkAppId: APP_ID,
        senderType: 'bot',
      },
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const reply = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    expect(reply).not.toContain('/close');
  });

  it('keeps the narrowed new-topic operate identity when /stop targets reconciliation', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      allowedChatGroups: ['oc_chat_cap_reject'],
      canTalkDaemonCommands: ['/stop'],
      executionConcurrency: CONCURRENCY,
    });
    writePeerCrossRef(dataDir, APP_ID, { PeerBot: 'ou_crossref_peer' });
    recordTeamBot(dataDir, { unionId: 'on_crossref_peer' });
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);

    // A user-stamped cross-ref peer may use downgraded /stop through this chat,
    // but the new-topic gate does not lend it the raw union's bot operate trust.
    expect(canRunDaemonCommand(
      APP_ID, ds.chatId, 'ou_crossref_peer', undefined, '/stop',
      'on_crossref_peer', 'group', false, false,
    )).toBe(true);
    expect(canRunDaemonCommand(
      APP_ID, ds.chatId, 'ou_crossref_peer', undefined, '/close',
      'on_crossref_peer', 'group', false, false,
    )).toBe(false);

    await handleCommand(
      '/stop',
      ds.session.rootMessageId,
      {
        messageId: 'om_crossref_stop',
        chatId: ds.chatId,
        chatType: 'group',
        content: '/stop',
        senderId: 'ou_crossref_peer',
        senderUnionId: 'on_crossref_peer',
        senderType: 'user',
        msgType: 'text',
        createTime: String(Date.now()),
        mentions: [],
        rootId: ds.session.rootMessageId,
      } as any,
      {
        activeSessions,
        getActiveCount: () => activeSessions.size,
        lastRepoScan: new Map(),
        sessionReply: sessionReplyMock,
      } as any,
      APP_ID,
      undefined,
      { botSender: false, openId: 'ou_crossref_peer', trustUnionId: undefined, trustAppId: undefined },
    );
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const reply = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    expect(reply).not.toContain('/close');
  });

  it.each([
    {
      route: 'new-topic',
      operate: { botSender: false, trustUnionId: undefined },
      expectClose: false,
    },
    {
      route: 'thread',
      operate: { botSender: true, trustUnionId: 'on_crossref_peer' },
      expectClose: true,
    },
    {
      route: 'legacy-new-topic',
      operate: undefined,
      expectClose: false,
    },
    {
      route: 'legacy-stamped',
      operate: undefined,
      senderAppId: 'cli_crossref_peer',
      expectClose: true,
    },
  ])('uses the narrowed $route operate context for a cross-ref bot capacity notice', async ({ route, operate, senderAppId, expectClose }) => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      allowedChatGroups: ['oc_chat_cap_reject'],
      executionConcurrency: CONCURRENCY,
    });
    writePeerCrossRef(dataDir, APP_ID, { PeerBot: 'ou_crossref_peer' });
    recordTeamBot(dataDir, { unionId: 'on_crossref_peer' });
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_crossref_peer';
    fenceSessionForReconciliation(ds);

    // The raw union is a learned team-bot credential, but only the thread entry
    // lends it to operate. New-topic keeps this user-stamped peer on member talk.
    expect(canRunDaemonCommand(
      APP_ID, ds.chatId, 'ou_crossref_peer',
      route === 'thread' || route === 'legacy-stamped' ? 'on_crossref_peer' : undefined,
      '/close', 'on_crossref_peer', 'group', route === 'thread' || route === 'legacy-stamped', false,
      senderAppId,
    )).toBe(expectClose);

    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: `om_${route}_crossref_turn`,
      trustedCaller: {
        requestUserOpenId: 'ou_crossref_peer',
        requestUserUnionId: 'on_crossref_peer',
        requestLarkAppId: APP_ID,
        senderType: 'bot',
        daemonCommandOperate: operate,
        ...(senderAppId ? { senderAppId } : {}),
      } as any,
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    const reply = String((sessionReplyMock.mock.calls[0] as unknown[])[1]);
    if (expectClose) {
      expect(reply).toContain('/close');
    } else {
      expect(reply).not.toContain('/close');
    }
  });

  function registerAdminOnlyBotForIdentityCase(): void {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_admin_only'],
      allowedChatGroups: ['oc_chat_cap_reject'],
      executionConcurrency: CONCURRENCY,
    });
  }

  it('does not combine a union-only caller with an administrator openId', async () => {
    registerAdminOnlyBotForIdentityCase();
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_admin_only';
    sessionStore.updateSession(ds.session);
    fenceSessionForReconciliation(ds);

    expect(canRunDaemonCommand(
      APP_ID, ds.chatId, undefined, 'on_guest_bot', '/close', undefined, 'group', true, false,
    )).toBe(false);
    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: 'om_union_only_guest',
      trustedCaller: {
        requestUserUnionId: 'on_guest_bot',
        requestLarkAppId: APP_ID,
        senderType: 'bot',
        daemonCommandOperate: { botSender: true, trustUnionId: 'on_guest_bot' },
      } as any,
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).not.toContain('/close');
  });

  it('uses a payload-only caller instead of an administrator fallback', async () => {
    registerAdminOnlyBotForIdentityCase();
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_admin_only';
    sessionStore.updateSession(ds.session);
    fenceSessionForReconciliation(ds);

    const accepted = workerPool.forkWorker(ds, {
      content: 'continue please',
      trustedCaller: {
        requestUserOpenId: 'ou_guest_user',
        requestLarkAppId: APP_ID,
        senderType: 'user',
      },
    } as any, {
      resume: true,
      turnId: 'om_payload_only_guest',
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).not.toContain('/close');
  });

  it('keeps /close guidance for an operator carried only in the payload', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'antigravity',
      allowedUsers: ['ou_payload_admin'],
      executionConcurrency: CONCURRENCY,
    });
    const ds = makeWorkerlessSession();
    // The session fallback principal is deliberately NOT an operator.
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_admin_only';
    sessionStore.updateSession(ds.session);
    fenceSessionForReconciliation(ds);

    const accepted = workerPool.forkWorker(ds, {
      content: 'continue please',
      trustedCaller: {
        requestUserOpenId: 'ou_payload_admin',
        requestLarkAppId: APP_ID,
        senderType: 'user',
      },
    } as any, {
      resume: true,
      turnId: 'om_payload_only_admin',
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).toContain('/close');
  });

  it('does not turn an authorization lookup failure into /close guidance', async () => {
    registerAdminOnlyBotForIdentityCase();
    const ds = makeWorkerlessSession();
    ds.session.ownerOpenId = 'ou_admin_only';
    ds.session.lastCallerOpenId = 'ou_admin_only';
    sessionStore.updateSession(ds.session);
    fenceSessionForReconciliation(ds);
    vi.spyOn(botRegistry, 'botAcceptsSlashFromBots').mockImplementation(() => {
      throw new Error('synthetic authorization lookup failure');
    });

    const accepted = workerPool.forkWorker(ds, 'continue please', {
      resume: true,
      turnId: 'om_auth_lookup_failure',
      trustedCaller: {
        requestUserOpenId: 'ou_guest_bot',
        requestLarkAppId: APP_ID,
        senderType: 'bot',
      } as any,
    });
    expect(accepted).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).not.toContain('/close');
  });

  it('does not turn a /stop authorization lookup failure into /close guidance', async () => {
    registerAdminOnlyBotForIdentityCase();
    const ds = makeWorkerlessSession();
    fenceSessionForReconciliation(ds);
    vi.spyOn(botRegistry, 'botAcceptsSlashFromBots').mockImplementation(() => {
      throw new Error('synthetic /stop authorization lookup failure');
    });

    await handleCommand(
      '/stop',
      ds.session.rootMessageId,
      {
        messageId: 'om_stop_auth_failure',
        chatId: ds.chatId,
        chatType: 'group',
        content: '/stop',
        senderId: 'ou_guest_bot',
        senderType: 'app',
        msgType: 'text',
        createTime: String(Date.now()),
        mentions: [],
        rootId: ds.session.rootMessageId,
      } as any,
      {
        activeSessions,
        getActiveCount: () => activeSessions.size,
        lastRepoScan: new Map(),
        sessionReply: sessionReplyMock,
      } as any,
      APP_ID,
    );
    expect(sessionReplyMock).toHaveBeenCalledTimes(1);
    expect(String((sessionReplyMock.mock.calls[0] as unknown[])[1])).not.toContain('/close');
  });
});

describe('execution capacity notice key selection', () => {
  it.each([
    { canClose: false, expected: 'worker.execution_capacity_rejected.reconciliation_required_contact_admin' },
    { canClose: true, expected: 'worker.execution_capacity_rejected.reconciliation_required' },
  ])('selects the reconciliation notice by close permission ($canClose)', ({ canClose, expected }) => {
    expect(executionCapacityRejectionNoticeKey('submission_requires_reconciliation', { canClose })).toBe(expected);
  });

  it.each([
    { canClose: false, expected: 'worker.execution_capacity_rejected.principal_lane_terminal_contact_admin' },
    { canClose: true, expected: 'worker.execution_capacity_rejected.principal_lane_terminal' },
  ])('selects the principal-lane notice by close permission ($canClose)', ({ canClose, expected }) => {
    expect(principalLaneTerminalRejectionNoticeKey({ canClose })).toBe(expected);
  });
});
