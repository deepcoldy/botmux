/**
 * Route-level regression guard for `/rename` (PR review P1).
 *
 * `/rename` is a DAEMON_COMMAND, and the daemon's production routes
 * (handleNewTopic / handleThreadReply) pre-create a sessionStore record +
 * activeSessions entry (worker:null) for session-needing daemon commands
 * BEFORE calling handleCommand. That made command-handler's `if (!ds)`
 * no-active-session branch dead code in production: `/rename Foo` in a fresh
 * topic (or a thread with no session) silently created a phantom session and
 * renamed it — polluting the dashboard's session list.
 *
 * The unit tests in command-handler.test.ts call handleCommand directly and
 * can never catch this, so this file drives the REAL routing handlers and
 * asserts:
 *   - `/rename` with no session: NO sessionStore.createSession, NO
 *     activeSessions entry, and a plain no-active-session reply — on BOTH
 *     production entry paths;
 *   - `/rename` with an existing session still renames it;
 *   - the generic pre-create block stays intact for other session-needing
 *     daemon commands (`/status` as control).
 *
 * Run:  pnpm vitest run test/daemon-rename-route.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';

const mocks = vi.hoisted(() => {
  // Isolate every sessionStore/config read-write under a per-process temp dir
  // (no fs imports here — hoisted code runs before module imports initialize),
  // and make sure hook events run the local (no-op, nothing configured) path
  // instead of forwarding to a live daemon when the test itself runs inside a
  // botmux session shell.
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-rename-route-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  const sessions = new Map<string, any>();
  return {
    dataDir,
    resolveLarkCliHomeForTurn: vi.fn(async () => `${dataDir}/fixture-lark-home`),
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_top'),
    isHumanOpenId: vi.fn(async () => true),
    deleteMessage: vi.fn(async () => true),
    sendEphemeralCard: vi.fn(async () => 'om_ephemeral'),
    addReaction: vi.fn(async (_appId: string, _messageId: string, _emoji: string) => 'reaction_received'),
    removeReaction: vi.fn(async (_appId: string, _messageId: string, _reactionId: string) => {}),
    maybeCreateDefaultWorktree: vi.fn(),
    getChatMode: vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p'),
    getChatName: vi.fn(async () => null as string | null),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    daemonRequest: vi.fn(async () => ({ status: 200, raw: '', body: { sessions: [] } })),
    resolveSender: vi.fn(async (_appId: string, openId: string | undefined, senderType: string | undefined) => (
      openId
        ? { openId, type: senderType === 'app' || senderType === 'bot' ? 'bot' as const : 'user' as const }
        : undefined
    )),
    sessions,
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') => {
      const session = {
        sessionId: `sess-fake-${++seq}`,
        chatId,
        rootMessageId,
        title,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        chatType,
      };
      sessions.set(session.sessionId, session);
      return session;
    }),
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    getSession: vi.fn((sessionId: string) => sessions.get(sessionId)),
    closeSession: vi.fn((sessionId: string) => {
      const session = sessions.get(sessionId);
      if (session) session.status = 'closed';
    }),
    forkWorker: vi.fn((ds: any, _input?: any, _resume?: any, opts?: any) => {
      ds.worker = { killed: false, send: vi.fn() };
      opts?.onAdmission?.('accepted');
      return true;
    }),
    forkAdoptWorker: vi.fn((ds: any) => {
      ds.worker = { killed: false, send: vi.fn() };
      return 'accepted' as const;
    }),
    // Must mirror the real contract: closeSession() always resolves a
    // CloseSessionResult. Returning undefined made the remote-close guard
    // (riff/mojo `closeResult.ok` / `outcome`) read a property of undefined.
    closeWorkerPoolSession: vi.fn(async () => ({
      ok: true as const, outcome: 'closed' as const, alreadyClosed: false, known: true,
    })),
    discoverAdoptableSessions: vi.fn(() => [] as any[]),
    discoverAdoptableZellijSessions: vi.fn(() => [] as any[]),
    discoverClaudeFamilySessions: vi.fn(() => [] as any[]),
    discoverRolloutSessions: vi.fn(() => [] as any[]),
    discoverAntigravitySessions: vi.fn(() => [] as any[]),
    scanMultipleProjects: vi.fn(() => [] as any[]),
    topicStartModelAvailable: true,
    getAvailableBots: vi.fn(async () => [] as any[]),
    downloadResources: vi.fn(async () => ({ attachments: [], needLogin: false })),
    runAutoWorktreeCommit: vi.fn(async (deps: any) => {
      deps.ds.worktreeCreating = true;
    }),
    persistStreamCardState: vi.fn((impl: (...args: any[]) => any, ...args: any[]) => impl(...args)),
    consumeQuota: vi.fn(async () => ({ tracked: true, allow: true, exhausted: false, used: 1, limit: 100 })),
    personalLanePolicyEnabled: false,
    resolveSubstituteChatTrust: vi.fn(async () => ({ external: false, trust: 'internal' as const })),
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
    replyMessage: mocks.replyMessage,
    sendMessage: mocks.sendMessage,
    isHumanOpenId: mocks.isHumanOpenId,
    deleteMessage: mocks.deleteMessage,
    sendEphemeralCard: mocks.sendEphemeralCard,
    addReaction: mocks.addReaction,
    removeReaction: mocks.removeReaction,
    getChatMode: mocks.getChatMode,
    getChatModeStrict: mocks.getChatMode,
    getChatName: mocks.getChatName,
    getChatNameAndMode: mocks.getChatNameAndMode,
  };
});

vi.mock('../src/daemon-internal-client-wrapper.js', () => ({
  createDaemonClientFor: vi.fn(() => ({ request: mocks.daemonRequest })),
}));

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return {
    ...actual,
    createSession: mocks.createSession,
    updateSession: mocks.updateSession,
    getSession: mocks.getSession,
    closeSession: mocks.closeSession,
  };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: mocks.forkWorker,
    forkAdoptWorker: mocks.forkAdoptWorker,
    closeSession: mocks.closeWorkerPoolSession,
    closeSessionForBackgroundCleanup: (sessionId: string) =>
      mocks.closeWorkerPoolSession(sessionId),
  };
});

vi.mock('../src/services/lark-cli-auth.js', async () => {
  const actual = await vi.importActual<any>('../src/services/lark-cli-auth.js');
  return { ...actual, resolveLarkCliHomeForTurn: mocks.resolveLarkCliHomeForTurn };
});

vi.mock('../src/core/session-discovery.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-discovery.js');
  return { ...actual, discoverAdoptableSessions: mocks.discoverAdoptableSessions };
});

vi.mock('../src/core/zellij-adopt-discovery.js', async () => {
  const actual = await vi.importActual<any>('../src/core/zellij-adopt-discovery.js');
  return { ...actual, discoverAdoptableZellijSessions: mocks.discoverAdoptableZellijSessions };
});

vi.mock('../src/services/resumable-session-discovery.js', async () => {
  const actual = await vi.importActual<any>('../src/services/resumable-session-discovery.js');
  return {
    ...actual,
    discoverClaudeFamilySessions: mocks.discoverClaudeFamilySessions,
    discoverRolloutSessions: mocks.discoverRolloutSessions,
    discoverAntigravitySessions: mocks.discoverAntigravitySessions,
  };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    getAvailableBots: mocks.getAvailableBots,
    downloadResources: mocks.downloadResources,
    persistStreamCardState: (...args: any[]) =>
      mocks.persistStreamCardState(actual.persistStreamCardState, ...args),
  };
});

vi.mock('../src/services/project-scanner.js', async () => {
  const actual = await vi.importActual<any>('../src/services/project-scanner.js');
  return { ...actual, scanMultipleProjects: mocks.scanMultipleProjects };
});


vi.mock('../src/services/default-worktree.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/default-worktree.js')>(),
  maybeCreateDefaultWorktree: mocks.maybeCreateDefaultWorktree,
}));

vi.mock('../src/im/lark/card-handler.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/card-handler.js');
  return { ...actual, runAutoWorktreeCommit: mocks.runAutoWorktreeCommit };
});

vi.mock('../src/im/lark/topic-start-card.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/im/lark/topic-start-card.js')>();
  return {
    ...actual,
    topicStartCanChooseModel: (...args: Parameters<typeof actual.topicStartCanChooseModel>) =>
      mocks.topicStartModelAvailable && actual.topicStartCanChooseModel(...args),
  };
});

vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});

vi.mock('../src/services/grant-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/grant-store.js');
  return { ...actual, consumeQuota: mocks.consumeQuota };
});

vi.mock('../src/services/substitute-chat-trust.js', async () => {
  const actual = await vi.importActual<any>('../src/services/substitute-chat-trust.js');
  return { ...actual, resolveSubstituteChatTrust: mocks.resolveSubstituteChatTrust };
});

vi.mock('../src/core/personal-substitute-runtime.js', async () => {
  const actual = await vi.importActual<any>('../src/core/personal-substitute-runtime.js');
  return {
    ...actual,
    resolveEffectiveSubstituteMode: (appId: string) => {
      if (appId !== APP || !mocks.personalLanePolicyEnabled) return actual.resolveEffectiveSubstituteMode(appId);
      const targets = [{ openId: OWNER, name: 'Owner' }];
      return {
        enabled: true,
        targets,
        readOnlyTools: false,
        personalSubstitute: {
          enabled: true, targetBotAppId: APP, targets, readOnlyTools: false, allowExternal: false,
        },
      };
    },
  };
});

import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { localeForBot, t } from '../src/i18n/index.js';
import { sessionAnchorId, sessionKey } from '../src/core/types.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
import { __testOnly_setCascadeTiming } from '../src/core/cli-idle-wait.js';
import { recordBotUnionId } from '../src/services/bot-union-ids-store.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_admitFollowerBehindOpening as admitFollowerBehindOpening,
  __testOnly_claimNewDaemonSession as claimNewDaemonSession,
  __testOnly_handleChatModeConverted as handleChatModeConverted,
  __testOnly_handleDocComment as handleDocComment,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
  __testOnly_onQueuedActivationSubmitted as onQueuedActivationSubmitted,
  __testOnly_prewarmDocCommentSession as prewarmDocCommentSession,
  __testOnly_pollWatchedDocComments as pollWatchedDocComments,
  __testOnly_releaseQueuedActivationReservation as releaseQueuedActivationReservation,
  __testOnly_resolveRootlessTopicReply as resolveRootlessTopicReply,
  __testOnly_resetDocCommentClaims as resetDocCommentClaims,
  __testOnly_retryPendingDocCommentDeliveries as retryPendingDocCommentDeliveries,
} from '../src/daemon.js';
import {
  admitQueuedActivationTail,
  handleQueuedActivationSubmittedAck,
  hasQueuedActivationAdmissionGate,
  reserveQueuedActivationTailAdmission,
  __testOnly_finishTurnReactions as finishTurnReactions,
} from '../src/core/worker-pool.js';
import { __testOnly_resetSessionTurnQueues, runSessionTurn } from '../src/core/session-turn-queue.js';
import { readSessionTurns, recordSessionTurnInput, stageSessionTurnInbound } from '../src/services/session-turns.js';
import type { DaemonSession } from '../src/core/types.js';
import { getDocSubscription, putDocSubscription, removeDocSubscription } from '../src/services/doc-subs-store.js';
import { config } from '../src/config.js';

import { recallProvenIdentityContent } from '../src/core/cli-identity.js';
import { startIpcServer, setIpcAuthSecret } from '../src/core/dashboard-ipc-server.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { setCardDispatcher, setCanTalkChecker, listPendingAsksByAnchor, submitAsk, submitCustomReply, invalidateAll } from '../src/core/ask-broker.js';
import { beginReplyTargetTurn, pickTurnReplyTarget } from '../src/core/reply-target.js';
import { __testOnly_setScheduleAuthorityStore } from '../src/daemon.js';
import type { PendingAsk } from '../src/core/ask-types.js';
import { canOperate, evaluateAskAnswerTalk } from '../src/im/lark/event-dispatcher.js';
import type { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { CODEX_ASYNC_RESTORE_ASK_ORIGIN } from '../src/services/codex-async-user-input.js';

import { sessionIdentityPath } from '../src/core/cli-identity.js';
import { _resetForTest as resetAsks, registerAsk } from '../src/core/ask-broker.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
const APP = 'rename_route_app';
const CHAT = 'oc_rename_route_chat';
const OWNER = 'ou_owner';
const PEER = 'ou_peer_bot';
const PEER_UNION = 'on_peer_bot';
const NOW = new Date().toISOString();
const repoFixtureDirs: string[] = [];

describe('document Ask production routing', () => {
  beforeEach(() => {
    resetRouteTestState();
    resetAsks();
    setActiveSessionsRegistry(activeSessions);
    mocks.isHumanOpenId.mockResolvedValue(true);
    setCanTalkChecker((_app, _chat, by) => by === OWNER);
  });
  afterEach(() => { resetAsks(); activeSessions.clear(); setActiveSessionsRegistry(undefined); });

  const questions = [{ prompt: 'Rebuild?', multiSelect: false, options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }];
  function seedDocument() {
    const anchor = 'doc:fixture:comment';
    const ds = seedThreadSession(anchor, 'document task');
    ds.chatId = anchor; ds.scope = 'chat'; ds.session.scope = 'chat'; ds.session.chatId = anchor;
    ds.session.docCommentTargets = {
      'turn-A': { fileToken: 'fixture', fileType: 'docx', commentId: 'comment', turnId: 'turn-A', replyToOpenId: OWNER },
    };
    return ds;
  }

  it.each(['answer', 'missing-turn', 'unknown-author', 'closed-during-lookup'])(
    'authenticates the real Ask HTTP route and freezes document delivery: %s', async mode => {
      const ds = seedDocument();
      if (mode === 'unknown-author') mocks.isHumanOpenId.mockResolvedValue(false);
      if (mode === 'closed-during-lookup') mocks.isHumanOpenId.mockImplementation(async () => { ds.session.status = 'closed'; return true; });
      let card: PendingAsk | undefined;
      setCardDispatcher({ async send(ask) { card = ask; return { messageId: 'om_document_card' }; } });
      const secret = 'document-ask-test-secret';
      setIpcAuthSecret(secret);
      const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      try {
        const path = '/api/asks';
        const response = fetch(`http://127.0.0.1:${server.port}${path}`, {
          method: 'POST', headers: daemonIpcAuthHeaders({ secret, port: server.port, method: 'POST', path,
            headers: { 'content-type': 'application/json' } }),
          body: JSON.stringify({ sessionId: ds.session.sessionId, larkAppId: 'spoofed-app',
            chatId: 'oc_spoofed', rootMessageId: 'om_spoofed', questions, timeoutMs: 60_000,
            originKind: 'native-user-input', originTurnId: mode === 'missing-turn' ? 'missing' : 'turn-A' }),
        });
        if (mode === 'answer') {
          await vi.waitFor(() => expect(card).toBeDefined());
          expect(card).toMatchObject({ larkAppId: APP, chatId: 'doc:fixture:comment', rootMessageId: null,
            sessionId: ds.session.sessionId, answererOpenId: OWNER,
            deliveryTarget: { kind: 'document-author', openId: OWNER, turnId: 'turn-A' } });
          expect(submitAsk({ askId: card!.askId, nonce: card!.nonce, by: OWNER, selections: [['yes']] })).toBe('accepted');
          expect(await (await response).json()).toMatchObject({ kind: 'answered', answers: [['yes']] });
        } else {
          const result = await response;
          expect(result.status).toBe(mode === 'closed-during-lookup' ? 409 : 422);
          expect(card).toBeUndefined();
        }
      } finally { await server.close(); }
    },
  );

  it('refuses to surface an ask card from a silent listener session into the source group', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER] });
    const ds = seedThreadSession('ml:om_silent_source', 'silent listener task');
    ds.session.messageListenerRun = { sourceMessageId: 'om_silent_source', replyMode: 'none' as const };
    let card: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { card = ask; return { messageId: 'om_should_not_send' }; } });
    const secret = 'silent-ask-test-secret';
    setIpcAuthSecret(secret);
    const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    try {
      const path = '/api/asks';
      const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
        method: 'POST', headers: daemonIpcAuthHeaders({ secret, port: server.port, method: 'POST', path,
          headers: { 'content-type': 'application/json' } }),
        body: JSON.stringify({ sessionId: ds.session.sessionId, larkAppId: APP, chatId: CHAT,
          rootMessageId: 'ml:om_silent_source', questions, timeoutMs: 60_000,
          originKind: 'native-user-input', originTurnId: 'turn-silent' }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ ok: false, error: 'silent_message_listener' });
      expect(card).toBeUndefined();
    } finally { await server.close(); }
  });

  it.each(['button', 'dm-text'] as const)('keeps async document questions private and preserves their reply route after completion: %s', async answerMode => {
    const ds = seedDocument();
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'codex-app',
      allowedUsers: [OWNER], codexAppCleanInput: true });
    bot.resolvedAllowedUsers = [OWNER];
    ds.session.cliId = 'codex-app';
    ds.session.cliSessionId = 'native-document-thread';
    ds.session.workerGeneration = 4;
    ds.session.ownerOpenId = 'ou_unrelated_owner';
    ds.workingDir = '/tmp';
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    let card: PendingAsk | undefined;
    setCardDispatcher({ async send(ask) { card = ask; return { messageId: 'om_async_document_card' }; } });
    const secret = 'async-document-ask-secret';
    setIpcAuthSecret(secret);
    const server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    try {
      const response = fetchDaemonIpc(server.port, '/api/asks', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: ds.session.sessionId, larkAppId: APP, chatId: ds.chatId,
          rootMessageId: null, questions, timeoutMs: 1000, originTurnId: 'turn-A',
          originKind: 'native-user-input-async', requestId: 'call_document',
          asyncUserInput: { threadId: 'native-document-thread', itemId: 'call_document' } }),
      }, secret);
      await vi.waitFor(() => expect(card).toBeDefined());
      expect(card).toMatchObject({ answererOpenId: OWNER,
        deliveryTarget: { kind: 'document-author', openId: OWNER, turnId: 'turn-A' } });
      expect(card!.replyCardTarget).toBeUndefined();
      // Completion may consume the original comment target before a human answers.
      delete ds.session.docCommentTargets!['turn-A'];
      ds.session.docCommentTargets!['turn-B'] = { fileToken: 'other-file', fileType: 'docx',
        commentId: 'other-comment', turnId: 'turn-B', replyToOpenId: 'ou_other_author' };
      if (answerMode === 'button') {
        expect(submitAsk({ askId: card!.askId, nonce: card!.nonce, by: OWNER, selections: [['yes']] })).toBe('accepted');
      } else {
        const data = makeEventData('om_async_document_answer', 'Preserve labels');
        data.message.parent_id = 'om_async_document_card';
        data.message.chat_type = 'p2p';
        await handleNewTopic(data, { ...makeCtx('om_async_document_card', 'om_async_document_answer'), chatType: 'p2p' });
      }
      expect((await response).status).toBe(200);
      const answers = send.mock.calls.map(([message]) => message).filter(message => message.type === 'message');
      expect(answers).toHaveLength(1);
      expect(answers[0].codexAppInput.text).toContain('call_document');
      expect(answers[0].trustedCaller.requestUserOpenId).toBe(OWNER);
      expect(ds.session.docCommentTargets![answers[0].turnId]).toMatchObject({ fileToken: 'fixture', fileType: 'docx',
        commentId: 'comment', replyToOpenId: OWNER, turnId: answers[0].turnId });
      expect(ds.session.cliSessionId).toBe('native-document-thread');
      expect(mocks.createSession).not.toHaveBeenCalled();
    } finally { invalidateAll('fixture cleanup'); await server.close(); setIpcAuthSecret(null); }
  });

  it.each(['new-topic', 'thread'])('DM %s reply answers the document without starting another CLI', async route => {
    let card!: PendingAsk;
    setCardDispatcher({ async send(ask) { card = ask; return { messageId: 'om_document_card' }; } });
    const result = registerAsk({ sessionId: 'doc-session', larkAppId: APP, chatId: 'doc:fixture:comment',
      rootMessageId: null, chatType: 'group', answererOpenId: OWNER, questions, timeoutMs: 60_000,
      deliveryTarget: { kind: 'document-author', openId: OWNER, turnId: 'turn-A', fileToken: 'fixture', commentId: 'comment' } });
    await vi.waitFor(() => expect(card).toBeDefined());
    const data = makeEventData('om_answer', 'Preserve labels', route === 'thread' ? 'om_document_card' : undefined);
    data.message.parent_id = 'om_document_card';
    data.message.chat_type = 'p2p';
    const ctx = { ...makeCtx('om_document_card', 'om_answer'), chatType: 'p2p' };
    if (route === 'new-topic') await handleNewTopic(data, ctx);
    else await handleThreadReply(data, ctx);
    expect(await result).toMatchObject({ kind: 'answered', comment: 'Preserve labels' });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });
});

function makeRepoFixtureDir(): string {
  const root = join(mocks.dataDir, 'repo-fixtures');
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'repo-'));
  repoFixtureDirs.push(dir);
  return dir;
}

function cleanupRepoFixtureDirs(): void {
  for (const dir of repoFixtureDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeEventData(messageId: string, text: string, rootId?: string): any {
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
    message: {
      message_id: messageId,
      root_id: rootId,
      chat_id: CHAT,
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

function makeMentionOnlyEventData(messageId: string, rootId?: string): any {
  const data = makeEventData(messageId, '@@_user_1', rootId);
  data.message.mentions = [{
    key: '@_user_1',
    name: 'TestBot',
    id: { open_id: 'ou_bot' },
  }];
  return data;
}

function makePeerRepoEventData(
  messageId: string,
  senderType: 'app' | 'bot' | 'user',
  rootId?: string,
  senderUnionId: string | null = PEER_UNION,
): any {
  const data = makeEventData(messageId, '/repo', rootId);
  data.sender = {
    sender_id: {
      open_id: PEER,
      ...(typeof senderUnionId === 'string' ? { union_id: senderUnionId } : {}),
    },
    sender_type: senderType,
  };
  return data;
}

function makePeerRepoEventDataWithSplitFooter(
  messageId: string,
  rootId?: string,
): any {
  const repoPath = makeRepoFixtureDir();
  return {
    sender: { sender_id: { open_id: PEER, union_id: PEER_UNION }, sender_type: 'app' },
    message: {
      message_id: messageId,
      root_id: rootId,
      chat_id: CHAT,
      message_type: 'interactive',
      content: JSON.stringify({
        elements: [[
          { tag: 'text', text: `/repo ${repoPath}\n` },
          { tag: 'a', text: 'botmux', href: 'https://github.com/deepcoldy/botmux' },
          { tag: 'text', text: "<font color='grey'> </font>" },
          { tag: 'a', text: '·', href: 'https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1' },
          { tag: 'text', text: "<font color='grey'> 发送给：</font>" },
          { tag: 'at', user_name: 'jihong traex' },
        ]],
      }),
      create_time: String(Date.now()),
    },
  };
}

function makePeerRepoEventDataWithV2FooterElement(
  messageId: string,
  rootId?: string,
): any {
  const repoPath = makeRepoFixtureDir();
  return {
    sender: { sender_id: { open_id: PEER, union_id: PEER_UNION }, sender_type: 'app' },
    message: {
      message_id: messageId,
      root_id: rootId,
      chat_id: CHAT,
      message_type: 'interactive',
      content: JSON.stringify({
        schema: '2.0',
        body: {
          elements: [
            { tag: 'markdown', content: `/repo ${repoPath}` },
            { tag: 'hr' },
            {
              element_id: 'botmux_reply_footer',
              tag: 'markdown',
              content: '[botmux](https://github.com/deepcoldy/botmux)'
                + "<font color='grey'> </font>"
                + '[·](https://github.com/deepcoldy/bot%6Dux#reply-card-footer-v1)'
                + "<font color='grey'> 发送给：</font><at id=ou_owner></at>",
            },
          ],
        },
      }),
      create_time: String(Date.now()),
    },
  };
}

function makeCtx(anchor: string, messageId: string): any {
  return {
    chatId: CHAT,
    messageId,
    chatType: 'group' as const,
    scope: 'thread' as const,
    anchor,
    larkAppId: APP,
  };
}

/** A hand-released promise: parks a queued follower's prompt build so an
 *  opening ACK can be modelled as landing while that build is still awaiting. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(res => { resolve = res; });
  return { promise, resolve };
}

function seedThreadSession(anchor: string, title: string): DaemonSession {
  const ds = {
    scope: 'thread',
    chatId: CHAT,
    chatType: 'group',
    larkAppId: APP,
    worker: null,
    workerPort: null,
    workerToken: null,
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    ownerOpenId: OWNER,
    session: {
      sessionId: 'sess-seeded-' + Math.random().toString(36).slice(2),
      chatId: CHAT,
      rootMessageId: anchor,
      title,
      status: 'active',
      createdAt: NOW,
      larkAppId: APP,
    },
  } as unknown as DaemonSession;
  activeSessions.set(sessionKey(anchor, APP), ds);
  return ds;
}

function seedLiveChatSession(send = vi.fn()): DaemonSession {
  const ds = {
    scope: 'chat',
    chatId: CHAT,
    chatType: 'group',
    larkAppId: APP,
    worker: { killed: false, send },
    workerPort: null,
    workerToken: null,
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    ownerOpenId: OWNER,
    currentReplyTarget: {
      rootMessageId: 'om_stale_root',
      turnId: 'om_stale_turn',
      updatedAt: NOW,
    },
    session: {
      sessionId: 'sess-live-chat-' + Math.random().toString(36).slice(2),
      chatId: CHAT,
      rootMessageId: 'om_original_root',
      title: 'live chat',
      status: 'active',
      createdAt: NOW,
      larkAppId: APP,
      scope: 'chat',
      quoteTargetId: 'om_stale_quote',
      quoteTargetSenderOpenId: 'ou_stale_caller',
      lastCallerOpenId: 'ou_stale_caller',
      currentReplyTarget: {
        rootMessageId: 'om_stale_root',
        turnId: 'om_stale_turn',
        updatedAt: NOW,
      },
    },
  } as unknown as DaemonSession;
  activeSessions.set(sessionKey(CHAT, APP), ds);
  return ds;
}

/** `/th` `/tw` 的「当前目录」：群里已有一个 chat 会话钉在返回的目录上。 */
function registerBotWithCurrentDir(options: { gitRepo?: boolean; bot?: Record<string, unknown> } = {}): string {
  const currentDir = makeRepoFixtureDir();
  if (options.gitRepo) execFileSync('git', ['init', '-q'], { cwd: currentDir });
  const bot = registerBot({
    larkAppId: APP,
    larkAppSecret: 's',
    cliId: 'codex',
    allowedUsers: [OWNER],
    workingDirs: ['/tmp'],
    disableStreamingCard: true,
    ...options.bot,
  });
  bot.resolvedAllowedUsers = [OWNER];
  const existing = seedLiveChatSession();
  existing.workingDir = currentDir;
  existing.session.workingDir = currentDir;
  mocks.sessions.set(existing.session.sessionId, existing.session);
  return currentDir;
}

function seedPendingRawSession(anchor: string): DaemonSession {
  const ds = seedThreadSession(anchor, 'pending raw');
  ds.pendingRepo = true;
  ds.pendingPrompt = '';
  ds.pendingRawInput = '/goal start';
  ds.pendingRawTurnId = 'om_initial_raw';
  ds.pendingSender = { openId: OWNER, type: 'user' };
  return ds;
}

function makeChatSession(sessionId: string, chatId: string, options?: {
  pendingLedger?: boolean;
  pendingRepo?: boolean;
  queued?: boolean;
}): DaemonSession {
  const session = {
    sessionId,
    chatId,
    rootMessageId: `om_${sessionId}`,
    title: sessionId,
    status: 'active' as const,
    createdAt: NOW,
    larkAppId: APP,
    scope: 'chat' as const,
    chatType: 'group' as const,
    queued: options?.queued,
    codexAppDispatchLedger: options?.pendingLedger ? [{
      dispatchId: `dispatch-${sessionId}`,
      turnId: `turn-${sessionId}`,
      dispatchAttempt: 1,
      state: 'prepared' as const,
      content: 'durable work',
      deliverySink: 'lark' as const,
    }] : undefined,
  };
  mocks.sessions.set(sessionId, session);
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP,
    chatId,
    chatType: 'group',
    scope: 'chat',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    pendingRepo: options?.pendingRepo,
  } as DaemonSession;
}

/** All text replied through the mocked Lark client in this test, joined. */
function repliedText(): string {
  return [...mocks.replyMessage.mock.calls, ...mocks.sendMessage.mock.calls]
    .map(call => String(call[2] ?? ''))
    .join('\n');
}

/** Whether a reply carried this i18n entry (compared against the dictionary, not pinned copy). */
function repliedKey(key: string, params?: Record<string, string>): boolean {
  return repliedText().includes(t(key, params, localeForBot(APP)));
}

function crossRefPath(): string {
  return join(mocks.dataDir, `bot-openids-${APP}.json`);
}

function botsInfoPath(): string {
  return join(mocks.dataDir, 'bots-info.json');
}

function botsConfigPath(): string {
  return join(mocks.dataDir, 'bots.json');
}

function botUnionIdsPath(): string {
  return join(mocks.dataDir, 'bot-union-ids.json');
}

function seedSiblingCrossRef(): void {
  mkdirSync(mocks.dataDir, { recursive: true });
  writeFileSync(crossRefPath(), JSON.stringify({ Codex: PEER }));
}

function seedConfiguredSiblingIdentity(): void {
  writeFileSync(botsConfigPath(), JSON.stringify([
    { larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER] },
    { larkAppId: 'repo_sibling_route', larkAppSecret: 's', cliId: 'codex' },
  ]));
  writeFileSync(botsInfoPath(), JSON.stringify([
    { larkAppId: APP, botOpenId: 'ou_receiver_self', botName: 'Receiver', cliId: 'claude-code' },
    { larkAppId: 'repo_sibling_route', botOpenId: 'ou_peer_self', botName: 'Codex', cliId: 'codex' },
  ]));
  recordBotUnionId(mocks.dataDir, 'repo_sibling_route', PEER_UNION);
}

function resetRouteTestState(): void {
  vi.clearAllMocks();
  mocks.personalLanePolicyEnabled = false;
  mocks.replyMessage.mockResolvedValue('om_reply');
  mocks.sendMessage.mockResolvedValue('om_top');
  mocks.getChatMode.mockResolvedValue('group');
  mocks.getChatNameAndMode.mockResolvedValue({ name: null, mode: 'group' });
  activeSessions.clear();
  __testOnly_resetSessionTurnQueues();
  rmSync(crossRefPath(), { force: true });
  rmSync(botsConfigPath(), { force: true });
  rmSync(botsInfoPath(), { force: true });
  rmSync(botUnionIdsPath(), { force: true });
  const bot = registerBot({
    larkAppId: APP,
    larkAppSecret: 's',
    cliId: 'claude-code',
    allowedUsers: [OWNER],
    oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
  });
  bot.resolvedAllowedUsers = [OWNER];
}

