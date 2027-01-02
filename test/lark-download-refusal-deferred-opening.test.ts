/**
 * Real production-entrypoint regression tests for deferred / reconstructed
 * attachment refusal facts across:
 *   1. Text `/repo` selection (`command-handler`) -> actual Codex RPC opening & cleanup
 *   2. Card repo selection (`card-handler` `repo_switch` + `runAutoWorktreeCommit`) -> actual Codex RPC opening & cleanup
 *   3. `pendingRepoSetup` (`picker` & `auto_worktree`) persistence, restart recovery, rollback,
 *      promoted-activation cleanup, cancellation rollback/cleanup, stopped-opening tail promotion
 *      (`openingSource`), `queued` activation, close, and reactivation cleanup.
 *
 * Uses REAL `buildNewTopicCliInput` -> REAL `buildCodexAppTurnStartParams` (never mocks prompt builders).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-deferred-refusal-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  const sessions = new Map<string, any>();
  const forked: Array<{ ds: any; input: any; opts: any }> = [];
  let forkReturnValue: boolean | undefined = true;
  let botConfig: Record<string, unknown> = {
    larkAppId: 'cli_deferred_refusal',
    larkAppSecret: 'test-only',
    cliId: 'codex',
    codexRpcInput: true,
    codexAppCleanInput: true,
    allowedUsers: ['ou_owner_deferred'],
    lang: 'zh',
  };
  return {
    dataDir,
    sessions,
    forked,
    get forkReturnValue() { return forkReturnValue; },
    set forkReturnValue(v: boolean | undefined) { forkReturnValue = v; },
    get botConfig() { return botConfig; },
    set botConfig(v: Record<string, unknown>) { botConfig = v; },
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    getSession: vi.fn((sessionId: string) => sessions.get(sessionId)),
    listSessions: vi.fn(() => [...sessions.values()]),
    closeSessionStore: vi.fn((sessionId: string) => {
      const s = sessions.get(sessionId);
      if (s) s.status = 'closed';
    }),
    forkWorker: vi.fn((ds: any, input: any, opts?: any) => {
      forked.push({ ds, input, opts });
      if (forkReturnValue === false) return false;
      ds.worker = { killed: false, send: vi.fn() };
      return true;
    }),
    getAvailableBots: vi.fn(async () => [] as any[]),
    sendMessage: vi.fn(async () => 'om_sent'),
    replyMessage: vi.fn(async () => 'om_replied'),
    deleteMessage: vi.fn(async () => {}),
    updateMessage: vi.fn(async () => {}),
    sendUserMessage: vi.fn(async () => 'om_user'),
    sendEphemeralCard: vi.fn(async () => 'om_eph'),
    maybeCreateDefaultWorktree: vi.fn(async (_appId: string, baseDir: string) => ({ dir: baseDir })),
  };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({ onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() })),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

vi.mock('../src/bot-registry.js', async () => {
  const actual = await vi.importActual<any>('../src/bot-registry.js');
  return {
    ...actual,
    getBot: vi.fn(() => ({
      config: mocks.botConfig,
      resolvedAllowedUsers: ['ou_owner_deferred'],
      botName: 'RefusalBot',
      botOpenId: 'ou_bot_deferred',
    })),
    getAllBots: vi.fn(() => [{
      config: mocks.botConfig,
      resolvedAllowedUsers: ['ou_owner_deferred'],
      botName: 'RefusalBot',
      botOpenId: 'ou_bot_deferred',
    }]),
    getOwnerOpenId: vi.fn(() => 'ou_owner_deferred'),
    getStrictOwnerOpenId: vi.fn(() => 'ou_owner_deferred'),
    getConfiguredOwnerOpenId: vi.fn(() => 'ou_owner_deferred'),
  };
});

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    sendMessage: mocks.sendMessage,
    replyMessage: mocks.replyMessage,
    deleteMessage: mocks.deleteMessage,
    updateMessage: mocks.updateMessage,
    sendUserMessage: mocks.sendUserMessage,
    sendEphemeralCard: mocks.sendEphemeralCard,
    isHumanOpenId: vi.fn(() => true),
  };
});

vi.mock('../src/im/lark/event-dispatcher.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/event-dispatcher.js');
  return {
    ...actual,
    canOperate: vi.fn(() => true),
    canTalk: vi.fn(() => true),
  };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return {
    ...actual,
    updateSession: mocks.updateSession,
    getSession: mocks.getSession,
    getOwnedSession: mocks.getSession,
    listSessions: mocks.listSessions,
    closeSession: mocks.closeSessionStore,
  };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: mocks.forkWorker,
    recordTurnExplicitMention: vi.fn(),
  };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    getAvailableBots: mocks.getAvailableBots,
  };
});

vi.mock('../src/services/default-worktree.js', async () => {
  const actual = await vi.importActual<any>('../src/services/default-worktree.js');
  return {
    ...actual,
    maybeCreateDefaultWorktree: mocks.maybeCreateDefaultWorktree,
  };
});

import { handleCommand, type CommandHandlerDeps } from '../src/core/command-handler.js';
import { handleCardAction, runAutoWorktreeCommit, type CardHandlerDeps } from '../src/im/lark/card-handler.js';
import { restorePendingRepoRuntime, stagePendingRepoSetup } from '../src/core/pending-repo-journal.js';
import {
  commitPendingOpeningCancellation,
  hasBufferedPendingOpening,
  upgradeRestoredQueuedActivationHeadToOpening,
} from '../src/core/pending-opening-stop.js';
import {
  activateQueuedSession,
  formatAttachmentRefusalsHint,
  formatZeroPromptAttachmentRefusals,
  type ResourceDownloadRefusal,
} from '../src/core/session-manager.js';
import { buildCodexAppTurnStartParams, parseCodexVersion } from '../src/adapters/cli/codex-app-turn.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { sessionKey } from '../src/core/types.js';
import { applySessionRowCommand } from '../src/services/session-commands.js';
import type { QueuedActivationTailEntry } from '../src/types.js';

const APP = 'cli_deferred_refusal';
const CHAT = 'oc_deferred_chat';
const OWNER = 'ou_owner_deferred';
const CODEX_VERSION = parseCodexVersion('codex-cli 0.135.0')!;

const tempDirs: string[] = [];
function makeRepoDir(name = 'repo-alpha'): string {
  const root = mkdtempSync(join(tmpdir(), 'botmux-deferred-repo-'));
  tempDirs.push(root);
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function makePendingDs(opts: {
  sessionId: string;
  rootId: string;
  promptInjection?: 'default' | 'none';
  refusals?: ResourceDownloadRefusal[];
  mode?: 'picker' | 'auto_worktree';
  workingDir?: string;
}): DaemonSession {
  const refusals = opts.refusals;
  const zero = opts.promptInjection === 'none';
  const refusalHint = refusals?.length
    ? (zero ? formatZeroPromptAttachmentRefusals(refusals, 'zh') : formatAttachmentRefusalsHint(refusals, 'zh'))
    : '';
  const visibleText = '请根据文字与可用附件继续分析\n[图片 1]\n[图片 2]';
  const prompt = refusalHint ? `${visibleText}\n\n${refusalHint}` : visibleText;
  const session: Session = {
    sessionId: opts.sessionId,
    chatId: CHAT,
    rootMessageId: opts.rootId,
    title: 'deferred refusal test',
    status: 'active',
    createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    chatType: 'group',
    scope: 'thread',
    larkAppId: APP,
    ownerOpenId: OWNER,
    cliId: 'codex',
    backendType: 'hc',
    ...(opts.promptInjection ? { promptInjection: opts.promptInjection } : {}),
    ...(opts.workingDir ? { workingDir: opts.workingDir } : {}),
  };
  mocks.sessions.set(session.sessionId, session);
  return {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP,
    chatId: CHAT,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '0.120.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    initialStartPending: false,
    pendingRepo: true,
    repoCardMessageId: 'om_repo_card_1',
    pendingPrompt: prompt,
    pendingTurnId: opts.rootId,
    pendingCodexAppText: visibleText,
    pendingAttachments: [{ type: 'image', index: 2, path: '/tmp/img_ok_2.png', name: 'public.png' }],
    pendingAttachmentRefusals: refusals,
    pendingSender: { openId: OWNER, type: 'user', name: 'Tester' },
    ownerOpenId: OWNER,
    workingDir: opts.workingDir,
  } as DaemonSession;
}

function renderCodexRpcTurn(input: any) {
  return buildCodexAppTurnStartParams({
    threadId: 'thr-deferred',
    cwd: '/tmp',
    legacyContent: String(input?.content ?? ''),
    codexAppInput: input?.codexAppInput,
    codexVersion: CODEX_VERSION,
    pathExists: () => true,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sessions.clear();
  mocks.forked.length = 0;
  mocks.forkReturnValue = true;
  mocks.botConfig = {
    larkAppId: APP,
    larkAppSecret: 'test-only',
    cliId: 'codex',
    codexRpcInput: true,
    codexAppCleanInput: true,
    allowedUsers: [OWNER],
    lang: 'zh',
  };
  mkdirSync(mocks.dataDir, { recursive: true });
});

afterEach(() => {
  setActiveSessionsRegistry(null);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(mocks.dataDir, { recursive: true, force: true });
});

describe('Scenario 1: Text /repo & Card repo-selection preserve sanitized Codex RPC refusal facts and clean up on success', () => {
  it.each([
    { label: 'normal mode', promptInjection: 'default' as const },
    { label: 'zero-injection mode', promptInjection: 'none' as const },
  ])('text /repo delivers sanitized Codex RPC refusal block and clears pendingAttachmentRefusals ($label)', async ({ promptInjection }) => {
    const repoDir = makeRepoDir('text-repo-alpha');
    const refusals: ResourceDownloadRefusal[] = [
      { type: 'image', index: 1, reason: 'external_group', code: 234009 },
    ];
    const ds = makePendingDs({ sessionId: `sess-text-${promptInjection}`, rootId: `om_text_${promptInjection}`, promptInjection, refusals });
    const activeSessions = new Map([[sessionKey(ds.session.rootMessageId, APP), ds]]);
    setActiveSessionsRegistry(activeSessions);

    const deps: CommandHandlerDeps = {
      activeSessions,
      sessionReply: vi.fn(async () => 'om_cmd_reply'),
      getActiveCount: () => activeSessions.size,
      lastRepoScan: new Map([[CHAT, [{ name: 'text-repo-alpha', path: repoDir, type: 'repo', branch: 'main' }]]]),
    };

    await handleCommand(
      '/repo',
      ds.session.rootMessageId,
      {
        messageId: 'om_cmd_repo',
        chatId: CHAT,
        chatType: 'group',
        rootId: ds.session.rootMessageId,
        threadId: 'omt_text',
        senderId: OWNER,
        senderType: 'user',
        msgType: 'text',
        content: `/repo ${repoDir}`,
        mentions: [],
        createTime: String(Date.now()),
      } as any,
      deps,
      APP,
    );

    expect(mocks.forked).toHaveLength(1);
    const turn = renderCodexRpcTurn(mocks.forked[0]!.input);
    expect(turn.structured).toBe(true);
    expect(turn.params.input[0]).toMatchObject({ type: 'text', text: '请根据文字与可用附件继续分析\n[图片 1]\n[图片 2]' });
    const refusalCtx = turn.params.additionalContext?.botmux_unavailable_attachments;
    expect(refusalCtx?.kind).toBe('untrusted');
    expect(refusalCtx?.value).toContain('234009');
    if (promptInjection === 'none') {
      expect(refusalCtx?.value).toContain('[image 1:');
      expect(refusalCtx?.value).not.toContain('<unavailable_attachments');
      expect(refusalCtx?.value).not.toContain('hint=');
      expect(refusalCtx?.value).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
    } else {
      expect(refusalCtx?.value).toContain('<image n="1" reason="external_group" code="234009">');
    }
    const attachCtx = turn.params.additionalContext?.botmux_attachments;
    expect(attachCtx?.value).toMatch(/<image n="2" path="\/tmp\/img_ok_2\.png"/);
    expect(attachCtx?.value).not.toMatch(/<image n="1" path=/);
    // Cleared on successful launch
    expect(ds.pendingAttachmentRefusals).toBeUndefined();
  });

  it('text /repo retains pendingAttachmentRefusals when forkWorker rejects launch (rollback safety) and omits refusal block when absent', async () => {
    const repoDir = makeRepoDir('text-repo-neg');
    const refusals: ResourceDownloadRefusal[] = [
      { type: 'file', index: 1, reason: 'restricted', code: 234038 },
    ];
    const dsFail = makePendingDs({ sessionId: 'sess-text-fail', rootId: 'om_text_fail', refusals });
    const activeSessions = new Map([[sessionKey(dsFail.session.rootMessageId, APP), dsFail]]);
    setActiveSessionsRegistry(activeSessions);
    mocks.forkReturnValue = false;

    const deps: CommandHandlerDeps = {
      activeSessions,
      sessionReply: vi.fn(async () => 'om_cmd_reply'),
      getActiveCount: () => activeSessions.size,
      lastRepoScan: new Map([[CHAT, [{ name: 'text-repo-neg', path: repoDir, type: 'repo', branch: 'main' }]]]),
    };

    await handleCommand(
      '/repo',
      dsFail.session.rootMessageId,
      {
        messageId: 'om_cmd_repo_fail',
        chatId: CHAT,
        chatType: 'group',
        rootId: dsFail.session.rootMessageId,
        threadId: 'omt_fail',
        senderId: OWNER,
        senderType: 'user',
        msgType: 'text',
        content: `/repo ${repoDir}`,
        mentions: [],
        createTime: String(Date.now()),
      } as any,
      deps,
      APP,
    );
    expect(dsFail.pendingRepo).toBe(true);
    expect(dsFail.pendingAttachmentRefusals).toEqual(refusals);

    // Negative control: no refusals -> no botmux_unavailable_attachments block
    mocks.forkReturnValue = true;
    mocks.forked.length = 0;
    const dsClean = makePendingDs({ sessionId: 'sess-text-clean', rootId: 'om_text_clean' });
    activeSessions.set(sessionKey(dsClean.session.rootMessageId, APP), dsClean);
    await handleCommand(
      '/repo',
      dsClean.session.rootMessageId,
      {
        messageId: 'om_cmd_repo_clean',
        chatId: CHAT,
        chatType: 'group',
        rootId: dsClean.session.rootMessageId,
        threadId: 'omt_clean',
        senderId: OWNER,
        senderType: 'user',
        msgType: 'text',
        content: `/repo ${repoDir}`,
        mentions: [],
        createTime: String(Date.now()),
      } as any,
      deps,
      APP,
    );
    expect(mocks.forked).toHaveLength(1);
    const cleanTurn = renderCodexRpcTurn(mocks.forked[0]!.input);
    expect(cleanTurn.params.additionalContext?.botmux_unavailable_attachments).toBeUndefined();
  });

  it.each([
    { label: 'normal mode', promptInjection: 'default' as const },
    { label: 'zero-injection mode', promptInjection: 'none' as const },
  ])('card repo_switch delivers sanitized Codex RPC refusal block and clears pendingAttachmentRefusals ($label)', async ({ promptInjection }) => {
    const repoDir = makeRepoDir('card-repo-alpha');
    const refusals: ResourceDownloadRefusal[] = [
      { type: 'image', index: 1, reason: 'restricted', code: 234038 },
    ];
    const ds = makePendingDs({ sessionId: `sess-card-${promptInjection}`, rootId: `om_card_${promptInjection}`, promptInjection, refusals });
    const activeSessions = new Map([[sessionKey(ds.session.rootMessageId, APP), ds]]);
    setActiveSessionsRegistry(activeSessions);

    const deps: CardHandlerDeps = {
      activeSessions,
      sessionReply: vi.fn(async () => 'om_card_reply'),
      lastRepoScan: new Map([[CHAT, [{ name: 'card-repo-alpha', path: repoDir, type: 'repo', branch: 'main' }]]]),
    };

    await handleCardAction(
      {
        operator: { open_id: OWNER },
        action: { option: repoDir, value: { key: 'repo_switch', root_id: ds.session.rootMessageId } },
        context: { open_message_id: 'om_repo_card_1' },
      } as any,
      deps,
      APP,
    );

    expect(mocks.forked).toHaveLength(1);
    const turn = renderCodexRpcTurn(mocks.forked[0]!.input);
    expect(turn.structured).toBe(true);
    const refusalCtx = turn.params.additionalContext?.botmux_unavailable_attachments;
    expect(refusalCtx?.kind).toBe('untrusted');
    expect(refusalCtx?.value).toContain('234038');
    if (promptInjection === 'none') {
      expect(refusalCtx?.value).toContain('[image 1:');
      expect(refusalCtx?.value).not.toContain('<unavailable_attachments');
      expect(refusalCtx?.value).not.toContain('hint=');
      expect(refusalCtx?.value).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
    } else {
      expect(refusalCtx?.value).toContain('<image n="1" reason="restricted" code="234038">');
    }
    const attachCtx = turn.params.additionalContext?.botmux_attachments;
    expect(attachCtx?.value).toMatch(/<image n="2" path="\/tmp\/img_ok_2\.png"/);
    expect(ds.pendingAttachmentRefusals).toBeUndefined();
  });

  it('card repo_switch retains pendingAttachmentRefusals when forkWorker rejects launch', async () => {
    const repoDir = makeRepoDir('card-repo-fail');
    const refusals: ResourceDownloadRefusal[] = [
      { type: 'image', index: 1, reason: 'external_group', code: 234009 },
    ];
    const ds = makePendingDs({ sessionId: 'sess-card-fail', rootId: 'om_card_fail', refusals });
    const activeSessions = new Map([[sessionKey(ds.session.rootMessageId, APP), ds]]);
    setActiveSessionsRegistry(activeSessions);
    mocks.forkReturnValue = false;

    await handleCardAction(
      {
        operator: { open_id: OWNER },
        action: { option: repoDir, value: { key: 'repo_switch', root_id: ds.session.rootMessageId } },
        context: { open_message_id: 'om_repo_card_1' },
      } as any,
      {
        activeSessions,
        sessionReply: vi.fn(async () => 'om_card_reply'),
        lastRepoScan: new Map([[CHAT, [{ name: 'card-repo-fail', path: repoDir, type: 'repo', branch: 'main' }]]]),
      },
      APP,
    );

    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingAttachmentRefusals).toEqual(refusals);
  });
});

describe('Scenario 2: pendingRepo / auto_worktree / queuedActivation restart, recovery, rollback, and cleanup', () => {
  it('persists sanitized attachmentRefusals in picker & auto_worktree setup, survives restart, and delivers Codex RPC opening via auto_worktree commit', async () => {
    const repoDir = makeRepoDir('auto-wt-base');
    const taintedRefusal = {
      type: 'file',
      index: 1,
      reason: 'restricted',
      code: 234038,
      // Stray sensitive fields that must never survive persistence
      fileKey: 'file_secret_key_should_strip',
      name: 'secret-salary.xlsx',
      rawBody: 'TOP_SECRET_BODY',
    } as unknown as ResourceDownloadRefusal;
    const ds = makePendingDs({
      sessionId: 'sess-auto-wt-restart',
      rootId: 'om_auto_wt_restart',
      promptInjection: 'none',
      refusals: [taintedRefusal],
      workingDir: repoDir,
    });
    stagePendingRepoSetup(ds, { mode: 'auto_worktree', baseDir: repoDir, turnId: ds.session.rootMessageId });

    // Persisted setup and queued mirror only contain sanitized 4 fields
    const persistedSetup = ds.session.pendingRepoSetup!;
    expect(persistedSetup.attachmentRefusals).toEqual([{ type: 'file', index: 1, reason: 'restricted', code: 234038 }]);
    expect(ds.session.queuedAttachmentRefusals).toEqual([{ type: 'file', index: 1, reason: 'restricted', code: 234038 }]);
    expect(JSON.stringify(ds.session)).not.toContain('file_secret_key_should_strip');
    expect(JSON.stringify(ds.session)).not.toContain('secret-salary.xlsx');
    expect(JSON.stringify(ds.session)).not.toContain('TOP_SECRET_BODY');

    // Simulate daemon restart with empty volatile buffers
    const restored: DaemonSession = {
      ...ds,
      session: structuredClone(ds.session),
      pendingRepo: false,
      pendingPrompt: undefined,
      pendingCodexAppText: undefined,
      pendingAttachments: undefined,
      pendingAttachmentRefusals: undefined,
      pendingSender: undefined,
      initialStartPending: true,
    } as DaemonSession;
    mocks.sessions.set(restored.session.sessionId, restored.session);
    expect(restorePendingRepoRuntime(restored)).toBe(true);
    expect(restored.pendingAttachmentRefusals).toEqual([{ type: 'file', index: 1, reason: 'restricted', code: 234038 }]);
    expect(restored.pendingAttachmentRefusals).not.toBe(restored.session.pendingRepoSetup?.attachmentRefusals);

    // Run real auto_worktree commit after restart -> actual Codex RPC opening has refusal block & clears buffer
    const activeSessions = new Map([[sessionKey(restored.session.rootMessageId, APP), restored]]);
    setActiveSessionsRegistry(activeSessions);
    await runAutoWorktreeCommit({
      ds: restored,
      anchor: restored.session.rootMessageId,
      larkAppId: APP,
      baseDir: repoDir,
      title: restored.session.title,
      prompt: restored.pendingPrompt ?? '',
      operatorOpenId: OWNER,
      activeSessions,
      notify: async () => 'om_notify',
    });

    expect(mocks.forked).toHaveLength(1);
    const turn = renderCodexRpcTurn(mocks.forked[0]!.input);
    const refusalCtx = turn.params.additionalContext?.botmux_unavailable_attachments;
    expect(refusalCtx?.kind).toBe('untrusted');
    expect(refusalCtx?.value).toContain('[file 1:');
    expect(refusalCtx?.value).toContain('234038');
    expect(refusalCtx?.value).not.toContain('<unavailable_attachments');
    expect(restored.pendingAttachmentRefusals).toBeUndefined();
  });

  it('rolls back queuedAttachmentRefusals & pendingRepoSetup when stagePendingRepoSetup persistence fails, and clears on promoted queuedActivationPending restore', () => {
    const oldRefusals: ResourceDownloadRefusal[] = [{ type: 'image', index: 1, reason: 'external_group', code: 234009 }];
    const newRefusals: ResourceDownloadRefusal[] = [{ type: 'file', index: 2, reason: 'restricted', code: 234038 }];
    const ds = makePendingDs({ sessionId: 'sess-rollback', rootId: 'om_rollback', refusals: newRefusals });
    const oldSetup = { mode: 'picker' as const, prompt: 'OLD', attachmentRefusals: oldRefusals };
    ds.session.queued = false;
    ds.session.pendingRepoSetup = oldSetup;
    ds.session.queuedAttachmentRefusals = oldRefusals;

    mocks.updateSession.mockImplementationOnce(() => {
      throw new Error('sqlite write failed');
    });
    expect(() => stagePendingRepoSetup(ds, { mode: 'picker', turnId: 'om_new' })).toThrow('sqlite write failed');
    expect(ds.session.pendingRepoSetup).toBe(oldSetup);
    expect(ds.session.queuedAttachmentRefusals).toEqual(oldRefusals);

    // Promoted queuedActivationPending awaiting topic-start confirmation must clear volatile pendingAttachmentRefusals
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationInput = { content: 'promoted opening' };
    ds.session.pendingRepoSetup = { mode: 'picker', requiresConfirmation: true, prompt: '' };
    ds.pendingAttachmentRefusals = newRefusals;
    expect(restorePendingRepoRuntime(ds)).toBe(true);
    expect(ds.pendingAttachmentRefusals).toBeUndefined();

    // Backward compatibility: restored legacy setup without attachmentRefusals stays undefined
    const legacyDs = makePendingDs({ sessionId: 'sess-legacy', rootId: 'om_legacy' });
    legacyDs.session.pendingRepoSetup = { mode: 'picker', prompt: 'legacy prompt' };
    legacyDs.pendingAttachmentRefusals = newRefusals;
    expect(restorePendingRepoRuntime(legacyDs)).toBe(true);
    expect(legacyDs.pendingAttachmentRefusals).toBeUndefined();
  });

  it('cancellation fails closed on queuedAttachmentRefusals and clears them on retry', () => {
    const refusals: ResourceDownloadRefusal[] = [{ type: 'image', index: 1, reason: 'restricted', code: 234038 }];
    const ds = makePendingDs({ sessionId: 'sess-cancel', rootId: 'om_cancel', refusals });
    stagePendingRepoSetup(ds, { mode: 'picker', turnId: 'om_cancel' });
    expect(hasBufferedPendingOpening({
      ...ds,
      pendingPrompt: '',
      pendingCodexAppText: undefined,
      pendingAttachments: undefined,
      pendingAttachmentRefusals: refusals,
    } as DaemonSession)).toBe(true);

    // Persistence failure keeps a fail-closed tombstone and clears the volatile
    // buffers while retaining the stop marker for a retry.
    mocks.updateSession.mockImplementationOnce(() => {
      throw new Error('cancel write failed');
    });
    expect(commitPendingOpeningCancellation(ds, { expectedTurnId: 'om_cancel' })).toEqual({
      cancelled: false,
    });
    expect(ds.session.cancelledActivationTurnIds).toContain('om_cancel');
    expect(ds.pendingOpeningStop).toMatchObject({ turnId: 'om_cancel', committed: false });
    expect(ds.session.queuedAttachmentRefusals).toBeUndefined();
    expect(ds.session.pendingRepoSetup).toBeUndefined();
    expect(ds.pendingAttachmentRefusals).toBeUndefined();

    // Retrying completes the cancellation and leaves no refusal fields behind.
    const committed = commitPendingOpeningCancellation(ds, { expectedTurnId: 'om_cancel' });
    expect(committed).toEqual({ cancelled: true, turnId: 'om_cancel' });
    expect(ds.session.queuedAttachmentRefusals).toBeUndefined();
    expect(ds.session.pendingRepoSetup).toBeUndefined();
    expect(ds.pendingAttachmentRefusals).toBeUndefined();
  });

  it('stopped-opening tail promotion rebuilds full Codex RPC opening from openingSource.attachmentRefusals', async () => {
    const refusals: ResourceDownloadRefusal[] = [{ type: 'video', index: 1, reason: 'external_group', code: 234009 }];
    const ds = makePendingDs({
      sessionId: 'sess-tail-promo',
      rootId: 'om_tail_promo',
      promptInjection: 'none',
    });
    const head: QueuedActivationTailEntry = {
      id: 'tail-1',
      order: 1,
      turnId: 'om_m2_tail',
      userPrompt: 'M2 文字内容\n\n[video 1: unavailable due to Feishu external group policy (234009)]',
      cliInput: {
        content: 'old follow-up content',
        isFollowUp: true,
        codexAppInput: { text: 'M2 文字内容' },
      },
      openingSource: {
        codexAppText: 'M2 文字内容',
        attachments: [{ type: 'video', index: 2, path: '/tmp/v2.mp4', name: 'v2.mp4' }],
        attachmentRefusals: refusals,
        sender: { openId: OWNER, type: 'user', name: 'Tester' },
      },
    };

    const upgraded = await upgradeRestoredQueuedActivationHeadToOpening(ds, head);
    expect(upgraded).toBeDefined();
    const turn = renderCodexRpcTurn(upgraded);
    expect(turn.structured).toBe(true);
    const refusalCtx = turn.params.additionalContext?.botmux_unavailable_attachments;
    expect(refusalCtx?.kind).toBe('untrusted');
    expect(refusalCtx?.value).toContain('[video 1:');
    expect(refusalCtx?.value).toContain('234009');
    expect(refusalCtx?.value).not.toContain('<unavailable_attachments');
    expect(turn.params.additionalContext?.botmux_attachments?.value).toMatch(/<video n="2" path="\/tmp\/v2\.mp4"/);
  });

  it('queued session activation hydrates queuedAttachmentRefusals, and close clears durable queuedAttachmentRefusals', async () => {
    const repoDir = makeRepoDir('queued-activate-dir');
    const refusals: ResourceDownloadRefusal[] = [{ type: 'image', index: 1, reason: 'restricted', code: 234038 }];
    const ds = makePendingDs({
      sessionId: 'sess-queued-act',
      rootId: 'om_queued_act',
      refusals,
      workingDir: repoDir,
    });
    ds.pendingRepo = false;
    ds.session.queued = true;
    ds.session.queuedPrompt = ds.pendingPrompt;
    ds.session.queuedCodexAppText = ds.pendingCodexAppText;
    ds.session.queuedAttachmentRefusals = refusals;
    ds.pendingAttachmentRefusals = undefined; // Simulate fresh restart hydration from session row

    const activeSessions = new Map([[sessionKey(ds.session.rootMessageId, APP), ds]]);
    setActiveSessionsRegistry(activeSessions);

    const res = await activateQueuedSession(ds);
    expect(res.ok).toBe(true);
    expect(mocks.forked).toHaveLength(1);
    const turn = renderCodexRpcTurn(mocks.forked[0]!.input);
    expect(turn.params.additionalContext?.botmux_unavailable_attachments?.value).toContain('234038');

    // Close command clears queuedAttachmentRefusals on the durable row (both fresh close & idempotent re-close)
    const closingRow: Session = {
      ...structuredClone(ds.session),
      queuedAttachmentRefusals: refusals,
    };
    applySessionRowCommand(closingRow, { type: 'close' }, { now: new Date() });
    expect(closingRow.queuedAttachmentRefusals).toBeUndefined();

    const alreadyClosedRow: Session = {
      ...structuredClone(closingRow),
      status: 'closed',
      queuedAttachmentRefusals: refusals,
    };
    applySessionRowCommand(alreadyClosedRow, { type: 'close' }, { now: new Date() });
    expect(alreadyClosedRow.queuedAttachmentRefusals).toBeUndefined();
  });
});