describe('issue #4963 — rootless native topic session and ask recovery', () => {
  const ROOT = 'om_issue_4963_daemon_root';
  const THREAD = 'omt_issue_4963_daemon';
  const CARD = 'om_issue_4963_daemon_card';
  const questions = [{ prompt: 'Continue?', multiSelect: false, options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }];

  beforeEach(() => {
    resetRouteTestState();
    resetAsks();
    setActiveSessionsRegistry(activeSessions);
    setCanTalkChecker((_app, _chat, by) => by === OWNER);
  });
  afterEach(() => {
    resetAsks();
    activeSessions.clear();
    setActiveSessionsRegistry(undefined);
  });

  it('matches only the same app/chat native thread and fails closed on ambiguous owners', () => {
    const ds = seedThreadSession(ROOT, 'rootless owner');
    ds.session.larkThreadId = THREAD;
    expect(resolveRootlessTopicReply({ threadId: THREAD }, CHAT, APP)).toEqual({
      scope: 'thread', anchor: ROOT, messageRootId: ROOT,
    });
    expect(resolveRootlessTopicReply({ threadId: THREAD }, 'oc_other_chat', APP)).toBeNull();
    expect(resolveRootlessTopicReply({ threadId: THREAD }, CHAT, 'cli_other_app')).toBeNull();
    expect(resolveRootlessTopicReply({ threadId: 'omt_unmatched' }, CHAT, APP)).toBeNull();

    const other = seedThreadSession('om_issue_4963_second_owner', 'ambiguous owner');
    other.session.larkThreadId = THREAD;
    expect(resolveRootlessTopicReply({ threadId: THREAD }, CHAT, APP)).toBeNull();
  });

  it('prefers the single principal-lane runtime anchor over the un-anchored source wrapper', () => {
    const ds = seedThreadSession(ROOT, 'lane owner');
    ds.session.larkThreadId = THREAD;
    const lane = { ...ds, runtimeRoutingAnchor: 'om_issue_4963_lane_a' } as DaemonSession;
    activeSessions.set(sessionKey('om_issue_4963_lane_a', APP), lane);

    expect(resolveRootlessTopicReply({ threadId: THREAD }, CHAT, APP)).toEqual({
      scope: 'thread', anchor: ROOT, messageRootId: ROOT,
      runtimeRoutingAnchor: 'om_issue_4963_lane_a',
    });
  });

  it('fails closed when one session exposes two distinct principal-lane runtime anchors', () => {
    const ds = seedThreadSession(ROOT, 'multi-lane owner');
    ds.session.larkThreadId = THREAD;
    activeSessions.set(
      sessionKey('om_issue_4963_lane_a', APP),
      { ...ds, runtimeRoutingAnchor: 'om_issue_4963_lane_a' } as DaemonSession,
    );
    activeSessions.set(
      sessionKey('om_issue_4963_lane_b', APP),
      { ...ds, runtimeRoutingAnchor: 'om_issue_4963_lane_b' } as DaemonSession,
    );

    expect(resolveRootlessTopicReply({ threadId: THREAD }, CHAT, APP)).toBeNull();
  });

  it('card recovery applies the same single-lane preference and multi-anchor fail-closed rule', async () => {
    const ds = seedLiveChatSession();
    let delivered = false;
    setCardDispatcher({ async send() { delivered = true; return { messageId: CARD }; } });
    void registerAsk({
      sessionId: ds.session.sessionId, larkAppId: APP, chatId: CHAT,
      rootMessageId: null, cardRootMessageId: ROOT, originKind: 'explicit', requestId: 'rootless-card-lane',
      questions, timeoutMs: 60_000,
    });
    await vi.waitFor(() => expect(delivered).toBe(true));
    // Source wrapper is inserted first under the visible chat key; the lane
    // wrapper is a second registry row for the SAME sessionId.
    const laneA = { ...ds, runtimeRoutingAnchor: 'om_issue_4963_card_lane_a' } as DaemonSession;
    activeSessions.set(sessionKey('om_issue_4963_card_lane_a', APP), laneA);

    expect(resolveRootlessTopicReply({ threadId: THREAD, parentMessageId: CARD }, CHAT, APP)).toEqual({
      scope: 'chat', anchor: CHAT, messageRootId: ROOT,
      runtimeRoutingAnchor: 'om_issue_4963_card_lane_a',
    });

    activeSessions.set(
      sessionKey('om_issue_4963_card_lane_b', APP),
      { ...ds, runtimeRoutingAnchor: 'om_issue_4963_card_lane_b' } as DaemonSession,
    );
    expect(resolveRootlessTopicReply({ threadId: THREAD, parentMessageId: CARD }, CHAT, APP)).toBeNull();
  });

  it('uses an exact quoted pending card to recover its chat session, with strict app/chat isolation', async () => {
    const ds = seedLiveChatSession();
    let delivered = false;
    setCardDispatcher({ async send() { delivered = true; return { messageId: CARD }; } });
    void registerAsk({
      sessionId: ds.session.sessionId, larkAppId: APP, chatId: CHAT,
      rootMessageId: null, cardRootMessageId: ROOT, originKind: 'explicit', requestId: 'rootless-chat-card',
      questions, timeoutMs: 60_000,
    });
    await vi.waitFor(() => expect(delivered).toBe(true));

    expect(resolveRootlessTopicReply({ threadId: THREAD, parentMessageId: CARD }, CHAT, APP)).toEqual({
      scope: 'chat', anchor: CHAT, messageRootId: ROOT,
    });
    expect(resolveRootlessTopicReply({ threadId: THREAD, parentMessageId: CARD }, 'oc_other_chat', APP)).toBeNull();
    expect(resolveRootlessTopicReply({ threadId: THREAD, parentMessageId: CARD }, CHAT, 'cli_other_app')).toBeNull();
    expect(resolveRootlessTopicReply({ threadId: THREAD }, CHAT, APP)).toBeNull();
  });

  it('keeps a real native-thread owner ahead of an exact card quote from a chat session', async () => {
    const thread = seedThreadSession(ROOT, 'real thread wins');
    thread.session.larkThreadId = THREAD;
    const chat = seedLiveChatSession();
    let delivered = false;
    setCardDispatcher({ async send() { delivered = true; return { messageId: CARD }; } });
    void registerAsk({
      sessionId: chat.session.sessionId, larkAppId: APP, chatId: CHAT,
      rootMessageId: null, cardRootMessageId: 'om_other_ask_root', originKind: 'explicit',
      requestId: 'rootless-priority-card', questions, timeoutMs: 60_000,
    });
    await vi.waitFor(() => expect(delivered).toBe(true));

    expect(resolveRootlessTopicReply({ threadId: THREAD, parentMessageId: CARD }, CHAT, APP)).toEqual({
      scope: 'thread', anchor: ROOT, messageRootId: ROOT,
    });
  });

  it.each(['thread', 'chat'] as const)('%s: the recovered root settles the original ask instead of creating a new session', async scope => {
    const ds = scope === 'thread' ? seedThreadSession(ROOT, 'thin thread ask') : seedLiveChatSession();
    if (scope === 'thread') ds.session.larkThreadId = THREAD;
    let delivered = false;
    setCardDispatcher({ async send() { delivered = true; return { messageId: CARD }; } });
    const waiting = registerAsk({
      sessionId: ds.session.sessionId, larkAppId: APP, chatId: CHAT,
      rootMessageId: scope === 'thread' ? ROOT : null,
      ...(scope === 'chat' ? { cardRootMessageId: ROOT } : {}),
      originKind: 'explicit', requestId: `rootless-answer-${scope}`,
      answererOpenId: OWNER, questions, timeoutMs: 60_000,
    });
    await vi.waitFor(() => expect(delivered).toBe(true));
    const messageId = `om_issue_4963_answer_${scope}`;
    const data = makeEventData(messageId, 'answer from thin event');
    data.message.thread_id = THREAD;
    data.message.parent_id = CARD;
    const ctx = {
      ...makeCtx(scope === 'thread' ? ROOT : CHAT, messageId),
      scope, recoveredThreadRootId: ROOT,
      ...(scope === 'chat' ? { replyRootId: ROOT } : {}),
    };
    await handleThreadReply(data, ctx);

    await expect(waiting).resolves.toMatchObject({ kind: 'answered', comment: 'answer from thin event', by: OWNER });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(activeSessions.has(sessionKey(messageId, APP))).toBe(false);
  });

  it('a substitute handoff context without recovered root does not settle the original ask', async () => {
    const ds = seedLiveChatSession();
    let delivered = false;
    setCardDispatcher({ async send() { delivered = true; return { messageId: CARD }; } });
    const waiting = registerAsk({
      sessionId: ds.session.sessionId, larkAppId: APP, chatId: CHAT,
      rootMessageId: null, cardRootMessageId: ROOT, originKind: 'explicit', requestId: 'rootless-substitute',
      answererOpenId: OWNER, questions, timeoutMs: 60_000,
    });
    await vi.waitFor(() => expect(delivered).toBe(true));
    const messageId = 'om_issue_4963_substitute_answer';
    const data = makeEventData(messageId, '@Sub yes');
    data.message.thread_id = THREAD;
    data.message.parent_id = CARD;
    // Exactly the context the fixed dispatcher emits for a substitute trigger:
    // substituteTrigger present, no recoveredThreadRootId, replyRootId=messageId.
    const ctx = {
      ...makeCtx(CHAT, messageId), scope: 'chat', anchor: CHAT,
      replyRootId: messageId,
      substituteTrigger: { target: { openId: 'ou_sub' }, observedMention: { openId: 'ou_sub' } },
    };
    let settled = false;
    waiting.then(() => { settled = true; });
    await handleThreadReply(data, ctx);
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  it('Case 1: a folded chat reply with root_id still settles the aliased topic ask', async () => {
    const ds = seedLiveChatSession();
    let delivered = false;
    setCardDispatcher({ async send() { delivered = true; return { messageId: CARD }; } });
    const waiting = registerAsk({
      sessionId: ds.session.sessionId, larkAppId: APP, chatId: CHAT,
      rootMessageId: null, cardRootMessageId: ROOT, originKind: 'explicit', requestId: 'solo-folded-answer',
      answererOpenId: OWNER, questions, timeoutMs: 60_000,
    });
    await vi.waitFor(() => expect(delivered).toBe(true));
    const messageId = 'om_issue_4963_folded_answer';
    const data = makeEventData(messageId, 'folded alias answer', ROOT);
    data.message.thread_id = THREAD;
    data.message.parent_id = CARD;
    await handleThreadReply(data, {
      ...makeCtx(CHAT, messageId), scope: 'chat', anchor: CHAT, replyRootId: ROOT,
    });

    await expect(waiting).resolves.toMatchObject({ kind: 'answered', comment: 'folded alias answer', by: OWNER });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('a recovered ordinary turn reports the original topic root instead of a new-topic message location', async () => {
    const send = vi.fn();
    const ds = seedLiveChatSession(send);
    ds.session.cliId = 'codex-app';
    ds.session.cliSessionId = 'native-rootless-location';
    ds.workingDir = '/tmp';
    const messageId = 'om_issue_4963_location';
    const data = makeEventData(messageId, 'ordinary recovered follow-up');
    data.message.thread_id = THREAD;
    await handleThreadReply(data, {
      ...makeCtx(CHAT, messageId), scope: 'chat', anchor: CHAT,
      replyRootId: ROOT, recoveredThreadRootId: ROOT,
    });

    const turn = send.mock.calls.map(([message]) => message).find(message => message.type === 'message');
    expect(turn?.content).toContain(`<message_location message_id="${messageId}" placement="thread" root_message_id="${ROOT}" />`);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });
});

describe('shared topic opening recovery routing', () => {
  beforeEach(resetRouteTestState);

  function retainedOpening(root: string, bound = false): DaemonSession {
    const ds = seedThreadSession(root, 'shared opening');
    ds.session.cliId = 'codex';
    if (bound) {
      ds.session.cliSessionId = 'native-bound-thread';
      ds.session.existingAppServerEndpoint = 'unix:///tmp/shared-test.sock';
      ds.session.sharedThreadOpening = {
        endpoint: 'unix:///tmp/shared-test.sock', cwd: '/tmp', title: 'shared opening',
        phase: 'created', threadId: 'native-bound-thread',
      };
    }
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationToken = 'retained-opening-token';
    ds.session.queuedActivationTurnId = 'om_retained_opening';
    ds.session.queuedActivationInput = { content: 'FIRST' };
    return ds;
  }

  it('buffers a successor without reforking while the opening still owns the runtime gate', async () => {
    const root = 'om_shared_opening_wait';
    const ds = retainedOpening(root);
    ds.initialStartPending = true;
    ds.initialStartClaimToken = 'opening-runtime-claim';

    await handleThreadReply(makeEventData('om_shared_wait_successor', 'SECOND', root),
      makeCtx(root, 'om_shared_wait_successor'));

    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ turnId: 'om_shared_wait_successor' }),
    ]);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.initialStartPending).toBe(true);
  });

  it('retries the retained opening before its successor after a failed attempt releases the runtime gate', async () => {
    const root = 'om_shared_opening_retry';
    const ds = retainedOpening(root);
    ds.initialStartPending = false;

    await handleThreadReply(makeEventData('om_shared_retry_successor', 'SECOND', root),
      makeCtx(root, 'om_shared_retry_successor'));

    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ turnId: 'om_shared_retry_successor' }),
    ]);
    expect(mocks.forkWorker).toHaveBeenCalledOnce();
    expect(mocks.forkWorker.mock.calls[0]![1]).toEqual({ content: 'FIRST' });
    expect(mocks.forkWorker.mock.calls[0]![2]).toMatchObject({ turnId: 'om_retained_opening' });
  });

  it('replays the bound shared head from the next IM after admission releases the runtime gate', async () => {
    const root = 'om_shared_bound_retry';
    const ds = retainedOpening(root, true);
    ds.initialStartPending = false;

    await handleThreadReply(makeEventData('om_shared_bound_successor', 'SECOND', root),
      makeCtx(root, 'om_shared_bound_successor'));

    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ turnId: 'om_shared_bound_successor' }),
    ]);
    expect(mocks.forkWorker).toHaveBeenCalledOnce();
    expect(mocks.forkWorker.mock.calls[0]![0]).toBe(ds);
    expect(mocks.forkWorker.mock.calls[0]![1]).toEqual({ content: 'FIRST' });
    expect(mocks.forkWorker.mock.calls[0]![2]).toMatchObject({
      turnId: 'om_retained_opening',
    });
  });
});

describe('/rename production routing — must not pre-create a session (review P1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
    mocks.sendEphemeralCard.mockResolvedValue('om_ephemeral');
    mocks.daemonRequest.mockResolvedValue({ status: 200, raw: '', body: { sessions: [] } });
    mocks.getChatMode.mockResolvedValue('group');
    mocks.getChatNameAndMode.mockResolvedValue({ name: null, mode: 'group' });
    mocks.sessions.clear();
    mocks.forkWorker.mockReset().mockImplementation((ds: any, _input?: any, _resume?: any, opts?: any) => {
      ds.worker = { killed: false, send: vi.fn() };
      opts?.onAdmission?.('accepted');
      return true;
    });
    mocks.forkAdoptWorker.mockImplementation((ds: any) => {
      ds.worker = { killed: false, send: vi.fn() };
      return 'accepted';
    });
    mocks.persistStreamCardState.mockImplementation((impl: (...args: any[]) => any, ...args: any[]) => impl(...args));
    mocks.closeWorkerPoolSession.mockImplementation(async (sessionId: string) => {
      for (const [key, candidate] of activeSessions) {
        if (candidate.session.sessionId !== sessionId) continue;
        candidate.session.status = 'closed';
        activeSessions.delete(key);
        mocks.closeSession(sessionId);
        return { ok: true as const, outcome: 'closed' as const, alreadyClosed: false, known: true };
      }
      return { ok: true as const, outcome: 'closed' as const, alreadyClosed: true, known: false };
    });
    mocks.scanMultipleProjects.mockReturnValue([]);
    mocks.topicStartModelAvailable = true;
    mocks.discoverAdoptableSessions.mockReturnValue([]);
    mocks.discoverAdoptableZellijSessions.mockReturnValue([]);
    mocks.discoverClaudeFamilySessions.mockReturnValue([]);
    mocks.discoverRolloutSessions.mockReturnValue([]);
    mocks.discoverAntigravitySessions.mockReturnValue([]);
    mocks.getAvailableBots.mockResolvedValue([]);
    mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
    activeSessions.clear();
    __testOnly_resetSessionTurnQueues();
    resetDocCommentClaims();
    // master: clear per-bot store files so a seeded cross-ref / bots config from
    // one test can't leak into the next (see the known-peer + /fast tests).
    rmSync(crossRefPath(), { force: true });
    rmSync(botsConfigPath(), { force: true });
    rmSync(botsInfoPath(), { force: true });
    rmSync(botUnionIdsPath(), { force: true });
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
    });
    bot.resolvedAllowedUsers = [OWNER];
  });

  afterEach(() => {
    mocks.addReaction.mockResolvedValue('reaction_received');
    rmSync(crossRefPath(), { force: true });
  });

  it('does not download a new assistant owner attachment into the retiring owner bucket', async () => {
    const ownerA = `ou_${'a'.repeat(32)}`;
    const ownerB = `ou_${'b'.repeat(32)}`;
    const { setAssistantOwner } = await import('../src/services/assistant-owner-store.js');
    const { notifyAssistantOwnerChanged } = await import('../src/core/assistant-mode.js');
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [ownerA, ownerB],
      assistantMode: true, sandbox: 'oncall', workingDirs: ['/tmp'], disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [ownerA, ownerB];
    const send = vi.fn();
    const ds = seedLiveChatSession(send);
    ds.hasHistory = true;
    ds.session.cliSessionId = 'cli-owner-a';
    ds.session.chatType = 'group';
    ds.session.assistantOwnerOpenId = ownerA;
    ds.session.sandbox = 'oncall';
    ds.session.sandboxWithholdBotSecret = true;
    mocks.sessions.set(ds.session.sessionId, ds.session);
    setAssistantOwner(mocks.dataDir, APP, CHAT, ownerA, 'claimed');
    // Model a remote close that has started but cannot settle: the stale active
    // row must remain unable to persist new-owner data in the meantime.
    mocks.closeWorkerPoolSession.mockImplementation(() => new Promise(() => {}));
    setAssistantOwner(mocks.dataDir, APP, CHAT, ownerB, 'admin');
    notifyAssistantOwnerChanged(APP, CHAT, ownerB);
    const data = makeEventData('om_owner_b_secret', 'secret attachment');
    data.sender.sender_id.open_id = ownerB;
    data.message.message_type = 'file';
    data.message.content = JSON.stringify({ file_key: 'file_owner_b_secret', file_name: 'secret.txt' });
    await handleThreadReply(data, { ...makeCtx(CHAT, 'om_owner_b_secret'), scope: 'chat', anchor: CHAT });
    const bucketOwners = mocks.downloadResources.mock.calls
      .filter(call => call[1] === 'om_owner_b_secret')
      .map(call => call[4]);
    expect(bucketOwners).toEqual([]);
    expect(send.mock.calls.some(call => call[0]?.type === 'message')).toBe(false);
  });

  describe('async Ask production HTTP route and inbound answer wiring', () => {
    async function setup(scope: 'chat' | 'thread' = 'thread') {
      const root = scope === 'thread' ? 'om_async_review_root' : CHAT;
      const ds = seedThreadSession(root, 'async review');
      ds.scope = scope; ds.session.scope = scope;
      ds.session.cliId = 'codex-app'; ds.session.cliSessionId = 'native-review-thread';
      ds.session.workerGeneration = 7; ds.workingDir = '/tmp';
      ds.session.ownerOpenId = OWNER;
      const send = vi.fn(); ds.worker = { killed: false, send } as any;
      const bot = registerBot({ larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex-app',
        allowedUsers: [OWNER, 'ou_bystander'], codexAppCleanInput: true });
      bot.resolvedAllowedUsers = [OWNER, 'ou_bystander'];
      setActiveSessionsRegistry(activeSessions);
      setCanTalkChecker((_app, _chat, by) => [OWNER, 'ou_bystander'].includes(by));
      const cards: PendingAsk[] = [];
      setCardDispatcher({ send: async ask => { cards.push(ask); return { messageId: `om_async_card_${cards.length}` }; } });
      setIpcAuthSecret('async-review-fixture-secret');
      const server = await startIpcServer({ host: '127.0.0.1', port: 0, authRequired: true });
      function post(itemId: string, originTurnId = 'om_async_origin', text = false, timeoutMs = 60_000,
        origin: 'async' | 'standalone' = 'async') {
        return fetchDaemonIpc(server.port, '/api/asks', { method: 'POST',
          body: JSON.stringify({ sessionId: ds.session.sessionId, chatId: CHAT, larkAppId: APP,
            rootMessageId: scope === 'thread' ? root : null,
            originKind: origin === 'standalone' ? 'native-user-input-standalone' : 'native-user-input-async',
            requestId: itemId,
            ...(origin === 'standalone' ? {} : { asyncUserInput: { threadId: 'native-review-thread', itemId } }),
            originTurnId, timeoutMs,
            questions: [{ prompt: 'Choose?', multiSelect: false, options: text ? [] : [{ key: 'o0', label: 'Only option' }],
              ...(text ? { inputMode: 'text' } : {}) }],
          }), headers: { 'content-type': 'application/json' },
        }, 'async-review-fixture-secret');
      }
      async function close() {
        invalidateAll('fixture cleanup'); await server.close();
        setIpcAuthSecret(null); setActiveSessionsRegistry(undefined);
      }
      return { ds, root, send, cards, post, close, bot };
    }

    it.each(['codex-app', 'claude-code'] as const)('uses the frozen CLI snapshot for async card admission: %s', async cliId => {
      const h = await setup();
      try {
        h.ds.session.cliId = cliId === 'codex-app' ? 'claude-code' : 'codex-app';
        h.bot.config.cliId = h.ds.session.cliId;
        h.ds.session.cliLaunchSnapshot = { cliId } as NonNullable<typeof h.ds.session.cliLaunchSnapshot>;
        beginReplyTargetTurn(h.ds, h.root, 'om_async_origin', NOW, { senderOpenId: OWNER });
        const response = h.post('call_snapshot', 'om_async_origin', false, 1000);
        if (cliId === 'codex-app') {
          await vi.waitFor(() => expect(h.cards).toHaveLength(1));
          expect(submitAsk({ askId: h.cards[0].askId, nonce: h.cards[0].nonce,
            by: OWNER, selections: [['o0']] })).toBe('accepted');
          expect((await response).status).toBe(200);
          expect(h.send.mock.calls.some(([message]) => message.type === 'message')).toBe(true);
        } else {
          expect((await response).status).toBe(409);
          expect(h.cards).toHaveLength(0);
          expect(h.send).not.toHaveBeenCalled();
        }
      } finally { await h.close(); }
    });

    it.each(['thread', 'chat'] as const)('keeps talk-only human origin parity with blocking card clicks in %s scope', async scope => {
      const h = await setup(scope);
      const caller = 'ou_talk_only';
      try {
        h.bot.config.allowedUsers = [OWNER];
        h.bot.resolvedAllowedUsers = [OWNER];
        h.bot.config.allowedChatGroups = [CHAT];
        setCanTalkChecker(evaluateAskAnswerTalk);
        expect(canOperate(APP, CHAT, caller)).toBe(false);
        expect(evaluateAskAnswerTalk(APP, CHAT, caller, 'group')).toBe(true);
        beginReplyTargetTurn(h.ds, scope === 'thread' ? h.root : undefined, 'om_async_origin', NOW,
          { senderOpenId: caller });
        const response = h.post('call_talk_only');
        await vi.waitFor(() => expect(h.cards).toHaveLength(1));
        const card = h.cards[0];
        expect(card.answererOpenId).toBe(caller);
        // canTalk admits the card; the frozen origin still controls who may answer.
        expect(evaluateAskAnswerTalk(APP, CHAT, OWNER, 'group')).toBe(true);
        expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: OWNER,
          selections: [['o0']] })).toBe('unauthorized');
        expect(submitAsk({ askId: card.askId, nonce: card.nonce, by: caller,
          selections: [['o0']] })).toBe('accepted');
        expect((await response).status).toBe(200);
        const answers = h.send.mock.calls.map(([m]) => m).filter(m => m.type === 'message');
        expect(answers).toHaveLength(1);
        expect(answers[0].trustedCaller.requestUserOpenId).toBe(caller);
        expect(answers[0].codexAppInput.text).toContain('call_talk_only');
        expect(h.ds.session.cliSessionId).toBe('native-review-thread');
      } finally { await h.close(); }
    });

    it.each(['ungranted', 'blocked'] as const)('refuses a frozen human origin without canTalk and shows a notice: %s', async mode => {
      const h = await setup();
      const caller = 'ou_ungranted';
      try {
        h.bot.config.allowedUsers = [OWNER];
        h.bot.resolvedAllowedUsers = [OWNER];
        if (mode === 'blocked') {
          h.bot.config.allowedChatGroups = [CHAT];
          h.bot.resolvedBlockedUsers = [caller];
        }
        setCanTalkChecker(evaluateAskAnswerTalk);
        expect(canOperate(APP, CHAT, caller)).toBe(false);
        expect(evaluateAskAnswerTalk(APP, CHAT, caller, 'group')).toBe(false);
        beginReplyTargetTurn(h.ds, h.root, 'om_async_origin', NOW, { senderOpenId: caller });
        // Keep denial regressions bounded: an incorrectly admitted card times out
        // with HTTP 200, which must fail the explicit 409 assertion below.
        const response = await h.post('call_no_talk', 'om_async_origin', false, 1000);
        expect(response.status).toBe(409);
        expect((await response.json()).error).toBe('async_question_origin_unavailable');
        expect(h.cards).toHaveLength(0);
        expect(repliedText()).toContain('身份不可用');
        expect(h.send).not.toHaveBeenCalled();
      } finally { await h.close(); }
    });

    it('keeps canOperate authority for scheduled creators even when they have canTalk', async () => {
      const h = await setup('chat');
      const creator = 'ou_talk_only_creator';
      const previous = __testOnly_setScheduleAuthorityStore({ getRecord: () => ({ task: {
        id: 'abcd1234', larkAppId: APP, chatId: CHAT, ownerOpenId: creator,
        enabled: false, disabledReason: 'once_completed',
      } }) } as unknown as ScheduleAuthorityStore);
      try {
        h.bot.config.allowedUsers = [OWNER];
        h.bot.resolvedAllowedUsers = [OWNER];
        h.bot.config.allowedChatGroups = [CHAT];
        setCanTalkChecker(evaluateAskAnswerTalk);
        expect(canOperate(APP, CHAT, creator)).toBe(false);
        expect(evaluateAskAnswerTalk(APP, CHAT, creator, 'group')).toBe(true);
        const response = await h.post('call_schedule_talk_only',
          'schedule:abcd1234:00000000-0000-0000-0000-000000000001', false, 1000);
        expect(response.status).toBe(409);
        expect(h.cards).toHaveLength(0);
        expect(repliedText()).toContain('身份不可用');
        expect(h.send).not.toHaveBeenCalled();
      } finally { __testOnly_setScheduleAuthorityStore(previous); await h.close(); }
    });

    it.each(['interjection', 'eviction'] as const)('freezes A at registration and still delivers after %s', async mode => {
      const h = await setup();
      try {
        beginReplyTargetTurn(h.ds, h.root, 'om_async_origin', NOW, { senderOpenId: OWNER });
        const response = h.post('call_freeze');
        await vi.waitFor(() => expect(h.cards).toHaveLength(1));
        const card = h.cards[0];
        expect(card.answererOpenId).toBe(OWNER);
        expect(submitCustomReply({ askId: card.askId, by: 'ou_bystander', text: 'no' })).toBe('unauthorized');
        if (mode === 'interjection') {
          const data = makeEventData('om_async_interjection', 'new ordinary task', h.root);
          data.sender.sender_id.open_id = 'ou_bystander';
          await handleThreadReply(data, makeCtx(h.root, 'om_async_interjection'));
          expect(h.ds.session.lastCallerOpenId).toBe('ou_bystander');
        } else {
          for (let n = 0; n < 40; n++) beginReplyTargetTurn(h.ds, h.root, `om_new_${n}`,
            new Date(Date.now() + n).toISOString(), { senderOpenId: 'ou_bystander' });
          expect(pickTurnReplyTarget(h.ds.session, 'om_async_origin')).toBeUndefined();
        }
        expect(submitCustomReply({ askId: card.askId, by: OWNER, text: 'yes' })).toBe('accepted');
        const res = await response; expect(res.status).toBe(200);
        const turns = h.send.mock.calls.map(([m]) => m).filter(m => m.type === 'message');
        expect(turns.at(-1).codexAppInput.text).toContain('call_freeze');
        expect(turns.at(-1).trustedCaller.requestUserOpenId).toBe(OWNER);
        expect(h.ds.session.cliSessionId).toBe('native-review-thread');
      } finally { await h.close(); }
    });

    it.each(['normal', 'legacy-owner', 'revoked', 'silent'] as const)('handles non-shared scheduled origins after the fire ended: %s', async mode => {
      const h = await setup('chat');
      const previous = __testOnly_setScheduleAuthorityStore({ getRecord: () => ({ task: {
        id: 'abcd1234', larkAppId: APP, chatId: CHAT, ownerOpenId: mode === 'revoked' ? 'ou_removed' : mode === 'legacy-owner' ? undefined : OWNER,
        silent: mode === 'silent', enabled: false, disabledReason: 'once_completed',
      } }) } as unknown as ScheduleAuthorityStore);
      try {
        const response = h.post('call_schedule', 'schedule:abcd1234:00000000-0000-0000-0000-000000000001');
        if (mode === 'normal' || mode === 'legacy-owner') {
          await vi.waitFor(() => expect(h.cards).toHaveLength(1));
          expect(h.cards[0].answererOpenId).toBeUndefined();
          expect(submitCustomReply({ askId: h.cards[0].askId, by: 'ou_bystander', text: 'on duty' })).toBe('accepted');
          expect((await response).status).toBe(200);
          const turn = h.send.mock.calls.map(([m]) => m).find(m => m.type === 'message');
          expect(turn.trustedCaller.requestUserOpenId).toBe('ou_bystander');
          expect(turn.codexAppInput.text).toContain('call_schedule');
        } else {
          const res = await response;
          expect(res.status).toBe(mode === 'silent' ? 200 : 409);
          expect(h.cards).toHaveLength(0);
          if (mode === 'revoked') expect(repliedText()).toContain('身份不可用');
          else expect(mocks.replyMessage).not.toHaveBeenCalled();
        }
      } finally { __testOnly_setScheduleAuthorityStore(previous); await h.close(); }
    });

    it('preserves bot attribution when a canTalk bot answers an autonomous card', async () => {
      const h = await setup('chat');
      try {
        const response = h.post('call_bot_answer', 'trigger:autonomous');
        await vi.waitFor(() => expect(h.cards).toHaveLength(1));
        expect(submitCustomReply({ askId: h.cards[0].askId, by: 'ou_bystander', text: 'reply',
          actor: { botSender: true, senderType: 'bot' } })).toBe('accepted');
        expect((await response).status).toBe(200);
        const turn = h.send.mock.calls.map(([m]) => m).find(m => m.type === 'message');
        expect(turn.trustedCaller.senderType).toBe('bot');
      } finally { await h.close(); }
    });

    it.each(['missing-identity', 'expired', 'replaced'] as const)('shows a visible failure instead of losing the answer: %s', async mode => {
      const h = await setup();
      try {
        if (mode !== 'missing-identity') beginReplyTargetTurn(h.ds, h.root, 'om_async_origin', NOW, { senderOpenId: OWNER });
        const response = h.post('call_failure', 'om_async_origin', false, mode === 'expired' ? 1000 : 60_000);
        if (mode === 'replaced') {
          await vi.waitFor(() => expect(h.cards).toHaveLength(1));
          h.ds.session.workerGeneration = 8;
          expect(submitCustomReply({ askId: h.cards[0].askId, by: OWNER, text: 'yes' })).toBe('accepted');
        }
        const res = await response;
        expect(res.status).toBe(mode === 'expired' ? 200 : 409);
        expect(repliedText()).toMatch(/身份不可用|超时|未送达/);
        expect(h.send.mock.calls.filter(([m]) => m.type === 'message')).toHaveLength(0);
      } finally { await h.close(); }
    });

    it('disambiguates standalone native cards from other pending asks before consuming text', async () => {
      const h = await setup('thread');
      let standaloneResponse: ReturnType<typeof h.post> | undefined;
      try {
        beginReplyTargetTurn(h.ds, h.root, 'om_async_origin', NOW, { senderOpenId: OWNER });
        standaloneResponse = h.post('standalone_one', 'om_async_origin', true, 60_000, 'standalone');
        await vi.waitFor(() => expect(h.cards).toHaveLength(1));
        void registerAsk({ sessionId: h.ds.session.sessionId, larkAppId: APP, chatId: CHAT,
          rootMessageId: h.root, originKind: 'hook', requestId: 'hook_two', timeoutMs: 60_000,
          questions: [{ prompt: 'Hook choice?', multiSelect: false, options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }] });
        await vi.waitFor(() => expect(h.cards).toHaveLength(2));
        const ordinary = makeEventData('om_standalone_unquoted', 'ordinary input', h.root);
        ordinary.message.thread_id = 'omt_standalone_ask';
        await handleThreadReply(ordinary, makeCtx(h.root, 'om_standalone_unquoted'));
        expect(listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: h.root })).toHaveLength(2);
        expect(repliedText()).toContain('多张待答卡片');

        const quoted = makeEventData('om_standalone_quoted', 'answer standalone', h.root);
        quoted.message.thread_id = 'omt_standalone_ask';
        quoted.message.parent_id = h.cards[0]!.cardMessageId ?? 'om_async_card_1';
        await handleThreadReply(quoted, makeCtx(h.root, 'om_standalone_quoted'));
        expect((await standaloneResponse).status).toBe(200);
        expect(listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: h.root })).toHaveLength(1);
      } finally { await h.close(); }
    });

    it('disambiguates restored native text cards from other pending asks', async () => {
      const h = await setup('thread');
      try {
        void registerAsk({ sessionId: h.ds.session.sessionId, larkAppId: APP, chatId: CHAT,
          rootMessageId: h.root, originKind: CODEX_ASYNC_RESTORE_ASK_ORIGIN, requestId: 'restore_one', timeoutMs: 60_000,
          questions: [{ prompt: 'Restored text?', inputMode: 'text', multiSelect: false, options: [] }] });
        void registerAsk({ sessionId: h.ds.session.sessionId, larkAppId: APP, chatId: CHAT,
          rootMessageId: h.root, originKind: 'hook', requestId: 'hook_two', timeoutMs: 60_000,
          questions: [{ prompt: 'Hook choice?', multiSelect: false, options: [{ key: 'yes', label: 'Yes' }, { key: 'no', label: 'No' }] }] });
        await vi.waitFor(() => expect(h.cards).toHaveLength(2));
        const ordinary = makeEventData('om_restore_unquoted', 'ordinary input', h.root);
        ordinary.message.thread_id = 'omt_restore_ask';
        await handleThreadReply(ordinary, makeCtx(h.root, 'om_restore_unquoted'));
        expect(listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: h.root })).toHaveLength(2);
        expect(repliedText()).toContain('多张待答卡片');
      } finally { await h.close(); }
    });

    it.each(['thread', 'chat'] as const)('disambiguates concurrent text cards by exact parent message in %s scope', async scope => {
      const h = await setup(scope);
      try {
        beginReplyTargetTurn(h.ds, scope === 'thread' ? h.root : undefined, 'om_async_origin', NOW,
          { senderOpenId: OWNER });
        const one = h.post('call_one', 'om_async_origin', true);
        const two = h.post('call_two');
        await vi.waitFor(() => expect(h.cards).toHaveLength(2));
        const ctx = (id: string) => ({ ...makeCtx(h.root, id), scope });
        for (const parent of [undefined, 'om_unrelated']) {
          const id = parent ? 'om_bad_quote' : 'om_unquoted';
          const data = makeEventData(id, 'ordinary input', scope === 'thread' ? h.root : undefined);
          if (scope === 'thread') data.message.thread_id = 'omt_async_ask';
          if (parent) data.message.parent_id = parent;
          await handleThreadReply(data, ctx(id));
          expect(listPendingAsksByAnchor({ larkAppId: APP, chatId: CHAT, anchor: h.root })).toHaveLength(2);
        }
        expect(repliedText()).toContain('多张待答卡片');
        const quoted = makeEventData('om_quote_card', 'my voice', scope === 'thread' ? h.root : undefined);
        if (scope === 'thread') quoted.message.thread_id = 'omt_async_ask';
        quoted.message.parent_id = h.cards[0].cardMessageId ?? 'om_async_card_1';
        await handleThreadReply(quoted, ctx('om_quote_card'));
        expect((await one).status).toBe(200);
        const second = h.cards[1];
        expect(submitAsk({ askId: second.askId, nonce: second.nonce, by: OWNER, selections: [['o0']] })).toBe('accepted');
        expect((await two).status).toBe(200);
        const answers = h.send.mock.calls.map(([m]) => m).filter(m => m.type === 'message'
          && m.codexAppInput?.text.includes('send_user_message_question_reply'));
        expect(answers).toHaveLength(2);
        expect(answers[0].codexAppInput.text).toContain('call_one');
        expect(answers[0].codexAppInput.text).not.toContain('call_two');
        expect(answers[1].codexAppInput.text).toContain('call_two');
      } finally { await h.close(); }
    });
  });

  it.each([false, true])('/queue missing session creates nothing (reply=%s)', async reply => {
    const root = 'om_queue_missing';
    const id = reply ? 'om_queue_missing_reply' : root;
    const data = makeEventData(id, '/queue later', reply ? root : undefined);
    if (reply) await handleThreadReply(data, makeCtx(root, id));
    else await handleNewTopic(data, makeCtx(root, id));
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
    expect(repliedText()).toContain('没有活跃的会话');
  });

  it('/queue freezes serial inputs and preserves FIFO IDs, caller, body and reply placement', async () => {
    const root = 'om_queue_root';
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code',
      allowedUsers: [OWNER], codexAppCleanInput: true });
    bot.resolvedAllowedUsers = [OWNER];
    const ds = seedThreadSession(root, 'queue');
    ds.session.cliId = 'codex-app';
    ds.session.cliSessionId = 'native-queue-thread';
    ds.workingDir = '/tmp';
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    // Bot config remains Claude: the existing session's frozen CLI wins.
    for (const [id, text] of [['om_queue_1', 'first <tag>\n/compact is literal text'], ['om_queue_2', 'next']]) {
      await handleThreadReply(makeEventData(id, `/queue ${text}`, root), makeCtx(root, id));
    }
    expect(repliedText()).toContain('已接纳');
    const turns = send.mock.calls.map(([m]) => m).filter(m => m.type === 'message');
    expect(turns).toHaveLength(2);
    expect(turns.map(m => m.turnId)).toEqual(['om_queue_1', 'om_queue_2']);
    expect(turns.map(m => m.codexAppInput.text)).toEqual(['first <tag>\n/compact is literal text', 'next']);
    for (const turn of turns) {
      expect(turn.codexAppSteerable).toBeUndefined();
      expect(turn.trustedCaller).toMatchObject({ requestUserOpenId: OWNER, senderType: 'user' });
      expect(turn.content).not.toContain('/queue');
    }
    expect(ds.session.codexAppDispatchLedger?.map(e => e.turnId)).toEqual(['om_queue_1', 'om_queue_2']);
    for (const entry of ds.session.codexAppDispatchLedger ?? []) {
      expect(entry.codexAppSteerable).toBeUndefined();
      expect(entry.replyTarget).toEqual({ mode: 'thread', rootMessageId: root });
    }
    expect(repliedText()).toContain('已接纳');
  });

  it.each(['other-cli', 'no-worker', 'killed', 'pending-repo', 'empty', 'post', 'sender-denied'])(
    '/queue refuses %s without injecting model input', async mode => {
      const root = 'om_queue_refused';
      const ds = seedThreadSession(root, 'queue refused');
      ds.session.cliId = mode === 'other-cli' ? 'claude-code' : 'codex-app';
      ds.workingDir = '/tmp';
      const send = vi.fn();
      ds.worker = mode === 'no-worker' ? null : { killed: mode === 'killed', send } as any;
      ds.pendingRepo = mode === 'pending-repo';
      // Native birth IDs are immutable per sender. Each parameter is a
      // separate event; reusing the ID across cases fabricated a sender flip.
      const messageId = `om_queue_refusal_${mode}`;
      const data = makeEventData(messageId, mode === 'empty' ? '/queue' : '/queue later', root);
      if (mode === 'post') {
        data.message.message_type = 'post';
        data.message.content = JSON.stringify({ zh_cn: { title: '', content: [[{ tag: 'text', text: '/queue later' }, { tag: 'img', image_key: 'img_fake' }]] } });
      }
      if (mode === 'sender-denied') data.sender.sender_id.open_id = 'ou_unknown';
      await handleThreadReply(data, makeCtx(root, messageId));
      expect(send.mock.calls.filter(([m]) => m.type === 'message')).toHaveLength(0);
      expect(ds.session.codexAppDispatchLedger ?? []).toHaveLength(0);
      expect(repliedText()).not.toContain('已接纳');
    },
  );

  it.each(['idle', 'working'] as const)('/queue publishes this turn and caller identity before IPC while %s', async state => {
    const root = 'om_queue_identity';
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex-app',
      allowedUsers: [OWNER], triggerUserAuth: { enabled: true, tools: ['lark-cli'], unauthorized: {} } as any });
    bot.resolvedAllowedUsers = [OWNER];
    const ds = seedThreadSession(root, 'identity queue');
    ds.session.cliId = 'codex-app'; ds.workingDir = '/tmp'; ds.lastScreenStatus = state;
    // F3: the proven content store is only fed when the live worker reported
    // the proven model; the fixture stands in for that worker.
    ds.reportedIdentityModel = {
      model: 'proven', sandboxEngaged: false, loopbackShared: true,
      workerPid: process.pid, workerGeneration: ds.workerGeneration ?? 1, reportedAt: 1,
    };
    mkdirSync(`${mocks.dataDir}/fixture-lark-home`, { recursive: true });
    const send = vi.fn((message: any) => {
      if (message.type === 'message') {
        const env = recallProvenIdentityContent(mocks.dataDir, ds.session.sessionId, 'om_queue_identity_reply', 'lark-cli');
        expect(env).toContain("BOTMUX_IDENTITY_TURN='om_queue_identity_reply'");
        expect(env).toContain('fixture-lark-home');
      }
    });
    ds.worker = { killed: false, send } as any;
    await handleThreadReply(makeEventData('om_queue_identity_reply', '/queue governed tools', root),
      makeCtx(root, 'om_queue_identity_reply'));
    expect(mocks.resolveLarkCliHomeForTurn).toHaveBeenCalledWith(OWNER);
    expect(send.mock.calls.some(([m]) => m.type === 'message')).toBe(true);
    expect(repliedText()).toContain('轮次不匹配');
  });

  it('/queue rolls back reply metadata when IPC cannot accept the input', async () => {
    const root = 'om_queue_failed';
    const ds = seedThreadSession(root, 'rejected queue');
    ds.session.cliId = 'codex-app'; ds.workingDir = '/tmp';
    ds.session.quoteTargetId = 'om_previous'; ds.session.quoteTargetSenderOpenId = OWNER;
    ds.worker = { killed: false, send: vi.fn(() => { throw new Error('fixture IPC closed'); }) } as any;
    await handleThreadReply(makeEventData('om_queue_failed_reply', '/queue later', root),
      makeCtx(root, 'om_queue_failed_reply'));
    expect(ds.session.quoteTargetId).toBe('om_previous');
    expect(ds.session.replyTargets?.om_queue_failed_reply).toBeUndefined();
    expect(ds.session.turnReplyContexts?.om_queue_failed_reply).toBeUndefined();
    expect(repliedText()).toContain('未能入队');
  });

  it('/queue rechecks worker after the reaction await and does not send to its replacement', async () => {
    const root = 'om_queue_reaction';
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex-app',
      allowedUsers: [OWNER], disableStreamingCard: true });
    bot.resolvedAllowedUsers = [OWNER];
    const ds = seedThreadSession(root, 'reaction queue');
    ds.session.cliId = 'codex-app'; ds.workingDir = '/tmp';
    const original = vi.fn(), replacement = vi.fn();
    ds.worker = { killed: false, send: original } as any;
    mocks.addReaction.mockImplementationOnce(async () => {
      ds.worker = { killed: false, send: replacement } as any;
      return 'reaction_received';
    });
    await handleThreadReply(makeEventData('om_queue_reaction_reply', '/queue later', root),
      makeCtx(root, 'om_queue_reaction_reply'));
    expect(mocks.addReaction).toHaveBeenCalled();
    expect([...original.mock.calls, ...replacement.mock.calls].some(([m]) => m.type === 'message')).toBe(false);
    expect(repliedText()).toContain('未能入队');
  });

  it('/queue refuses a replaced worker after sender lookup without injecting into the replacement', async () => {
    const root = 'om_queue_replaced';
    const ds = seedThreadSession(root, 'queue replaced');
    ds.session.cliId = 'codex-app';
    ds.workingDir = '/tmp';
    const original = vi.fn();
    const replacement = vi.fn();
    ds.worker = { killed: false, send: original } as any;
    mocks.resolveSender.mockImplementationOnce(async () => {
      ds.worker = { killed: false, send: replacement } as any;
      return { openId: OWNER, type: 'user' };
    });
    await handleThreadReply(makeEventData('om_queue_replaced_reply', '/queue later', root),
      makeCtx(root, 'om_queue_replaced_reply'));
    expect([...original.mock.calls, ...replacement.mock.calls].filter(([m]) => m.type === 'message')).toHaveLength(0);
    expect(repliedText()).toContain('未能入队');
  });

  it('new topic: `/rename Foo` replies no-active-session and creates NOTHING', async () => {
    await handleNewTopic(makeEventData('om_new_1', '/rename Foo'), makeCtx('om_new_1', 'om_new_1'));

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
    expect(repliedText()).toContain('没有活跃的会话');
  });

  it.each(['new-topic', 'thread'] as const)('opens %s with the named template and keeps slash-like task text literal', async entry => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER],
      agentAliases: [{ alias: 'review', agentId: 'ag_review' }],
      feishuMentionAgent: { kind: 'template', agentId: 'ag_deleted' },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mkdirSync(mocks.dataDir, { recursive: true });
    writeFileSync(join(mocks.dataDir, 'agents.json'), JSON.stringify({ version: 1, agents: [
      { id: 'ag_review', name: 'Review', exec: { cliId: 'antigravity', model: 'gemini-pro' } },
    ] }));
    const root = entry === 'thread' ? 'om_empty_review' : undefined;
    const id = 'om_review';
    const data = makeMentionOnlyEventData(id, root);
    data.message.content = JSON.stringify({ text: '@_user_1 /agent_review /clear\nsecond line' });
    if (root) await handleThreadReply(data, makeCtx(root, id));
    else await handleNewTopic(data, makeCtx(id, id));
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.createSession.mock.calls[0]![5]).toMatchObject({ cliLaunchSnapshot: {
      cliId: 'antigravity', model: 'gemini-pro', entryAlias: 'review', entryAgent: { kind: 'template', agentId: 'ag_review' },
    } });
  });

  it.each(['new-topic', 'thread'] as const)('keeps host commands usable at %s when a weighted template has been removed', async entry => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER],
      feishuMentionAgent: { kind: 'weighted', candidates: [{ agent: { kind: 'template', agentId: 'ag_deleted' }, weight: 1 }] },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    for (const cmd of ['/sessions', '/rename Example']) {
      const id = cmd === '/sessions' ? 'om_list_sessions' : 'om_rename_session';
      const root = entry === 'thread' ? 'om_empty_topic' : undefined;
      const data = makeMentionOnlyEventData(id, root);
      data.message.content = JSON.stringify({ text: '@_user_1 ' + cmd });
      const ctx = makeCtx(root ?? id, id);
      if (entry === 'thread') await handleThreadReply(data, ctx);
      else await handleNewTopic(data, ctx);
    }
    expect(mocks.daemonRequest).toHaveBeenCalledWith({ method: 'GET', path: '/__daemon/sessions-list?fresh=1' });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(repliedText()).toContain('没有活跃的会话');
  });

  it.each(['new-topic', 'thread'] as const)('explicit `/cli codex` reaches selection when the entry template was removed at %s', async entry => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER],
      feishuMentionAgent: { kind: 'weighted', candidates: [{ agent: { kind: 'template', agentId: 'ag_deleted' }, weight: 1 }] },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = `om_p2_cli_${entry}`;
    const root = entry === 'thread' ? `om_p2_cli_root_${entry}` : undefined;
    const data = makeMentionOnlyEventData(id, root);
    data.message.content = JSON.stringify({ text: '@_user_1 /cli codex' });
    if (entry === 'thread') await handleThreadReply(data, makeCtx(root!, id));
    else await handleNewTopic(data, makeCtx(id, id));
    const text = repliedText();
    expect(text).not.toContain('ag_deleted');
    expect(text).not.toContain('missing or has no execution configuration');
    // Positive control: the explicit CLI choice runs and replaces the selection.
    expect(text).toContain('CLI selected: codex');
  });

  it.each(['new-topic', 'thread'] as const)('`/adopt` reaches adoption discovery when the entry template was removed at %s', async entry => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER],
      feishuMentionAgent: { kind: 'weighted', candidates: [{ agent: { kind: 'template', agentId: 'ag_deleted' }, weight: 1 }] },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mocks.discoverAdoptableSessions.mockReturnValue([]);
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = `om_p2_adopt_${entry}`;
    const root = entry === 'thread' ? `om_p2_adopt_root_${entry}` : undefined;
    const data = makeMentionOnlyEventData(id, root);
    data.message.content = JSON.stringify({ text: '@_user_1 /adopt' });
    if (entry === 'thread') await handleThreadReply(data, makeCtx(root!, id));
    else await handleNewTopic(data, makeCtx(id, id));
    const text = repliedText();
    expect(text).not.toContain('ag_deleted');
    expect(text).not.toContain('missing or has no execution configuration');
    // Positive control: the adopt handler ran its discovery instead of the
    // entry-template resolution throwing before command dispatch.
    expect(mocks.discoverAdoptableSessions).toHaveBeenCalled();
  });

  it('pinned bare `/t` with a removed entry template still returns ready without parsing the template', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
      feishuMentionAgent: { kind: 'weighted', candidates: [{ agent: { kind: 'template', agentId: 'ag_deleted' }, weight: 1 }] },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    const id = 'om_p2_bare_t_bad_template';
    const data = makeMentionOnlyEventData(id);
    data.message.content = JSON.stringify({ text: '@_user_1 /t' });
    await handleNewTopic(data, makeCtx(id, id));
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      id,
      '💬 新话题已创建。请在话题内发送任务，也可以先用 /repo 选择项目。',
      'text',
      true,
    ]);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
  });

  it.each(['new-topic', 'thread'] as const)('preserves the entry Agent for bare `/cli` at %s (no explicit selection)', async entry => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER],
      feishuMentionAgent: { kind: 'cli', selectionKey: 'traex' },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = `om_r4_bare_cli_${entry}`;
    const root = entry === 'thread' ? `om_r4_bare_cli_root_${entry}` : undefined;
    const data = makeMentionOnlyEventData(id, root);
    data.message.content = JSON.stringify({ text: '@_user_1 /cli' });
    if (entry === 'thread') await handleThreadReply(data, makeCtx(root!, id));
    else await handleNewTopic(data, makeCtx(id, id));
    // Bare `/cli` only prints usage; the handler never replaces the snapshot, so
    // the precreated session must still carry the entry-selected TraeX snapshot.
    const intent = mocks.createSession.mock.calls.at(-1)?.[5] as
      { cliLaunchSnapshot?: { cliId?: string } } | undefined;
    expect(intent?.cliLaunchSnapshot?.cliId).toBe('traex');
    expect(repliedText()).not.toContain('CLI selected:');
  });

  it('preserves the entry Agent when `/cli` gets an unresolvable argument', async () => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER],
      feishuMentionAgent: { kind: 'cli', selectionKey: 'traex' },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = 'om_r4_unknown_cli';
    const data = makeMentionOnlyEventData(id);
    data.message.content = JSON.stringify({ text: '@_user_1 /cli definitely-not-a-real-cli' });
    await handleNewTopic(data, makeCtx(id, id));
    const intent = mocks.createSession.mock.calls.at(-1)?.[5] as
      { cliLaunchSnapshot?: { cliId?: string } } | undefined;
    expect(intent?.cliLaunchSnapshot?.cliId).toBe('traex');
    expect(repliedText()).not.toContain('CLI selected:');
  });

  it('validates a model-bearing bare `/t` header against the entry CLI, not the bot default', async () => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'dsh-tui' as never, allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp', disableStreamingCard: true,
      feishuMentionAgent: { kind: 'cli', selectionKey: 'codex' },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = 'om_r4_t_model';
    const data = makeMentionOnlyEventData(id);
    data.message.content = JSON.stringify({ text: '@_user_1 /t /model gpt-5.6-terra' });
    await handleNewTopic(data, makeCtx(id, id));
    // The header carries session state (model) and must create the idle-start
    // Session validated under the entry-selected Codex CLI, not the dsh-tui default.
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    const created = mocks.createSession.mock.results[0]!.value as { modelPin?: { model?: string } };
    expect(created.modelPin?.model).toBe('gpt-5.6-terra');
  });

  it('keeps the entry Agent when an explicit `/cli riff` is rejected by the handler', async () => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER],
      feishuMentionAgent: { kind: 'cli', selectionKey: 'traex' },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = 'om_r5_cli_riff';
    const data = makeMentionOnlyEventData(id);
    data.message.content = JSON.stringify({ text: '@_user_1 /cli riff' });
    await handleNewTopic(data, makeCtx(id, id));
    // The gate may predict a selectable CLI, but the handler hard-rejects Riff;
    // the successfully resolved entry snapshot must remain on the session.
    const intent = mocks.createSession.mock.calls.at(-1)?.[5] as
      { cliLaunchSnapshot?: { cliId?: string } } | undefined;
    expect(intent?.cliLaunchSnapshot?.cliId).toBe('traex');
    expect(repliedText()).toContain('Riff');
  });

  it('keeps the entry Agent when `/cli codex` is rejected by bot-env security policy', async () => {
    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER],
      env: { REVIEW_TEST_VAR: '1' },
      feishuMentionAgent: { kind: 'cli', selectionKey: 'traex' },
    } as Parameters<typeof registerBot>[0]);
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = 'om_r5_cli_env';
    const data = makeMentionOnlyEventData(id);
    data.message.content = JSON.stringify({ text: '@_user_1 /cli codex' });
    await handleNewTopic(data, makeCtx(id, id));
    const intent = mocks.createSession.mock.calls.at(-1)?.[5] as
      { cliLaunchSnapshot?: { cliId?: string } } | undefined;
    expect(intent?.cliLaunchSnapshot?.cliId).toBe('traex');
    expect(repliedText()).toContain('bot env');
  });

  it('bare `/th` with a removed entry template returns ready using the current chat dir without a Session', async () => {
    const currentDir = makeRepoFixtureDir();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
      feishuMentionAgent: { kind: 'weighted', candidates: [{ agent: { kind: 'template', agentId: 'ag_deleted' }, weight: 1 }] },
    });
    bot.botOpenId = 'ou_bot';
    bot.resolvedAllowedUsers = [OWNER];
    const existing = seedLiveChatSession();
    existing.workingDir = currentDir;
    existing.session.workingDir = currentDir;
    mocks.sessions.set(existing.session.sessionId, existing.session);
    mkdirSync(mocks.dataDir, { recursive: true });
    const id = 'om_r5_bare_th';
    const data = makeMentionOnlyEventData(id);
    data.message.content = JSON.stringify({ text: '@_user_1 /th' });
    await handleNewTopic(data, makeCtx(id, id));
    expect(String(mocks.replyMessage.mock.calls[0]?.[2] ?? '')).toContain('新话题已创建');
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('serializes pool creation before drawing or persisting a second same-topic binding', async () => {
    mkdirSync(mocks.dataDir, { recursive: true });
    const home = mkdtempSync(join(mocks.dataDir, 'instance-'));
    writeFileSync(join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'fake' } }), { mode: 0o600 });
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'codex', backendType: 'tmux',
      allowedUsers: [OWNER], workingDir: '/tmp', codexInstancePool: { enabled: true, defaultInstanceId: 'a', scope: 'ordinary-feishu', strategy: 'random', instances: [{ id: 'a', codexHome: home }] } });
    bot.resolvedAllowedUsers = [OWNER];
    const actual = await vi.importActual<typeof import('../src/services/session-store.js')>('../src/services/session-store.js');
    actual.init(APP);
    const original = mocks.createSession.getMockImplementation();
    mocks.createSession.mockImplementation((...args: any[]) => {
      const row = actual.createSession(...args as Parameters<typeof actual.createSession>);
      mocks.sessions.set(row.sessionId, row);
      return row;
    });
    try {
      await Promise.all([
        handleNewTopic(makeEventData('om_pool_a', '/status'), makeCtx('om_pool_same', 'om_pool_a')),
        handleNewTopic(makeEventData('om_pool_b', '/status'), makeCtx('om_pool_same', 'om_pool_b')),
      ]);
      expect(mocks.createSession).toHaveBeenCalledTimes(1);
      expect(actual.listSessions().filter(s => s.rootMessageId === 'om_pool_same')).toHaveLength(1);
      const owner = activeSessions.get(sessionKey('om_pool_same', APP));
      expect(owner?.session.cliInstanceBinding).toMatchObject({ instanceId: 'a', source: 'pool' });
      expect(mocks.closeSession).not.toHaveBeenCalled();
    } finally {
      mocks.createSession.mockImplementation(original!);
      actual.init(APP);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('thread reply with no existing session: `/rename Foo` replies no-active-session and creates NOTHING', async () => {
    await handleThreadReply(
      makeEventData('om_reply_1', '/rename Foo', 'om_root_1'),
      makeCtx('om_root_1', 'om_reply_1'),
    );

    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
    expect(repliedText()).toContain('没有活跃的会话');
  });

  // PR-2 有意变化（docs/design/2026-09-11-command-router.md §9）：thread 入口的 /card /cot
  // 与新话题入口对齐为前置特判——无会话时不再预建 worker:null 的幽灵会话。
  it('thread reply with no existing session: `/card pin status` creates NOTHING and still replies', async () => {
    await handleThreadReply(
      makeEventData('om_reply_card', '/card pin status', 'om_root_card'),
      makeCtx('om_root_card', 'om_reply_card'),
    );
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
    expect(repliedText().length).toBeGreaterThan(0);
  });

  it('thread reply with no existing session: `/term` creates NOTHING and still replies', async () => {
    await handleThreadReply(
      makeEventData('om_reply_term', '/term', 'om_root_term'),
      makeCtx('om_root_term', 'om_reply_term'),
    );
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
    expect(repliedText().length).toBeGreaterThan(0);
  });

  it('thread reply with no existing session: `/cot status` creates NOTHING and still replies', async () => {
    await handleThreadReply(
      makeEventData('om_reply_cot', '/cot status', 'om_root_cot'),
      makeCtx('om_root_cot', 'om_reply_cot'),
    );
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
    expect(repliedText().length).toBeGreaterThan(0);
  });

  it('thread reply with an existing session: `/rename` renames it in place', async () => {
    const ds = seedThreadSession('om_root_2', '旧标题');

    await handleThreadReply(
      makeEventData('om_reply_2', '/rename ZMX 后端集成推进', 'om_root_2'),
      makeCtx('om_root_2', 'om_reply_2'),
    );

    expect(ds.session.title).toBe('ZMX 后端集成推进');
    expect(mocks.updateSession).toHaveBeenCalledWith(ds.session);
    expect(mocks.createSession).not.toHaveBeenCalled();
    // Still exactly the seeded session — nothing new registered.
    expect(activeSessions.size).toBe(1);
    expect(activeSessions.get(sessionKey('om_root_2', APP))).toBe(ds);
    expect(repliedText()).toContain('会话标题已更新');
  });

  it.each([
    { entry: 'new-topic', sender: 'peer', expectedIsBot: true },
    { entry: 'thread', sender: 'peer', expectedIsBot: true },
    { entry: 'thread', sender: 'human', expectedIsBot: false },
  ] as const)('bare /rename preserves the route-resolved sender identity ($entry, $sender)', async ({ entry, sender, expectedIsBot }) => {
    const peerOpenId = 'ou_bare_rename_peer';
    const senderOpenId = sender === 'peer' ? peerOpenId : OWNER;
    mkdirSync(mocks.dataDir, { recursive: true });
    writeFileSync(crossRefPath(), JSON.stringify({ PeerBot: peerOpenId }));
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER, peerOpenId],
      bareRenamePassthrough: true,
    });
    bot.resolvedAllowedUsers = [OWNER, peerOpenId];
    const anchor = `om_bare_rename_${entry}_${sender}`;
    const messageId = `${anchor}_message`;
    const ds = seedThreadSession(anchor, 'bare rename sender identity');
    ds.session.cliId = 'claude-code';
    const send = vi.fn();
    ds.worker = { killed: false, connected: true, send } as any;
    const data = makeEventData(messageId, '/rename', entry === 'thread' ? anchor : undefined);
    // Lark did not stamp sender_type. Only the route's cross-ref can distinguish
    // the registered peer bot from the genuine human control.
    data.sender = { sender_id: { open_id: senderOpenId } };

    if (entry === 'new-topic') await handleNewTopic(data, makeCtx(anchor, messageId));
    else await handleThreadReply(data, makeCtx(anchor, messageId));

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'raw_input', content: '/rename', turnId: messageId,
    }));
    expect(ds.session.quoteTargetSenderOpenId).toBe(senderOpenId);
    expect(ds.session.quoteTargetSenderIsBot).toBe(expectedIsBot);
    expect(ds.session.replyTargets?.[messageId]?.participants).toEqual([
      expect.objectContaining({ openId: senderOpenId, isBot: expectedIsBot }),
    ]);
    expect(ds.session.turnReplyContexts?.[messageId]).toMatchObject({
      replyTargetSenderOpenId: senderOpenId,
      replyTargetSenderIsBot: expectedIsBot,
    });
    expect(mocks.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('non-allowedUsers sender: `/rename` is denied by canOperate on BOTH routes, nothing created/renamed', async () => {
    // The /rename handler itself has no permission gate — it relies entirely on
    // the routes' canOperate gate running BEFORE the existing-session-only
    // special case. This pins that ordering: moving the special case above the
    // gate (e.g. to literally mirror /card//term placement) must fail here.
    const stranger = { sender_id: { open_id: 'ou_stranger' }, sender_type: 'user' };

    // Leg 1 — new topic. Assert the denial text per leg: a no_active_session
    // reply here would mean handleCommand ran BEFORE the gate.
    const newTopicData = makeEventData('om_new_3', '/rename Hacked');
    newTopicData.sender = stranger;
    await handleNewTopic(newTopicData, makeCtx('om_new_3', 'om_new_3'));
    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(repliedText()).not.toContain('没有活跃的会话');

    // Leg 2 — thread reply against a seeded session: the rename must not land.
    mocks.replyMessage.mockClear();
    mocks.sendMessage.mockClear();
    const ds = seedThreadSession('om_root_3', '原标题');
    const replyData = makeEventData('om_reply_3', '/rename Hacked', 'om_root_3');
    replyData.sender = stranger;
    await handleThreadReply(replyData, makeCtx('om_root_3', 'om_reply_3'));
    expect(repliedText()).toContain('仅 allowedUsers 可执行');

    expect(ds.session.title).toBe('原标题');
    expect(mocks.updateSession).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(1); // only the seeded session
  });

  it('control: `/status` in a new topic still pre-creates the session (generic block intact)', async () => {
    await handleNewTopic(makeEventData('om_new_2', '/status'), makeCtx('om_new_2', 'om_new_2'));

    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(activeSessions.has(sessionKey('om_new_2', APP))).toBe(true);
  });

  // The pre-created record is a REAL session: every later turn in this topic
  // routes into it and forks a CLI from it. Historically only `/repo` resolved a
  // pinned dir here, so a session born from any other session-needing daemon
  // command carried NO workingDir and silently ignored the bot's
  // defaultWorkingDir / the chat's oncall binding for the rest of its life.
  it.each([
    ['new topic', false],
    ['thread reply', true],
  ] as const)('%s: `/status` pins the bot default workingDir on the pre-created session', async (_label, reply) => {
    const defaultDir = makeRepoFixtureDir();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      defaultWorkingDir: defaultDir,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const rootId = reply ? 'om_wd_root' : 'om_wd_new';
    const messageId = reply ? 'om_wd_reply' : rootId;
    const data = makeEventData(messageId, '/status', reply ? rootId : undefined);

    if (reply) await handleThreadReply(data, makeCtx(rootId, messageId));
    else await handleNewTopic(data, makeCtx(rootId, messageId));

    const ds = activeSessions.get(sessionKey(rootId, APP));
    expect(ds).toBeDefined();
    expect(ds!.workingDir).toBe(defaultDir);
    expect(ds!.session.workingDir).toBe(defaultDir);
    // Inheriting the dir must NOT turn a non-`/repo` command into a repo picker:
    // these commands fork no CLI of their own.
    expect(ds!.pendingRepo).toBeFalsy();
  });

  // Auto-worktree bots: `defaultWorkingDir` is a worktree BASE, and the ordinary
  // spawn paths answer it with pendingRepo + a detached worktree build. A daemon
  // command must not start that build on the user's behalf, and pinning the base
  // dir instead would run every later turn of this session inside the SHARED
  // repo — exactly the isolation the flag buys. So it stays unpinned.
  it.each([
    ['new topic', false],
    ['thread reply', true],
  ] as const)('%s: `/status` does NOT pin the auto-worktree base dir', async (_label, reply) => {
    const baseDir = makeRepoFixtureDir();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      defaultWorkingDir: baseDir,
      defaultWorkingDirAutoWorktree: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const rootId = reply ? 'om_wt_root' : 'om_wt_new';
    const messageId = reply ? 'om_wt_reply' : rootId;
    const data = makeEventData(messageId, '/status', reply ? rootId : undefined);

    if (reply) await handleThreadReply(data, makeCtx(rootId, messageId));
    else await handleNewTopic(data, makeCtx(rootId, messageId));

    const ds = activeSessions.get(sessionKey(rootId, APP));
    expect(ds).toBeDefined();
    expect(ds!.workingDir).toBeUndefined();
    expect(ds!.session.workingDir).toBeUndefined();
    expect(mocks.runAutoWorktreeCommit).not.toHaveBeenCalled();
  });

  // Guard the other half: with nothing configured there is no dir to pin, and
  // the session must keep the "unset = follow the bot default at fork time"
  // shape rather than being pinned to some fallback here.
  it('control: `/status` with no bot default leaves the session unpinned', async () => {
    await handleNewTopic(makeEventData('om_wd_none', '/status'), makeCtx('om_wd_none', 'om_wd_none'));

    const ds = activeSessions.get(sessionKey('om_wd_none', APP));
    expect(ds).toBeDefined();
    expect(ds!.workingDir).toBeUndefined();
    expect(ds!.session.workingDir).toBeUndefined();
  });

  it.each([
    ['new topic', false],
    ['thread reply', true],
  ] as const)('%s: `/sessions` is available at canTalk level without creating a session', async (_label, reply) => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      allowedChatGroups: [CHAT],
    });
    bot.resolvedAllowedUsers = [OWNER];
    const rootId = reply ? 'om_sessions_root' : 'om_sessions_new';
    const messageId = reply ? 'om_sessions_reply' : rootId;
    const data = makeEventData(messageId, '/sessions', reply ? rootId : undefined);
    data.sender = { sender_id: { open_id: 'ou_talk_only' }, sender_type: 'user' };

    if (reply) await handleThreadReply(data, makeCtx(rootId, messageId));
    else await handleNewTopic(data, makeCtx(rootId, messageId));

    await vi.waitFor(() => expect(repliedText()).toContain('本群话题'));
    expect(repliedText()).not.toContain('仅 allowedUsers 可执行');
    expect(mocks.daemonRequest).toHaveBeenCalledWith({ method: 'GET', path: '/__daemon/sessions-list?fresh=1' });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
  });

  it('regular-group top-level `/sessions` stays top-level even after new-topic routing', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      allowedChatGroups: [CHAT],
    });
    bot.resolvedAllowedUsers = [OWNER];
    const messageId = 'om_sessions_regular_group_top';
    const data = makeEventData(messageId, '/sessions');

    await handleNewTopic(data, {
      ...makeCtx(messageId, messageId),
      regularGroupTopLevel: true,
    });

    await vi.waitFor(() => expect(mocks.sendMessage).toHaveBeenCalled());
    expect(mocks.replyMessage).not.toHaveBeenCalled();
    expect(mocks.sendMessage.mock.calls[0]?.[1]).toBe(CHAT);
    expect(String(mocks.sendMessage.mock.calls[0]?.[2])).toContain('本群话题');
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it.each([
    ['new topic', false],
    ['thread reply', true],
  ] as const)('%s: `/sessions` still denies a sender without canTalk', async (_label, reply) => {
    const rootId = reply ? 'om_sessions_denied_root' : 'om_sessions_denied_new';
    const messageId = reply ? 'om_sessions_denied_reply' : rootId;
    const data = makeEventData(messageId, '/sessions', reply ? rootId : undefined);
    data.sender = { sender_id: { open_id: 'ou_stranger' }, sender_type: 'user' };

    if (reply) await handleThreadReply(data, makeCtx(rootId, messageId));
    else await handleNewTopic(data, makeCtx(rootId, messageId));

    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.daemonRequest).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
  });

  it('pinned cwd + bare `/t` seeds the thread without creating an empty Session', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];

    await handleNewTopic(
      makeEventData('om_bare_force_topic', '/t'),
      makeCtx('om_bare_force_topic', 'om_bare_force_topic'),
    );

    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      'om_bare_force_topic',
      '💬 新话题已创建。请在话题内发送任务，也可以先用 /repo 选择项目。',
      'text',
      true,
    ]);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
  });

  it('thread-root parent_id remains bare `/t` routing metadata, not a quoted task', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const rootId = 'om_force_topic_parent_root';
    const data = makeEventData('om_force_topic_parent_child', '/t', rootId);
    data.message.parent_id = rootId;

    await handleNewTopic(data, makeCtx(rootId, 'om_force_topic_parent_child'));

    expect(mocks.replyMessage.mock.calls[0]?.[2]).toContain('新话题已创建');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
  });

  it('card-off quoted `/t` seeds the thread before starting the quoted task', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const messageId = 'om_force_topic_quoted_task';
    const data = makeEventData(messageId, '/t');
    data.message.parent_id = 'om_distinct_quoted_message';

    await handleNewTopic(data, makeCtx(messageId, messageId));

    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      messageId,
      '↪️ 已转入新话题，正在处理…',
      'text',
      true,
    ]);
    expect(mocks.replyMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.forkWorker.mock.invocationCallOrder[0]!,
    );
    expect(JSON.stringify(mocks.forkWorker.mock.calls[0]?.[1])).toContain('om_distinct_quoted_message');
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
  });

  it('`/t <content>` preserves a paired forward seed in the first worker input', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const messageId = 'om_force_topic_forward_followup';

    await handleNewTopic(
      makeEventData(messageId, '/t 处理这份背景'),
      {
        ...makeCtx(messageId, messageId),
        forwardSeedData: makeEventData('om_force_topic_forward_seed', '转发的原始背景'),
      },
    );

    const openingInput = JSON.stringify(mocks.forkWorker.mock.calls[0]?.[1]);
    expect(openingInput).toContain('转发的原始背景');
    expect(openingInput).toContain('处理这份背景');
    expect(mocks.replyMessage.mock.calls[0]?.[2]).toBe('↪️ 已转入新话题，正在处理…');
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
  });

  function readTopicStartControl(card: any, name: string): any {
    const form = card.body?.elements?.find((element: any) => element.tag === 'form' && element.name === 'topic_start');
    const control = form?.elements?.find((element: any) => element.name === name);
    expect(control, `startup form control ${name}`).toBeDefined();
    return control;
  }

  it('offers recent workspaces from the same human and group when a real topic opens', async () => {
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 'test', cliId: 'codex',
      allowedUsers: [OWNER], workingDirs: ['/tmp'], disableStreamingCard: true, topicStartConfirm: true });
    bot.resolvedAllowedUsers = [OWNER];
    const order = ['other', 'first', 'second', 'foreign', 'third', 'fourth', 'other-bot', 'new', 'other-assistant'];
    mocks.scanMultipleProjects.mockReturnValue(order.map(name => ({ name, path: '/tmp/' + name, type: 'repo', branch: 'main' })));
    const actual = await vi.importActual<typeof import('../src/services/session-store.js')>('../src/services/session-store.js');
    actual.init(APP);
    const rows = [
      ['first', CHAT, OWNER, 6], ['first', CHAT, OWNER, 2], ['second', CHAT, OWNER, 5],
      ['third', CHAT, OWNER, 4], ['fourth', CHAT, OWNER, 3], ['gone', CHAT, OWNER, 7],
      ['foreign', CHAT, 'ou_other', 9], ['other', 'oc_elsewhere', OWNER, 9],
    ] as const;
    for (const [name, chat, owner, day] of rows) {
      const row = actual.createSession(chat, 'om_history_' + name + day, name, 'group', 'thread');
      actual.updateSession({ ...row, larkAppId: APP, ownerOpenId: owner, workingDir: '/tmp/' + name,
        lastCliInput: 'work', lastMessageAt: `2026-11-0${day}T12:00:00Z`, status: 'closed' });
    }
    for (const [name, attributes] of [
      ['other-bot', { larkAppId: 'cli_another', lastCliInput: 'work' }],
      ['new', {}],
      ['other-assistant', { assistantOwnerOpenId: 'ou_other', lastCliInput: 'work' }],
    ] as const) {
      const row = actual.createSession(CHAT, 'om_history_' + name, name, 'group', 'thread');
      actual.updateSession({ ...row, larkAppId: APP, ownerOpenId: OWNER, workingDir: '/tmp/' + name,
        lastMessageAt: '2026-11-09T12:00:00Z', status: 'closed', ...attributes });
    }
    const root = 'om_recent_picker';
    await handleNewTopic(makeEventData(root, '/t'), makeCtx(root, root));
    const card = JSON.parse(String(mocks.replyMessage.mock.calls[0]?.[2]));
    const repoSelect = readTopicStartControl(card, 'topic_start_repo');
    const values = repoSelect.options.map((option: any) => option.value as string)
      .filter((value: string) => value !== '__default__');
    expect(values.slice(0, 3)).toEqual(['/tmp/first', '/tmp/second', '/tmp/third']);
    expect(values.slice(3)).toEqual(order.filter(name => !['first', 'second', 'third'].includes(name)).map(name => '/tmp/' + name));
    expect(values).toHaveLength(order.length);
    expect(readTopicStartControl(card, 'topic_start_submit').value.root_id).toBe(root);
  });

  it('still sends the full workspace picker when recent history cannot be read', async () => {
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 'test', cliId: 'codex',
      allowedUsers: [OWNER], workingDirs: ['/tmp'], disableStreamingCard: true, topicStartConfirm: true });
    bot.resolvedAllowedUsers = [OWNER];
    mocks.scanMultipleProjects.mockReturnValue(['one', 'two'].map(name => ({ name, path: '/tmp/' + name, type: 'repo', branch: 'main' })));
    const store = await import('../src/services/session-store.js');
    const history = vi.spyOn(store, 'listSessions').mockImplementation(() => { throw new Error('SQLite unavailable'); });
    try {
      const root = 'om_recent_unavailable';
      await handleNewTopic(makeEventData(root, '/t'), makeCtx(root, root));
      const card = JSON.parse(String(mocks.replyMessage.mock.calls[0]?.[2]));
      const repoSelect = readTopicStartControl(card, 'topic_start_repo');
      const values = repoSelect.options.map((option: any) => option.value as string)
        .filter((value: string) => value !== '__default__');
      expect(values).toEqual(['/tmp/one', '/tmp/two']);
      expect(readTopicStartControl(card, 'topic_start_submit').value.root_id).toBe(root);
    } finally { history.mockRestore(); }
  });

  it('no pinned cwd + bare `/t` keeps the repo picker setup flow', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
      topicStartConfirm: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    mocks.scanMultipleProjects.mockReturnValue([{
      name: 'botmux',
      path: '/tmp',
      type: 'repo',
      branch: 'master',
    }]);

    await handleNewTopic(
      makeEventData('om_bare_force_topic_picker', '/t'),
      makeCtx('om_bare_force_topic_picker', 'om_bare_force_topic_picker'),
    );

    const ds = activeSessions.get(sessionKey('om_bare_force_topic_picker', APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.replyMessage).toHaveBeenCalledTimes(1);
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      'om_bare_force_topic_picker',
      expect.any(String),
      'interactive',
      true,
    ]);
    expect(ds?.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    const picker = JSON.parse(String(mocks.replyMessage.mock.calls[0]?.[2]));
    const repoSelect = readTopicStartControl(picker, 'topic_start_repo');
    expect(repoSelect.options.map((option: any) => option.value)).toContain('/tmp');
    expect(readTopicStartControl(picker, 'topic_start_submit').value).toMatchObject({
      action: 'topic_start_submit',
      root_id: 'om_bare_force_topic_picker',
      session_id: ds?.session.sessionId,
    });
  });

  it('bare `/t` waits without creating a session when neither repositories nor model selection are available', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'dsh-tui',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    mocks.scanMultipleProjects.mockReturnValue([]);

    await handleNewTopic(
      makeEventData('om_bare_force_topic_no_projects', '/t'),
      makeCtx('om_bare_force_topic_no_projects', 'om_bare_force_topic_no_projects'),
    );

    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      'om_bare_force_topic_no_projects',
      '💬 新话题已创建。请在话题内发送任务，也可以先用 /repo 选择项目。',
      'text',
      true,
    ]);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.addReaction).not.toHaveBeenCalled();
    expect(activeSessions.size).toBe(0);
  });

  it('bare `/t` reports invalid scan directories before claiming topic setup', async () => {
    const missing = '/tmp/botmux-force-topic-directory-does-not-exist';
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: [missing],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];

    await handleNewTopic(
      makeEventData('om_bare_force_topic_invalid_dir', '/t'),
      makeCtx('om_bare_force_topic_invalid_dir', 'om_bare_force_topic_invalid_dir'),
    );

    expect(repliedText()).toContain('配置的工作目录不存在');
    expect(repliedText()).toContain(missing);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('pinned cwd + bare `/t` followed by `/repo` starts the first Session without a close card', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const rootId = 'om_bare_force_topic_then_repo';

    await handleNewTopic(makeEventData(rootId, '/t'), makeCtx(rootId, rootId));
    // The dispatcher rechecks ownership at execution time. Because bare `/t`
    // deliberately kept no active owner, this human thread reply takes the
    // fresh-topic handler even though Lark supplies a root_id/thread_id.
    await handleNewTopic(
      makeEventData('om_first_repo_in_force_topic', '/repo /tmp', rootId),
      makeCtx(rootId, 'om_first_repo_in_force_topic'),
    );

    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(repliedText()).not.toContain('会话已关闭');
    expect(activeSessions.get(sessionKey(rootId, APP))?.workingDir).toBe('/tmp');
  });

  it('pinned cwd + bare `/t` followed by `/adopt` keeps the picker card inside that thread', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    mocks.discoverAdoptableSessions.mockReturnValue([{
      tmuxTarget: '0:1.0',
      panePid: 1000,
      cliPid: 1001,
      cliId: 'claude-code',
      cwd: '/tmp',
      paneCols: 120,
      paneRows: 40,
    }]);
    const rootId = 'om_bare_force_topic_then_adopt';

    await handleNewTopic(makeEventData(rootId, '/t'), makeCtx(rootId, rootId));
    mocks.replyMessage.mockClear();
    mocks.sendMessage.mockClear();

    const adoptReply = makeEventData('om_first_adopt_in_force_topic', '/adopt', rootId);
    adoptReply.message.thread_id = 'omt_bare_force_topic_then_adopt';
    await handleNewTopic(
      adoptReply,
      makeCtx(rootId, 'om_first_adopt_in_force_topic'),
    );

    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      rootId,
      expect.any(String),
      'interactive',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.discoverAdoptableSessions).toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(JSON.stringify(JSON.parse(String(mocks.replyMessage.mock.calls[0]?.[2])))).toContain('adopt_pick');
  });

  it('chat-scope `/adopt` picker stays in the invoking group thread', async () => {
    const ds = seedLiveChatSession();
    mocks.discoverAdoptableSessions.mockReturnValue([{
      tmuxTarget: '0:1.0',
      panePid: 1000,
      cliPid: 1001,
      cliId: 'claude-code',
      cwd: '/tmp',
      paneCols: 120,
      paneRows: 40,
    }]);
    const topicRoot = 'om_chat_scope_adopt_topic';
    const messageId = 'om_chat_scope_adopt_command';
    const event = makeEventData(messageId, '/adopt', topicRoot);
    event.message.thread_id = 'omt_chat_scope_adopt';

    await handleThreadReply(event, {
      chatId: CHAT,
      messageId,
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      replyRootId: topicRoot,
      larkAppId: APP,
    });

    expect(activeSessions.get(sessionKey(CHAT, APP))).toBe(ds);
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.any(String),
      'interactive',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.sendEphemeralCard).not.toHaveBeenCalled();
    expect(mocks.discoverAdoptableSessions).toHaveBeenCalled();
    expect(JSON.stringify(JSON.parse(String(mocks.replyMessage.mock.calls[0]?.[2])))).toContain('adopt_pick');
  });

  it('chat-scope command denial stays in the invoking group thread', async () => {
    const ds = seedLiveChatSession();
    const topicRoot = 'om_chat_scope_denied_topic';
    const messageId = 'om_chat_scope_denied_command';
    const event = makeEventData(messageId, '/rename Hacked', topicRoot);
    event.message.thread_id = 'omt_chat_scope_denied';
    event.sender.sender_id.open_id = 'ou_stranger';

    await handleThreadReply(event, {
      chatId: CHAT,
      messageId,
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      replyRootId: topicRoot,
      larkAppId: APP,
    });

    expect(ds.session.title).toBe('live chat');
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.stringContaining('仅 allowedUsers 可执行'),
      'text',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('`/t /adopt` opens the picker inside the new thread without starting a CLI', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    mocks.discoverAdoptableSessions.mockReturnValue([{
      tmuxTarget: '0:1.0',
      panePid: 1000,
      cliPid: 1001,
      cliId: 'claude-code',
      cwd: '/tmp',
      paneCols: 120,
      paneRows: 40,
    }]);
    const rootId = 'om_force_topic_adopt_composed';

    await handleNewTopic(
      makeEventData(rootId, '/t /adopt'),
      makeCtx(rootId, rootId),
    );

    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      rootId,
      expect.any(String),
      'interactive',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.discoverAdoptableSessions).toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(JSON.stringify(JSON.parse(String(mocks.replyMessage.mock.calls[0]?.[2])))).toContain('adopt_pick');
  });

  it('chat-scope `/close` confirmation stays in the invoking group thread', async () => {
    const ds = seedLiveChatSession();
    const topicRoot = 'om_chat_scope_close_topic';
    const messageId = 'om_chat_scope_close_command';
    const event = makeEventData(messageId, '/close', topicRoot);
    event.message.thread_id = 'omt_chat_scope_close';

    await handleThreadReply(event, {
      chatId: CHAT,
      messageId,
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      replyRootId: topicRoot,
      larkAppId: APP,
    });

    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledWith(ds.session.sessionId, expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
    expect(activeSessions.has(sessionKey(CHAT, APP))).toBe(false);
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.any(String),
      'interactive',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('chat-scope adopted `/detach` confirmation stays in the invoking group thread', async () => {
    const ds = seedLiveChatSession();
    const adoptedFrom = {
      source: 'tmux' as const,
      tmuxTarget: '0:1.0',
      originalCliPid: 1001,
      cwd: '/tmp',
    };
    ds.adoptedFrom = adoptedFrom;
    ds.session.adoptedFrom = adoptedFrom;
    const topicRoot = 'om_chat_scope_detach_topic';
    const messageId = 'om_chat_scope_detach_command';
    const event = makeEventData(messageId, '/detach', topicRoot);
    event.message.thread_id = 'omt_chat_scope_detach';

    await handleThreadReply(event, {
      chatId: CHAT,
      messageId,
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      replyRootId: topicRoot,
      larkAppId: APP,
    });

    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledWith(ds.session.sessionId);
    expect(activeSessions.has(sessionKey(CHAT, APP))).toBe(false);
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.any(String),
      'text',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('chat-scope `/close` confirmation stays in the invoking DM thread', async () => {
    const ds = seedLiveChatSession();
    ds.chatType = 'p2p';
    ds.session.chatType = 'p2p';
    const topicRoot = 'om_dm_close_topic';
    const messageId = 'om_dm_close_command';
    const event = makeEventData(messageId, '/close', topicRoot);
    event.message.thread_id = 'omt_dm_close';

    await handleThreadReply(event, {
      chatId: CHAT,
      messageId,
      chatType: 'p2p',
      scope: 'chat',
      anchor: CHAT,
      replyRootId: topicRoot,
      larkAppId: APP,
    });

    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledWith(ds.session.sessionId, expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
    expect(activeSessions.has(sessionKey(CHAT, APP))).toBe(false);
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.any(String),
      'interactive',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('command precreate keeps a selected runtime lane when no active session exists', async () => {
    mkdirSync(mocks.dataDir, { recursive: true });
    mocks.personalLanePolicyEnabled = true;
    const topicRoot = 'om_personal_lane_precreate_topic';
    const messageId = 'om_personal_lane_precreate_command';
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(topicRoot, 'unrestricted');
    const event = makeEventData(messageId, '/status', topicRoot);
    event.message.thread_id = 'omt_personal_lane_precreate';

    await handleThreadReply(event, {
      ...makeCtx(topicRoot, messageId),
      runtimeRoutingAnchor,
      personalSubstituteSessionLane: 'unrestricted',
      personalSubstituteTrust: { external: false, trust: 'internal' },
      botReadOnlySender: { openId: OWNER, senderType: 'user' },
      replyRootId: topicRoot,
    });

    const created = activeSessions.get(sessionKey(runtimeRoutingAnchor, APP));
    expect(created).toBeDefined();
    expect(mocks.resolveSubstituteChatTrust).toHaveBeenCalledWith(APP, CHAT, { forceRefresh: true });
    expect(created?.session.personalSubstituteSessionLane).toBe('unrestricted');
    expect(activeSessions.has(sessionKey(topicRoot, APP))).toBe(false);
    expect(created?.runtimeRoutingAnchor).toBe(runtimeRoutingAnchor);
    const statusReply = mocks.replyMessage.mock.calls.find(call =>
      typeof call[2] === 'string' && call[2].includes('Session:'))!;
    expect(statusReply).toBeDefined();
    expect(statusReply.slice(0, 2)).toEqual([APP, topicRoot]);
    expect(statusReply[2]).toContain(`Session: ${created!.session.sessionId}`);
    expect(statusReply[2]).not.toContain('personal-substitute:');
  });

  it('personal-substitute `/status` selects the lane session but replies at the visible topic', async () => {
    const topicRoot = 'om_personal_lane_status_topic';
    const messageId = 'om_personal_lane_status_command';
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(topicRoot, 'unrestricted');
    const lane = seedThreadSession(topicRoot, 'owner lane');
    activeSessions.delete(sessionKey(topicRoot, APP));
    lane.session.sessionId = 'sess-owner-lane';
    lane.session.personalSubstituteSessionLane = 'unrestricted';
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    activeSessions.set(sessionKey(runtimeRoutingAnchor, APP), lane);
    const legacy = seedThreadSession(topicRoot, 'legacy visible session');
    legacy.session.sessionId = 'sess-legacy-visible';
    const event = makeEventData(messageId, '/status', topicRoot);
    event.message.thread_id = 'omt_personal_lane_status';

    await handleThreadReply(event, {
      ...makeCtx(topicRoot, messageId),
      runtimeRoutingAnchor,
      replyRootId: topicRoot,
    });

    const statusReply = mocks.replyMessage.mock.calls.find(call =>
      typeof call[2] === 'string' && call[2].includes('Session:'))!;
    expect(statusReply.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.stringContaining('Session: sess-owner-lane'),
      'text',
      true,
    ]);
    expect(statusReply[2]).not.toContain('sess-legacy-visible');
    expect(statusReply[2]).not.toContain('personal-substitute:');
  });

  it('personal-substitute `/close` closes only the selected lane and keeps its reply visible', async () => {
    const topicRoot = 'om_personal_lane_close_topic';
    const messageId = 'om_personal_lane_close_command';
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(topicRoot, 'read-only');
    const lane = seedThreadSession(topicRoot, 'read only lane');
    activeSessions.delete(sessionKey(topicRoot, APP));
    lane.session.sessionId = 'sess-read-only-lane';
    lane.session.personalSubstituteSessionLane = 'read-only';
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    activeSessions.set(sessionKey(runtimeRoutingAnchor, APP), lane);
    const legacy = seedThreadSession(topicRoot, 'legacy visible session');
    legacy.session.sessionId = 'sess-legacy-close-survivor';
    const event = makeEventData(messageId, '/close', topicRoot);
    event.message.thread_id = 'omt_personal_lane_close';

    await handleThreadReply(event, {
      ...makeCtx(topicRoot, messageId),
      runtimeRoutingAnchor,
      replyRootId: topicRoot,
    });

    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledWith(
      'sess-read-only-lane',
      expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }),
    );
    expect(mocks.closeWorkerPoolSession).not.toHaveBeenCalledWith(
      'sess-legacy-close-survivor',
      expect.anything(),
    );
    expect(activeSessions.has(sessionKey(runtimeRoutingAnchor, APP))).toBe(false);
    expect(activeSessions.get(sessionKey(topicRoot, APP))).toBe(legacy);
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.any(String),
      'interactive',
      true,
    ]);
  });

  it('thread-scope `/close` keeps its existing in-thread confirmation route', async () => {
    const topicRoot = 'om_thread_scope_close_topic';
    const messageId = 'om_thread_scope_close_command';
    const ds = seedThreadSession(topicRoot, 'live thread close');
    const event = makeEventData(messageId, '/close', topicRoot);
    event.message.thread_id = 'omt_thread_scope_close';

    await handleThreadReply(event, {
      ...makeCtx(topicRoot, messageId),
      replyRootId: topicRoot,
    });

    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledWith(ds.session.sessionId, expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
    expect(activeSessions.has(sessionKey(topicRoot, APP))).toBe(false);
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      topicRoot,
      expect.any(String),
      'interactive',
      true,
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('chat-scope mid-session `/repo <path>` keeps both lifecycle replies in the invoking group thread', async () => {
    const ds = seedLiveChatSession();
    const oldSessionId = ds.session.sessionId;
    const topicRoot = 'om_chat_scope_repo_topic';
    const messageId = 'om_chat_scope_repo_command';
    const event = makeEventData(messageId, '/repo /tmp', topicRoot);
    event.message.thread_id = 'omt_chat_scope_repo';

    await handleThreadReply(event, {
      chatId: CHAT,
      messageId,
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      replyRootId: topicRoot,
      larkAppId: APP,
    });

    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledWith(oldSessionId);
    expect(activeSessions.get(sessionKey(CHAT, APP))).toBe(ds);
    expect(activeSessions.has(sessionKey(topicRoot, APP))).toBe(false);
    expect(ds.session.sessionId).not.toBe(oldSessionId);
    expect(ds.workingDir).toBe('/tmp');
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.replyMessage.mock.calls.map(call => call.slice(0, 5))).toEqual([
      [APP, topicRoot, expect.stringContaining('会话已关闭'), 'interactive', true],
      [APP, topicRoot, expect.stringContaining('已切换到'), 'text', true],
    ]);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.sendEphemeralCard).not.toHaveBeenCalled();
  });

  it('`/t /repo <path>` selects the first Session repository in one message', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const rootId = 'om_force_topic_repo_composed';

    await handleNewTopic(
      makeEventData(rootId, '/t /repo /tmp'),
      makeCtx(rootId, rootId),
    );

    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(repliedText()).not.toContain('会话已关闭');
    expect(activeSessions.get(sessionKey(rootId, APP))?.workingDir).toBe('/tmp');
  });

  it('card-off pinned cwd + `/t /goal ...` seeds the thread before the initial raw fork', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const rootId = 'om_force_topic_goal_pinned';
    const rawOpening = '/goal 检查实现';

    await handleNewTopic(
      makeEventData(rootId, `/t ${rawOpening}`),
      makeCtx(rootId, rootId),
    );

    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      rootId,
      '↪️ 已转入新话题，正在处理…',
      'text',
      true,
    ]);
    expect(mocks.replyMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.forkWorker.mock.invocationCallOrder[0]!,
    );
    expect(mocks.forkWorker.mock.calls[0]?.[0]?.pendingRawInput).toBe(rawOpening);
    expect(mocks.forkWorker.mock.calls[0]?.[1]).toBe('');
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
  });

  it('card-off no-project fallback + `/t /goal ...` seeds the thread before the initial raw fork', async () => {
    mocks.topicStartModelAvailable = false;
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    mocks.scanMultipleProjects.mockReturnValue([]);
    const rootId = 'om_force_topic_goal_no_projects';
    const rawOpening = '/goal 检查实现';

    await handleNewTopic(
      makeEventData(rootId, `/t ${rawOpening}`),
      makeCtx(rootId, rootId),
    );

    expect(mocks.scanMultipleProjects).toHaveBeenCalled();
    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      rootId,
      '↪️ 已转入新话题，正在处理…',
      'text',
      true,
    ]);
    expect(mocks.replyMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.forkWorker.mock.invocationCallOrder[0]!,
    );
    expect(mocks.forkWorker.mock.calls[0]?.[0]?.pendingRawInput).toBe(rawOpening);
    expect(mocks.forkWorker.mock.calls[0]?.[1]).toBe('');
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
  });



  it('`/t here <content>` reuses the current chat-scope working directory and skips repo selection', async () => {
    const currentDir = makeRepoFixtureDir();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const existing = seedLiveChatSession();
    existing.workingDir = currentDir;
    existing.session.workingDir = currentDir;
    mocks.sessions.set(existing.session.sessionId, existing.session);

    await handleNewTopic(
      makeEventData('om_force_topic_here', '/t here 检查实现'),
      makeCtx('om_force_topic_here', 'om_force_topic_here'),
    );

    const ds = activeSessions.get(sessionKey('om_force_topic_here', APP));
    expect(ds?.workingDir).toBe(currentDir);
    expect(ds?.pendingRepo).toBe(false);
    expect(mocks.scanMultipleProjects).not.toHaveBeenCalled();
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.forkWorker.mock.calls[0]?.[1])).toContain('检查实现');
  });



  it.each([
    ['skill', '/th /teach explain the implementation', '/teach explain the implementation', false],
    ['cold-start passthrough', '/th\n/goal fix login', '/goal fix login', true],
  ])('`/th` followed by a %s keeps the current working directory and forwards the slash text', async (_kind, text, forwarded, raw) => {
    const currentDir = makeRepoFixtureDir();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const existing = seedLiveChatSession();
    existing.workingDir = currentDir;
    existing.session.workingDir = currentDir;
    mocks.sessions.set(existing.session.sessionId, existing.session);

    await handleNewTopic(
      makeEventData('om_th_slash', text),
      makeCtx('om_th_slash', 'om_th_slash'),
    );

    const ds = activeSessions.get(sessionKey('om_th_slash', APP));
    expect(ds?.workingDir).toBe(currentDir);
    expect(ds?.pendingRepo).toBe(false);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    if (raw) {
      expect(mocks.forkWorker.mock.calls[0]?.[0]?.pendingRawInput).toBe(forwarded);
      expect(mocks.forkWorker.mock.calls[0]?.[1]).toBe('');
    } else {
      expect(JSON.stringify(mocks.forkWorker.mock.calls[0])).toContain(forwarded);
    }
  });



  it('`/th` + a precreate daemon command pins the command session to the current working directory', async () => {
    const currentDir = makeRepoFixtureDir();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const existing = seedLiveChatSession();
    existing.workingDir = currentDir;
    existing.session.workingDir = currentDir;
    mocks.sessions.set(existing.session.sessionId, existing.session);

    await handleNewTopic(
      makeEventData('om_th_status', '/th /status'),
      makeCtx('om_th_status', 'om_th_status'),
    );

    const ds = activeSessions.get(sessionKey('om_th_status', APP));
    expect(ds?.workingDir).toBe(currentDir);
    expect(ds?.session.workingDir).toBe(currentDir);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('`/th /status` leaves no pending opening behind: the next real task in the topic forks the CLI', async () => {
    // 命令会话若留着 initialStartPending，话题里之后的每条消息都会排进 activation tail，
    // 永远等不到一个不会发生的开场——整个话题被静默挂起。
    const currentDir = registerBotWithCurrentDir();
    await handleNewTopic(
      makeEventData('om_th_status_next', '/th /status'),
      makeCtx('om_th_status_next', 'om_th_status_next'),
    );
    const ds = activeSessions.get(sessionKey('om_th_status_next', APP))!;
    expect(ds.initialStartPending).toBeFalsy();
    expect(ds.pendingCodexAppText).toBeUndefined();

    await handleThreadReply(
      makeEventData('om_th_status_next_task', '修一下登录', 'om_th_status_next'),
      makeCtx('om_th_status_next', 'om_th_status_next_task'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[0]).toBe(ds);
    expect(ds.workingDir).toBe(currentDir);
    expect(JSON.stringify(mocks.forkWorker.mock.calls[0]?.[1])).toContain('修一下登录');
  });

  it('`/th /cd <dir>` switches the directory instead of hitting the unsettled-opening guard', async () => {
    registerBotWithCurrentDir();
    await handleNewTopic(makeEventData('om_th_cd', '/th /cd /tmp'), makeCtx('om_th_cd', 'om_th_cd'));

    const ds = activeSessions.get(sessionKey('om_th_cd', APP));
    expect(ds?.initialStartPending).toBeFalsy();
    expect(ds?.workingDir).toBe('/tmp');
  });

  it('`/th /restart` publishes the restart card instead of hitting the unsettled-opening guard', async () => {
    registerBotWithCurrentDir();
    await handleNewTopic(makeEventData('om_th_restart', '/th /restart'), makeCtx('om_th_restart', 'om_th_restart'));

    expect(activeSessions.get(sessionKey('om_th_restart', APP))?.initialStartPending).toBeFalsy();
    expect(mocks.replyMessage.mock.calls.some(call => call[3] === 'interactive')).toBe(true);
  });

  it('`/th /status` charges no message quota, like plain `/status`; `/th <task>` still charges', async () => {
    const GUEST = 'ou_th_quota_guest';
    registerBotWithCurrentDir({ bot: { globalGrants: [GUEST], canTalkDaemonCommands: ['/status'] } });
    const guestEvent = (messageId: string, text: string) => {
      const data = makeEventData(messageId, text);
      data.sender = { sender_id: { open_id: GUEST }, sender_type: 'user' };
      return data;
    };

    await handleNewTopic(guestEvent('om_th_quota_status', '/th /status'), makeCtx('om_th_quota_status', 'om_th_quota_status'));
    expect(activeSessions.get(sessionKey('om_th_quota_status', APP))).toBeDefined();
    expect(mocks.consumeQuota).not.toHaveBeenCalled();

    await handleNewTopic(guestEvent('om_th_quota_task', '/th 修登录'), makeCtx('om_th_quota_task', 'om_th_quota_task'));
    expect(mocks.consumeQuota).toHaveBeenCalledTimes(1);
  });

  it.each(['/th /status', '/th /goal 修登录'])('`%s` runs the defaultOncall auto-bind before picking the current directory', async (text) => {
    // 自动绑定会写 bots.json，必须有已加载的配置路径；用完重置，免得路径漏到后面的用例。
    const oncallDir = makeRepoFixtureDir();
    const entry = {
      larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER], workingDirs: ['/tmp'],
      disableStreamingCard: true, defaultOncall: { enabled: true, workingDir: oncallDir, since: 1 },
    };
    writeFileSync(botsConfigPath(), JSON.stringify([entry]));
    try {
      loadBotConfigs();
      registerBot(entry).resolvedAllowedUsers = [OWNER];

      await handleNewTopic(makeEventData('om_th_oncall', text), makeCtx('om_th_oncall', 'om_th_oncall'));

      expect(activeSessions.get(sessionKey('om_th_oncall', APP))?.workingDir).toBe(oncallDir);
    } finally {
      __testOnly_resetBotRegistry();
    }
  });

  it.each(['/th /status', '/th /goal 修登录', '/tw /goal 修登录'])('`%s` with no reusable directory only replies, without creating a session', async (text) => {
    registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER], workingDirs: ['/tmp'], disableStreamingCard: true })
      .resolvedAllowedUsers = [OWNER];

    await handleNewTopic(makeEventData('om_th_nodir', text), makeCtx('om_th_nodir', 'om_th_nodir'));

    expect(repliedKey('daemon.force_topic_current_dir_missing')).toBe(true);
    expect(activeSessions.get(sessionKey('om_th_nodir', APP))).toBeUndefined();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.runAutoWorktreeCommit).not.toHaveBeenCalled();
  });

  it.each(['/th /compact', '/tw /compact'])('`%s` replies like `/t /compact` (needs an existing session) instead of cold-starting', async (text) => {
    registerBotWithCurrentDir({ gitRepo: true });
    await handleNewTopic(makeEventData('om_th_compact', text), makeCtx('om_th_compact', 'om_th_compact'));

    expect(repliedKey('daemon.cmd_requires_session', { cmd: '/compact' })).toBe(true);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.runAutoWorktreeCommit).not.toHaveBeenCalled();
  });

  it.each([
    ['/tw /status', '/status'],
    ['/tw /close', '/close'],
    ['/tw /cd /tmp', '/cd'],
    ['/topic worktree /status', '/status'],
  ])('`%s` is rejected up front: no session and no worktree build', async (text, cmd) => {
    // worktree 在后台异步建，命令执行时还没有落地目录：/status 报基目录、/cd 被 worktree
    // 盖掉、/close 之后 worktree 照建。这里必须在建会话之前就拒绝。
    registerBotWithCurrentDir({ gitRepo: true });
    await handleNewTopic(makeEventData('om_tw_cmd', text), makeCtx('om_tw_cmd', 'om_tw_cmd'));

    expect(repliedKey('daemon.force_topic_worktree_command_unsupported', { cmd })).toBe(true);
    expect(activeSessions.get(sessionKey('om_tw_cmd', APP))).toBeUndefined();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.runAutoWorktreeCommit).not.toHaveBeenCalled();
  });

  it('`/tw /goal …` cold-starts the raw command in the forced worktree without a trailing empty `<user_message>` turn', async () => {
    const currentDir = registerBotWithCurrentDir({ gitRepo: true });
    await handleNewTopic(makeEventData('om_tw_goal', '/tw /goal 修登录'), makeCtx('om_tw_goal', 'om_tw_goal'));

    const ds = activeSessions.get(sessionKey('om_tw_goal', APP))!;
    const setup = (ds.session as any).pendingRepoSetup;
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingCodexAppText).toBeUndefined();
    expect(setup).toMatchObject({ rawInput: '/goal 修登录', force: true, reuseExisting: true });
    expect(setup.codexAppText).toBeUndefined();
    expect(mocks.runAutoWorktreeCommit).toHaveBeenCalledWith(expect.objectContaining({
      ds,
      baseDir: currentDir,
      force: true,
      reuseExisting: true,
      branch: expect.stringMatching(/^wt\/botmux-/),
    }));

    const { commitRepoSelection } = await import('../src/im/lark/card-handler.js');
    await commitRepoSelection({
      ds, rootId: 'om_tw_goal', larkAppId: APP, activeSessions, sessionReply: async () => 'om_x',
    }, currentDir, 'wt', { suppressConfirmReply: true });

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[1]).toBe('');
    expect(ds.pendingRawInput).toBe('/goal 修登录');
    expect(ds.pendingFollowUpInput).toBeUndefined();
  });

  it('`/tw <content>` creates a topic that starts from a worktree of the current chat working directory', async () => {
    const repoRoot = makeRepoFixtureDir();
    const currentDir = join(repoRoot, 'packages', 'app');
    mkdirSync(currentDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoRoot });
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const existing = seedLiveChatSession();
    existing.workingDir = currentDir;
    existing.session.workingDir = currentDir;
    mocks.sessions.set(existing.session.sessionId, existing.session);

    await handleNewTopic(
      makeEventData('om_force_topic_worktree', '/tw 检查实现'),
      makeCtx('om_force_topic_worktree', 'om_force_topic_worktree'),
    );

    const ds = activeSessions.get(sessionKey('om_force_topic_worktree', APP));
    expect(ds?.workingDir).toBe(currentDir);
    expect(ds?.pendingRepo).toBe(true);
    expect(ds?.initialStartPending).toBe(false);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.runAutoWorktreeCommit).toHaveBeenCalledWith(expect.objectContaining({
      ds,
      anchor: 'om_force_topic_worktree',
      baseDir: currentDir,
      prompt: expect.stringContaining('检查实现'),
      force: true,
      targetSubdir: join('packages', 'app'),
    }));
  });



  it.each(['accepted', 'deferred', 'rejected', 'pre-ready exit', 'closed', 'card on', 'silent'] as const)(
    'adds the first DM receipt only for an admitted auto-worktree fork (%s)',
    async outcome => {
      const dir = makeRepoFixtureDir();
      const bot = registerBot({
        larkAppId: APP, larkAppSecret: 's', cliId: 'codex', allowedUsers: [OWNER],
        defaultWorkingDir: dir, defaultWorkingDirAutoWorktree: true,
        disableStreamingCard: outcome !== 'card on', silentTurnReactions: outcome === 'silent',
      });
      bot.resolvedAllowedUsers = [OWNER];
      const worktreeReady = deferred();
      mocks.maybeCreateDefaultWorktree.mockImplementationOnce(async () => {
        await worktreeReady.promise;
        return { dir };
      });
      const { runAutoWorktreeCommit } = await vi.importActual<typeof import('../src/im/lark/card-handler.js')>(
        '../src/im/lark/card-handler.js',
      );
      let worktreeCommit: Promise<void> | undefined;
      mocks.runAutoWorktreeCommit.mockImplementationOnce(async deps => {
        worktreeCommit = runAutoWorktreeCommit(deps);
        await worktreeCommit;
      });

      const messageId = 'om_worktree_dm_opening';
      const data = makeEventData(messageId, 'hello');
      data.message.chat_type = 'p2p';
      await handleThreadReply(data, { ...makeCtx(messageId, messageId), chatType: 'p2p' });
      const ds = activeSessions.get(sessionKey(messageId, APP))!;
      expect(ds?.pendingRepo).toBe(true);
      expect(worktreeCommit).toBeDefined();
      expect(mocks.addReaction).not.toHaveBeenCalled();

      const reactionReady = deferred();
      mocks.addReaction.mockImplementation(async () => {
        await reactionReady.promise;
        return 'reaction_received';
      });
      const worker = Object.assign(new EventEmitter(), { killed: false });
      mocks.forkWorker.mockImplementationOnce((owner, _input, _resume, opts) => {
        if (outcome === 'deferred' || outcome === 'rejected') {
          opts?.onAdmission?.(outcome);
          return outcome === 'deferred';
        }
        owner.worker = worker;
        opts?.onAdmission?.('accepted');
        return true;
      });
      worktreeReady.resolve();
      await worktreeCommit;
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);

      if (outcome === 'rejected' || outcome === 'card on' || outcome === 'silent') {
        reactionReady.resolve();
        expect(mocks.addReaction).not.toHaveBeenCalled();
        expect(ds.pendingRepo).toBe(outcome === 'rejected');
        return;
      }
      if (outcome === 'deferred') {
        expect(mocks.addReaction).not.toHaveBeenCalled();
        ds.worker = worker as unknown as DaemonSession['worker'];
        mocks.forkWorker.mock.calls[0]?.[3]?.onAdmission?.('accepted');
      }
      expect(mocks.addReaction.mock.calls).toEqual([[APP, messageId, 'GoGoGo']]);
      if (outcome === 'pre-ready exit') {
        worker.emit('close');
        reactionReady.resolve();
        await vi.waitFor(() => expect(mocks.removeReaction).toHaveBeenCalledWith(APP, messageId, 'reaction_received'));
        expect(mocks.addReaction).toHaveBeenCalledTimes(1);
        expect(ds.pendingAckReactions).toEqual([]);
        return;
      }

      const finishing = finishTurnReactions(ds, {
        turnId: messageId, delivered: true, owns: () => ds.session.status === 'active',
      });
      if (outcome === 'closed') ds.session.status = 'closed';
      await Promise.resolve();
      expect(mocks.removeReaction).not.toHaveBeenCalled();
      expect(mocks.addReaction).toHaveBeenCalledTimes(1);
      reactionReady.resolve();
      await finishing;
      expect(mocks.removeReaction.mock.calls).toEqual([[APP, messageId, 'reaction_received']]);
      expect(mocks.addReaction.mock.calls).toEqual(outcome === 'closed'
        ? [[APP, messageId, 'GoGoGo']]
        : [[APP, messageId, 'GoGoGo'], [APP, messageId, 'DONE']]);
    },
  );

  it('`/topic here` and `/topic worktree` use the same current-directory variants', async () => {
    const currentDir = makeRepoFixtureDir();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      workingDirs: ['/tmp'],
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];
    const existing = seedLiveChatSession();
    existing.workingDir = currentDir;
    existing.session.workingDir = currentDir;
    mocks.sessions.set(existing.session.sessionId, existing.session);

    await handleNewTopic(
      makeEventData('om_topic_here', '/topic here 检查实现'),
      makeCtx('om_topic_here', 'om_topic_here'),
    );
    expect(activeSessions.get(sessionKey('om_topic_here', APP))?.workingDir).toBe(currentDir);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);

    mocks.forkWorker.mockClear();
    mocks.runAutoWorktreeCommit.mockClear();
    activeSessions.delete(sessionKey('om_topic_here', APP));

    await handleNewTopic(
      makeEventData('om_topic_worktree', '/topic worktree 检查实现'),
      makeCtx('om_topic_worktree', 'om_topic_worktree'),
    );
    const ds = activeSessions.get(sessionKey('om_topic_worktree', APP));
    expect(ds?.pendingRepo).toBe(true);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.runAutoWorktreeCommit).toHaveBeenCalledWith(expect.objectContaining({
      ds,
      baseDir: currentDir,
      force: true,
    }));
  });

  it('card-off pinned cwd + `/t <content>` immediately seeds the thread and starts work', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      disableStreamingCard: true,
    });
    bot.resolvedAllowedUsers = [OWNER];

    await handleNewTopic(
      makeEventData('om_force_topic_with_content', '/t 检查实现'),
      makeCtx('om_force_topic_with_content', 'om_force_topic_with_content'),
    );

    expect(mocks.replyMessage.mock.calls[0]?.slice(0, 5)).toEqual([
      APP,
      'om_force_topic_with_content',
      '↪️ 已转入新话题，正在处理…',
      'text',
      true,
    ]);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.replyMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.forkWorker.mock.invocationCallOrder[0]!,
    );
    expect(JSON.stringify(mocks.forkWorker.mock.calls[0]?.[1])).toContain('检查实现');
    expect(mocks.sendMessage).not.toHaveBeenCalled();
    expect(mocks.addReaction).toHaveBeenCalledWith(
      APP,
      'om_force_topic_with_content',
      expect.any(String),
    );
  });

  it('routes a colliding daemon command to the canonical pending owner without creating a loser', async () => {
    const anchor = 'om_pending_owner';
    const incumbent = seedThreadSession(anchor, 'durable owner');
    incumbent.session.codexAppDispatchLedger = [{
      dispatchId: 'dispatch-incumbent',
      turnId: 'turn-incumbent',
      dispatchAttempt: 1,
      state: 'prepared',
      content: 'accepted input',
      deliverySink: 'lark',
    }];

    await handleNewTopic(makeEventData(anchor, '/status'), makeCtx(anchor, anchor));

    expect(activeSessions.get(sessionKey(anchor, APP))).toBe(incumbent);
    // The entry-creation lock makes the incumbent check authoritative before
    // any session row is built: the colliding command is delivered to the
    // owner directly, so no loser session is created or closed.
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(repliedText()).toContain(`Session: ${incumbent.session.sessionId}`);
  });

  it('registration-race loser reroute preserves the forward-seed STRUCTURED @mentions in the canonical owner window (#750 seed under-count guard)', async () => {
    // codex merge blocking: a new-topic that loses the CAS reroutes to the
    // canonical owner via handleThreadReplyAdmitted with a fully PREPARED reply.
    // The prepared `parsed` must carry the MERGED seed+follow-up structured
    // mentions — a bare re-parse of `data` would only see the follow-up's
    // message.mentions[] and DROP the forward seed's structured @OtherBot
    // (collectPostAtMentions recovers post rich-text @s, NOT message.mentions[]),
    // under-counting the turn window and mis-releasing --mention-back.
    const anchor = 'om_seed_mention_owner';
    const OTHER_BOT = 'ou_other_bot_seed';
    const incumbent = seedThreadSession(anchor, 'canonical owner');

    // Incoming new-topic: follow-up message @self (ou_bot) + a forward seed whose
    // structured message.mentions[] contains @OtherBot. The incoming loses the CAS
    // to the incumbent and reroutes to it.
    const followUp = makeEventData('om_seed_followup', '@@_user_1 补充', anchor);
    followUp.message.mentions = [{ key: '@_user_1', name: 'TestBot', id: { open_id: 'ou_bot' } }];
    const seed = makeEventData('om_seed_root', '@@_user_1 原始转发', anchor);
    seed.message.mentions = [{ key: '@_user_1', name: 'OtherBot', id: { open_id: OTHER_BOT } }];
    const ctx = { ...makeCtx(anchor, 'om_seed_followup'), forwardSeedData: seed };

    await handleNewTopic(followUp, ctx);

    // Rerouted to the incumbent (CAS loser).
    expect(activeSessions.get(sessionKey(anchor, APP))).toBe(incumbent);
    // The canonical owner's per-turn participant window must still include the
    // seed's structured @OtherBot — proving the prepared reroute carried the
    // merged mentions rather than re-parsing only the follow-up.
    const entry = incumbent.session.replyTargets?.['om_seed_followup'];
    expect(entry).toBeTruthy();
    const participantIds = (entry?.participants ?? []).map(p => p.openId);
    expect(participantIds).toContain(OTHER_BOT);
  });

  it('new topic: passes the accepted Lark message id into the first worker', async () => {
    getBot(APP).config.defaultWorkingDir = '/tmp';
    process.env.BOTMUX_WORKFLOW_ENABLED = 'true';
    try {
      await handleNewTopic(
        makeEventData('om_workflow_new', '/workflow new 修复首轮授权'),
        makeCtx('om_workflow_new', 'om_workflow_new'),
      );

      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      expect(mocks.forkWorker.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ turnId: 'om_workflow_new' }));
      const ds = activeSessions.get(sessionKey('om_workflow_new', APP));
      expect(ds?.session.nativeSessionTitle).toBe('[BotMux·Lark] /workflow new 修复首轮授权');
    } finally {
      delete process.env.BOTMUX_WORKFLOW_ENABLED;
    }
  });

  it.each([
    ['codex', 'thread', undefined],
    ['codex', 'chat', undefined],
    ['claude-code', 'thread', undefined],
    ['codex-app', 'thread', 'om_reply_anchor'],
    ['antigravity', 'thread', 'om_reply_anchor'],
  ] as const)('new topic: includes the original Lark message location in the %s %s opening', async (cliId, scope, replyAnchorMessageId) => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId,
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      replyDelivery: 'send',
    });
    bot.resolvedAllowedUsers = [OWNER];
    const messageId = 'om_first_question';
    const anchor = scope === 'thread' ? messageId : CHAT;

    await handleNewTopic(makeEventData(messageId, '第一条问题'), {
      ...makeCtx(anchor, messageId), scope, replyAnchorMessageId,
    });

    expect(mocks.forkWorker).toHaveBeenCalledOnce();
    const [, opening, admission] = mocks.forkWorker.mock.calls[0]!;
    expect(admission).toMatchObject({ turnId: replyAnchorMessageId ?? messageId });
    const root = scope === 'thread' ? ` root_message_id="${messageId}"` : '';
    const dispatch = replyAnchorMessageId ? ` dispatch_turn_id="${replyAnchorMessageId}"` : '';
    const location = `<message_location message_id="${messageId}"${dispatch} placement="${scope}"${root} />`;
    expect(opening.content.split('<user_message>')[0].match(/<message_location[^>]+>/)?.[0]).toBe(location);
    if (cliId === 'codex-app') {
      expect(opening.codexAppInput?.text).toBe('第一条问题');
      expect(opening.codexAppInput?.additionalContext?.botmux_messageLocation).toEqual({
        kind: 'untrusted', value: location,
      });
    }
  });

  it.each([
    ['main-timeline quote', 'om_quoted_message', 'om_quoted_message', false, 'chat', undefined],
    ['chat substitute anchor', undefined, 'om_first_question', false, 'chat', undefined],
    ['real topic folded into chat', 'om_topic_root', 'om_topic_root', true, 'thread', 'om_topic_root'],
  ] as const)('new topic: derives chat-scope location from thread_id (%s)', async (
    _name, eventRootId, replyRootId, hasThreadId, placement, expectedRoot,
  ) => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
      replyDelivery: 'send',
    });
    bot.resolvedAllowedUsers = [OWNER];
    const messageId = 'om_first_question';
    const data = makeEventData(messageId, '第一条问题', eventRootId);
    if (hasThreadId) data.message.thread_id = 'omt_topic';

    await handleNewTopic(data, {
      ...makeCtx(CHAT, messageId),
      scope: 'chat',
      ...(replyRootId ? { replyRootId } : {}),
    });

    expect(mocks.forkWorker).toHaveBeenCalledOnce();
    const [, opening] = mocks.forkWorker.mock.calls[0]!;
    const root = expectedRoot ? ` root_message_id="${expectedRoot}"` : '';
    const location = `<message_location message_id="${messageId}" placement="${placement}"${root} />`;
    expect(opening.content.split('<user_message>')[0].match(/<message_location[^>]+>/)?.[0]).toBe(location);
  });

  it('R6-B1: a plain-human Codex App NEW TOPIC freezes steer authorization onto the opening fork payload', async () => {
    // Production wiring: the MAIN new-topic entry (handleNewTopicAdmitted), NOT
    // the handleThreadReply safety-net. A pinned-workingDir codex-app bot forks
    // immediately via forkReservedInitialSession → buildReservedInitialInput,
    // which must COPY the frozen pendingCodexAppSteerable onto the opening payload.
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
    });
    bot.resolvedAllowedUsers = [OWNER];

    await handleNewTopic(
      makeEventData('om_ct_new', '第一条真人交互消息'),
      makeCtx('om_ct_new', 'om_ct_new'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    // forkWorker's 2nd arg is the opening CliTurnPayload; it must carry the flag.
    const openingPayload = mocks.forkWorker.mock.calls[0]?.[1] as any;
    expect(openingPayload?.codexAppSteerable).toBe(true);
  });

  it('R7-B1: a plain-human Codex App `/workflow new` (v3-grill) NEW TOPIC stays forced-serial (control-rewrite is not steerable)', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
    });
    bot.resolvedAllowedUsers = [OWNER];

    // A real human sends `/workflow new …`, but the generated/rewritten control
    // prompt must NOT be steerable (locked "v3-grill serial"). This is the
    // fail-open codex caught: the new-topic ds hardcoded threadGrill:false.
    process.env.BOTMUX_WORKFLOW_ENABLED = 'true';
    try {
      await handleNewTopic(
        makeEventData('om_grill_new', '/workflow new 修复首轮授权'),
        makeCtx('om_grill_new', 'om_grill_new'),
      );

      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      const openingPayload = mocks.forkWorker.mock.calls[0]?.[1] as any;
      expect(openingPayload?.codexAppSteerable).toBeUndefined();
    } finally {
      delete process.env.BOTMUX_WORKFLOW_ENABLED;
    }
  });

  it('R6/R7-B1: a Feishu bot-sender NEW TOPIC that forks stays forced-serial (no steer authorization)', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
    });
    bot.resolvedAllowedUsers = [OWNER];
    // Authorize the bot sender as an operator so routing reaches the fork (we are
    // testing steer authorization, not the operate gate).
    mocks.getBot?.();

    // A bot sender (sender_type app) must NOT be authorized to steer. Force the
    // fork to actually happen so the assertion is not vacuous (codex nit).
    const botEvent = makeEventData('om_ct_bot', 'bot-originated new topic');
    botEvent.sender = { sender_id: { open_id: OWNER }, sender_type: 'app' };
    await handleNewTopic(botEvent, makeCtx('om_ct_bot', 'om_ct_bot'));

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const openingPayload = mocks.forkWorker.mock.calls[0]?.[1] as any;
    expect(openingPayload?.codexAppSteerable).toBeUndefined();
  });

  it('R7-B1 (production wiring): a known-peer bot open_id masquerading as sender_type:user is forced-serial via the new-topic isKnownPeerBot cross-ref (not just the helper truth table)', async () => {
    // codex R7 delta: initial-user-turn-opening only hand-feeds
    // {humanSender:false,isForeignBot:true} to the helper; it never exercises the
    // NEW-TOPIC production wiring at daemon.ts:16811/16814 that calls
    // isKnownPeerBot(config.session.dataDir, larkAppId, senderOpenId). This test
    // seeds a REAL bot-openid cross-ref, drives handleNewTopic with a sender whose
    // sender_type is (anomalously) 'user' but whose open_id IS a known peer bot,
    // forces the fork, and asserts the opening stays serial. Deleting either
    // isKnownPeerBot call turns this red (senderType==='user' alone would then set
    // humanSender true and authorize steer).
    const PEER_OPEN_ID = 'ou_known_peer_bot';
    // Seed the real cross-ref file the production helper reads.
    mkdirSync(config.session.dataDir, { recursive: true });
    const crossRefPath = join(config.session.dataDir, `bot-openids-${APP}.json`);
    writeFileSync(crossRefPath, JSON.stringify({ PeerBot: PEER_OPEN_ID }), 'utf-8');
    try {
      const bot = registerBot({
        larkAppId: APP,
        larkAppSecret: 's',
        cliId: 'codex-app',
        allowedUsers: [OWNER, PEER_OPEN_ID],
        defaultWorkingDir: '/tmp',
      });
      bot.resolvedAllowedUsers = [OWNER, PEER_OPEN_ID];

      // Anomalous: sender_type says 'user' (so isBotSenderType is FALSE — the
      // bot-sender fact alone would NOT catch this), but the open_id is a
      // registered peer bot. Only the isKnownPeerBot cross-ref wiring keeps it
      // serial.
      const peerEvent = makeEventData('om_kp_new', 'known-peer masquerading as user');
      peerEvent.sender = { sender_id: { open_id: PEER_OPEN_ID }, sender_type: 'user' };
      await handleNewTopic(peerEvent, makeCtx('om_kp_new', 'om_kp_new'));

      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      const openingPayload = mocks.forkWorker.mock.calls[0]?.[1] as any;
      expect(openingPayload?.codexAppSteerable).toBeUndefined();
    } finally {
      rmSync(crossRefPath, { force: true });
    }
  });

  it('R7-B1 (production wiring, positive control): a genuine human sender_type:user NOT in the cross-ref DOES authorize steer via handleNewTopic — proving the cross-ref is the discriminator', async () => {
    // Positive counterpart to the known-peer test: same seeded cross-ref, but a
    // real human whose open_id is NOT a peer bot. This must fork WITH steer
    // authorization — proving the serial result above is specifically the
    // isKnownPeerBot match, not some unrelated gate suppressing everything.
    const PEER_OPEN_ID = 'ou_known_peer_bot';
    const HUMAN_OPEN_ID = 'ou_real_human_new';
    mkdirSync(config.session.dataDir, { recursive: true });
    const crossRefPath = join(config.session.dataDir, `bot-openids-${APP}.json`);
    writeFileSync(crossRefPath, JSON.stringify({ PeerBot: PEER_OPEN_ID }), 'utf-8');
    try {
      const bot = registerBot({
        larkAppId: APP,
        larkAppSecret: 's',
        cliId: 'codex-app',
        allowedUsers: [OWNER, HUMAN_OPEN_ID],
        defaultWorkingDir: '/tmp',
      });
      bot.resolvedAllowedUsers = [OWNER, HUMAN_OPEN_ID];

      const humanEvent = makeEventData('om_human_new', '第一条真人交互消息');
      humanEvent.sender = { sender_id: { open_id: HUMAN_OPEN_ID }, sender_type: 'user' };
      await handleNewTopic(humanEvent, makeCtx('om_human_new', 'om_human_new'));

      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      const openingPayload = mocks.forkWorker.mock.calls[0]?.[1] as any;
      expect(openingPayload?.codexAppSteerable).toBe(true);
    } finally {
      rmSync(crossRefPath, { force: true });
    }
  });

  it('uses the group name for mention-only sessions on both creation paths', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];
    mocks.getChatNameAndMode.mockResolvedValue({
      name: 'BotMux 标题优化群',
      mode: 'topic',
    });

    await handleNewTopic(
      makeMentionOnlyEventData('om_group_title_new'),
      makeCtx('om_group_title_new', 'om_group_title_new'),
    );
    const newTopic = activeSessions.get(sessionKey('om_group_title_new', APP));
    expect(newTopic?.session.chatDisplayName).toBe('BotMux 标题优化群');
    expect(newTopic?.session.nativeSessionTitle).toBe('[BotMux·Lark] BotMux 标题优化群');

    activeSessions.clear();
    await handleThreadReply(
      makeMentionOnlyEventData('om_group_title_reply', 'om_group_title_root'),
      makeCtx('om_group_title_root', 'om_group_title_reply'),
    );
    const safetyNet = activeSessions.get(sessionKey('om_group_title_root', APP));
    expect(safetyNet?.session.chatDisplayName).toBe('BotMux 标题优化群');
    expect(safetyNet?.session.nativeSessionTitle).toBe('[BotMux·Lark] BotMux 标题优化群');
    expect(mocks.getChatNameAndMode).toHaveBeenCalledTimes(2);
  });

  it('delivers an ordinary colliding turn to the canonical owner exactly once without a loser row', async () => {
    const anchor = 'om_collision_delivery';
    const incumbent = seedThreadSession(anchor, 'canonical owner');
    const send = vi.fn();
    incumbent.worker = { killed: false, send } as any;

    await handleNewTopic(
      makeEventData(anchor, 'deliver this once'),
      makeCtx(anchor, anchor),
    );

    expect(activeSessions.get(sessionKey(anchor, APP))).toBe(incumbent);
    // Direct reuse under the entry-creation lock: no loser row is created and
    // therefore none is closed; the turn reaches the incumbent worker once.
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.closeSession).not.toHaveBeenCalled();
    const inputCalls = send.mock.calls.filter(call => call[0]?.type === 'message');
    expect(inputCalls).toHaveLength(1);
    expect(JSON.stringify(inputCalls[0]![0])).toContain('deliver this once');
  });

  it('surfaces the entry Agent backend incompatibility reason in the topic notice and creates no session', async () => {
    const anchor = 'om_entry_backend_mismatch';
    const badBot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'mojo',
      backendType: 'mojo',
      allowedUsers: [OWNER],
      feishuMentionAgent: { kind: 'cli', selectionKey: 'codex' },
    } as any);
    badBot.botOpenId = 'ou_bot';

    // Mention targets the bot's open_id; the configured entry CLI (codex)
    // cannot run on the bot's mojo backend. The failure is a configuration
    // error whose concrete reason must reach the topic reply instead of the
    // generic "please resend" notice.
    const data = makeMentionOnlyEventData(anchor);
    await expect(handleNewTopic(data, makeCtx(anchor, anchor))).rejects.toThrow(/requires backend/);
    const text = repliedText();
    expect(text).toContain('requires backend');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('uses the launch-consistent terminal transport for an entry Antigravity bare selector despite bot ACP env', async () => {
    // Cross-PR P2 (#4556 entry env contract x #4426 transport guards): the
    // bot env opts Antigravity ACP for the bot's own CLI, but an entry
    // snapshot session skips the bot env set at launch (sessionSkipsBotEnvSet),
    // so the actual opening transports terminal. Routing guards must classify
    // with that same terminal transport and block bare /model before creation.
    const anchor = 'om_entry_agy_terminal';
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'antigravity',
      allowedUsers: [OWNER],
      env: { AGY_BOTMUX_TRANSPORT: 'acp' },
      feishuMentionAgent: { kind: 'cli', selectionKey: 'antigravity' },
    } as any);
    bot.botOpenId = 'ou_bot';

    const data = makeEventData(anchor, '/model');
    data.message.mentions = [{ key: '@_user_1', name: 'TestBot', id: { open_id: 'ou_bot' } }];
    await handleNewTopic(data, makeCtx(anchor, anchor));

    // The launch-consistent terminal transport fires the #4426 bare-selector
    // interception (not the generic session-required / ingress reply).
    const text = repliedText();
    expect(text).toContain('不带参数');
    expect(text).toContain('已拦截');
    expect(text).toContain('/model');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('allows a bare entry Antigravity selector when the inherited global env resolves ACP', async () => {
    // Positive control: ACP transport that survives the snapshot env contract
    // (the global session env layer is still composed) must let bare /model
    // through the guards into the cold-start opening.
    const anchor = 'om_entry_agy_acp';
    mkdirSync(mocks.dataDir, { recursive: true });
    const globalConfig = join(mocks.dataDir, 'global-config-entry-agy.json');
    writeFileSync(globalConfig, JSON.stringify({ sessionEnv: { set: { AGY_BOTMUX_TRANSPORT: 'acp' } } }));
    const prevGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = globalConfig;
    invalidateGlobalConfigCache();
    try {
      const bot = registerBot({
        larkAppId: APP,
        larkAppSecret: 's',
        cliId: 'antigravity',
        allowedUsers: [OWNER],
        feishuMentionAgent: { kind: 'cli', selectionKey: 'antigravity' },
      } as any);
      bot.botOpenId = 'ou_bot';

      const data = makeEventData(anchor, '/model');
      data.message.mentions = [{ key: '@_user_1', name: 'TestBot', id: { open_id: 'ou_bot' } }];
      await handleNewTopic(data, makeCtx(anchor, anchor));

      // The inherited global env resolves the opening transport to ACP, so the
      // terminal modal-args guard must NOT fire: the bare selector passes the
      // transport guard and reaches the delivery gate (in this unit catalog
      // Antigravity has no adapter-scoped cold-start defaults, so the gate
      // replies that an existing session is required). The ACP allow-to-spawn
      // path itself is covered by antigravity-passthrough-guard.test.ts.
      const text = repliedText();
      expect(text).toContain('需要在已有会话内使用');
      expect(text).not.toContain('不带参数');
    } finally {
      if (prevGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = prevGlobalConfig;
      invalidateGlobalConfigCache();
    }
  });

  it('buffers a later turn while the winning initial start is paused, then forks once in input order', async () => {
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      defaultWorkingDir: '/tmp',
    }).resolvedAllowedUsers = [OWNER];

    let announcePreparation!: () => void;
    const preparationStarted = new Promise<void>(resolve => { announcePreparation = resolve; });
    let releasePreparation!: (bots: any[]) => void;
    const preparationGate = new Promise<any[]>(resolve => { releasePreparation = resolve; });
    mocks.getAvailableBots.mockImplementationOnce(async () => {
      announcePreparation();
      return preparationGate;
    });

    const anchor = 'om_initial_order_root';
    const first = handleNewTopic(
      makeEventData(anchor, 'first task'),
      makeCtx(anchor, anchor),
    );
    await preparationStarted;

    const owner = activeSessions.get(sessionKey(anchor, APP))!;
    expect(owner.initialStartPending).toBe(true);
    expect(owner.worker).toBeNull();

    await handleThreadReply(
      makeEventData('om_initial_order_second', 'second task', anchor),
      makeCtx(anchor, 'om_initial_order_second'),
    );

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(owner.pendingFollowUps).toBeUndefined();
    expect(owner.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'om_initial_order_second',
        cliInput: expect.objectContaining({
          content: expect.stringContaining('second task'),
        }),
      }),
    ]);

    releasePreparation([]);
    await first;

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const openingInput = mocks.forkWorker.mock.calls[0]![1];
    expect(openingInput.content.indexOf('first task')).toBeGreaterThanOrEqual(0);
    expect(openingInput.content).not.toContain('second task');
    expect(owner.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_initial_order_second',
      content: expect.stringContaining('second task'),
      queuedActivationToken: expect.any(String),
    }));
    expect(owner.initialStartPending).toBe(true);
    expect(owner.pendingFollowUps).toBeUndefined();
  });

  it('keeps the no-project text fallback gated until its queued activation ACK', async () => {
    mocks.topicStartModelAvailable = false;
    const anchor = 'om_no_project_text_cutpoint';
    const openingToken = 'token-no-project-text';
    const send = vi.fn();
    mocks.forkWorker.mockImplementationOnce((owner: any, input: any) => {
      expect(owner.session.queued).toBe(true);
      expect(input.content).toContain('OPENING_TEXT_N');
      Object.assign(owner.session, {
        queued: false,
        queuedActivationPending: true,
        queuedActivationToken: openingToken,
        queuedActivationInput: input,
        queuedActivationTurnId: anchor,
        queuedActivationResume: false,
      });
      owner.worker = { killed: false, send };
    });

    await handleNewTopic(
      makeEventData(anchor, 'OPENING_TEXT_N'),
      makeCtx(anchor, anchor),
    );

    const owner = activeSessions.get(sessionKey(anchor, APP))!;
    expect(mocks.scanMultipleProjects).toHaveBeenCalled();
    expect(owner.pendingRepo).toBe(false);
    expect(owner.initialStartPending).toBe(true);
    expect(owner.session.queuedActivationToken).toBe(openingToken);

    await handleThreadReply(
      makeEventData('om_no_project_text_n1', 'FOLLOWER_TEXT_N_PLUS_1', anchor),
      makeCtx(anchor, 'om_no_project_text_n1'),
    );

    expect(send).not.toHaveBeenCalled();
    expect(owner.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'om_no_project_text_n1',
        cliInput: expect.objectContaining({
          content: expect.stringContaining('FOLLOWER_TEXT_N_PLUS_1'),
        }),
      }),
    ]);

    Object.assign(owner.session, {
      queuedActivationPending: undefined,
      queuedActivationToken: undefined,
      queuedActivationInput: undefined,
      queuedActivationTurnId: undefined,
      queuedActivationResume: undefined,
      pendingRepoSetup: undefined,
    });
    await expect(onQueuedActivationSubmitted(owner, openingToken)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_no_project_text_n1',
      content: expect.stringContaining('FOLLOWER_TEXT_N_PLUS_1'),
      queuedActivationToken: expect.any(String),
    }));
  });

  it('keeps the no-project raw fallback gated through raw text-to-Enter ACK', async () => {
    mocks.topicStartModelAvailable = false;
    const anchor = 'om_no_project_raw_cutpoint';
    const openingToken = 'token-no-project-raw';
    const rawOpening = '/goal OPENING_RAW_N';
    const send = vi.fn();
    mocks.forkWorker.mockImplementationOnce((owner: any, input: any) => {
      expect(owner.session.queued).toBe(true);
      expect(input).toBe('');
      expect(owner.pendingRawInput).toBe(rawOpening);
      Object.assign(owner.session, {
        queued: false,
        queuedActivationPending: true,
        queuedActivationToken: openingToken,
        queuedActivationInput: { content: '' },
        queuedActivationTurnId: anchor,
        queuedActivationResume: false,
      });
      owner.worker = { killed: false, send };
    });

    await handleNewTopic(
      makeEventData(anchor, rawOpening),
      makeCtx(anchor, anchor),
    );

    const owner = activeSessions.get(sessionKey(anchor, APP))!;
    expect(mocks.scanMultipleProjects).toHaveBeenCalled();
    expect(owner.pendingRepo).toBe(false);
    expect(owner.initialStartPending).toBe(true);
    expect(owner.session.queuedActivationToken).toBe(openingToken);

    await handleThreadReply(
      makeEventData('om_no_project_raw_n1', 'FOLLOWER_AFTER_RAW_N_PLUS_1', anchor),
      makeCtx(anchor, 'om_no_project_raw_n1'),
    );

    // The follower must stay durable until the adapter confirms that both the
    // raw command text and its Enter beat were submitted.
    expect(send).not.toHaveBeenCalled();
    expect(owner.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'om_no_project_raw_n1',
        cliInput: expect.objectContaining({
          content: expect.stringContaining('FOLLOWER_AFTER_RAW_N_PLUS_1'),
        }),
      }),
    ]);

    Object.assign(owner.session, {
      queuedActivationPending: undefined,
      queuedActivationToken: undefined,
      queuedActivationInput: undefined,
      queuedActivationTurnId: undefined,
      queuedActivationResume: undefined,
      pendingRepoSetup: undefined,
    });
    await expect(onQueuedActivationSubmitted(owner, openingToken)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_no_project_raw_n1',
      content: expect.stringContaining('FOLLOWER_AFTER_RAW_N_PLUS_1'),
      queuedActivationToken: expect.any(String),
    }));
  });

  it('wakes a startup-circuited raw activation on new input without releasing its ACK gate', async () => {
    mocks.topicStartModelAvailable = false;
    const anchor = 'om_raw_circuit_recovery';
    const raw = '/goal OPENING_RAW_N';
    const token = 'raw-circuit-token';
    const send = vi.fn();
    mocks.forkWorker.mockImplementationOnce((owner: any) => {
      Object.assign(owner.session, { queued: false, queuedActivationPending: true,
        queuedActivationToken: token, queuedActivationInput: { content: '' },
        queuedActivationTurnId: anchor, queuedActivationResume: false });
      owner.worker = { killed: false, send };
    });
    await handleNewTopic(makeEventData(anchor, raw), makeCtx(anchor, anchor));
    const owner = activeSessions.get(sessionKey(anchor, APP))!;
    expect(owner.pendingRawInput).toBe(raw);
    expect(owner.initialStartPending).toBe(true);
    // Production stop state: the worker survives, but cannot produce another
    // prompt_ready until a coordinated restart actually reaches it.
    owner.crashDiagnosticParked = true;
    owner.cliStartupFailureReason = 'startup failed';
    owner.workerReady = false;
    await handleThreadReply(makeEventData('om_raw_recovery_1', 'RECOVER_ONE', anchor), makeCtx(anchor, 'om_raw_recovery_1'));
    expect(send.mock.calls.map(c => c[0]).filter(m => m.type === 'restart')).toHaveLength(1);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'message' }));
    expect(owner.pendingRawInput).toBe(raw);
    expect(owner.session.queuedActivationToken).toBe(token);
    expect(owner.session.queuedActivationPending).toBe(true);
    await handleThreadReply(makeEventData('om_raw_recovery_2', 'RECOVER_TWO', anchor), makeCtx(anchor, 'om_raw_recovery_2'));
    expect(send.mock.calls.map(c => c[0]).filter(m => m.type === 'restart')).toHaveLength(1);
    expect(owner.session.queuedActivationTail?.map(t => t.turnId)).toEqual(['om_raw_recovery_1', 'om_raw_recovery_2']);
    // Only the real submission ACK may let N+1 cross the adapter boundary.
    Object.assign(owner.session, { queuedActivationPending: undefined, queuedActivationToken: undefined,
      queuedActivationInput: undefined, queuedActivationTurnId: undefined, queuedActivationResume: undefined,
      pendingRepoSetup: undefined });
    await expect(onQueuedActivationSubmitted(owner, token)).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', turnId: 'om_raw_recovery_1' }));
  });

  it('refuses an existing raw CLI passthrough while activation admission owns the route', async () => {
    const anchor = 'om_passthrough_activation';
    const owner = seedThreadSession(anchor, 'activation owner');
    const send = vi.fn();
    owner.worker = { killed: false, send } as any;
    Object.assign(owner.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'passthrough-token',
      queuedActivationInput: { content: 'OPENING_N' },
      queuedActivationTurnId: 'turn-opening',
    });

    await handleThreadReply(
      makeEventData('om_passthrough_n1', '/model opus', anchor),
      makeCtx(anchor, 'om_passthrough_n1'),
    );

    expect(send).not.toHaveBeenCalled();
    expect(owner.currentTurnTitle).toBeUndefined();
    expect(owner.session.queuedActivationToken).toBe('passthrough-token');
    expect(repliedText()).toContain('仍在提交中');
  });

  it('replays a retained queued activation exactly, then releases the later inbound with its own turn id', async () => {
    const anchor = 'om_reparked_activation_root';
    const ds = seedThreadSession(anchor, 're-parked activation');
    const exactOpening = {
      content: '<user_message>BACKLOG_N\n\nPRIOR_TRIGGER_REPLY</user_message>',
    };
    Object.assign(ds.session, {
      cliId: 'claude-code',
      workingDir: '/tmp',
      queued: true,
      queuedPrompt: 'STALE_REBUILD_SOURCE_MUST_NOT_BE_USED',
      queuedActivationInput: exactOpening,
      queuedActivationTurnId: 'om_prior_trigger',
      queuedActivationDispatchAttempt: 4,
    });
    ds.workingDir = '/tmp';

    await handleThreadReply(
      makeEventData('om_later_n_plus_1', 'LATER_REPLY_N_PLUS_1', anchor),
      makeCtx(anchor, 'om_later_n_plus_1'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    // The retained replay keeps its exact resume descriptor (3rd arg). The
    // idle-compact admission fix adds a fourth options argument carrying the
    // onAdmission observation channel (and the observational-settlement flag).
    expect(mocks.forkWorker).toHaveBeenCalledWith(
      ds,
      exactOpening,
      {
        resume: false,
        turnId: 'om_prior_trigger',
        dispatchAttempt: 4,
      },
      expect.objectContaining({ onAdmission: expect.any(Function) }),
    );
    expect(mocks.forkWorker.mock.calls[0]![1]).toBe(exactOpening);
    expect(JSON.stringify(mocks.forkWorker.mock.calls[0]![1]))
      .not.toContain('STALE_REBUILD_SOURCE_MUST_NOT_BE_USED');
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'om_later_n_plus_1',
        userPrompt: expect.stringContaining('LATER_REPLY_N_PLUS_1'),
        cliInput: expect.objectContaining({
          content: expect.stringContaining('LATER_REPLY_N_PLUS_1'),
        }),
      }),
    ]);

    const send = vi.mocked(ds.worker!.send);
    await expect(releaseQueuedActivationReservation(ds)).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_later_n_plus_1',
      content: expect.stringContaining('LATER_REPLY_N_PLUS_1'),
      queuedActivationToken: expect.any(String),
    }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.invocationCallOrder[0])
      .toBeLessThan(send.mock.invocationCallOrder[0]!);
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toContain('LATER_REPLY_N_PLUS_1');
    const successorToken = ds.session.queuedActivationToken!;
    // The worker-pool clears the tokened journal durably before invoking the
    // daemon callback. Model that adapter ACK boundary explicitly here.
    Object.assign(ds.session, {
      queuedActivationPending: undefined,
      queuedActivationToken: undefined,
      queuedActivationInput: undefined,
      queuedActivationTurnId: undefined,
      queuedActivationDispatchAttempt: undefined,
      queuedActivationResume: undefined,
    });
    await expect(onQueuedActivationSubmitted(ds, successorToken)).resolves.toBe(true);
    expect(ds.initialStartPending).toBe(false);
  });

  it.each([
    { label: 'one buffered', bufs: ['BUFFERED_ONE'], turnIds: ['om_buf_1'], gates: [true] },
    { label: 'two buffered', bufs: ['BUFFERED_ONE', 'BUFFERED_TWO'], turnIds: ['om_buf_1', 'om_buf_2'], gates: [true, true] },
  ])('R7 coalesced-serial ($label): folds into one serial turn — NO steerable at ALL THREE layers even when every clean-input gate decision is true', async ({ bufs, turnIds, gates }) => {
    // codex ruling: coalescing N buffered opening-window messages into one prompt
    // / one ledger reservation / one final loses per-message identity, so the
    // batch is FORCED-SERIAL by construction. The clean-input feature gate
    // (pendingCodexAppFollowUpGateAccepted) is NOT a steer authorization and must
    // never derive codexAppSteerable — even when ALL true, whether one message or
    // many. Assert all THREE layers stay clean so a future single-message
    // fast-path special-case, or a ledger-side mis-derivation (replacement restore
    // then authorize), would translate into a red test.
    const anchor = 'om_coalesced_root';
    const ds = seedThreadSession(anchor, 'coalesced serial');
    Object.assign(ds.session, { cliId: 'codex-app', workingDir: '/tmp' });
    ds.workingDir = '/tmp';
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.pendingFollowUps = [...bufs];
    ds.pendingFollowUpTurnIds = [...turnIds];
    ds.pendingCodexAppFollowUps = [...bufs];
    ds.pendingCodexAppFollowUpContexts = bufs.map(() => '');
    // Every buffered message was clean-input-accepted (all true) — must NOT leak
    // into a steer authorization at any layer.
    ds.pendingCodexAppFollowUpGateAccepted = [...gates]

    // Read model: stage the inbound rows the real daemon writes on admission,
    // BEFORE the coalesced release merges them into the last attributed turn.
    for (const [i, tid] of turnIds.entries()) {
      stageSessionTurnInbound(config.session.dataDir, ds.session.sessionId, tid, {
        via: 'trigger', messageId: tid, text: bufs[i]!,
        placement: { kind: 'thread', rootMessageId: anchor },
      });
    }

    await expect(releaseQueuedActivationReservation(ds)).resolves.toBe(true);

    // release admits the coalesced tail then promotes+sends it. After that, the
    // three durable/live surfaces all persist on ds — assert steerable is absent
    // on each:
    //   (1) the promoted queuedActivationInput payload (frozen opening input),
    //   (2) the accepted codexAppDispatchLedger entry for this coalesced turn,
    //   (3) the actual worker IPC message (authoritative delivered form).
    // Layer 1: promoted opening input.
    expect(ds.session.queuedActivationInput).toBeTruthy();
    expect((ds.session.queuedActivationInput as any).codexAppSteerable).toBeUndefined();
    // Layer 2: accepted dispatch ledger entry (the coalesced turn's token entry).
    const ledger = ds.session.codexAppDispatchLedger ?? [];
    const coalescedEntry = ledger.find(e => e.queuedActivationToken !== undefined);
    expect(coalescedEntry).toBeTruthy();
    expect((coalescedEntry as any).codexAppSteerable).toBeUndefined();
    // Layer 3: the worker IPC that delivered it.
    const send = vi.mocked(ds.worker!.send);
    const msg = send.mock.calls.map(c => c[0] as any).find(m => m?.type === 'message');
    expect(msg).toBeTruthy();
    expect(msg.content).toContain('BUFFERED_ONE');
    if (bufs.length > 1) expect(msg.content).toContain('BUFFERED_TWO');
    expect(msg.codexAppSteerable).toBeUndefined();

    // Replay the worker's default resolution (no explicit source ids) against
    // the last attributed turnId: the release must have merged every buffered
    // message's staged inbound into that turn.
    const targetTurnId = turnIds.at(-1)!;
    recordSessionTurnInput({
      dataDir: config.session.dataDir,
      sessionId: ds.session.sessionId,
      turnId: targetTurnId,
      input: bufs.join('\n\n'),
      cliId: 'codex',
    });
    const turnsPage = readSessionTurns(config.session.dataDir, ds.session.sessionId, 0, 50);
    expect(turnsPage.turns.find(turn => turn.turnId === targetTurnId)?.inbound.map(m => m.text))
      .toEqual(bufs);
  });

  it('routes Codex /fast verbatim to a live session but never cold-starts one', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];

    // Live session: /fast is forwarded verbatim as a passthrough keystroke.
    const send = vi.fn();
    const live = seedLiveChatSession(send);
    live.session.cliId = 'codex';
    await handleThreadReply(
      makeEventData('om_fast_live', '/fast', 'om_fast_reply_root'),
      {
        chatId: CHAT,
        messageId: 'om_fast_live',
        chatType: 'group',
        scope: 'chat',
        anchor: CHAT,
        replyRootId: 'om_fast_reply_root',
        larkAppId: APP,
      },
    );
    expect(send).toHaveBeenCalledWith({
      type: 'raw_input',
      content: '/fast',
      turnId: 'om_fast_live',
      turnCallerOpenId: 'ou_owner',
      trustedController: {
        requestUserOpenId: 'ou_owner',
        requestLarkAppId: APP,
        senderType: 'user',
      },
    });

    // Cold (no existing session): /fast is a tier toggle, not "start work", so
    // owner policy is it must NOT cold-start a session — reply requires-session,
    // create nothing, fork nothing. (Regression guard: an earlier revision had
    // /fast in the codex adapter default and would spawn a worker here.)
    activeSessions.clear();
    mocks.forkWorker.mockClear();
    mocks.replyMessage.mockClear();
    await handleThreadReply(
      makeEventData('om_fast_cold', '/fast', 'om_fast_cold_root'),
      makeCtx('om_fast_cold_root', 'om_fast_cold'),
    );
    expect(activeSessions.get(sessionKey('om_fast_cold_root', APP))).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    // Rejected without spawning — the exact copy ("needs an active CLI" vs
    // "requires an existing session") is not what this guards; the point is
    // no cold-start.
    expect(repliedText()).toMatch(/需要活跃的 CLI 进程|需要在已有会话内使用/);
  });

  it('routes slash text by the frozen session CLI: Codex App structured, interactive Codex raw', async () => {
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];

    // The bot currently defaults to interactive Codex, but this existing
    // session was created as Codex App. `/model` must enter the ordinary App
    // Server turn lane so worker dispatch attribution is reserved.
    const appSend = vi.fn();
    const appSession = seedLiveChatSession(appSend);
    appSession.session.cliId = 'codex-app';
    await handleThreadReply(
      makeEventData('om_model_app', '/model', 'om_model_app_root'),
      {
        chatId: CHAT,
        messageId: 'om_model_app',
        chatType: 'group',
        scope: 'chat',
        anchor: CHAT,
        replyRootId: 'om_model_app_root',
        larkAppId: APP,
      },
    );
    expect(appSend).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
    expect(appSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_model_app',
      content: expect.stringContaining('/model'),
    }));

    // Inverse control: changing the bot default to Codex App must not remove
    // native slash support from an already-running interactive Codex session.
    activeSessions.clear();
    const appDefault = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    appDefault.resolvedAllowedUsers = [OWNER];
    const tuiSend = vi.fn();
    const tuiSession = seedLiveChatSession(tuiSend);
    tuiSession.session.cliId = 'codex';
    await handleThreadReply(
      makeEventData('om_model_tui', '/model', 'om_model_tui_root'),
      {
        chatId: CHAT,
        messageId: 'om_model_tui',
        chatType: 'group',
        scope: 'chat',
        anchor: CHAT,
        replyRootId: 'om_model_tui_root',
        larkAppId: APP,
      },
    );
    expect(tuiSend).toHaveBeenCalledWith({
      type: 'raw_input',
      content: '/model',
      turnId: 'om_model_tui',
      turnCallerOpenId: 'ou_owner',
      trustedController: {
        requestUserOpenId: 'ou_owner',
        requestLarkAppId: APP,
        senderType: 'user',
      },
    });
  });

  it('routes the ADAPTER-SCOPED /goal by frozen CLI too (not just builtin /model)', async () => {
    // Builtin `/model` lives in PASSTHROUGH_COMMANDS and never touches the
    // adapter layer, so it can mask a bug where the frozen CLI fails to reach
    // resolveAdapterDefaultPassthroughCommands. `/goal` IS adapter-scoped
    // (codex only), so it is the command that actually proves the override is
    // threaded all the way through. Before the fix, the first leg below sent a
    // structured `message` instead of `raw_input`.
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];

    // Bot default flipped to Codex App, but this session is frozen as
    // interactive Codex → its native adapter `/goal` must stay raw_input.
    const tuiSend = vi.fn();
    const tuiSession = seedLiveChatSession(tuiSend);
    tuiSession.session.cliId = 'codex';
    await handleThreadReply(
      makeEventData('om_goal_tui', '/goal', 'om_goal_tui_root'),
      {
        chatId: CHAT,
        messageId: 'om_goal_tui',
        chatType: 'group',
        scope: 'chat',
        anchor: CHAT,
        replyRootId: 'om_goal_tui_root',
        larkAppId: APP,
      },
    );
    expect(tuiSend).toHaveBeenCalledWith({
      type: 'raw_input',
      content: '/goal',
      turnId: 'om_goal_tui',
      turnCallerOpenId: 'ou_owner',
      trustedController: {
        requestUserOpenId: 'ou_owner',
        requestLarkAppId: APP,
        senderType: 'user',
      },
    });

    // Inverse: bot default is interactive Codex, but a frozen Codex App session
    // has NO passthrough surface → `/goal` must go structured, never raw_input.
    activeSessions.clear();
    const codexDefault = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    codexDefault.resolvedAllowedUsers = [OWNER];
    const appSend = vi.fn();
    const appSession = seedLiveChatSession(appSend);
    appSession.session.cliId = 'codex-app';
    await handleThreadReply(
      makeEventData('om_goal_app', '/goal', 'om_goal_app_root'),
      {
        chatId: CHAT,
        messageId: 'om_goal_app',
        chatType: 'group',
        scope: 'chat',
        anchor: CHAT,
        replyRootId: 'om_goal_app_root',
        larkAppId: APP,
      },
    );
    expect(appSend).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
    expect(appSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_goal_app',
      content: expect.stringContaining('/goal'),
    }));
  });

  describe('Riff /fast at production slash ingress', () => {
    function riffBot(extra: Record<string, unknown> = {}) {
      const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'riff',
        allowedUsers: [OWNER], defaultWorkingDir: '/tmp', ...extra });
      bot.resolvedAllowedUsers = [OWNER];
    }

    for (const entry of ['new-topic', 'thread'] as const) {
      const call = async (text: string, id: string, sender = OWNER) => {
        const root = entry === 'thread' ? 'om_riff_parent' : id;
        const data = makeEventData(id, text, entry === 'thread' ? root : undefined);
        data.sender.sender_id.open_id = sender;
        const handle = entry === 'thread' ? handleThreadReply : handleNewTopic;
        await handle(data, makeCtx(root, id));
      };

      it(`rejects /fast before creating a remote task at ${entry}`, async () => {
        riffBot();
        await call('/fast', 'om_riff_fast');
        expect(repliedKey('daemon.fast_unsupported_backend')).toBe(true);
        expect(mocks.createSession).not.toHaveBeenCalled();
        expect(mocks.forkWorker).not.toHaveBeenCalled();
        expect(activeSessions.size).toBe(0);
      });

      it(`preserves the grant restriction before the capability reply at ${entry}`, async () => {
        const guest = 'ou_granted';
        riffBot({ globalGrants: [guest], restrictGrantCommands: true });
        await call('/fast', 'om_riff_grant', guest);
        expect(repliedKey('cmd.grant_restricted', { cmd: '/fast' })).toBe(true);
        expect(repliedKey('daemon.fast_unsupported_backend')).toBe(false);
        expect(mocks.createSession).not.toHaveBeenCalled();
      });
    }

    it('rejects /fast for a restored Riff session whose old row has only the frozen CLI', async () => {
      const root = 'om_old_riff';
      const ds = seedThreadSession(root, 'restored');
      ds.hasHistory = true;
      ds.session.cliId = 'riff';
      await handleThreadReply(makeEventData('om_restored_riff', '/fast', root), makeCtx(root, 'om_restored_riff'));
      expect(repliedKey('daemon.fast_unsupported_backend')).toBe(true);
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(activeSessions.get(sessionKey(root, APP))).toBe(ds);
    });

    it.each(['/fast', '/fast on', '/fastest', '/compact', '/fast\nplease review these paths'])(
      'keeps the frozen Riff CLI and delivers ordinary slash messages (%s)', async text => {
        // The bot now starts local Claude sessions. The already-running session is still Riff.
        const send = vi.fn();
        const ds = seedLiveChatSession(send);
        ds.session.cliId = 'riff';
        ds.session.backendType = 'riff';
        await handleThreadReply(makeEventData('om_frozen_riff', text, CHAT),
          { ...makeCtx(CHAT, 'om_frozen_riff'), scope: 'chat' });
        if (text === '/fast' || text === '/fast on') {
          expect(repliedKey('daemon.fast_unsupported_backend')).toBe(true);
          expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'message' }));
        } else {
          expect(repliedKey('daemon.fast_unsupported_backend')).toBe(false);
          expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', turnId: 'om_frozen_riff' }));
        }
        expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
      },
    );
  });

  it.each([
    ['codex', 'riff', false], // Legacy frozen backend, before CLI/backend pairing.
    ['mojo', 'mojo', false],
    ['codex', 'tmux', true],
    ['traex', 'tmux', true],
  ] as const)('rejects a live /fast with cli=%s, backend=%s and RPC=%s', async (cliId, backendType, codexRpcInput) => {
    const send = vi.fn();
    const ds = seedLiveChatSession(send);
    ds.session.cliId = cliId;
    ds.session.backendType = backendType;
    ds.initConfig = { type: 'init', codexRpcInput } as any;
    await handleThreadReply(makeEventData('om_fast_fc', '/fast', CHAT), {
      ...makeCtx(CHAT, 'om_fast_fc'), scope: 'chat',
    });
    expect(repliedKey('daemon.fast_unsupported_backend')).toBe(true);
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'raw_input' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'message' }));
  });

  it.each([
    { cliId: 'codex', backendType: 'riff' }, // Launch pairing repairs a stale backend.
    { cliId: 'traex', model: 'auto', codexRpcInput: true, traexAutoModel: { enabled: true } },
    { cliId: 'codex', existingAppServer: { endpoint: 'ws://127.0.0.1:1' } },
    { cliId: 'claude-code' },
  ] as const)('preserves cold local /fast behavior for $cliId', async botConfig => {
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', allowedUsers: [OWNER],
      ...botConfig } as Parameters<typeof registerBot>[0]);
    bot.resolvedAllowedUsers = [OWNER];
    const id = 'om_local_fast';
    await handleNewTopic(makeEventData(id, '/fast'), makeCtx(id, id));
    expect(repliedKey('daemon.fast_unsupported_backend')).toBe(false);
    expect(repliedText()).toMatch(/需要活跃的 CLI 进程|需要在已有会话内使用/);
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it.each(['persisted', 'live legacy'] as const)('zero-injection %s pending-repo attachments remain on separate turns', async (snapshot) => {
    const anchor = 'om_zero_pending';
    const ds = seedPendingRawSession(anchor);
    if (snapshot === 'persisted') ds.session.promptInjection = 'none';
    else {
      delete ds.session.promptInjection;
      ds.initConfig = { ...ds.initConfig, promptInjection: 'none' } as any;
    }
    ds.pendingRawInput = undefined;
    ds.pendingPrompt = 'opening task';
    ds.pendingAttachments = [{ type: 'file', name: 'opening.md', path: '/tmp/opening.md' }];
    mocks.downloadResources.mockResolvedValueOnce({ attachments: [
      { type: 'file', name: 'followup.md', path: '/tmp/followup.md' },
    ], needLogin: false });
    await handleThreadReply(makeEventData('om_zero_followup', 'follow-up task', anchor),
      makeCtx(anchor, 'om_zero_followup'));
    const tail = ds.session.queuedActivationTail ?? [];
    expect(tail).toHaveLength(1);
    expect(tail[0]?.cliInput?.content).toBe('follow-up task\n\n[file] followup.md: /tmp/followup.md');
    expect(ds.pendingFollowUps).toBeUndefined();
    expect(ds.pendingAttachments).toEqual([{ type: 'file', name: 'opening.md', path: '/tmp/opening.md' }]);
  });

  it('pending raw follow-up keeps the raw root identity and durably stages an exact successor', async () => {
    // codex ruling (merge migration): #597 replaced master's "coalesce raw root +
    // follow-up into one raw_input IPC and rotate both turn ids" model with a
    // 1-input:1-durable-owner FIFO. In the `pendingRepo && hasOpening` branch a
    // same-caller raw follow-up is staged as an INDEPENDENT, persisted, exact-
    // turn-id queuedActivationTail successor — the raw root keeps its own
    // om_initial_raw id (rotating it would erase the exact provenance #597
    // guarantees), and the follow-up is NOT dropped back into the legacy
    // pendingFollowUps source buffer. This test migrates the old
    // "don't-lose/cross-follow-up" safety goal onto the new model and closes the
    // entry blind spot (does the pendingRepo raw root actually stage a durable
    // successor?) that 723/789 don't cover.
    const anchor = 'om_pending_raw_root';
    const ds = seedPendingRawSession(anchor);
    const messageId = 'om_pending_raw_followup';

    await handleThreadReply(
      makeEventData(messageId, '补充同一个人的要求', anchor),
      makeCtx(anchor, messageId),
    );

    // Raw root identity is preserved — never rotated onto the follow-up.
    expect(ds.pendingRawTurnId).toBe('om_initial_raw');
    // The follow-up does NOT fall back into the legacy source buffer.
    expect(ds.pendingFollowUpTurnId).toBeUndefined();
    expect(ds.pendingFollowUps).toBeUndefined();
    // It is durably staged as exactly one exact-turn-id successor carrying the
    // follow-up content.
    const tail = ds.session.queuedActivationTail ?? [];
    expect(tail).toHaveLength(1);
    expect(tail[0]?.turnId).toBe(messageId);
    expect(
      (tail[0]?.userPrompt ?? '') + (tail[0]?.cliInput?.content ?? ''),
    ).toContain('补充同一个人的要求');
    // The latest global quote pointer still advances (per-turn frozen context /
    // ledger carries the actual delivery identity).
    expect(ds.session.quoteTargetId).toBe(messageId);
  });


  it('atomically claims a fresh queued refork so a concurrent reply buffers behind its owner', async () => {
    const anchor = 'om_fresh_queued_claim_root';
    const ds = seedThreadSession(anchor, 'fresh queued claim');
    Object.assign(ds.session, {
      cliId: 'claude-code',
      workingDir: '/tmp',
      queued: true,
      queuedPrompt: 'BACKLOG_N',
    });
    ds.workingDir = '/tmp';

    let announceFirstDownload!: () => void;
    const firstDownloadStarted = new Promise<void>(resolve => { announceFirstDownload = resolve; });
    let releaseFirstDownload!: () => void;
    const firstDownloadGate = new Promise<void>(resolve => { releaseFirstDownload = resolve; });
    mocks.downloadResources.mockImplementationOnce(async () => {
      announceFirstDownload();
      await firstDownloadGate;
      return { attachments: [], needLogin: false };
    });

    const first = handleThreadReply(
      makeEventData('om_fresh_owner_n', 'OWNER_REPLY_N', anchor),
      makeCtx(anchor, 'om_fresh_owner_n'),
    );
    await firstDownloadStarted;

    expect(ds.initialStartPending).toBe(true);
    expect(ds.initialStartClaimToken).toEqual(expect.any(String));
    const ownerToken = ds.initialStartClaimToken;

    const follower = handleThreadReply(
      makeEventData('om_fresh_follower_n1', 'FOLLOWER_REPLY_N_PLUS_1', anchor),
      makeCtx(anchor, 'om_fresh_follower_n1'),
    );

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.initialStartClaimToken).toBe(ownerToken);

    releaseFirstDownload();
    await first;
    await follower;

    expect(ds.pendingFollowUps).toBeUndefined();
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'om_fresh_follower_n1',
        cliInput: expect.objectContaining({
          content: expect.stringContaining('FOLLOWER_REPLY_N_PLUS_1'),
        }),
      }),
    ]);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const opening = mocks.forkWorker.mock.calls[0]![1];
    expect(opening.content.indexOf('BACKLOG_N')).toBeGreaterThanOrEqual(0);
    expect(opening.content.indexOf('OWNER_REPLY_N')).toBeGreaterThan(opening.content.indexOf('BACKLOG_N'));
    expect(opening.content).not.toContain('FOLLOWER_REPLY_N_PLUS_1');
    expect(ds.initialStartPending).toBe(true);
    expect(ds.initialStartClaimToken).toBe(ownerToken);

    const send = vi.mocked(ds.worker!.send);
    await expect(onQueuedActivationSubmitted(ds)).resolves.toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_fresh_follower_n1',
      content: expect.stringContaining('FOLLOWER_REPLY_N_PLUS_1'),
      queuedActivationToken: expect.any(String),
    }));
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationInput?.content).toContain('FOLLOWER_REPLY_N_PLUS_1');
    const successorToken = ds.session.queuedActivationToken!;
    Object.assign(ds.session, {
      queuedActivationPending: undefined,
      queuedActivationToken: undefined,
      queuedActivationInput: undefined,
      queuedActivationTurnId: undefined,
      queuedActivationDispatchAttempt: undefined,
      queuedActivationResume: undefined,
    });
    await expect(onQueuedActivationSubmitted(ds, successorToken)).resolves.toBe(true);
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
  });

  it.each([
    { arrivalGate: true, laterGate: false, expectsSidecar: true, label: 'ON→OFF' },
    { arrivalGate: false, laterGate: true, expectsSidecar: false, label: 'OFF→ON' },
  ])(
    'freezes a queued follower clean-input decision at arrival, even when N\'s ACK lands mid-build ($label)',
    async ({ arrivalGate, laterGate, expectsSidecar }) => {
      const bot = registerBot({
        larkAppId: APP,
        larkAppSecret: 's',
        cliId: 'codex-app',
        codexAppCleanInput: arrivalGate,
        allowedUsers: [OWNER],
      });
      bot.resolvedAllowedUsers = [OWNER];
      const ds = seedThreadSession(`om_gate_${arrivalGate}`, 'clean-input reservation');
      const send = vi.fn();
      ds.worker = { killed: false, send } as any;
      ds.initialStartPending = true;
      ds.hasHistory = true;
      ds.session.cliId = 'codex-app';

      // Arrival: FIFO order and the clean-input decision are stamped synchronously.
      const reservation = reserveQueuedActivationTailAdmission(ds);
      bot.config.codexAppCleanInput = laterGate;

      // N+1's prompt build is still awaiting when N's ACK lands. Both are
      // commands on the session's turn queue, in arrival order: the release
      // must not run until the follower's admission has landed.
      const build = deferred();
      const sidecar = {
        text: 'FOLLOWER_CLEAN_N1',
        additionalContext: {
          hidden: { kind: 'application' as const, value: '<hidden>arrival</hidden>' },
        },
      };
      const admission = runSessionTurn(ds.session.sessionId, async () => {
        await build.promise;
        admitQueuedActivationTail(ds, {
          userPrompt: 'FOLLOWER_CLEAN_N1',
          cliInput: {
            content: '<user_message>FOLLOWER_LEGACY_N1</user_message>',
            codexAppInput: sidecar,
          },
          turnId: 'turn-clean-follower',
          dispatchAttempt: 2,
        }, reservation);
      });
      const ack = onQueuedActivationSubmitted(ds, 'opening-token');
      await Promise.resolve();
      expect(send).not.toHaveBeenCalled();
      expect(ds.session.queuedActivationTail).toBeUndefined();
      build.resolve();
      await admission;
      await expect(ack).resolves.toBe(true);

      const expectedSidecar = expectsSidecar
        ? { ...sidecar, clientUserMessageId: 'turn-clean-follower' }
        : undefined;
      expect(ds.session.queuedActivationTail).toBeUndefined();
      expect(ds.session.queuedActivationInput?.codexAppInput).toEqual(expectedSidecar);
      expect(ds.session.codexAppDispatchLedger?.at(-1)?.codexAppInput)
        .toEqual(expectedSidecar);
      expect(ds.session.lastCodexAppInput).toEqual(expectedSidecar);
      expect(send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'message',
        turnId: 'turn-clean-follower',
        ...(expectedSidecar ? { codexAppInput: expectedSidecar } : {}),
      }));
      if (!expectedSidecar) {
        expect(send.mock.calls[0]![0]).not.toHaveProperty('codexAppInput');
      }
    },
  );

  it.each([
    { start: 'an ordinary message', text: 'OPENING', session: {} },
    { start: 'a raw command that wakes a suspended session', text: '/goal OPENING', session: { cliId: 'codex', sessionLifecycle: 'suspended', suspendedColdResume: true } },
  ])('hands over every follower of a cold start one by one: $start', async ({ text, session }) => {
    const anchor = 'om_cold_followers_root';
    const ds = seedThreadSession(anchor, 'cold followers');
    Object.assign(ds.session, { cliId: 'claude-code', workingDir: '/tmp', ...session });
    Object.assign(ds, { workingDir: '/tmp', hasHistory: true });
    const gate = deferred();
    mocks.downloadResources.mockImplementationOnce(async () => {
      await gate.promise;
      return { attachments: [], needLogin: false };
    });
    const reply = (turnId: string, content: string) =>
      handleThreadReply(makeEventData(turnId, content, anchor), makeCtx(anchor, turnId));
    // Routed before the session was registered, handled after: the later
    // replies then do not wait for this one to finish.
    const opening = handleNewTopic(makeEventData('om_cold_opening', text, anchor), makeCtx(anchor, 'om_cold_opening'));
    await vi.waitFor(() => expect(ds.initialStartPending).toBe(true));
    const followers = [reply('om_cold_second', 'SECOND'), reply('om_cold_third', 'THIRD')];
    await vi.waitFor(() => expect(ds.session.queuedActivationTail).toHaveLength(2));
    gate.resolve();
    await Promise.all([opening, ...followers]);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);

    const send = vi.mocked(ds.worker!.send);
    const sent = () => send.mock.calls.map(([message]: any[]) => message.turnId);
    const confirm = () => handleQueuedActivationSubmittedAck({
      ds, tag: 'test', ownsLifecycleMutation: () => true, updateSession: () => {}, onQueuedActivationSubmitted,
      msg: { type: 'queued_activation_submitted', sessionId: ds.session.sessionId, activationToken: ds.session.queuedActivationToken! },
    });
    expect(sent()).toEqual(['om_cold_second']);
    // Somebody writes again before the CLI has confirmed the second message.
    await reply('om_cold_fourth', 'FOURTH');
    for (const turnId of ['om_cold_third', 'om_cold_fourth']) {
      await confirm();
      expect(sent().at(-1)).toBe(turnId);
    }
    await confirm();
    expect(sent()).toEqual(['om_cold_second', 'om_cold_third', 'om_cold_fourth']);
    expect(ds.initialStartPending).toBe(false);
  });

  it('parks a late follower after ACK→worker-exit and reforks it before the next inbound', async () => {
    const anchor = 'om_ack_exit_late_admission';
    const ds = seedThreadSession(anchor, 'ACK exit late admission');
    ds.session.cliId = 'claude-code';
    ds.workingDir = '/tmp';
    ds.session.workingDir = '/tmp';
    ds.hasHistory = true;
    ds.initialStartPending = true;
    ds.worker = { killed: false, send: vi.fn() } as any;

    const reservation = reserveQueuedActivationTailAdmission(ds);
    const build = deferred();
    const admission = runSessionTurn(ds.session.sessionId, async () => {
      await build.promise;
      admitQueuedActivationTail(ds, {
        userPrompt: 'LATE_N_PLUS_1',
        cliInput: { content: 'LATE_N_PLUS_1' },
        turnId: 'turn-late-n1',
      }, reservation);
    });
    const ack = onQueuedActivationSubmitted(ds, 'opening-token');
    // N's worker exits after its ACK but before the reserved N+1 finishes.
    ds.worker = null;
    build.resolve();
    await admission;
    await expect(ack).resolves.toBe(true);

    expect(ds.session).toMatchObject({
      queuedActivationPending: true,
      queuedActivationInput: { content: 'LATE_N_PLUS_1' },
      queuedActivationTurnId: 'turn-late-n1',
    });
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
    expect(ds.queuedActivationTailReleaseRetryTimer).toBeUndefined();

    mocks.forkWorker.mockClear();
    await handleThreadReply(
      makeEventData('turn-after-late-n2', 'AFTER_LATE_N_PLUS_2', anchor),
      makeCtx(anchor, 'turn-after-late-n2'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]![1]).toBe(ds.session.queuedActivationInput);
    expect(mocks.forkWorker.mock.calls[0]![1].content).toBe('LATE_N_PLUS_1');
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'turn-after-late-n2',
        cliInput: expect.objectContaining({
          content: expect.stringContaining('AFTER_LATE_N_PLUS_2'),
        }),
      }),
    ]);
  });

  it('releases the route when a follower admission queued ahead of the ACK fails', async () => {
    const ds = seedThreadSession('om_failed_late_admission', 'failed late admission');
    ds.session.cliId = 'claude-code';
    ds.initialStartPending = true;
    ds.worker = { killed: false, send: vi.fn() } as any;
    const reservation = reserveQueuedActivationTailAdmission(ds);
    mocks.updateSession.mockImplementationOnce(() => {
      throw new Error('tail persistence unavailable');
    });

    const admission = runSessionTurn(ds.session.sessionId, () => admitQueuedActivationTail(ds, {
      userPrompt: 'FAILED_N_PLUS_1',
      cliInput: { content: 'FAILED_N_PLUS_1' },
      turnId: 'turn-failed-n1',
    }, reservation));
    const ack = onQueuedActivationSubmitted(ds, 'opening-token');
    await expect(admission).rejects.toThrow('tail persistence unavailable');
    // The failed command never blocks the release queued behind it.
    await expect(ack).resolves.toBe(true);

    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();
    expect(ds.queuedActivationTailReleaseRetryTimer).toBeUndefined();
  });

  it('promotes a follower whose admission ran after the opening ACK had already released the route', async () => {
    const ds = seedThreadSession('om_ack_before_follower', 'ACK before follower admission');
    ds.session.cliId = 'claude-code';
    ds.initialStartPending = true;
    ds.hasHistory = true;
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;

    // N's ACK is enqueued first; the follower arrived in the same tick — its
    // order is stamped now, its build + admission queued behind the release.
    const ack = onQueuedActivationSubmitted(ds, 'opening-token');
    const reservation = reserveQueuedActivationTailAdmission(ds);
    let routeHeldAtAdmission: boolean | undefined;
    const admission = admitFollowerBehindOpening(ds, reservation, {
      userPrompt: 'AFTER_RELEASE_N_PLUS_1',
      turnId: 'turn-after-release-n1',
      build: async () => {
        // The release ran ahead and found an empty tail: the route is gone by
        // the time this follower is built, so nothing else will promote it.
        routeHeldAtAdmission = ds.initialStartPending;
        return { content: 'AFTER_RELEASE_N_PLUS_1' };
      },
    });
    await expect(ack).resolves.toBe(true);
    await admission;
    expect(routeHeldAtAdmission).toBe(false);
    // …so the same command promoted it inline, with no separate release call.
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'turn-after-release-n1',
      content: 'AFTER_RELEASE_N_PLUS_1',
      queuedActivationToken: expect.any(String),
    }));
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTail).toBeUndefined();
  });

  it('retries inline promote when the opening already released and the store write fails', async () => {
    const ds = seedThreadSession('om_inline_promote_retry', 'inline promote retry');
    ds.session.cliId = 'claude-code';
    ds.initialStartPending = true;
    ds.hasHistory = true;
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;

    const ack = onQueuedActivationSubmitted(ds, 'opening-token');
    const reservation = reserveQueuedActivationTailAdmission(ds);
    mocks.updateSession
      .mockImplementationOnce((session: any) => { mocks.sessions.set(session.sessionId, session); })
      .mockImplementationOnce(() => { throw new Error('promote persist unavailable'); });
    const admission = admitFollowerBehindOpening(ds, reservation, {
      userPrompt: 'AFTER_RELEASE_RETRY',
      turnId: 'turn-after-release-retry',
      build: async () => ({ content: 'AFTER_RELEASE_RETRY' }),
    });
    await expect(ack).resolves.toBe(true);
    await admission;
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ turnId: 'turn-after-release-retry' }),
    ]);
    expect(ds.queuedActivationTailReleaseRetryTimer).toBeDefined();

    const deadline = Date.now() + 1_000;
    while (!ds.session.queuedActivationPending && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTurnId).toBe('turn-after-release-retry');
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'turn-after-release-retry',
      content: 'AFTER_RELEASE_RETRY',
    }));
    expect(ds.queuedActivationTailReleaseRetryTimer).toBeUndefined();
  });

  it('holds the admission gate while a follower is still being built, so a live-worker turn cannot overtake it', async () => {
    const ds = seedThreadSession('om_gate_follows_queue', 'gate follows the turn queue');
    ds.session.cliId = 'claude-code';
    ds.worker = { killed: false, send: vi.fn() } as any;
    expect(hasQueuedActivationAdmissionGate(ds)).toBe(false);

    const build = deferred();
    const admission = runSessionTurn(ds.session.sessionId, async () => { await build.promise; });
    expect(hasQueuedActivationAdmissionGate(ds)).toBe(true);
    build.resolve();
    await admission;
    expect(hasQueuedActivationAdmissionGate(ds)).toBe(false);
  });

  it('releases a failed queued-refork claim so a later inbound can become the owner', async () => {
    const anchor = 'om_failed_queued_claim_root';
    const ds = seedThreadSession(anchor, 'failed queued claim');
    Object.assign(ds.session, {
      cliId: 'claude-code',
      workingDir: '/tmp',
      queued: true,
      queuedPrompt: 'BACKLOG_RETRY',
    });
    ds.workingDir = '/tmp';
    mocks.forkWorker.mockImplementationOnce(() => {
      throw new Error('pre-fork acceptance failed');
    });

    await expect(handleThreadReply(
      makeEventData('om_failed_owner', 'FAILED_OWNER_REPLY', anchor),
      makeCtx(anchor, 'om_failed_owner'),
    )).rejects.toThrow('pre-fork acceptance failed');

    expect(ds.worker).toBeNull();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.initialStartClaimToken).toBeUndefined();

    mocks.forkWorker.mockImplementation((owner: any) => {
      owner.worker = { killed: false, send: vi.fn() };
      return true;
    });
    await handleThreadReply(
      makeEventData('om_retry_owner', 'RETRY_OWNER_REPLY', anchor),
      makeCtx(anchor, 'om_retry_owner'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(mocks.forkWorker.mock.calls[1]![1].content).toContain('RETRY_OWNER_REPLY');
    expect(ds.initialStartPending).toBe(true);
    expect(ds.initialStartClaimToken).toEqual(expect.any(String));
  });

  it('retains a tokened generic ACK successor after IPC failure and recovers it before the next inbound', async () => {
    const anchor = 'om_ack_tail_handoff_root';
    const ds = seedThreadSession(anchor, 'ACK tail handoff');
    Object.assign(ds.session, {
      cliId: 'claude-code',
      workingDir: '/tmp',
      queued: false,
    });
    ds.workingDir = '/tmp';
    ds.hasHistory = true;
    ds.initialStartPending = true;
    ds.pendingFollowUps = ['GENERIC_TAIL_N_PLUS_1'];
    ds.pendingFollowUpTurnIds = ['om_generic_tail_n_plus_1'];
    const failedSend = vi.fn(() => { throw new Error('worker exited before accepting tail'); });
    const kill = vi.fn();
    ds.worker = { killed: false, send: failedSend, kill } as any;

    // Promotion is already a durable acceptance boundary: an IPC throw fences
    // this child but keeps one tokened journal owner for exact recovery.
    await expect(onQueuedActivationSubmitted(ds)).resolves.toBe(true);
    expect(failedSend).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(ds.pendingFollowUps).toBeUndefined();
    expect(ds.session.queuedActivationTail).toBeUndefined();
    expect(ds.session).toMatchObject({
      queued: false,
      queuedActivationPending: true,
      queuedActivationToken: expect.any(String),
      queuedActivationTurnId: 'om_generic_tail_n_plus_1',
      queuedActivationInput: expect.objectContaining({
        content: expect.stringContaining('GENERIC_TAIL_N_PLUS_1'),
      }),
    });
    const retainedToken = ds.session.queuedActivationToken;
    // Model the worker error/exit fence (the route test uses a lightweight
    // child stub without worker-pool event handlers).
    ds.worker = null;
    ds.initialStartPending = false;
    ds.initialStartClaimToken = undefined;
    expect(ds.initialStartPending).toBe(false);

    mocks.forkWorker.mockClear();
    await handleThreadReply(
      makeEventData('om_after_tail_n_plus_2', 'AFTER_TAIL_N_PLUS_2', anchor),
      makeCtx(anchor, 'om_after_tail_n_plus_2'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const reforkedHead = mocks.forkWorker.mock.calls[0]![1];
    expect(reforkedHead).toBe(ds.session.queuedActivationInput);
    expect(reforkedHead.content).toContain('GENERIC_TAIL_N_PLUS_1');
    expect(reforkedHead.content).not.toContain('AFTER_TAIL_N_PLUS_2');
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({ turnId: 'om_after_tail_n_plus_2' }),
    ]);

    const resumedSend = vi.mocked(ds.worker!.send);
    Object.assign(ds.session, {
      queuedActivationPending: undefined,
      queuedActivationToken: undefined,
      queuedActivationInput: undefined,
      queuedActivationTurnId: undefined,
      queuedActivationDispatchAttempt: undefined,
      queuedActivationResume: undefined,
    });
    await expect(onQueuedActivationSubmitted(ds, retainedToken)).resolves.toBe(true);
    expect(resumedSend).toHaveBeenCalledTimes(1);
    expect(resumedSend).toHaveBeenCalledWith(expect.objectContaining({
      type: 'message',
      turnId: 'om_after_tail_n_plus_2',
      content: expect.stringContaining('AFTER_TAIL_N_PLUS_2'),
      queuedActivationToken: expect.any(String),
    }));
  });
});

describe('daemon live-session registration claims', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions.clear();
    mocks.getAvailableBots.mockResolvedValue([]);
  });

  it('is first-owner-wins under concurrent creation and closes the empty loser', async () => {
    const registry = new Map<string, DaemonSession>();
    const first = makeChatSession('claim-first', 'oc_claim');
    const second = makeChatSession('claim-second', 'oc_claim');

    const [firstResult, secondResult] = await Promise.all([
      claimNewDaemonSession(registry, first),
      claimNewDaemonSession(registry, second),
    ]);

    expect(firstResult.accepted).toBe(true);
    expect(secondResult).toMatchObject({
      accepted: false,
      reason: 'existing_owner',
      owner: first,
      closedIncomingSessionId: second.session.sessionId,
    });
    expect(registry.get(sessionKey('oc_claim', APP))).toBe(first);
    expect(mocks.closeSession).toHaveBeenCalledTimes(1);
    expect(mocks.closeSession).toHaveBeenCalledWith(second.session.sessionId);
  });

  it('fails closed and preserves both persistence rows when both owners are pending', async () => {
    const registry = new Map<string, DaemonSession>();
    const incumbent = makeChatSession('claim-pending-a', 'oc_pending', { pendingLedger: true });
    const incoming = makeChatSession('claim-pending-b', 'oc_pending', { pendingLedger: true });
    registry.set(sessionKey('oc_pending', APP), incumbent);

    const result = await claimNewDaemonSession(registry, incoming);

    expect(result).toMatchObject({
      accepted: false,
      reason: 'both_pending',
      owner: incumbent,
      preservedIncomingSessionId: incoming.session.sessionId,
    });
    expect(registry.get(sessionKey('oc_pending', APP))).toBe(incumbent);
    expect(mocks.closeSession).not.toHaveBeenCalled();
    expect(mocks.sessions.get(incoming.session.sessionId)?.status).toBe('active');
  });

  it('retires a losing group-join-style pending runtime before any durable setup is staged', async () => {
    const registry = new Map<string, DaemonSession>();
    const incumbent = makeChatSession('join-canonical', 'oc_join_claim');
    const duplicate = makeChatSession('join-duplicate', 'oc_join_claim');
    duplicate.pendingRepo = true;
    duplicate.pendingPrompt = 'SYNTHETIC_JOIN_OPENING';
    duplicate.initialStartPending = true;
    registry.set(sessionKey('oc_join_claim', APP), incumbent);

    const result = await claimNewDaemonSession(registry, duplicate);

    expect(result).toMatchObject({
      accepted: false,
      reason: 'existing_owner',
      owner: incumbent,
      closedIncomingSessionId: duplicate.session.sessionId,
    });
    expect(duplicate.session.pendingRepoSetup).toBeUndefined();
    expect(mocks.closeSession).toHaveBeenCalledWith(duplicate.session.sessionId);
    expect(registry.get(sessionKey('oc_join_claim', APP))).toBe(incumbent);
  });
});

describe('chat-mode conversion ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions.clear();
    mocks.getAvailableBots.mockResolvedValue([]);
    activeSessions.clear();
  });

  it.each([
    ['durable ledger', { pendingLedger: true }],
    ['repo selection', { pendingRepo: true }],
    ['queued dashboard task', { queued: true }],
  ])('preserves a pending chat owner (%s)', (_label, options) => {
    const owner = makeChatSession(`converted-${_label}`, CHAT, options);
    activeSessions.set(sessionKey(CHAT, APP), owner);

    expect(handleChatModeConverted(CHAT, APP)).toBe(false);
    expect(activeSessions.get(sessionKey(CHAT, APP))).toBe(owner);
  });

  it('still evicts a ledger-empty idle owner', () => {
    const owner = makeChatSession('converted-idle', CHAT);
    activeSessions.set(sessionKey(CHAT, APP), owner);

    expect(handleChatModeConverted(CHAT, APP)).toBe(true);
    expect(activeSessions.has(sessionKey(CHAT, APP))).toBe(false);
  });

});

describe('document comment canonical ownership and single-flight delivery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions.clear();
    mocks.forkWorker.mockImplementation((ds: any, _input?: any, _resume?: any, opts?: any) => {
      ds.worker = { killed: false, send: vi.fn() };
      opts?.onAdmission?.('accepted');
      return true;
    });
    mocks.getAvailableBots.mockResolvedValue([]);
    activeSessions.clear();
    resetDocCommentClaims();
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER] });
    bot.resolvedAllowedUsers = [OWNER];
  });

  function docSub(fileToken: string): any {
    const sub = {
      fileToken,
      fileType: 'docx',
      sessionAnchor: `om_legacy_${fileToken}`,
      scope: 'thread' as const,
      chatId: CHAT,
      commentTriggerMode: 'all' as const,
      managedBy: 'watch-comment' as const,
      createdAt: Date.now(),
    };
    putDocSubscription(config.session.dataDir, APP, sub);
    return sub;
  }

  function docNativeSub(fileToken: string): any {
    const anchor = `doc:${fileToken}:watch`;
    const sub = {
      fileToken,
      fileType: 'docx',
      sessionAnchor: anchor,
      scope: 'chat' as const,
      chatId: anchor,
      commentTriggerMode: 'all' as const,
      managedBy: 'watch-comment' as const,
      createdAt: Date.now(),
    };
    putDocSubscription(config.session.dataDir, APP, sub);
    return sub;
  }
  function docCtx(sub: any, suffix: string): any {
    return {
      larkAppId: APP,
      sub,
      commentId: `comment-${suffix}`,
      replyId: `reply-${suffix}`,
      text: `question ${suffix}`,
    };
  }

  function bindSubToSession(sub: any, ds: DaemonSession): void {
    Object.assign(sub, {
      sessionAnchor: sessionAnchorId(ds),
      sessionId: ds.session.sessionId,
      scope: ds.scope,
      chatId: ds.chatId,
    });
    putDocSubscription(config.session.dataDir, APP, sub);
  }

  it.each([
    { label: 'owner mentions bot', authorOpenId: OWNER, mentionsSelf: true, allowed: true },
    { label: 'non-owner mentions bot', authorOpenId: 'ou_other', mentionsSelf: true, allowed: false },
    { label: 'owner without bot mention', authorOpenId: OWNER, mentionsSelf: false, allowed: false },
  ])('delivers edit authority into the actual CLI turn: $label', async ({ label, authorOpenId, mentionsSelf, allowed }) => {
    for (const cliId of ['claude-code', 'codex-app'] as const) {
      const sub = docSub(`doc-edit-${cliId}-${label.replaceAll(' ', '-')}`);
      const ds = seedThreadSession(sub.sessionAnchor, 'comment authority');
      ds.session.cliId = cliId;
      const bot = getBot(APP);
      bot.config.codexAppCleanInput = true;
      const send = vi.fn();
      ds.worker = { killed: false, send } as any;
      bindSubToSession(sub, ds);
      try {
        await expect(handleDocComment({ ...docCtx(sub, `edit-${cliId}`), authorOpenId, mentionsSelf })).resolves.toBe(true);
        const messages = send.mock.calls.map(([message]) => message).filter(message => message.type === 'message');
        expect(messages).toHaveLength(1);
        const message = messages[0];
        const expected = allowed ? '本轮允许修改' : '本轮不允许修改';
        const forbidden = allowed ? '本轮不允许修改' : '本轮允许修改';
        expect(message.content).toContain(expected);
        expect(message.content).not.toContain(forbidden);
        if (cliId === 'codex-app') {
          const entries = Object.entries(message.codexAppInput?.additionalContext ?? {})
            .filter(([key]) => key === 'botmux_application_context' || key.startsWith('botmux_application_context_'))
            .sort(([a], [b]) => a.localeCompare(b));
          expect(entries.length).toBeGreaterThan(0);
          expect(entries.every(([, value]) => (value as any).kind === 'application')).toBe(true);
          const trusted = entries.map(([, value]) => (value as any).value).join('');
          expect(trusted).toContain(expected);
          expect(trusted).not.toContain(forbidden);
        }
      } finally { removeDocSubscription(config.session.dataDir, APP, sub.fileToken); }
    }
  });

  it('delivers null reply_id when only a comment id was supplied', async () => {
    const sub = docSub('doc-missing-reply-id');
    const ds = seedThreadSession(sub.sessionAnchor, 'missing reply id');
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    bindSubToSession(sub, ds);
    try {
      await expect(handleDocComment({ ...docCtx(sub, 'missing-reply'), replyId: undefined, authorOpenId: OWNER, mentionsSelf: true })).resolves.toBe(true);
      const messages = send.mock.calls.map(([message]) => message).filter(message => message.type === 'message');
      expect(messages).toHaveLength(1);
      expect(messages[0].content).toContain('"reply_id": null');
      expect(messages[0].content).toContain('"comment_id": "comment-missing-reply"');
    } finally { removeDocSubscription(config.session.dataDir, APP, sub.fileToken); }
  });

  it.each([
    { name: 'author', authorOpenId: OWNER, adopt: false },
    { name: 'unknown author', authorOpenId: undefined, adopt: false },
    { name: 'adopted input', authorOpenId: OWNER, adopt: true },
  ])('delivers the live comment execution identity through worker IPC: $name', async ({ authorOpenId, adopt }) => {
    const sub = docSub(`doc-live-caller-${adopt}-${authorOpenId ?? 'unknown'}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'live comment identity');
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    if (adopt) ds.adoptedFrom = { session: 'legacy-native' } as any;
    bindSubToSession(sub, ds);
    try {
      await expect(handleDocComment({ ...docCtx(sub, 'live-caller'), authorOpenId })).resolves.toBe(true);
      const messages = send.mock.calls.map(call => call[0]).filter(message => message.type === 'message');
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ turnId: 'reply-live-caller', content: expect.stringContaining('question live-caller') });
      if (authorOpenId && !adopt) {
        expect(messages[0].trustedCaller).toEqual({ requestLarkAppId: APP, requestUserOpenId: authorOpenId, senderType: 'user' });
      } else {
        expect(messages[0]).not.toHaveProperty('trustedCaller');
      }
    } finally {
      removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
    }
  });

  it('keeps each live comment IPC identity tied to its own author and turn', async () => {
    const sub = docSub('doc-live-caller-switch');
    const ds = seedThreadSession(sub.sessionAnchor, 'live comment author switch');
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    bindSubToSession(sub, ds);
    try {
      for (const [suffix, authorOpenId] of [['a', OWNER], ['b', 'ou_second_author']]) {
        await expect(handleDocComment({ ...docCtx(sub, `caller-${suffix}`), authorOpenId })).resolves.toBe(true);
      }
      const messages = send.mock.calls.map(call => call[0]).filter(message => message.type === 'message');
      expect(messages.map(message => ({ turnId: message.turnId, caller: message.trustedCaller }))).toEqual([
        { turnId: 'reply-caller-a', caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' } },
        { turnId: 'reply-caller-b', caller: { requestLarkAppId: APP, requestUserOpenId: 'ou_second_author', senderType: 'user' } },
      ]);
    } finally {
      removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
    }
  });

  it('leaves the provider cursor retryable when a worker-null setup owner exists', async () => {
    const sub = docSub(`doc-protected-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'protected doc owner');
    ds.pendingRepo = true;
    ds.session.queued = true;
    ds.session.queuedPrompt = 'OPENING_N';
    ds.session.pendingRepoSetup = { mode: 'picker', prompt: 'OPENING_N' };
    bindSubToSession(sub, ds);
    mocks.forkWorker.mockClear();

    await expect(handleDocComment(docCtx(sub, 'protected'))).resolves.toBe(false);

    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.worker).toBeNull();
    expect(ds.session.docCommentTargets).toBeUndefined();
    expect(ds.session.pendingRepoSetup).toMatchObject({ mode: 'picker', prompt: 'OPENING_N' });
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it('durably queues a live document comment behind the activation head without worker IPC', async () => {
    const sub = docSub(`doc-live-gate-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'live gated doc owner');
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'doc-opening-token',
      queuedActivationInput: { content: 'OPENING_N' },
      queuedActivationTurnId: 'opening-turn',
    });
    bindSubToSession(sub, ds);

    await expect(handleDocComment(docCtx(sub, 'live'))).resolves.toBe(true);

    expect(send).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: 'reply-live',
        cliInput: expect.objectContaining({ content: expect.stringContaining('question live') }),
      }),
    ]);
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it('refreshes the persisted activity clock only after a live document comment is accepted', async () => {
    const sub = docSub(`doc-live-activity-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'live activity');
    ds.worker = { killed: false, send: vi.fn() } as any;
    const before = Date.now() - 60_000;
    ds.lastMessageAt = before;
    ds.session.lastMessageAt = new Date(before).toISOString();
    bindSubToSession(sub, ds);

    await expect(handleDocComment(docCtx(sub, 'live-activity'))).resolves.toBe(true);

    expect(ds.lastMessageAt).toBeGreaterThan(before);
    expect(Date.parse(ds.session.lastMessageAt!)).toBeGreaterThan(before);
    expect(ds.session.lastHumanMessageAt).toBeUndefined();
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it('refreshes the persisted activity clock after a document-comment refork is accepted', async () => {
    const sub = docSub(`doc-refork-activity-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'refork activity');
    const before = Date.now() - 60_000;
    ds.lastMessageAt = before;
    ds.session.lastMessageAt = new Date(before).toISOString();
    bindSubToSession(sub, ds);

    await expect(handleDocComment(docCtx(sub, 'refork-activity'))).resolves.toBe(true);

    expect(ds.lastMessageAt).toBeGreaterThan(before);
    expect(Date.parse(ds.session.lastMessageAt!)).toBeGreaterThan(before);
    expect(ds.session.lastHumanMessageAt).toBeUndefined();
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it('does not refresh activity when a document-comment refork is rejected', async () => {
    const sub = docSub(`doc-refork-activity-rejected-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'rejected refork activity');
    const before = Date.now() - 60_000;
    ds.lastMessageAt = before;
    ds.session.lastMessageAt = new Date(before).toISOString();
    bindSubToSession(sub, ds);
    mocks.forkWorker.mockImplementationOnce((_ds: any, _input: any, _resume: any, opts?: any) => {
      opts?.onAdmission?.('rejected');
      return true;
    });

    await expect(handleDocComment(docCtx(sub, 'refork-activity-rejected'))).resolves.toBe(false);

    expect(ds.lastMessageAt).toBe(before);
    expect(ds.session.lastMessageAt).toBe(new Date(before).toISOString());
    expect(ds.session.lastHumanMessageAt).toBeUndefined();
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it.each([
    ['live worker', true],
    ['refork', false],
  ])('keeps an admitted %s comment successful when activity persistence fails', async (_label, live) => {
    const sub = docSub(`doc-activity-persist-failure-${live}-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, `activity failure ${live}`);
    const send = vi.fn();
    if (live) ds.worker = { killed: false, send } as any;
    const before = Date.now() - 60_000;
    const beforeIso = new Date(before).toISOString();
    ds.lastMessageAt = before;
    ds.session.lastMessageAt = beforeIso;
    bindSubToSession(sub, ds);
    const originalUpdate = mocks.updateSession.getMockImplementation()!;
    let activityWriteFailed = false;
    mocks.updateSession.mockImplementation((session: any) => {
      if (!activityWriteFailed
        && session.sessionId === ds.session.sessionId
        && session.lastMessageAt !== beforeIso) {
        activityWriteFailed = true;
        throw new Error('activity persistence unavailable');
      }
      return originalUpdate(session);
    });
    const ctx = docCtx(sub, `activity-persist-failure-${live}`);

    try {
      await expect(handleDocComment(ctx)).resolves.toBe(true);
      await expect(handleDocComment(ctx)).resolves.toBe(true);

      expect(activityWriteFailed).toBe(true);
      expect(ds.session.docCommentTargets).toHaveProperty(ctx.replyId);
      if (live) {
        expect(send).toHaveBeenCalledTimes(1);
      } else {
        expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      }
    } finally {
      mocks.updateSession.mockImplementation(originalUpdate);
      removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
    }
  });

  it('refuses doc-watch prewarm before turn mutation when a worker-null setup owner exists', async () => {
    const sub = docSub(`doc-prewarm-protected-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'prewarm protected');
    ds.session.pendingRepoSetup = { mode: 'picker', prompt: 'OPENING_N' };
    ds.pendingRepo = true;
    const priorLastMessageAt = ds.lastMessageAt;
    mocks.forkWorker.mockClear();

    await expect(prewarmDocCommentSession(ds, sub)).rejects.toThrow('durable opening ownership');

    expect(ds.lastMessageAt).toBe(priorLastMessageAt);
    expect(ds.currentTurnTitle).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it('drops a doc-watch prewarm whose session was closed during the owner lookup', async () => {
    const sub = { ...docSub(`doc-prewarm-stale-${Date.now()}`), ownerOpenId: OWNER };
    const ds = seedThreadSession(sub.sessionAnchor, 'prewarm stale');
    const priorLastMessageAt = ds.lastMessageAt;
    const gate = deferred();
    mocks.resolveSender.mockImplementationOnce(async () => {
      await gate.promise;
      return { openId: OWNER, type: 'user' as const };
    });
    mocks.forkWorker.mockClear();

    const prewarm = prewarmDocCommentSession(ds, sub);
    await vi.waitFor(() => expect(mocks.resolveSender).toHaveBeenCalled());
    ds.session.status = 'closed';
    gate.resolve();

    await expect(prewarm).rejects.toThrow('routing generation changed');
    expect(ds.lastMessageAt).toBe(priorLastMessageAt);
    expect(ds.currentTurnTitle).toBeUndefined();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it('durably queues live doc-watch prewarm behind activation without worker IPC', async () => {
    const sub = docSub(`doc-prewarm-live-${Date.now()}`);
    const ds = seedThreadSession(sub.sessionAnchor, 'prewarm live');
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    Object.assign(ds.session, {
      queuedActivationPending: true,
      queuedActivationToken: 'prewarm-opening-token',
      queuedActivationInput: { content: 'OPENING_N' },
      queuedActivationTurnId: 'opening-turn',
    });

    await expect(prewarmDocCommentSession(ds, sub)).resolves.toBeUndefined();

    expect(send).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail).toEqual([
      expect.objectContaining({
        turnId: expect.stringMatching(/^doc-watch-/),
        cliInput: expect.objectContaining({ content: expect.stringContaining(sub.fileToken) }),
      }),
    ]);
    removeDocSubscription(config.session.dataDir, APP, sub.fileToken);
  });

  it('pins the doc-watch bound directory on a dead-worker refork so default-follow cannot override it', async () => {
    // A session that had been following the bot default carries source
    // 'bot-default'. The /watch-comment --dir binding is an explicit choice;
    // the prewarm write must reclassify it as pinned instead of leaving the
    // stale source that makes the next cold fork re-resolve the default.
    const fileToken = `doc-prewarm-pin-${Date.now()}`;
    const sub = { ...docSub(fileToken), workingDir: '/data00/projects/doc-repo' };
    const ds = seedThreadSession(sub.sessionAnchor, 'prewarm pin');
    const defaultDir = `/opt/botmux/versions/${'a'.repeat(40)}/bots/assistant`;
    ds.workingDir = defaultDir;
    ds.session.workingDir = defaultDir;
    ds.session.workingDirSource = 'bot-default';
    mocks.forkWorker.mockClear();

    await expect(prewarmDocCommentSession(ds, sub)).resolves.toBeUndefined();

    expect(ds.session.workingDir).toBe('/data00/projects/doc-repo');
    expect(ds.session.workingDirSource).toBe('pinned');
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });

  it('hands concurrent replies on one new comment thread to a single auto-created session', async () => {
    const fileToken = `doc-same-thread-${Date.now()}`;
    const sub = docNativeSub(fileToken);

    await expect(Promise.all([
      handleDocComment({ ...docCtx(sub, 'first'), commentId: 'comment-shared' }),
      handleDocComment({ ...docCtx(sub, 'second'), commentId: 'comment-shared' }),
    ])).resolves.toEqual([true, true]);

    const owner = activeSessions.get(sessionKey(`doc:${fileToken}:comment-shared`, APP))!;
    expect(owner).toBeDefined();
    expect([...activeSessions.values()].filter(ds => ds.chatId === `doc:${fileToken}:comment-shared`)).toEqual([owner]);
    expect(Object.keys(owner.session.docCommentTargets ?? {}).sort()).toEqual(['reply-first', 'reply-second']);
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });

  it('isolates concurrent document comment threads and reuses one thread after restart', async () => {
    const fileToken = `doc-concurrent-${Date.now()}`;
    const sub = docNativeSub(fileToken);

    await expect(Promise.all([
      handleDocComment(docCtx(sub, 'one')),
      handleDocComment(docCtx(sub, 'two')),
    ])).resolves.toEqual([true, true]);

    const keyOne = sessionKey(`doc:${fileToken}:comment-one`, APP);
    const keyTwo = sessionKey(`doc:${fileToken}:comment-two`, APP);
    const ownerOne = activeSessions.get(keyOne)!;
    const ownerTwo = activeSessions.get(keyTwo)!;
    expect(ownerOne).toBeDefined();
    expect(ownerTwo).toBeDefined();
    expect(ownerOne).not.toBe(ownerTwo);
    expect(mocks.createSession).toHaveBeenCalledTimes(2);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(Object.keys(ownerOne.session.docCommentTargets ?? {})).toEqual(['reply-one']);
    expect(Object.keys(ownerTwo.session.docCommentTargets ?? {})).toEqual(['reply-two']);

    const persisted = getDocSubscription(config.session.dataDir, APP, fileToken)!;
    expect(persisted).toMatchObject({
      sessionAnchor: `doc:${fileToken}:watch`,
      scope: 'chat',
      chatId: `doc:${fileToken}:watch`,
    });
    expect(persisted.sessionId).toBeUndefined();

    activeSessions.clear();
    ownerOne.worker = null;
    activeSessions.set(keyOne, ownerOne);
    const staleSnapshot = { ...sub };
    await expect(handleDocComment({
      ...docCtx(staleSnapshot, 'one-followup'),
      commentId: 'comment-one',
    })).resolves.toBe(true);
    expect(mocks.createSession).toHaveBeenCalledTimes(2);
    expect(activeSessions.get(keyOne)).toBe(ownerOne);
    expect(Object.keys(ownerOne.session.docCommentTargets ?? {}).sort()).toEqual([
      'reply-one',
      'reply-one-followup',
    ]);

    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });
  it('consumes a stale comment after its document watch is stopped during sender lookup', async () => {
    const fileToken = `doc-stopped-${Date.now()}`;
    const sub = docNativeSub(fileToken);
    const gate = deferred();
    mocks.resolveSender.mockImplementationOnce(async () => {
      await gate.promise;
      return { openId: OWNER, type: 'user' as const };
    });
    mocks.closeWorkerPoolSession.mockImplementationOnce(async (sessionId: string) => {
      for (const [key, candidate] of activeSessions) {
        if (candidate.session.sessionId !== sessionId) continue;
        activeSessions.delete(key);
        candidate.session.status = 'closed';
      }
      return { ok: true as const, outcome: 'closed' as const, alreadyClosed: false, known: true };
    });

    const delivery = handleDocComment(docCtx(sub, 'stopped'));
    await vi.waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1));
    removeDocSubscription(config.session.dataDir, APP, fileToken);
    gate.resolve();

    await expect(delivery).resolves.toBe(true);
    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(activeSessions.has(sessionKey(`doc:${fileToken}:comment-stopped`, APP))).toBe(false);
  });

  it('retries a stale document comment on the latest explicit session binding', async () => {
    const fileToken = `doc-rebound-${Date.now()}`;
    const sub = docNativeSub(fileToken);
    const gate = deferred();
    mocks.resolveSender.mockImplementationOnce(async () => {
      await gate.promise;
      return { openId: OWNER, type: 'user' as const };
    });
    mocks.closeWorkerPoolSession.mockImplementationOnce(async (sessionId: string) => {
      for (const [key, candidate] of activeSessions) {
        if (candidate.session.sessionId !== sessionId) continue;
        activeSessions.delete(key);
        candidate.session.status = 'closed';
      }
      return { ok: true as const, outcome: 'closed' as const, alreadyClosed: false, known: true };
    });

    const delivery = handleDocComment(docCtx(sub, 'rebound'));
    await vi.waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(1));
    const rebound = seedThreadSession(`om_rebound_${fileToken}`, 'rebound doc owner');
    putDocSubscription(config.session.dataDir, APP, {
      ...sub,
      sessionAnchor: sessionAnchorId(rebound),
      sessionId: rebound.session.sessionId,
      scope: rebound.scope,
      chatId: rebound.chatId,
    });
    gate.resolve();

    await expect(delivery).resolves.toBe(true);
    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(rebound.session.docCommentTargets).toHaveProperty('reply-rebound');
    expect(activeSessions.has(sessionKey(`doc:${fileToken}:comment-rebound`, APP))).toBe(false);
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });

  it.each([true, null] as const)(
    'rechecks routing after bot edit-auth resolves %s even when the subscription rebinds mid-await',
    async authResult => {
      const fileToken = `doc-auth-rebind-${String(authResult)}-${Date.now()}`;
      const sub = docSub(fileToken);
      const oldDs = seedThreadSession(sub.sessionAnchor, 'auth rebind old');
      const oldSend = vi.fn();
      oldDs.worker = { killed: false, send: oldSend } as any;
      bindSubToSession(sub, oldDs);

      const docCommentMod = await import('../src/im/lark/doc-comment.js');
      let resolveAuth!: (value: boolean | null) => void;
      const authGate = new Promise<boolean | null>(resolve => { resolveAuth = resolve; });
      const authSpy = vi.spyOn(docCommentMod, 'canBotEditDoc').mockReturnValue(authGate);

      const suffix = `authrebind-${String(authResult)}`;
      const turnId = `reply-${suffix}`;
      const delivery = handleDocComment({ ...docCtx(sub, suffix), authorOpenId: OWNER, mentionsSelf: true });
      try {
        await vi.waitFor(() => expect(authSpy).toHaveBeenCalled());

        // Rebind the subscription to a fresh session while the auth probe is in flight.
        const newDs = seedThreadSession(`om_auth_rebound_${fileToken}`, 'auth rebind new');
        const newSend = vi.fn();
        newDs.worker = { killed: false, send: newSend } as any;
        bindSubToSession(sub, newDs);

        resolveAuth(authResult);

        await expect(delivery).resolves.toBe(true);
        // The stale session must not have persisted this turn's CLI input before the
        // rebound route was detected (the routing/subscription re-check must run
        // unconditionally after the auth await, not only on authoritative false).
        expect(oldDs.session.lastCliInputTurnId).not.toBe(turnId);
        expect(oldDs.session.lastUserPrompt).toBeUndefined();
        expect(oldSend).not.toHaveBeenCalled();
        // The retried turn is delivered on the new session.
        await vi.waitFor(() => expect(newSend).toHaveBeenCalled());
      } finally {
        authSpy.mockRestore();
        removeDocSubscription(config.session.dataDir, APP, fileToken);
      }
    },
  );

  it('keeps a live-worker comment accepted when post-send projection fails', async () => {
    const fileToken = `doc-live-projection-${Date.now()}`;
    const sub = docSub(fileToken);
    sub.commentTriggerMode = 'mention-only';
    const ds = seedThreadSession(sub.sessionAnchor, 'live projection');
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    bindSubToSession(sub, ds);
    mocks.persistStreamCardState.mockImplementationOnce(() => {
      throw new Error('projection persistence failed');
    });

    await expect(handleDocComment(docCtx(sub, 'projection'))).resolves.toBe(true);

    expect(send).toHaveBeenCalledTimes(1);
    expect(ds.session.docCommentTargets).toHaveProperty('reply-projection');
    expect(getDocSubscription(config.session.dataDir, APP, fileToken)?.pendingDocCommentDeliveries).toBeUndefined();
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });

  it('uses Drive-compatible receivedReactionEmoji and silentTurnReactions on document comment admission', async () => {
    const fileToken = `doc-reaction-cfg-${Date.now()}`;
    const sub = docSub(fileToken);
    const ds = seedThreadSession(sub.sessionAnchor, 'reaction config');
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    bindSubToSession(sub, ds);

    const docCommentMod = await import('../src/im/lark/doc-comment.js');
    const addSpy = vi.spyOn(docCommentMod, 'addCommentReactionChecked')
      .mockResolvedValue({ ok: true, reactionId: 'r-1', identity: 'tenant' });
    const botCfg = getBot(APP).config;
    const prevReceived = botCfg.receivedReactionEmoji;
    const prevSilent = botCfg.silentTurnReactions;
    try {
      botCfg.receivedReactionEmoji = undefined;
      botCfg.silentTurnReactions = false;
      await expect(handleDocComment(docCtx(sub, 'default-emoji'))).resolves.toBe(true);
      expect(addSpy).toHaveBeenLastCalledWith(
        APP, { fileToken, fileType: 'docx' }, 'comment-default-emoji', 'reply-default-emoji', 'Typing',
      );
      expect(ds.session.docCommentTargets?.['reply-default-emoji']?.reactionType).toBe('Typing');

      botCfg.receivedReactionEmoji = 'THINKING';
      await expect(handleDocComment(docCtx(sub, 'custom-emoji'))).resolves.toBe(true);
      expect(addSpy).toHaveBeenLastCalledWith(
        APP, { fileToken, fileType: 'docx' }, 'comment-custom-emoji', 'reply-custom-emoji', 'THINKING',
      );
      expect(ds.session.docCommentTargets?.['reply-custom-emoji']?.reactionType).toBe('THINKING');

      botCfg.receivedReactionEmoji = 'GoGoGo';
      await expect(handleDocComment(docCtx(sub, 'im-only-emoji'))).resolves.toBe(true);
      expect(addSpy).toHaveBeenLastCalledWith(
        APP, { fileToken, fileType: 'docx' }, 'comment-im-only-emoji', 'reply-im-only-emoji', 'Typing',
      );
      expect(ds.session.docCommentTargets?.['reply-im-only-emoji']?.reactionType).toBe('Typing');

      botCfg.receivedReactionEmoji = 'THINKING';
      addSpy.mockResolvedValueOnce({ ok: false });
      await expect(handleDocComment(docCtx(sub, 'unknown-add-result'))).resolves.toBe(true);
      expect(addSpy).toHaveBeenLastCalledWith(
        APP, { fileToken, fileType: 'docx' }, 'comment-unknown-add-result', 'reply-unknown-add-result', 'THINKING',
      );
      // A failed/unknown add may have committed server-side; keep the type for idempotent cleanup.
      expect(ds.session.docCommentTargets?.['reply-unknown-add-result']?.reactionType).toBe('THINKING');

      addSpy.mockResolvedValueOnce({ ok: true, identity: 'user', identityUncertain: true });
      await expect(handleDocComment(docCtx(sub, 'ambiguous-identity'))).resolves.toBe(true);
      expect(addSpy).toHaveBeenLastCalledWith(
        APP, { fileToken, fileType: 'docx' }, 'comment-ambiguous-identity', 'reply-ambiguous-identity', 'THINKING',
      );
      // The tenant attempt may have committed too; omit the identity so cleanup tries both principals.
      expect(ds.session.docCommentTargets?.['reply-ambiguous-identity']?.reactionIdentity).toBeUndefined();

      addSpy.mockClear();
      botCfg.silentTurnReactions = true;
      await expect(handleDocComment(docCtx(sub, 'silent-emoji'))).resolves.toBe(true);
      expect(addSpy).not.toHaveBeenCalled();
      expect(ds.session.docCommentTargets?.['reply-silent-emoji']?.reactionType).toBe('');
    } finally {
      botCfg.receivedReactionEmoji = prevReceived;
      botCfg.silentTurnReactions = prevSilent;
      addSpy.mockRestore();
      removeDocSubscription(config.session.dataDir, APP, fileToken);
    }
  });

  it('keeps the comment retryable when worker admission rejects the fork', async () => {
    const fileToken = `doc-admission-rejected-${Date.now()}`;
    const sub = docNativeSub(fileToken);
    mocks.forkWorker.mockImplementationOnce((_ds: any, _input: any, _resume: any, opts?: any) => {
      opts?.onAdmission?.('rejected');
      return true;
    });

    await expect(handleDocComment(docCtx(sub, 'rejected'))).resolves.toBe(false);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[3]).toEqual(expect.objectContaining({
      deferDuringDeviceIsolation: false,
    }));
    expect(mocks.closeWorkerPoolSession).toHaveBeenCalledTimes(1);
    expect(activeSessions.has(sessionKey(`doc:${fileToken}:comment-rejected`, APP))).toBe(false);
    expect(getDocSubscription(config.session.dataDir, APP, fileToken)).not.toBeNull();
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });

  it('keeps an explicitly bound adopted comment retryable when the adopt fork rejects', async () => {
    const fileToken = `doc-adopt-rejected-${Date.now()}`;
    const sub = docSub(fileToken);
    const ds = seedThreadSession(sub.sessionAnchor, 'adopted doc owner');
    ds.adoptedFrom = {
      source: 'tmux',
      tmuxTarget: 'work:0.0',
      originalCliPid: 4242,
      sessionId: 'sess-adopt-live',
      cliId: 'claude-code',
      cwd: '/repo',
    };
    ds.session.adoptedFrom = { ...ds.adoptedFrom };
    bindSubToSession(sub, ds);
    mocks.forkAdoptWorker.mockReturnValueOnce('rejected');

    await expect(handleDocComment(docCtx(sub, 'adopt-rejected'))).resolves.toBe(false);

    expect(mocks.forkAdoptWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.docCommentTargets).not.toHaveProperty('reply-adopt-rejected');
    expect(getDocSubscription(config.session.dataDir, APP, fileToken)).not.toBeNull();
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });

  it.each(['mention-only', 'all', 'owner-mention'] as const)('waits for the default group across restart without rebinding (%s)', async mode => {
    const fileToken = `doc-group-${mode}`;
    const reply = { replyId: 'r2', text: 'question', userId: OWNER, mentions: [OWNER], createdAt: 2 };
    const list = async () => [{ commentId: 'c2', isSolved: false, replies: [reply] }];
    const read = () => getDocSubscription(config.session.dataDir, APP, fileToken)!;
    putDocSubscription(config.session.dataDir, APP, {
      fileToken, fileType: 'docx', managedBy: 'watch-comment', createdAt: 1,
      routeKind: 'default-chat', scope: 'chat', chatId: CHAT, sessionAnchor: CHAT, commentTriggerMode: mode, ownerOpenId: OWNER,
      pollBaselineReady: true, pollCursorAt: 1, pollCursorReplyId: 'r1',
      pendingDocCommentDeliveries: mode === 'all' ? undefined
        : [{ commentId: 'c2', replyId: 'r2', text: reply.text, queuedAt: 2 }],
    });
    try {
      await pollWatchedDocComments(APP, { list });
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(read().sessionAnchor).toBe(CHAT);
      if (mode !== 'mention-only') expect(read().pollCursorReplyId).toBe('r1');
      if (mode !== 'all') expect(read().pendingDocCommentDeliveries).toHaveLength(1);

      // Drop process-local claims. Only the on-disk watch survives until the chat returns.
      resetDocCommentClaims();
      const chat = seedLiveChatSession();
      await pollWatchedDocComments(APP, { list });
      await pollWatchedDocComments(APP, { list });
      expect(chat.session.docCommentTargets?.r2?.fileToken).toBe(fileToken);
      expect(read().dispatchCount).toBe(1);
      expect(read().pendingDocCommentDeliveries).toBeUndefined();
      if (mode !== 'mention-only') expect(read().pollCursorReplyId).toBe('r2');
      expect(read().sessionId).toBeUndefined();
    } finally {
      removeDocSubscription(config.session.dataDir, APP, fileToken);
    }
  });

  it('retries persisted WS delivery across rounds using the latest explicit binding', async () => {
    const fileToken = `doc-pending-ws-${Date.now()}`;
    const sub = docSub(fileToken);
    sub.commentTriggerMode = 'mention-only';
    putDocSubscription(config.session.dataDir, APP, {
      ...sub,
      pendingDocCommentDeliveries: [{
        commentId: 'comment-pending',
        replyId: 'reply-pending',
        text: 'retry me',
        queuedAt: 1,
      }],
    });
    const attempts: string[] = [];
    const reject = vi.fn(async (ctx: any) => {
      attempts.push(ctx.sub.sessionAnchor);
      return false;
    });

    const blocked = await retryPendingDocCommentDeliveries(APP, reject);
    expect(blocked).toEqual({ acceptedKeys: new Set(), blockedFiles: new Set([fileToken]) });
    expect(getDocSubscription(config.session.dataDir, APP, fileToken)?.pendingDocCommentDeliveries).toHaveLength(1);

    const rebound = seedThreadSession(`om_pending_rebound_${fileToken}`, 'pending rebound');
    bindSubToSession(getDocSubscription(config.session.dataDir, APP, fileToken)!, rebound);
    const accept = vi.fn(async (ctx: any) => {
      attempts.push(ctx.sub.sessionAnchor);
      return true;
    });
    const accepted = await retryPendingDocCommentDeliveries(APP, accept);

    expect(accepted).toEqual({ acceptedKeys: new Set(), blockedFiles: new Set() });
    expect(attempts).toEqual([sub.sessionAnchor, sessionAnchorId(rebound)]);
    expect(getDocSubscription(config.session.dataDir, APP, fileToken)?.pendingDocCommentDeliveries).toBeUndefined();
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });
  it.each([true, false, undefined])('preserves saved mention authority on replay: %s', async mentionsSelf => {
    const fileToken = `doc-pending-authority-${String(mentionsSelf)}-${Date.now()}`;
    const sub = docSub(fileToken);
    sub.commentTriggerMode = 'mention-only';
    putDocSubscription(config.session.dataDir, APP, {
      ...sub,
      pendingDocCommentDeliveries: [{ commentId: 'comment-pending', replyId: 'reply-pending', text: 'edit',
        authorOpenId: OWNER, ...(mentionsSelf === undefined ? {} : { mentionsSelf }), queuedAt: 1 }],
    });
    const { decideDocCommentEdit } = await import('../src/core/doc-comment-edit-authority.js');
    const deliver = vi.fn(async (_ctx: any) => true);
    try {
      await retryPendingDocCommentDeliveries(APP, deliver);
      expect(deliver).toHaveBeenCalledTimes(1);
      const ctx = deliver.mock.calls[0]![0];
      expect(ctx.mentionsSelf).toBe(mentionsSelf === true);
      expect(decideDocCommentEdit({ ownerOpenId: OWNER, authorOpenId: ctx.authorOpenId, mentionsSelf: ctx.mentionsSelf }).canEdit)
        .toBe(mentionsSelf === true);
      expect(decideDocCommentEdit({ ownerOpenId: 'ou_new_owner', authorOpenId: ctx.authorOpenId, mentionsSelf: ctx.mentionsSelf }).canEdit)
        .toBe(false);
    } finally { removeDocSubscription(config.session.dataDir, APP, fileToken); }
  });
  it('computes polling mentions from each exact reply, as the event path does', async () => {
    const fileToken = `doc-poll-authority-${Date.now()}`;
    const sub = docSub(fileToken);
    putDocSubscription(config.session.dataDir, APP, { ...sub, pollBaselineReady: true, pollCursorAt: 1, pollCursorReplyId: '1' });
    getBot(APP).botOpenId = 'ou_doc_bot';
    const deliver = vi.fn(async (_ctx: any) => true);
    const list = vi.fn(async () => [{ commentId: 'comment-poll', isSolved: false, replies: [
      { replyId: '2', userId: OWNER, text: 'first', mentions: ['ou_doc_bot'], createdAt: 2 },
      { replyId: '3', userId: OWNER, text: 'second', mentions: ['ou_other_bot'], createdAt: 3 },
    ] }]);
    try {
      await pollWatchedDocComments(APP, { list, deliver });
      expect(deliver.mock.calls.map(([ctx]) => [ctx.replyId, ctx.mentionsSelf])).toEqual([['2', true], ['3', false]]);
    } finally { removeDocSubscription(config.session.dataDir, APP, fileToken); }
  });
  it('does not re-execute an accepted --all pending marker after restart', async () => {
    const fileToken = `doc-accepted-marker-${Date.now()}`;
    const sub = docSub(fileToken);
    sub.commentTriggerMode = 'all';
    putDocSubscription(config.session.dataDir, APP, {
      ...sub,
      pendingDocCommentDeliveries: [{
        commentId: 'comment-accepted',
        replyId: 'reply-accepted',
        text: 'already delivered',
        queuedAt: 1,
        acceptedAt: 2,
      }],
    });
    const deliver = vi.fn(async () => true);

    await expect(retryPendingDocCommentDeliveries(APP, deliver)).resolves.toEqual({
      acceptedKeys: new Set([`${fileToken}:reply-accepted`]),
      blockedFiles: new Set(),
    });

    expect(deliver).not.toHaveBeenCalled();
    expect(getDocSubscription(config.session.dataDir, APP, fileToken)?.pendingDocCommentDeliveries?.[0])
      .toMatchObject({ replyId: 'reply-accepted', acceptedAt: 2 });
    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });
  it('makes duplicate WS/poll deliveries share failure so neither advances its cursor', async () => {
    const fileToken = `doc-failure-${Date.now()}`;
    const sub = docSub(fileToken);
    const ctx = docCtx(sub, 'same');
    mocks.forkWorker.mockImplementationOnce(() => { throw new Error('simulated fork failure'); });

    const results = await Promise.all([
      handleDocComment(ctx),
      handleDocComment({ ...ctx, sub: { ...sub } }),
    ]);

    expect(results).toEqual([false, false]);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);

    // Failure was not recorded as completed: a later poll retry can deliver.
    mocks.forkWorker.mockImplementation((ds: any, _input?: any, _resume?: any, opts?: any) => {
      ds.worker = { killed: false, send: vi.fn() };
      opts?.onAdmission?.('accepted');
      return true;
    });
    await expect(handleDocComment(ctx)).resolves.toBe(true);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(2);

    removeDocSubscription(config.session.dataDir, APP, fileToken);
  });
});

describe('/repo trusted sibling production routing', () => {
  beforeEach(() => {
    resetRouteTestState();
    seedSiblingCrossRef();
    seedConfiguredSiblingIdentity();
  });

  afterEach(() => {
    cleanupRepoFixtureDirs();
    rmSync(crossRefPath(), { force: true });
    rmSync(botsConfigPath(), { force: true });
    rmSync(botsInfoPath(), { force: true });
    rmSync(botUnionIdsPath(), { force: true });
  });

  it.each(['app', 'bot'] as const)('new topic: sender_type=%s sibling /repo reaches repo launch path', async (senderType) => {
    const messageId = `om_repo_new_${senderType}`;

    await handleNewTopic(
      makePeerRepoEventData(messageId, senderType),
      makeCtx(messageId, messageId),
    );

    const ds = activeSessions.get(sessionKey(messageId, APP));
    expect(repliedText()).not.toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(ds).toBeTruthy();
    expect(ds?.ownerOpenId).toBe(PEER);
    expect(ds?.pendingRepo).toBe(false);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[0]).toBe(ds);
  });

  it('new topic: rejects stamped sibling /repo when sender union is missing or wrong', async () => {
    await handleNewTopic(
      makePeerRepoEventData('om_repo_new_missing_union', 'app', undefined, null),
      makeCtx('om_repo_new_missing_union', 'om_repo_new_missing_union'),
    );
    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();

    resetRouteTestState();
    seedSiblingCrossRef();
    seedConfiguredSiblingIdentity();
    await handleNewTopic(
      makePeerRepoEventData('om_repo_new_wrong_union', 'bot', undefined, 'on_wrong_peer_bot'),
      makeCtx('om_repo_new_wrong_union', 'om_repo_new_wrong_union'),
    );
    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it.each(['app', 'bot'] as const)('thread reply: sender_type=%s sibling /repo reaches repo launch path', async (senderType) => {
    const rootId = `om_repo_root_${senderType}`;
    const messageId = `om_repo_reply_${senderType}`;

    await handleThreadReply(
      makePeerRepoEventData(messageId, senderType, rootId),
      makeCtx(rootId, messageId),
    );

    const ds = activeSessions.get(sessionKey(rootId, APP));
    expect(repliedText()).not.toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(ds).toBeTruthy();
    expect(ds?.ownerOpenId).toBe(PEER);
    expect(ds?.session.creatorOpenId).toBe(PEER);
    expect(ds?.pendingRepo).toBe(false);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[0]).toBe(ds);
  });

  it('thread reply: strips live split-font footer before /repo command routing', async () => {
    const rootId = 'om_repo_root_split_footer';
    const messageId = 'om_repo_reply_split_footer';

    await handleThreadReply(
      makePeerRepoEventDataWithSplitFooter(messageId, rootId),
      makeCtx(rootId, messageId),
    );

    const ds = activeSessions.get(sessionKey(rootId, APP));
    expect(repliedText()).not.toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(ds).toBeTruthy();
    expect(ds?.ownerOpenId).toBe(PEER);
    expect(ds?.pendingRepo).toBe(false);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[0]).toBe(ds);
    expect(mocks.forkWorker.mock.calls[0]?.[1]).toBe('');
  });

  it('thread reply: strips v2 footer element without text_size before /repo command routing', async () => {
    const rootId = 'om_repo_root_v2_footer';
    const messageId = 'om_repo_reply_v2_footer';

    await handleThreadReply(
      makePeerRepoEventDataWithV2FooterElement(messageId, rootId),
      makeCtx(rootId, messageId),
    );

    const ds = activeSessions.get(sessionKey(rootId, APP));
    expect(repliedText()).not.toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
    expect(ds).toBeTruthy();
    expect(ds?.ownerOpenId).toBe(PEER);
    expect(ds?.pendingRepo).toBe(false);
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]?.[0]).toBe(ds);
    expect(mocks.forkWorker.mock.calls[0]?.[1]).toBe('');
  });

  it('thread reply: rejects stamped sibling /repo when sender union is missing or wrong', async () => {
    await handleThreadReply(
      makePeerRepoEventData('om_repo_reply_missing_union', 'app', 'om_repo_root_missing_union', null),
      makeCtx('om_repo_root_missing_union', 'om_repo_reply_missing_union'),
    );
    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();

    resetRouteTestState();
    seedSiblingCrossRef();
    seedConfiguredSiblingIdentity();
    await handleThreadReply(
      makePeerRepoEventData('om_repo_reply_wrong_union', 'bot', 'om_repo_root_wrong_union', 'on_wrong_peer_bot'),
      makeCtx('om_repo_root_wrong_union', 'om_repo_reply_wrong_union'),
    );
    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('thread reply: rejects cross-ref-only /repo when sender is not Lark-stamped as a bot', async () => {
    await handleThreadReply(
      makePeerRepoEventData('om_repo_reply_user_stamp', 'user', 'om_repo_root_user_stamp'),
      makeCtx('om_repo_root_user_stamp', 'om_repo_reply_user_stamp'),
    );

    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('thread reply: rejects stale sibling identity for an app no longer in the current config', async () => {
    resetRouteTestState();
    seedSiblingCrossRef();
    writeFileSync(botsConfigPath(), JSON.stringify([
      { larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER] },
    ]));
    writeFileSync(botsInfoPath(), JSON.stringify([
      { larkAppId: APP, botOpenId: 'ou_receiver_self', botName: 'Receiver', cliId: 'claude-code' },
      { larkAppId: 'removed_sibling_app', botOpenId: 'ou_peer_self', botName: 'Codex', cliId: 'codex' },
    ]));
    recordBotUnionId(mocks.dataDir, 'removed_sibling_app', PEER_UNION);

    await handleThreadReply(
      makePeerRepoEventData('om_repo_reply_removed_app', 'bot', 'om_repo_root_removed_app'),
      makeCtx('om_repo_root_removed_app', 'om_repo_reply_removed_app'),
    );

    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });

  it('thread reply: rejects registry-only sibling identity that is absent from current config', async () => {
    resetRouteTestState();
    seedSiblingCrossRef();
    registerBot({ larkAppId: 'registry_only_route', larkAppSecret: 's', cliId: 'codex' });
    writeFileSync(botsConfigPath(), JSON.stringify([
      { larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code', allowedUsers: [OWNER] },
    ]));
    writeFileSync(botsInfoPath(), JSON.stringify([
      { larkAppId: APP, botOpenId: 'ou_receiver_self', botName: 'Receiver', cliId: 'claude-code' },
      { larkAppId: 'registry_only_route', botOpenId: 'ou_peer_self', botName: 'Codex', cliId: 'codex' },
    ]));
    recordBotUnionId(mocks.dataDir, 'registry_only_route', PEER_UNION);

    await handleThreadReply(
      makePeerRepoEventData('om_repo_reply_registry_only', 'bot', 'om_repo_root_registry_only'),
      makeCtx('om_repo_root_registry_only', 'om_repo_reply_registry_only'),
    );

    expect(repliedText()).toContain('仅 allowedUsers 可执行');
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });
});

/**
 * runtime 级联定序器（docs/design/2026-09-11-command-router.md §6，PR-3）：thread + 活 worker 上
 * 「透传命令行 ⏎ …」逐条送出，每条之间等 CLI 执行完；后端跑不了时 fail closed。
 * 透传链钉顺序与 turn 标识；「命令 + 正文」另钉重入顺序，以及 worker 中途消失时停住。
 */
describe('runtime passthrough cascade (PR-3)', () => {
  const tick = (ms: number) => new Promise(r => setTimeout(r, ms));
  beforeEach(() => {
    resetRouteTestState();
    activeSessions.clear();
    __testOnly_setCascadeTiming({ idleTimeoutMs: 400, busyGraceMs: 40, pollMs: 5 });
  });

  function seedLiveThreadSession(anchor: string): { ds: DaemonSession; raws: () => any[] } {
    const ds = seedThreadSession(anchor, '级联');
    const send = vi.fn(() => true);
    (ds as any).worker = { killed: false, pid: 4242, send };
    ds.cliReady = true;
    ds.cliReadyGeneration = 1;
    ds.lastScreenStatus = 'idle';
    ds.session.cliId = 'claude-code';
    return { ds, raws: () => send.mock.calls.map(c => c[0]).filter((m: any) => m.type === 'raw_input') };
  }

  it('瞬时命令：第一条立即送出，宽限窗内没忙就送第二条；派生/真实 turn id 各归其位', async () => {
    const { raws } = seedLiveThreadSession('om_root_casc1');
    await handleThreadReply(
      makeEventData('om_casc_1', '/model opus\n/clear', 'om_root_casc1'),
      makeCtx('om_root_casc1', 'om_casc_1'),
    );
    await tick(15);
    expect(raws().map((m: any) => m.content)).toEqual(['/model opus']);
    expect(raws()[0].turnId).toBe('om_casc_1#c1');
    await tick(120);
    expect(raws().map((m: any) => m.content)).toEqual(['/model opus', '/clear']);
    expect(raws()[1].turnId).toBe('om_casc_1');
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it('真忙命令：第二条要等到 prompt_ready 代际递增才送', async () => {
    const { ds, raws } = seedLiveThreadSession('om_root_casc2');
    await handleThreadReply(
      makeEventData('om_casc_2', '/compact 只留登录上下文\n/clear', 'om_root_casc2'),
      makeCtx('om_root_casc2', 'om_casc_2'),
    );
    await tick(15);
    expect(raws()).toHaveLength(1);
    ds.lastScreenStatus = 'working';
    await tick(150);
    expect(raws()).toHaveLength(1);
    ds.cliReadyGeneration = 2;
    ds.lastScreenStatus = 'idle';
    await tick(60);
    expect(raws().map((m: any) => m.content)).toEqual(['/compact 只留登录上下文', '/clear']);
  });

  it('adopt 会话跑不了级联：fail closed 回一句，什么都不发', async () => {
    const { ds, raws } = seedLiveThreadSession('om_root_casc3');
    (ds as any).adoptedFrom = { kind: 'tmux', pane: '%1' };
    await handleThreadReply(
      makeEventData('om_casc_3', '/model opus\n/clear', 'om_root_casc3'),
      makeCtx('om_root_casc3', 'om_casc_3'),
    );
    await tick(30);
    expect(raws()).toHaveLength(0);
    expect(repliedText()).toContain('分条发送');
  });

  it('级联在飞时后到的单条透传排在定序器之后重入（保序），第二条级联 fail closed', async () => {
    const { ds, raws } = seedLiveThreadSession('om_root_casc5');
    await handleThreadReply(
      makeEventData('om_casc_5', '/compact 只留登录上下文\n/clear', 'om_root_casc5'),
      makeCtx('om_root_casc5', 'om_casc_5'),
    );
    await tick(15);
    ds.lastScreenStatus = 'working'; // 第一条真忙
    await handleThreadReply(makeEventData('om_casc_5b', '/model opus', 'om_root_casc5'), makeCtx('om_root_casc5', 'om_casc_5b'));
    await handleThreadReply(makeEventData('om_casc_5c', '/model haiku\n/clear', 'om_root_casc5'), makeCtx('om_root_casc5', 'om_casc_5c'));
    await tick(60);
    expect(raws().map((m: any) => m.content)).toEqual(['/compact 只留登录上下文']);
    expect(repliedText()).toContain('上一条级联还在执行');
    ds.cliReadyGeneration = 2;
    ds.lastScreenStatus = 'idle';
    await tick(120);
    expect(raws().map((m: any) => m.content)).toEqual(['/compact 只留登录上下文', '/clear', '/model opus']);
    expect(ds.cascadeInFlight).toBe(false);
    expect(ds.cascadeDeferred).toBeUndefined();
  });

  it('限流（limited）时不白等：剩余条目直接发出并提示', async () => {
    const { ds, raws } = seedLiveThreadSession('om_root_casc6');
    ds.lastScreenStatus = 'limited';
    await handleThreadReply(
      makeEventData('om_casc_6', '/model opus\n/clear', 'om_root_casc6'),
      makeCtx('om_root_casc6', 'om_casc_6'),
    );
    await tick(60);
    expect(raws().map((m: any) => m.content)).toEqual(['/model opus', '/clear']);
    expect(repliedText()).toContain('直接发出');
  });

  it('透传命令 + 正文：正文等命令 settled 之后才重入，一次性副作用只跑一次', async () => {
    const learn = vi.spyOn(await import('../src/im/lark/identity-cache.js'), 'learnFromMentions');
    const hook = vi.spyOn(await import('../src/services/hook-runner.js'), 'emitHookEvent');
    const { ds, raws } = seedLiveThreadSession('om_root_casc_body');
    const sent = () => (ds.worker as any).send.mock.calls.map((c: any[]) => c[0]);
    const body = '接下来看登录';
    await handleThreadReply(
      makeEventData('om_casc_body', `/model opus\n${body}`, 'om_root_casc_body'),
      makeCtx('om_root_casc_body', 'om_casc_body'),
    );
    await tick(15);
    expect(raws().map((m: any) => m.content)).toEqual(['/model opus']);
    expect(JSON.stringify(sent())).not.toContain(body);
    ds.lastScreenStatus = 'working';
    await tick(80);
    expect(raws()).toHaveLength(1);
    expect(JSON.stringify(sent())).not.toContain(body);
    ds.cliReadyGeneration = 2;
    ds.lastScreenStatus = 'idle';
    await tick(80);
    expect(raws().map((m: any) => m.content)).toEqual(['/model opus']);
    expect(JSON.stringify(sent())).toContain(body);
    expect(learn).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls.filter(call => call[0] === 'thread.reply')).toHaveLength(1);
    learn.mockRestore();
    hook.mockRestore();
  });

  it('级联途中 worker 消失：停住并提示剩余条数，不再送正文', async () => {
    const { ds, raws } = seedLiveThreadSession('om_root_casc_gone');
    await handleThreadReply(
      makeEventData('om_casc_gone', '/model opus\n接下来看登录', 'om_root_casc_gone'),
      makeCtx('om_root_casc_gone', 'om_casc_gone'),
    );
    await tick(15);
    expect(raws()).toHaveLength(1);
    ds.lastScreenStatus = 'working';
    (ds.worker as { killed: boolean }).killed = true;
    await tick(40);
    expect(raws()).toHaveLength(1);
    expect(repliedText()).toContain('剩余的 1 条没有发送');
    expect(ds.cascadeInFlight).toBe(false);
  });

  it('级联在飞时推迟的普通消息：放开后送到 CLI，thread.reply 只发一次', async () => {
    const learn = vi.spyOn(await import('../src/im/lark/identity-cache.js'), 'learnFromMentions');
    const hook = vi.spyOn(await import('../src/services/hook-runner.js'), 'emitHookEvent');
    const threadReplies = (id: string) => hook.mock.calls.filter(
      call => call[0] === 'thread.reply' && (call[1] as { messageId?: string } | undefined)?.messageId === id,
    );
    try {
      const { ds, raws } = seedLiveThreadSession('om_root_casc_defer');
      const sent = () => (ds.worker as any).send.mock.calls.map((c: any[]) => c[0]);
      await handleThreadReply(
        makeEventData('om_casc_defer', '/compact 只留登录上下文\n/clear', 'om_root_casc_defer'),
        makeCtx('om_root_casc_defer', 'om_casc_defer'),
      );
      await tick(15);
      ds.lastScreenStatus = 'working';
      const later = '稍后这条普通消息';
      await handleThreadReply(
        makeEventData('om_casc_defer_msg', later, 'om_root_casc_defer'),
        makeCtx('om_root_casc_defer', 'om_casc_defer_msg'),
      );
      expect(JSON.stringify(sent())).not.toContain(later);
      expect(threadReplies('om_casc_defer_msg')).toHaveLength(1);
      expect(learn).toHaveBeenCalledTimes(2);
      ds.cliReadyGeneration = 2;
      ds.lastScreenStatus = 'idle';
      await tick(160);
      expect(raws().map((m: any) => m.content)).toEqual(['/compact 只留登录上下文', '/clear']);
      expect(JSON.stringify(sent())).toContain(later);
      expect(threadReplies('om_casc_defer_msg')).toHaveLength(1);
      expect(learn).toHaveBeenCalledTimes(2);
      expect(ds.cascadeInFlight).toBe(false);
    } finally {
      learn.mockRestore();
      hook.mockRestore();
    }
  });

  // handleThreadReply hands off to a detached cascade. Even after the busy timeout,
  // the notice and the body re-entry can both still be pending (#6941).
  async function waitForBusyCascadeBody(ds: DaemonSession, turnId: string) {
    return vi.waitFor(() => {
      const bodies = (ds.worker as any).send.mock.calls.map((c: any[]) => c[0])
        .filter((m: any) => m.type === 'message' && m.turnId === turnId);
      expect(bodies, `cascade body for ${turnId}`).toHaveLength(1);
      expect(ds.cascadeInFlight, `cascade still running for ${turnId}`).toBe(false);
      return bodies[0];
    }, { interval: 10, timeout: 3_000 });
  }

  it('级联 busy-timeout 的原始正文项保留外部 bot 首过 @steer 事实', async () => {
    __testOnly_setCascadeTiming({ idleTimeoutMs: 40, busyGraceMs: 5, pollMs: 2 });
    const { ds } = seedLiveThreadSession('om_root_casc_original_steer');
    ds.lastScreenStatus = 'working';
    const event = makeEventData('om_casc_original_steer', '@steer\n/model opus\nUse the new API', 'om_root_casc_original_steer');
    event.sender = { sender_id: { open_id: OWNER }, sender_type: 'app' };

    await handleThreadReply(event, makeCtx('om_root_casc_original_steer', 'om_casc_original_steer'));
    const sent = await waitForBusyCascadeBody(ds, 'om_casc_original_steer');
    expect(sent.content).toContain('Use the new API');
    expect(sent.content).not.toContain('@steer');
    expect(sent).not.toHaveProperty('queueAfterActiveTurn');
    expect(sent).not.toHaveProperty('foreignBotInput');
  });

  it('级联正文重入不继承命令前缀渲染出的 mention 名字', async () => {
    __testOnly_setCascadeTiming({ idleTimeoutMs: 40, busyGraceMs: 5, pollMs: 2 });
    const { ds } = seedLiveThreadSession('om_root_casc_body_names');
    ds.lastScreenStatus = 'working';
    const id = 'om_casc_body_names';
    await handleThreadReply({
      sender: { sender_id: { open_id: OWNER }, sender_type: 'app' },
      message: { message_id: id, chat_id: CHAT, chat_type: 'group', message_type: 'post',
        content: JSON.stringify({ zh_cn: { title: '', content: [
          [{ tag: 'text', text: '/compact ' }, { tag: 'at', user_id: 'ou_target', user_name: 'Claude Code' }],
          [{ tag: 'text', text: '@Claude Code @steer keep this literal' }],
        ] } }), create_time: String(Date.now()) },
    }, makeCtx('om_root_casc_body_names', id));
    const sent = await waitForBusyCascadeBody(ds, id);
    expect(sent.content).toContain('@Claude Code @steer keep this literal');
    expect(sent).toMatchObject({ queueAfterActiveTurn: true, foreignBotInput: true });
  });

  it('级联在飞时推迟的语音：只转写一次，放开后 CLI 拿到转写文本', async () => {
    const client = await import('../src/im/lark/client.js');
    const voice = await import('../src/services/voice/index.js');
    const asr = await import('../src/services/voice/asr.js');
    const download = vi.spyOn(client, 'downloadMessageResource').mockResolvedValue(undefined);
    const asrCfg = vi.spyOn(voice, 'resolveAsrConfig').mockReturnValue({
      baseUrl: 'http://asr.example/v1',
      model: 'whisper-1',
      timeoutMs: 1000,
    });
    const transcribe = vi.spyOn(asr, 'transcribeAudioFile').mockResolvedValue('你好世界');
    try {
      const { ds, raws } = seedLiveThreadSession('om_root_casc_audio');
      const sent = () => (ds.worker as any).send.mock.calls.map((c: any[]) => c[0]);
      await handleThreadReply(
        makeEventData('om_casc_audio_cmd', '/compact 只留登录上下文\n/clear', 'om_root_casc_audio'),
        makeCtx('om_root_casc_audio', 'om_casc_audio_cmd'),
      );
      await tick(15);
      ds.lastScreenStatus = 'working';
      const audio = makeEventData('om_casc_audio', '', 'om_root_casc_audio');
      audio.message.message_type = 'audio';
      audio.message.content = JSON.stringify({ file_key: 'file_voice_1' });
      await handleThreadReply(audio, makeCtx('om_root_casc_audio', 'om_casc_audio'));
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(download).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sent())).not.toContain('你好世界');
      ds.cliReadyGeneration = 2;
      ds.lastScreenStatus = 'idle';
      await tick(160);
      expect(transcribe).toHaveBeenCalledTimes(1);
      expect(download).toHaveBeenCalledTimes(1);
      const payload = JSON.stringify(sent());
      expect(payload).toContain('你好世界');
      expect(payload).not.toContain('[语音]');
      expect(raws().map((m: any) => m.content)).toEqual(['/compact 只留登录上下文', '/clear']);
      const transcribing = mocks.replyMessage.mock.calls.filter(call => JSON.stringify(call).includes('正在转写'));
      expect(transcribing).toHaveLength(1);
    } finally {
      download.mockRestore();
      asrCfg.mockRestore();
      transcribe.mockRestore();
    }
  });

  it('级联在飞时推迟的合并转发：子消息只展开一次', async () => {
    const merge = await import('../src/im/lark/merge-forward.js');
    const expand = vi.spyOn(merge, 'expandMergeForward').mockImplementation(async (_app, _id, parsed) => {
      parsed.content = '转发正文：登录失败';
      parsed.msgType = 'merge_forward_expanded';
      return { extraResources: [{ type: 'image', key: 'img_fwd_1', name: 'img_fwd_1.jpg' }] };
    });
    try {
      const { ds } = seedLiveThreadSession('om_root_casc_fwd');
      const sent = () => (ds.worker as any).send.mock.calls.map((c: any[]) => c[0]);
      await handleThreadReply(
        makeEventData('om_casc_fwd_cmd', '/compact 只留登录上下文\n/clear', 'om_root_casc_fwd'),
        makeCtx('om_root_casc_fwd', 'om_casc_fwd_cmd'),
      );
      await tick(15);
      ds.lastScreenStatus = 'working';
      const forwarded = makeEventData('om_casc_fwd', '', 'om_root_casc_fwd');
      forwarded.message.message_type = 'merge_forward';
      forwarded.message.content = '{}';
      await handleThreadReply(forwarded, makeCtx('om_root_casc_fwd', 'om_casc_fwd'));
      expect(expand).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sent())).not.toContain('转发正文：登录失败');
      ds.cliReadyGeneration = 2;
      ds.lastScreenStatus = 'idle';
      await tick(160);
      expect(expand).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sent())).toContain('转发正文：登录失败');
    } finally {
      expand.mockRestore();
    }
  });

  it('级联在飞时推迟的合并转发：首过展开没有改写类型时，重入也不再展开', async () => {
    // 成功展开会把 msgType 改成 merge_forward_expanded，重入即使漏了 !replay 也不会再进展开。
    // 空树 / 拉取失败保持原 msgType，这时 !replay 是唯一闸门。
    const merge = await import('../src/im/lark/merge-forward.js');
    const expand = vi.spyOn(merge, 'expandMergeForward').mockResolvedValue({ extraResources: [] });
    try {
      const { ds } = seedLiveThreadSession('om_root_casc_fwd_empty');
      await handleThreadReply(
        makeEventData('om_casc_fwd_empty_cmd', '/compact 只留登录上下文\n/clear', 'om_root_casc_fwd_empty'),
        makeCtx('om_root_casc_fwd_empty', 'om_casc_fwd_empty_cmd'),
      );
      await tick(15);
      ds.lastScreenStatus = 'working';
      const forwarded = makeEventData('om_casc_fwd_empty', '', 'om_root_casc_fwd_empty');
      forwarded.message.message_type = 'merge_forward';
      forwarded.message.content = '{}';
      await handleThreadReply(forwarded, makeCtx('om_root_casc_fwd_empty', 'om_casc_fwd_empty'));
      expect(expand).toHaveBeenCalledTimes(1);
      ds.cliReadyGeneration = 2;
      ds.lastScreenStatus = 'idle';
      await tick(160);
      expect(expand).toHaveBeenCalledTimes(1);
    } finally {
      expand.mockRestore();
    }
  });

  it('单条透传不受影响：仍然立即以真实 messageId 送出', async () => {
    const { raws } = seedLiveThreadSession('om_root_casc4');
    await handleThreadReply(
      makeEventData('om_casc_4', '/model opus', 'om_root_casc4'),
      makeCtx('om_root_casc4', 'om_casc_4'),
    );
    expect(raws().map((m: any) => m.content)).toEqual(['/model opus']);
    expect(raws()[0].turnId).toBe('om_casc_4');
  });
});

describe('remote-runner delegated slash production ingress (#3469)', () => {
  const GUEST = 'ou_delegated_guest';
  function remoteBot(extra: Record<string, unknown> = {}) {
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'remote-runner',
      backendType: 'remote-runner', allowedUsers: [OWNER], defaultWorkingDir: '/tmp',
      remoteRunner: { delegatedSlashCommands: ['/adopt', '/detach'] }, ...extra });
    bot.resolvedAllowedUsers = [OWNER];
    return bot;
  }
  beforeEach(() => { resetRouteTestState(); remoteBot(); });

  for (const route of ['new-topic', 'thread'] as const) {
    const invoke = (text: string, id: string, sender = OWNER) => {
      const data = makeEventData(id, text, route === 'thread' ? `root_${id}` : undefined);
      data.sender.sender_id.open_id = sender;
      const ctx = makeCtx(route === 'thread' ? `root_${id}` : id, id);
      return route === 'thread' ? handleThreadReply(data, ctx) : handleNewTopic(data, ctx);
    };
    it(`${route}: cold-starts adopt as an exact authenticated structured turn`, async () => {
      await invoke('/ADOPT  reference-thread:alpha', `om_delegated_${route}`);
      await vi.waitFor(() => expect(mocks.forkWorker).toHaveBeenCalledTimes(1));
      const call = mocks.forkWorker.mock.calls[0]!;
      expect(call[1]).toMatchObject({ content: '/ADOPT  reference-thread:alpha' });
      const ds = call[0];
      expect(ds.session.source).not.toBe('external');
      expect(ds.session.lastTrustedCaller ?? ds.pendingTrustedCaller ?? (call[1] as any).trustedCaller
        ?? (call[2] as any)?.trustedCaller ?? (call[3] as any)?.trustedCaller).toBeDefined();
      expect(mocks.forkAdoptWorker).not.toHaveBeenCalled();
    });
    it.each(['/detach', '/disconnect'])(`${route}: %s without a session creates no provider or session`, async text => {
      await invoke(text, `om_unbound_${route}_${text.slice(1)}`);
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(activeSessions.size).toBe(0);
      expect(repliedKey('cmd.remote_runner.no_binding')).toBe(true);
    });
    it(`${route}: keeps canOperate authorization even though delivery is a turn`, async () => {
      remoteBot({ globalGrants: [GUEST] });
      await invoke('/adopt alpha', `om_denied_${route}`, GUEST);
      expect(mocks.createSession).not.toHaveBeenCalled();
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(repliedKey('daemon.cmd_allowed_users_only', { cmd: '/adopt' })).toBe(true);
    });
    it(`${route}: allows explicit canTalk downgrade but grant restriction remains first`, async () => {
      remoteBot({ globalGrants: [GUEST], canTalkDaemonCommands: ['/adopt'], restrictGrantCommands: true });
      await invoke('/adopt alpha', `om_grant_block_${route}`, GUEST);
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(repliedKey('cmd.grant_restricted', { cmd: '/adopt' })).toBe(true);
      remoteBot({ globalGrants: [GUEST], canTalkDaemonCommands: ['/adopt'] });
      await invoke('/adopt alpha', `om_downgrade_${route}`, GUEST);
      await vi.waitFor(() => expect(mocks.forkWorker).toHaveBeenCalledTimes(1));
    });
  }

  it('preserves a queued backlog head and appends delegated adopt as its exact successor', async () => {
    const root = 'om_delegated_backlog';
    const ds = seedThreadSession(root, 'backlog');
    Object.assign(ds.session, { cliId: 'remote-runner', backendType: 'remote-runner',
      queued: true, queuedPrompt: 'EXISTING_BACKLOG_TASK' });
    ds.workingDir = '/tmp';
    mocks.forkWorker.mockImplementationOnce((current: any) => {
      current.worker = { killed: false, send: vi.fn() };
      current.session.queuedActivationPending = true;
      current.session.queuedActivationToken = 'delegated-backlog-head';
      return true;
    });
    await handleThreadReply(makeEventData('om_backlog_adopt', '/adopt reference-thread:alpha', root),
      makeCtx(root, 'om_backlog_adopt'));
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(mocks.forkWorker.mock.calls[0]![1].content).toContain('EXISTING_BACKLOG_TASK');
    expect(mocks.forkWorker.mock.calls[0]![1].content).not.toContain('/adopt reference-thread:alpha');
    expect(ds.session.queuedActivationTail).toEqual([expect.objectContaining({
      turnId: 'om_backlog_adopt',
      cliInput: expect.objectContaining({ content: '/adopt reference-thread:alpha',
        trustedCaller: expect.objectContaining({ requestUserOpenId: OWNER }) }),
    })]);
  });

  it('preserves detach/disconnect text and caller on a live worker without closing the local row', async () => {
    const root = 'om_delegated_live';
    const ds = seedThreadSession(root, 'remote binding');
    ds.session.cliId = 'remote-runner';
    ds.session.backendType = 'remote-runner';
    ds.session.remoteBackendState = { version: 1, provider: 'reference', generation: 1,
      remoteSessionId: 'remote:1', agentThreadId: 'reference-thread:alpha' };
    ds.workingDir = '/tmp';
    const send = vi.fn(() => true);
    ds.worker = { killed: false, send } as any;
    ds.cliReady = true;
    for (const [i, text] of ['/disconnect', '/adopt reference-thread:beta'].entries()) {
      await handleThreadReply(makeEventData(`om_live_delegated_${i}`, text, root), makeCtx(root, `om_live_delegated_${i}`));
    }
    const inputs = send.mock.calls.map(([message]) => message).filter(message => message.type === 'message');
    expect(inputs.map(message => message.content)).toEqual(['/disconnect', '/adopt reference-thread:beta']);
    expect(inputs[0].trustedCaller).toMatchObject({ requestUserOpenId: OWNER, requestLarkAppId: APP });
    expect(ds.session.status).toBe('active');
    expect(ds.session.remoteBackendState.agentThreadId).toBe('reference-thread:alpha');
    expect(mocks.closeWorkerPoolSession).not.toHaveBeenCalled();
  });
});


describe('delegated slash lifecycle guards', () => {
  beforeEach(() => {
    resetRouteTestState();
    const bot = registerBot({ larkAppId: APP, larkAppSecret: 's', cliId: 'remote-runner',
      backendType: 'remote-runner', allowedUsers: [OWNER], defaultWorkingDir: '/tmp',
      remoteRunner: { delegatedSlashCommands: ['/adopt', '/detach'] } });
    bot.resolvedAllowedUsers = [OWNER];
  });
  it.each(['new-topic', 'thread'])('rejects delegated detach in primary mode at %s ingress', async route => {
    const coordination = await import('../src/services/durable-coordination-runtime.js');
    const primary = vi.spyOn(coordination, 'coordinationModeIsPrimary').mockReturnValue(true);
    try {
      const root = 'om_primary_delegated_' + route;
      const ds = seedThreadSession(root, 'primary');
      ds.session.cliId = 'remote-runner';
      ds.session.backendType = 'remote-runner';
      const send = vi.fn();
      ds.worker = { killed: false, send } as any;
      const data = makeEventData('om_primary_msg_' + route, '/disconnect', route === 'thread' ? root : undefined);
      if (route === 'thread') await handleThreadReply(data, makeCtx(root, 'om_primary_msg_' + route));
      else await handleNewTopic(data, makeCtx('om_primary_msg_' + route, 'om_primary_msg_' + route));
      expect(send).not.toHaveBeenCalled();
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(mocks.closeWorkerPoolSession).not.toHaveBeenCalled();
      expect(repliedKey('cmd.detach.primary_unsupported')).toBe(true);
    } finally { primary.mockRestore(); }
  });
  it('uses the frozen backend when the bot default changes', async () => {
    const root = 'om_delegated_frozen';
    const ds = seedThreadSession(root, 'local');
    ds.session.cliId = 'claude-code';
    ds.session.backendType = 'tmux';
    const send = vi.fn();
    ds.worker = { killed: false, send } as any;
    await handleThreadReply(makeEventData('om_frozen_detach', '/detach', root), makeCtx(root, 'om_frozen_detach'));
    expect(send).not.toHaveBeenCalled();
    expect(repliedKey('cmd.detach.not_adopted')).toBe(true);
  });
  it.each([true, false])('treats a history-less restored row as bound only with a provider snapshot (snapshot=%s)', async snapshot => {
    const root = 'om_delegated_restored_' + snapshot;
    const ds = seedThreadSession(root, 'restored');
    ds.session.cliId = 'remote-runner';
    ds.session.backendType = 'remote-runner';
    if (snapshot) {
      ds.session.remoteBackendState = { version: 1, provider: 'reference', generation: 1,
        remoteSessionId: 'remote:1', agentThreadId: 'reference-thread:alpha' };
    }
    ds.workingDir = '/tmp';
    await handleThreadReply(makeEventData('om_restored_detach_' + snapshot, '/detach', root),
      makeCtx(root, 'om_restored_detach_' + snapshot));
    if (snapshot) {
      await vi.waitFor(() => expect(mocks.forkWorker).toHaveBeenCalledTimes(1));
      expect(mocks.forkWorker.mock.calls[0]![1]).toMatchObject({ content: '/detach' });
      expect(repliedKey('cmd.remote_runner.no_binding')).toBe(false);
    } else {
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(repliedKey('cmd.remote_runner.no_binding')).toBe(true);
    }
  });
  const remoteSeed = (root: string) => {
    const ds = seedThreadSession(root, 'remote binding');
    ds.session.cliId = 'remote-runner';
    ds.session.backendType = 'remote-runner';
    ds.workingDir = '/tmp';
    return ds;
  };
  it('stages delegated adopt as the durable opening of a bare pending repo selection', async () => {
    const root = 'om_delegated_repo_bare';
    const ds = remoteSeed(root);
    ds.pendingRepo = true;
    ds.pendingPrompt = '';
    await handleThreadReply(makeEventData('om_repo_bare_adopt', '/ADOPT  reference-thread:alpha', root),
      makeCtx(root, 'om_repo_bare_adopt'));
    expect(ds.pendingAcceptedInput).toMatchObject({ content: '/ADOPT  reference-thread:alpha',
      trustedCaller: expect.objectContaining({ requestUserOpenId: OWNER }) });
    expect(ds.session.pendingRepoSetup?.acceptedInput).toMatchObject({ content: '/ADOPT  reference-thread:alpha' });
    expect(mocks.forkWorker).not.toHaveBeenCalled();
  });
  it('queues delegated detach behind an existing pending repo opening as an exact tail', async () => {
    const root = 'om_delegated_repo_tail';
    const ds = remoteSeed(root);
    ds.pendingRepo = true;
    ds.pendingPrompt = 'EXISTING_OPENING';
    await handleThreadReply(makeEventData('om_repo_tail_detach', '/disconnect', root), makeCtx(root, 'om_repo_tail_detach'));
    expect(ds.session.queuedActivationTail).toEqual([expect.objectContaining({ turnId: 'om_repo_tail_detach',
      cliInput: expect.objectContaining({ content: '/disconnect',
        trustedCaller: expect.objectContaining({ requestUserOpenId: OWNER }) }) })]);
    expect(ds.pendingAcceptedInput).toBeUndefined();
  });
  it('queues delegated detach behind a reserved initial start as an exact tail', async () => {
    const root = 'om_delegated_initial_tail';
    const ds = remoteSeed(root);
    ds.initialStartPending = true;
    ds.pendingPrompt = 'OPENING_IN_PREPARATION';
    await handleThreadReply(makeEventData('om_initial_tail_detach', '/detach', root), makeCtx(root, 'om_initial_tail_detach'));
    await vi.waitFor(() => expect(ds.session.queuedActivationTail).toEqual([expect.objectContaining({
      turnId: 'om_initial_tail_detach', cliInput: expect.objectContaining({ content: '/detach' }) })]));
  });
  it('sends delegated adopt as the exact opening of a live empty-start worker', async () => {
    const root = 'om_delegated_live_opening';
    const ds = remoteSeed(root);
    const send = vi.fn(() => true);
    ds.worker = { killed: false, send } as any;
    ds.cliReady = true;
    ds.session.initialUserTurnPending = true;
    await handleThreadReply(makeEventData('om_live_opening_adopt', '/ADOPT  reference-thread:alpha', root),
      makeCtx(root, 'om_live_opening_adopt'));
    const inputs = send.mock.calls.map(call => (call as unknown[])[0] as any).filter(message => message.type === 'message');
    expect(inputs.map(message => message.content)).toEqual(['/ADOPT  reference-thread:alpha']);
    expect(inputs[0].trustedCaller).toMatchObject({ requestUserOpenId: OWNER, requestLarkAppId: APP });
  });
  it('re-forks a suspended empty-start provider with delegated adopt as its exact opening', async () => {
    const root = 'om_delegated_refork_opening';
    const ds = remoteSeed(root);
    ds.session.initialUserTurnPending = true;
    ds.session.remoteBackendState = { version: 1, provider: 'reference', generation: 1, remoteSessionId: 'remote:1' };
    await handleThreadReply(makeEventData('om_refork_opening_adopt', '/ADOPT  reference-thread:alpha', root),
      makeCtx(root, 'om_refork_opening_adopt'));
    await vi.waitFor(() => expect(mocks.forkWorker).toHaveBeenCalledTimes(1));
    expect(mocks.forkWorker.mock.calls[0]![1]).toMatchObject({ content: '/ADOPT  reference-thread:alpha',
      trustedCaller: expect.objectContaining({ requestUserOpenId: OWNER }) });
  });
});

describe('handleThreadReply existing chat-scope session — coalesced forwardSeedData & share_chat', () => {
  beforeEach(resetRouteTestState);
  it('merges share_chat (resolved name + chat_id) + <p>继续推进下</p> into ONE worker input without redundant quote hint', async () => {
    const targetChatId = 'oc_7fe75f3febb0561368395d896a1c6816';
    mocks.getChatName.mockResolvedValueOnce('核心研发群');
    const send = vi.fn(() => true);
    const ds = seedLiveChatSession(send);
    ds.cliReady = true;

    const seed = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_share_chat_seed',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'share_chat',
        content: JSON.stringify({ chat_id: targetChatId }),
        create_time: String(Date.now()),
      },
    };
    const followup = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_share_chat_followup',
        root_id: 'om_share_chat_seed',
        parent_id: 'om_share_chat_seed',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '<p>继续推进下</p>' }),
        create_time: String(Date.now()),
      },
    };

    await handleThreadReply(followup, {
      chatId: CHAT,
      messageId: 'om_share_chat_followup',
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      larkAppId: APP,
      forwardSeedData: seed,
    });

    const inputs = send.mock.calls.map(call => (call as unknown[])[0] as any).filter(m => m?.type === 'message');
    expect(inputs).toHaveLength(1);
    const delivered = String(inputs[0].content ?? '');
    expect(delivered).toContain('<forwarded_context>');
    expect(delivered).toContain(`[分享群名片: 核心研发群 (${targetChatId})]`);
    expect(delivered).toContain('<user_request>\n继续推进下\n</user_request>');
    expect(delivered).not.toContain('<p>');
    expect(delivered).not.toContain('om_share_chat_seed');
    // Turn title uses the follow-up request rather than raw <forwarded_context> XML.
    expect(ds.currentTurnTitle).toBe('继续推进下');
  });

  it('keeps a distinct quoted parent when the thread root is the coalesced seed', async () => {
    const send = vi.fn(() => true);
    const ds = seedLiveChatSession(send);
    ds.cliReady = true;
    const seed = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_quote_root_seed',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'share_chat',
        content: JSON.stringify({ chat_id: 'oc_quote_root_target', chat_name: '研发群' }),
        create_time: String(Date.now()),
      },
    };
    const followup = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_distinct_parent_followup',
        root_id: 'om_quote_root_seed',
        parent_id: 'om_other_quoted_parent',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '结合引用继续处理' }),
        create_time: String(Date.now()),
      },
    };

    await handleThreadReply(followup, {
      chatId: CHAT,
      messageId: 'om_distinct_parent_followup',
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      larkAppId: APP,
      forwardSeedData: seed,
    });

    const inputs = send.mock.calls.map(call => (call as unknown[])[0] as any).filter(m => m?.type === 'message');
    expect(inputs).toHaveLength(1);
    const delivered = String(inputs[0].content ?? '');
    expect(delivered).toContain('<forwarded_context>');
    expect(delivered).toContain('om_other_quoted_parent');
  });

  it('degrades share_chat gracefully when getChatName fails and binds file seed resources to seedMessageId', async () => {
    mocks.getChatName.mockRejectedValueOnce(new Error('forbidden'));
    const send = vi.fn(() => true);
    const ds = seedLiveChatSession(send);
    ds.cliReady = true;

    const shareSeed = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_share_fail_seed',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'share_chat',
        content: JSON.stringify({ chat_id: 'oc_private_group' }),
        create_time: String(Date.now()),
      },
    };
    const shareFollowup = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_share_fail_followup',
        root_id: 'om_share_fail_seed',
        parent_id: 'om_share_fail_seed',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '看一下这个群' }),
        create_time: String(Date.now()),
      },
    };

    await handleThreadReply(shareFollowup, {
      chatId: CHAT,
      messageId: 'om_share_fail_followup',
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      larkAppId: APP,
      forwardSeedData: shareSeed,
    });

    const firstInputs = send.mock.calls.map(call => (call as unknown[])[0] as any).filter(m => m?.type === 'message');
    expect(firstInputs).toHaveLength(1);
    expect(String(firstInputs[0].content ?? '')).toContain('[分享群名片 (chat_id: oc_private_group)]');

    // Also verify file forward seed binds its resource download to the seed message_id
    mocks.downloadResources.mockClear();
    const fileSeed = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_file_seed_id',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'file',
        content: JSON.stringify({ file_key: 'file_seed_key', file_name: 'design.pdf' }),
        create_time: String(Date.now()),
      },
    };
    const fileFollowup = {
      sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
      message: {
        message_id: 'om_file_followup_id',
        root_id: 'om_file_seed_id',
        parent_id: 'om_file_seed_id',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '<p>总结这份 PDF</p>' }),
        create_time: String(Date.now()),
      },
    };

    await handleThreadReply(fileFollowup, {
      chatId: CHAT,
      messageId: 'om_file_followup_id',
      chatType: 'group',
      scope: 'chat',
      anchor: CHAT,
      larkAppId: APP,
      forwardSeedData: fileSeed,
    });

    expect(mocks.downloadResources).toHaveBeenCalledWith(
      APP,
      'om_file_followup_id',
      [expect.objectContaining({ type: 'file', key: 'file_seed_key', name: 'design.pdf', messageId: 'om_file_seed_id' })],
      OWNER,
      undefined,
      'host',
      expect.objectContaining({ senderType: 'user', senderIsBot: false }),
    );
    const secondInputs = send.mock.calls.map(call => (call as unknown[])[0] as any).filter(m => m?.type === 'message');
    expect(secondInputs).toHaveLength(2);
    expect(String(secondInputs[1].content ?? '')).toContain('[文件 1: design.pdf]');
    expect(String(secondInputs[1].content ?? '')).toContain('<user_request>\n总结这份 PDF\n</user_request>');
  });
});
