/**
 * Route-level regression guard for the **empty-start opening turn**.
 *
 * `/repo homelab`（或选仓卡 / 跳过 / mid-session 切仓）会在没有任何 buffered 用户
 * 输入时以 `forkWorker(ds, '', false)` 把 CLI 空启动：进程活着，但从没见过
 * `<botmux_routing>` / `<botmux_builtin_skills>` / `<identity>` 这套开场上下文
 * （只有 `buildNewTopicCliInput` 会产出它们）。
 *
 * 修复前，下一条真实业务消息只按「worker 活没活」判定，一律走
 * `buildFollowUpCliInput` / `buildReforkCliInput`，PR #477 的 opening routing +
 * built-in skill discovery 永久丢失。这里驱动**真实**路由 handler
 * （`handleThreadReply`）钉住：
 *
 *   - live worker 与 worker-null/refork 两条路都用 new-topic 开场构造首条业务输入；
 *   - 第二条消息回落成普通 follow-up，开场块不重复；
 *   - 空启动后重启（hasHistory:true + 持久标记）仍然生效，且不会错误 `--resume`；
 *   - 并发/紧邻两条首消息只有一个 opener；
 *   - botmux 控制命令 / CLI passthrough 不消费状态；
 *   - sender / mentions / attachments / quoted 侧车不丢；
 *   - prompt / off / global / dynamic 四种 skill 注入模式按**能力**断言；
 *   - 没有该标记的普通会话行为不回归。
 *
 * Run:  pnpm vitest run test/initial-user-turn-opening.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claimPromptContext, fingerprintPromptText, prefixOf } from '../src/services/prompt-context-store.js';
import { t } from '../src/i18n/index.js';

const mocks = vi.hoisted(() => {
  process.env.SESSION_DATA_DIR = `${process.env.TMPDIR ?? '/tmp'}/botmux-initial-turn-${process.pid}`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  return {
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_top'),
    getChatMode: vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p'),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    resolveSender: vi.fn(async (_appId: string, openId: string | undefined, senderType: string | undefined) => (
      openId
        ? {
            openId,
            type: senderType === 'app' || senderType === 'bot' ? 'bot' as const : 'user' as const,
            name: openId === 'ou_owner' ? '凡辞' : undefined,
            email: openId === 'ou_owner' ? 'owner@example.com' : undefined,
          }
        : undefined
    )),
    forkWorker: vi.fn(),
    sendWorkerInput: vi.fn(() => true),
    buildNewTopicCliInput: vi.fn(),
    registerOncallTurn: vi.fn(),
    updateSession: vi.fn(),
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') => ({
      sessionId: `sess-fake-${++seq}`,
      chatId,
      rootMessageId,
      title,
      status: 'active' as const,
      createdAt: new Date().toISOString(),
      chatType,
    })),
    listChatBotMembers: vi.fn(async () => [] as any[]),
    downloadResources: vi.fn(async () => ({ attachments: [] as any[], needLogin: false })),
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    replyMessage: mocks.replyMessage,
    sendMessage: mocks.sendMessage,
    getChatMode: mocks.getChatMode,
    getChatNameAndMode: mocks.getChatNameAndMode,
    listChatBotMembers: mocks.listChatBotMembers,
  };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return { ...actual, createSession: mocks.createSession, updateSession: mocks.updateSession };
});

vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});

// Only the network-facing attachment download is stubbed — every prompt builder
// (buildNewTopicCliInput / buildFollowUpCliInput / …) stays REAL so the
// assertions below observe the actual opening bytes.
vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  mocks.buildNewTopicCliInput.mockImplementation(actual.buildNewTopicCliInput);
  return {
    ...actual,
    buildNewTopicCliInput: (...args: any[]) => mocks.buildNewTopicCliInput(...args),
    downloadResources: (...args: any[]) => mocks.downloadResources(...args),
  };
});

vi.mock('../src/services/oncall-group-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/oncall-group-store.js');
  return {
    ...actual,
    OncallGroupStore: class extends actual.OncallGroupStore {
      registerTurn(...args: any[]) { return mocks.registerOncallTurn(...args); }
    },
  };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: (...args: any[]) => mocks.forkWorker(...args),
    sendWorkerInput: (...args: any[]) => mocks.sendWorkerInput(...args),
  };
});

// hook 注入的 preflight：默认 false（不影响现有 codex 测试），特定用例置 true。
const preflightMock = vi.fn(() => false);
vi.mock('../src/adapters/hook-installer.js', () => ({
  hasInstalledPromptHookCached: (...args: any[]) => preflightMock(...args),
  hasInstalledSessionRulesHookCached: () => false,
  // createAntigravityAdapter reads the shared install descriptor; the mock must
  // provide it because the adapter no longer carries an inline literal.
  ANTIGRAVITY_HOOK_INSTALL: { configPath: '~/.gemini/config/hooks.json', format: 'antigravity-hooks' },
}));

import { getBot, registerBot } from '../src/bot-registry.js';
import { sessionKey } from '../src/core/types.js';
import type { DaemonSession } from '../src/core/types.js';
import type { CliId } from '../src/adapters/cli/types.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { deleteRoleFile, deleteRoleMeta, writeRoleFile, writeRoleInjectMode } from '../src/core/role-resolver.js';
import { globalConfigPath, invalidateGlobalConfigCache } from '../src/global-config.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleThreadReply as handleThreadReply,
  __testOnly_computeCodexAppSteerable as computeCodexAppSteerable,
} from '../src/daemon.js';
import { commitRepoSelection } from '../src/im/lark/card-handler.js';
import { createCardClickTurnBinder } from '../src/services/card-click-turn-bind.js';
import { issueCardClickTurn } from '../src/services/card-click-turn.js';
import { cardClickTurnSecret } from '../src/services/card-click-turn-secret.js';

const APP = 'initial_turn_app';
const CHAT = 'oc_initial_turn_chat';
const OWNER = 'ou_owner';
const NOW = new Date().toISOString();

let home: string;

function writeGlobalConfig(obj: unknown): void {
  mkdirSync(dirname(globalConfigPath()), { recursive: true });
  writeFileSync(globalConfigPath(), JSON.stringify(obj));
  invalidateGlobalConfigCache();
}

function writeBots(entries: unknown[]): void {
  const p = join(home, 'bots.json');
  writeFileSync(p, JSON.stringify(entries));
  vi.stubEnv('BOTS_CONFIG', p);
}

function makeEventData(messageId: string, text: string, rootId?: string, extra?: {
  senderOpenId?: string;
  senderType?: string;
  mentions?: any[];
  parentId?: string;
}): any {
  return {
    sender: { sender_id: { open_id: extra?.senderOpenId ?? OWNER }, sender_type: extra?.senderType ?? 'user' },
    message: {
      message_id: messageId,
      root_id: rootId,
      parent_id: extra?.parentId,
      chat_id: CHAT,
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
      ...(extra?.mentions ? { mentions: extra.mentions } : {}),
    },
  };
}

function makeCtx(anchor: string, messageId: string, replyRootId?: string): any {
  return {
    chatId: CHAT,
    messageId,
    chatType: 'group' as const,
    scope: 'thread' as const,
    anchor,
    replyRootId: replyRootId ?? anchor,
    larkAppId: APP,
  };
}

/**
 * A session whose CLI was empty-started by the repo flow: the durable
 * `initialUserTurnPending` marker is set, everything else looks ordinary.
 */
function seedEmptyStarted(anchor: string, opts?: {
  live?: boolean;
  hasHistory?: boolean;
  cliId?: CliId;
  pending?: boolean;
  adoptedFrom?: string;
}): DaemonSession & { worker: any } {
  const send = vi.fn();
  const ds = {
    scope: 'thread',
    chatId: CHAT,
    chatType: 'group',
    larkAppId: APP,
    worker: opts?.live === false ? null : { killed: false, send },
    workerPort: null,
    workerToken: null,
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: opts?.hasHistory ?? false,
    ownerOpenId: OWNER,
    ...(opts?.adoptedFrom ? { adoptedFrom: opts.adoptedFrom } : {}),
    workingDir: '/tmp',
    session: {
      sessionId: 'sess-empty-' + Math.random().toString(36).slice(2),
      chatId: CHAT,
      rootMessageId: anchor,
      title: 'empty started',
      status: 'active',
      createdAt: NOW,
      larkAppId: APP,
      scope: 'thread',
      workingDir: '/tmp',
      ...(opts?.cliId ? { cliId: opts.cliId } : {}),
      ...(opts?.pending === false ? {} : { initialUserTurnPending: true }),
    },
  } as unknown as DaemonSession & { worker: any };
  activeSessions.set(sessionKey(anchor, APP), ds);
  return ds;
}

/** Payload the daemon handed to the live worker (via sendWorkerInput). */
function liveInputs(): Array<{ content: string; codexAppInput?: any }> {
  return mocks.sendWorkerInput.mock.calls.map(call => (call as any[])[1]);
}

/** Payload the daemon handed to a cold fork (via forkWorker). */
function forkInputs(): Array<{ content: string; codexAppInput?: any }> {
  return mocks.forkWorker.mock.calls.map(call => (call as any[])[1]);
}

/**
 * Capability-derived expectation for one CLI + resolved built-in skill
 * injection mode. Deliberately NOT a single literal-tag assertion: Claude-family
 * (`injectsSessionContext`) gets routing/identity via its own system prompt and
 * must NOT carry those blocks inline, while `skillsDir` CLIs branch per mode.
 */
function openingExpectations(cliId: CliId, mode: 'prompt' | 'off' | 'global') {
  const adapter = createCliAdapterSync(cliId);
  const inlineRouting = !adapter.injectsSessionContext;
  const builtinBlock = inlineRouting && !!adapter.skillsDir
    ? (mode === 'prompt' ? 'catalog' : mode === 'off' ? 'pointer' : 'none')
    : 'none';
  return { inlineRouting, builtinBlock };
}

describe('empty-started session — first real business turn must use the new-topic opening', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    preflightMock.mockReturnValue(false);
    // Production forkWorker has a strict boolean contract: false is reserved
    // for an unaccepted fork. Keep the default fixture on the successful path
    // so orchestration that reads the return value does not misclassify an
    // unconfigured vi.fn() (undefined) as a real rejection.
    mocks.forkWorker.mockReturnValue(true);
    home = mkdtempSync(join(tmpdir(), 'botmux-initial-turn-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('CODEX_HOME', '');
    invalidateGlobalConfigCache();
    mocks.replyMessage.mockResolvedValue('om_reply');
    mocks.sendMessage.mockResolvedValue('om_top');
    mocks.getChatMode.mockResolvedValue('group');
    mocks.getChatNameAndMode.mockResolvedValue({ name: null, mode: 'group' });
    mocks.sendWorkerInput.mockReturnValue(true);
    mocks.listChatBotMembers.mockResolvedValue([]);
    mocks.downloadResources.mockResolvedValue({ attachments: [], needLogin: false });
    activeSessions.clear();
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      // These cases tell the opening envelope from the follow-up one by the
      // follow-up's <botmux_reminder>, which only send delivery injects; codex
      // otherwise defaults to transcript (no reminder at all).
      replyDelivery: 'send',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];
    bot.botName = 'TestBot';
    bot.botOpenId = 'ou_selfbot';
  });

  afterEach(() => {
    deleteRoleFile(APP, CHAT);
    deleteRoleMeta(APP, CHAT);
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  it('/cli followed by a buffered /repo opening delivers routing and once role exactly once', async () => {
    const anchor = 'om_cli_buffered_repo_root';
    const ds = seedEmptyStarted(anchor, { live: false, pending: false });
    ds.pendingRepo = true;
    ds.pendingPrompt = 'Buffered first business task';
    ds.pendingTurnId = 'om_buffered_first_after_cli';
    writeRoleFile(APP, CHAT, 'ONCE_ROLE_MUST_NOT_REPEAT');
    writeRoleInjectMode(APP, CHAT, 'once');

    await handleThreadReply(makeEventData('om_buffered_select_cli', '/cli codex', anchor), makeCtx(anchor, 'om_buffered_select_cli'));
    expect(ds.session.initialUserTurnPending).toBe(true);
    await handleThreadReply(makeEventData('om_buffered_commit_repo', '/repo', anchor), makeCtx(anchor, 'om_buffered_commit_repo'));

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const opening = forkInputs()[0]!.content;
    expect(opening).toContain('Buffered first business task');
    expect(opening).toContain('<botmux_routing>');
    expect(opening).toContain('ONCE_ROLE_MUST_NOT_REPEAT');
    expect(ds.session.initialUserTurnPending).toBeUndefined();

    ds.worker = { killed: false, send: vi.fn() };
    await handleThreadReply(makeEventData('om_after_buffered_opening', 'plain follow-up', anchor), makeCtx(anchor, 'om_after_buffered_opening'));
    expect(liveInputs()).toHaveLength(1);
    expect(liveInputs()[0]!.content).toContain('<botmux_reminder>');
    expect(liveInputs()[0]!.content).not.toContain('<botmux_routing>');
    expect(liveInputs()[0]!.content).not.toContain('ONCE_ROLE_MUST_NOT_REPEAT');
  });

  it('/cli followed by repo-card commit also leaves a plain follow-up without repeating once role', async () => {
    const anchor = 'om_cli_card_repo_root';
    const ds = seedEmptyStarted(anchor, { live: false, pending: false });
    ds.pendingRepo = true;
    ds.pendingPrompt = 'Card buffered first task';
    ds.pendingTurnId = 'om_card_buffered_first_after_cli';
    writeRoleFile(APP, CHAT, 'CARD_ONCE_ROLE_MUST_NOT_REPEAT');
    writeRoleInjectMode(APP, CHAT, 'once');

    await handleThreadReply(makeEventData('om_card_select_cli', '/cli codex', anchor), makeCtx(anchor, 'om_card_select_cli'));
    await expect(commitRepoSelection({
      ds,
      rootId: anchor,
      larkAppId: APP,
      operatorOpenId: OWNER,
      activeSessions,
      sessionReply: async () => 'om_reply',
    }, '/tmp', 'tmp')).resolves.toBe(true);

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const opening = forkInputs()[0]!.content;
    expect(opening).toContain('<botmux_routing>');
    expect(opening).toContain('CARD_ONCE_ROLE_MUST_NOT_REPEAT');
    expect(ds.session.initialUserTurnPending).toBeUndefined();

    ds.worker = { killed: false, send: vi.fn() };
    await handleThreadReply(makeEventData('om_after_card_opening', 'card follow-up', anchor), makeCtx(anchor, 'om_after_card_opening'));
    expect(liveInputs()).toHaveLength(1);
    expect(liveInputs()[0]!.content).toContain('<botmux_reminder>');
    expect(liveInputs()[0]!.content).not.toContain('<botmux_routing>');
    expect(liveInputs()[0]!.content).not.toContain('CARD_ONCE_ROLE_MUST_NOT_REPEAT');
  });

  it('/cli followed by accepted card-click delivers one opening then a plain once-role-free follow-up', async () => {
    const anchor = 'om_cli_card_click_root';
    const ds = seedEmptyStarted(anchor, { live: false, pending: false });
    writeRoleFile(APP, CHAT, 'CLICK_ONCE_ROLE_MUST_NOT_REPEAT');
    writeRoleInjectMode(APP, CHAT, 'once');
    await handleThreadReply(makeEventData('om_click_select_cli', '/cli codex', anchor), makeCtx(anchor, 'om_click_select_cli'));

    const binder = createCardClickTurnBinder({
      activeSessions,
      dataDir: () => home,
      noteTurnReceived: async () => undefined,
      beginNewTurn: () => undefined,
      trustedCallerForInboundTurn: async (_app, openId) => ({
        requestUserOpenId: openId,
        requestLarkAppId: APP,
        senderType: 'user' as const,
      }),
    });
    const issued = issueCardClickTurn({
      secret: cardClickTurnSecret(home, APP),
      larkAppId: APP,
      prompt: 'Card click first task',
      sessionId: ds.session.sessionId,
      chatType: 'group',
      now: Date.now(),
      nonce: 'nonce-cli-first-card-opening',
    });
    if (!issued.ok) throw new Error(issued.error);
    const accepted = await binder.accept({
      larkAppId: APP,
      operatorOpenId: OWNER,
      payload: issued.payload,
      sig: issued.sig,
    });
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true);
    if (!accepted.ok) return;
    expect(await accepted.run()).toEqual({ ok: true, turnId: expect.any(String) });

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const opening = forkInputs()[0]!.content;
    expect(opening).toContain('<botmux_routing>');
    expect(opening).toContain('CLICK_ONCE_ROLE_MUST_NOT_REPEAT');
    expect(ds.session.initialUserTurnPending).toBeUndefined();

    ds.worker = { killed: false, send: vi.fn() };
    await handleThreadReply(makeEventData('om_after_click_opening', 'click follow-up', anchor), makeCtx(anchor, 'om_after_click_opening'));
    expect(liveInputs()).toHaveLength(1);
    expect(liveInputs()[0]!.content).toContain('<botmux_reminder>');
    expect(liveInputs()[0]!.content).not.toContain('<botmux_routing>');
    expect(liveInputs()[0]!.content).not.toContain('CLICK_ONCE_ROLE_MUST_NOT_REPEAT');
  });

  // ─── live worker ────────────────────────────────────────────────────────────

  it.each(['codex', 'antigravity', 'claude-code'] as const)(
    '/cli %s preserves the once-only role and opening context for the first business turn', async cliId => {
      const anchor = 'om_cli_selection_root';
      const ds = seedEmptyStarted(anchor, { live: false, pending: false });
      writeRoleFile(APP, CHAT, 'ROLE_FOR_FIRST_BUSINESS_TURN');
      writeRoleInjectMode(APP, CHAT, 'once');

      await handleThreadReply(makeEventData('om_select_cli', `/cli ${cliId}`, anchor), makeCtx(anchor, 'om_select_cli'));

      expect(ds.session.cliLaunchSnapshot?.cliId).toBe(cliId);
      expect(mocks.forkWorker).not.toHaveBeenCalled();
      expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
      expect.soft(mocks.updateSession).toHaveBeenCalledWith(expect.objectContaining({
        initialUserTurnPending: true,
        cliLaunchSnapshot: expect.objectContaining({ cliId }),
      }));

      await handleThreadReply(makeEventData('om_cli_first_task', 'Inspect this implementation', anchor), makeCtx(anchor, 'om_cli_first_task'));
      expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
      const opening = forkInputs()[0]!.content;
      expect(opening).toContain('ROLE_FOR_FIRST_BUSINESS_TURN');
      expect(opening).toContain('Inspect this implementation');
      expect(opening.includes('<botmux_routing>')).toBe(openingExpectations(cliId, 'prompt').inlineRouting);
      if (openingExpectations(cliId, 'prompt').builtinBlock === 'catalog') {
        expect(opening).toContain('<botmux_builtin_skills>');
      }
      expect(mocks.forkWorker.mock.calls[0]![2]).toMatchObject({ resume: false });
      expect(ds.session.initialUserTurnPending).toBeUndefined();

      ds.worker = { killed: false, send: vi.fn() };
      await handleThreadReply(makeEventData('om_cli_followup', 'Explain the result', anchor), makeCtx(anchor, 'om_cli_followup'));
      expect(liveInputs()).toHaveLength(1);
      expect(liveInputs()[0]!.content).not.toContain('ROLE_FOR_FIRST_BUSINESS_TURN');
      expect(liveInputs()[0]!.content).not.toContain('<botmux_routing>');
    },
  );

  it('preserves /cli opening across reselection, restore and a rejected first fork', async () => {
    const anchor = 'om_cli_restore_root';
    const ds = seedEmptyStarted(anchor, { live: false, pending: false });
    writeRoleFile(APP, CHAT, 'INITIAL_GROUP_ROLE');
    writeRoleInjectMode(APP, CHAT, 'once');
    await handleThreadReply(makeEventData('om_select_old', '/cli codex', anchor), makeCtx(anchor, 'om_select_old'));
    await handleThreadReply(makeEventData('om_select_new', '/cli antigravity', anchor), makeCtx(anchor, 'om_select_new'));

    const persisted = JSON.parse(JSON.stringify(ds.session));
    expect(persisted.initialUserTurnPending).toBe(true);
    expect(persisted.cliLaunchSnapshot.cliId).toBe('antigravity');
    const restored = { ...ds, session: persisted, worker: null, hasHistory: true };
    activeSessions.set(sessionKey(anchor, APP), restored);
    // A role edit before the first task must be resolved at delivery time.
    writeRoleFile(APP, CHAT, 'UPDATED_GROUP_ROLE');
    mocks.forkWorker.mockReturnValueOnce(false);
    await handleThreadReply(makeEventData('om_rejected_task', 'Inspect implementation', anchor), makeCtx(anchor, 'om_rejected_task'));
    expect(forkInputs()[0]!.content).toContain('UPDATED_GROUP_ROLE');
    expect(restored.session.initialUserTurnPending).toBe(true);
    expect(restored.session.lastCliInput).toBeUndefined();

    await handleThreadReply(makeEventData('om_retry_task', 'Retry inspection', anchor), makeCtx(anchor, 'om_retry_task'));
    expect(forkInputs()).toHaveLength(2);
    expect(forkInputs()[1]!.content).toContain('UPDATED_GROUP_ROLE');
    expect(forkInputs()[1]!.content).toContain('<botmux_routing>');
    expect(mocks.forkWorker.mock.calls[1]![2]).toMatchObject({ resume: false });
    expect(restored.session.initialUserTurnPending).toBeUndefined();
  });

  it('live worker: first business message opens with new-topic context, second is a plain follow-up', async () => {
    const anchor = 'om_live_root';
    const ds = seedEmptyStarted(anchor);

    await handleThreadReply(
      makeEventData('om_first', '帮我看看这个 bug', anchor),
      makeCtx(anchor, 'om_first'),
    );

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const opening = liveInputs()[0]!.content;
    expect(opening).toContain('<botmux_routing>');
    expect(opening).toContain('<identity>');
    expect(opening).toContain(`<session_id>${ds.session.sessionId}</session_id>`);
    expect(opening).toContain('<user_message>\n帮我看看这个 bug\n</user_message>');
    // New-topic openings never carry the follow-up reminder envelope.
    expect(opening).not.toContain('<botmux_reminder>');

    // One-shot: consumed + persisted.
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(mocks.updateSession).toHaveBeenCalledWith(ds.session);

    await handleThreadReply(
      makeEventData('om_second', '继续', anchor),
      makeCtx(anchor, 'om_second'),
    );

    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(2);
    const followUp = liveInputs()[1]!.content;
    expect(followUp).toContain('<botmux_reminder>');
    expect(followUp).not.toContain('<botmux_routing>');
    expect(followUp).not.toContain('<botmux_builtin_skills>');
    expect(followUp).not.toContain('<identity>');
  });

  it('live resumed legacy worker does not claim a managed lark-cli identity', async () => {
    const anchor = 'om_live_legacy_lark_root';
    const ds = seedEmptyStarted(anchor, { hasHistory: true });
    ds.initConfig = {
      type: 'init',
      sessionId: ds.session.sessionId,
      chatId: CHAT,
      rootMessageId: anchor,
      workingDir: '/tmp',
      cliId: 'codex',
      backendType: 'tmux',
      prompt: '',
      resume: true,
      larkAppId: APP,
      larkAppSecret: 's',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      larkToolBinding: false,
    };
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex',
      larkToolBinding: false,
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];

    await handleThreadReply(
      makeEventData('om_legacy_first', 'legacy opening', anchor),
      makeCtx(anchor, 'om_legacy_first'),
    );

    const opening = liveInputs()[0]!.content;
    expect(opening).not.toContain('<botmux_lark_tool>');
    expect(opening).toContain('<botmux_credentials>');
    expect(opening).not.toContain('启用按当前消息发起人身份注入授权');
  });

  it('live resumed Codex follow-up omits repeated <botmux_formatting> and <session_id> while keeping <botmux_reminder>', async () => {
    const anchor = 'om_live_resumed_emphasis_root';
    seedEmptyStarted(anchor, { hasHistory: true, pending: false, cliId: 'codex' });

    await handleThreadReply(
      makeEventData('om_live_resumed_emphasis', '继续', anchor),
      makeCtx(anchor, 'om_live_resumed_emphasis'),
    );

    const followUp = liveInputs()[0]!.content;
    expect(followUp).toContain('<botmux_reminder>');
    expect(followUp).not.toContain('<botmux_formatting>');
    expect(followUp).not.toContain('<session_id>');
    expect(followUp).not.toContain(t('ai.followup.feishu_safe_emphasis', undefined, 'zh'));
  });

  it('live resumed Claude hook omits repeated <botmux_formatting> in its sidecar while keeping location and reminder', async () => {
    const anchor = 'om_live_resumed_hook_emphasis_root';
    const ds = seedEmptyStarted(anchor, { hasHistory: true, pending: false, cliId: 'claude-code' });
    ds.session.backendType = 'tmux';
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];
    preflightMock.mockReturnValue(true);

    await handleThreadReply(
      makeEventData('om_live_resumed_hook_emphasis', '继续', anchor),
      makeCtx(anchor, 'om_live_resumed_hook_emphasis'),
    );

    const followUp = liveInputs()[0]!.content;
    // Host metadata rides the hook envelope; the composer keeps only the user text.
    expect(followUp).toBe('继续');
    const envelope = claimPromptContext(
      ds.session.sessionId,
      'om_live_resumed_hook_emphasis',
      fingerprintPromptText(followUp),
      prefixOf(followUp),
    );
    expect(envelope).toContain('<message_location message_id="om_live_resumed_hook_emphasis" placement="thread" root_message_id="om_live_resumed_hook_emphasis_root" />');
    expect(envelope).toContain('<botmux_reminder>');
    expect(envelope).not.toContain('<botmux_formatting>');
    expect(envelope).not.toContain(t('ai.followup.feishu_safe_emphasis', undefined, 'zh'));
  });

  it('live resumed transcript Claude hook omits same-chat <message_location>, <botmux_formatting>, and <botmux_reminder> from its sidecar', async () => {
    const anchor = 'om_live_resumed_transcript_hook_emphasis_root';
    const ds = seedEmptyStarted(anchor, { hasHistory: true, pending: false, cliId: 'claude-code' });
    ds.session.backendType = 'tmux';
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      replyDelivery: 'transcript',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];
    preflightMock.mockReturnValue(true);

    await handleThreadReply(
      makeEventData('om_live_resumed_transcript_hook_emphasis', '继续', anchor),
      makeCtx(anchor, 'om_live_resumed_transcript_hook_emphasis'),
    );

    const followUp = liveInputs()[0]!.content;
    // Host metadata rides the hook envelope; the composer keeps only the user text.
    expect(followUp).toBe('继续');
    const envelope = claimPromptContext(
      ds.session.sessionId,
      'om_live_resumed_transcript_hook_emphasis',
      fingerprintPromptText(followUp),
      prefixOf(followUp),
    );
    expect(envelope).toContain('<sender ');
    expect(envelope).not.toContain('<message_location');
    expect(envelope).not.toContain('<botmux_formatting>');
    expect(envelope).not.toContain('<botmux_reminder>');
    expect(envelope).not.toContain('botmux send');
    expect(envelope).not.toContain('BOTMUX_NOTHING_TO_SEND');
  });

  it('live worker: opening carries sender, mentions, available bots and attachments', async () => {
    const anchor = 'om_live_meta_root';
    seedEmptyStarted(anchor);
    mocks.listChatBotMembers.mockResolvedValue([
      { larkAppId: 'peer_app', name: 'peer', displayName: 'Peer Bot', openId: 'ou_peer_bot', mentionable: true },
    ]);
    mocks.downloadResources.mockResolvedValue({
      attachments: [{ type: 'image', path: '/tmp/shot.png', name: 'shot.png' }],
      needLogin: false,
    });

    const data = makeEventData('om_meta', '@_user_1 看下这个', anchor, {
      mentions: [{ key: '@_user_1', name: 'Peer', id: { open_id: 'ou_peer' } }],
    });
    await handleThreadReply(data, makeCtx(anchor, 'om_meta'));

    const opening = liveInputs()[0]!.content;
    // Opening shape (the regression) …
    expect(opening).toContain('<botmux_routing>');
    expect(opening).not.toContain('<botmux_reminder>');
    // … with every per-turn datum still threaded through.
    expect(opening).toContain('<sender type="user" open_id="ou_owner"');
    expect(opening).toContain('email="owner@example.com"');
    expect(opening).toContain('<mentions>');
    expect(opening).toContain('ou_peer');
    expect(opening).toContain('<available_bots');
    expect(opening).toContain('ou_peer_bot');
    expect(opening).toContain('/tmp/shot.png');
  });

  it('live worker: a quoted-reply hint stays in the opening user message', async () => {
    const anchor = 'om_live_quote_root';
    seedEmptyStarted(anchor);

    // parent_id != root_id ⇒ the router prepends the `botmux quoted` hint.
    const data = makeEventData('om_quoted', '按引用里的说明改', anchor, { parentId: 'om_quoted_target' });
    await handleThreadReply(data, makeCtx(anchor, 'om_quoted'));

    const opening = liveInputs()[0]!.content;
    expect(opening).toContain('<botmux_routing>');
    expect(opening).toContain('om_quoted_target');
    expect(opening).toContain('按引用里的说明改');
  });

  it('live worker: Codex App keeps its clean-input sidecar on the opening turn', async () => {
    const anchor = 'om_codex_app_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      codexAppCleanInput: true,
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    seedEmptyStarted(anchor, { cliId: 'codex-app' });

    const data = makeEventData('om_codex_app_msg', '接着上一条改', anchor, { parentId: 'om_codex_quote_target' });
    await handleThreadReply(data, makeCtx(anchor, 'om_codex_app_msg'));

    const payload = liveInputs()[0]!;
    // Visible user text stays exactly the Lark bytes; the quote hint and sender
    // ride the structured sidecar instead of polluting the message.
    expect(payload.codexAppInput?.text).toBe('接着上一条改');
    expect(payload.codexAppInput?.additionalContext?.botmux_message_context?.value)
      .toContain('om_codex_quote_target');
    expect(payload.codexAppInput?.additionalContext?.botmux_sender?.value)
      .toContain('ou_owner');
  });

  it('live worker: a plain human Codex App turn is admitted as steerable (R4-B1 production wiring, not hand-injected)', async () => {
    const anchor = 'om_steer_live_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    seedEmptyStarted(anchor, { cliId: 'codex-app' });

    await handleThreadReply(
      makeEventData('om_steer_live_msg', '第一条真实交互消息', anchor),
      makeCtx(anchor, 'om_steer_live_msg'),
    );

    // The daemon computes codexAppSteerable and passes it as sendWorkerInput's
    // 4th arg (opts) — this is the production path the worker init COPY depends
    // on. The test does NOT hand-inject the flag anywhere.
    const opts = mocks.sendWorkerInput.mock.calls[0]?.[3];
    expect(opts?.codexAppSteerable).toBe(true);
  });

  it('live worker: a foreign-bot @steer turn is steerable and the directive is not model content', async () => {
    const anchor = 'om_bot_steer_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    seedEmptyStarted(anchor, { cliId: 'codex-app' });

    await handleThreadReply(
      makeEventData('om_bot_steer_msg', '@steer\n改用新的 API 继续做', anchor, { senderType: 'bot' }),
      makeCtx(anchor, 'om_bot_steer_msg'),
    );

    const payload = liveInputs()[0]!;
    const opts = mocks.sendWorkerInput.mock.calls[0]?.[3];
    expect(opts?.codexAppSteerable).toBe(true);
    expect(payload.content).toContain('改用新的 API 继续做');
    expect(payload.content).not.toContain('@steer');
  });

  it('live worker: a plain foreign-bot @mention stays queued', async () => {
    const anchor = 'om_bot_queue_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    seedEmptyStarted(anchor, { cliId: 'codex-app' });

    await handleThreadReply(
      makeEventData('om_bot_queue_msg', '普通 bot-to-bot 消息', anchor, { senderType: 'bot' }),
      makeCtx(anchor, 'om_bot_queue_msg'),
    );

    const opts = mocks.sendWorkerInput.mock.calls[0]?.[3];
    expect(opts?.codexAppSteerable).toBeUndefined();
  });

  it('live worker: bot-to-bot serial switch OFF admits a plain foreign-bot message as steerable via production wiring', async () => {
    const anchor = 'om_b2b_off_steer_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      botToBotSerialInput: false,
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    expect(getBot(APP).config.botToBotSerialInput).toBe(false);
    seedEmptyStarted(anchor, { cliId: 'codex-app' });

    await handleThreadReply(
      makeEventData('om_b2b_off_steer_msg', '普通跨 Bot 协作消息，没有 steer 指令', anchor, { senderType: 'bot' }),
      makeCtx(anchor, 'om_b2b_off_steer_msg'),
    );

    // The daemon reads the per-bot tri-state (false) and passes
    // allowForeignBotSteer through the REAL call site; the test never injects
    // the flag. Forcing the call-site argument to false must bite this case.
    const opts = mocks.sendWorkerInput.mock.calls[0]?.[3];
    expect(opts?.codexAppSteerable).toBe(true);
  });

  it('live worker: per-group serial ON blocks the relaxed foreign-bot steer even when the bot-to-bot switch is OFF', async () => {
    const anchor = 'om_group_serial_b2b_off_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      botToBotSerialInput: false,
      groupSerialInput: { [CHAT]: true },
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    expect(getBot(APP).config.groupSerialInput?.[CHAT]).toBe(true);
    seedEmptyStarted(anchor, { cliId: 'codex-app' });

    await handleThreadReply(
      makeEventData('om_group_serial_b2b_off_msg', '群串行开启时的普通跨 Bot 消息', anchor, { senderType: 'bot' }),
      makeCtx(anchor, 'om_group_serial_b2b_off_msg'),
    );

    // The group FIFO rule overrides the relaxed bot-to-bot lane: the steer
    // authorization must not reach the Codex App runner.
    const opts = mocks.sendWorkerInput.mock.calls[0]?.[3];
    expect(opts?.codexAppSteerable).toBeUndefined();
  });

  it('live worker: per-group serial ON keeps an explicit steer foreign-bot message out of the steer lane', async () => {
    const anchor = 'om_group_serial_steer_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      groupSerialInput: { [CHAT]: true },
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    seedEmptyStarted(anchor, { cliId: 'codex-app' });

    await handleThreadReply(
      makeEventData('om_group_serial_steer_msg', '@steer\n群串行开启时显式插队也应排队', anchor, { senderType: 'bot' }),
      makeCtx(anchor, 'om_group_serial_steer_msg'),
    );

    const opts = mocks.sendWorkerInput.mock.calls[0]?.[3];
    expect(opts?.codexAppSteerable).toBeUndefined();
    // The directive is still parsed and stripped even though the queue wins.
    const payload = liveInputs()[0]!;
    expect(payload.content).toContain('群串行开启时显式插队也应排队');
    expect(payload.content).not.toContain('@steer');
  });

  it('worker-null refork: a plain human Codex App opening carries the frozen steerable flag on the fork payload (R4-B1)', async () => {
    const anchor = 'om_steer_cold_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    seedEmptyStarted(anchor, { live: false, hasHistory: true, cliId: 'codex-app' });

    await handleThreadReply(
      makeEventData('om_steer_cold_msg', '冷启后的第一条真实交互消息', anchor),
      makeCtx(anchor, 'om_steer_cold_msg'),
    );

    // The worker-null re-fork opening must carry the frozen steer authorization
    // on the CliTurnPayload handed to forkWorker (the gap codex flagged: the
    // production init path never set it, only the hand-injected test did).
    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const openingPayload = mocks.forkWorker.mock.calls[0]?.[1] as any;
    expect(openingPayload?.codexAppSteerable).toBe(true);
  });

  it('auto-create with no existing session: a plain human Codex App opening keeps the frozen steerable flag', async () => {
    // Regression for the PR #4762 group gate: the empty-session auto-create path
    // has ds === undefined and no active turn to queue behind, so the group-serial
    // gate must NOT force codexAppSteerable=false there (the inverted
    // `!ds || ...` condition did exactly that and dropped the opening flag).
    const anchor = 'om_autocreate_codex_app_root';
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'codex-app',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    }).resolvedAllowedUsers = [OWNER];
    // Deliberately do NOT seed activeSessions: handleThreadReply takes the
    // auto-create branch with no pre-existing DaemonSession.

    await handleThreadReply(
      makeEventData('om_autocreate_codex_app_msg', '新话题里的第一条真人消息', anchor),
      makeCtx(anchor, 'om_autocreate_codex_app_msg'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const openingPayload = mocks.forkWorker.mock.calls[0]?.[1] as any;
    expect(openingPayload?.codexAppSteerable).toBe(true);
  });

  // ─── worker-null / refork ───────────────────────────────────────────────────

  it('worker-null refork: opens with new-topic context and does NOT resume a never-used CLI', async () => {
    const anchor = 'om_refork_root';
    // hasHistory:true is exactly what restoreActiveSessions sets after a daemon
    // restart — the empty-start marker must still win over it.
    const ds = seedEmptyStarted(anchor, { live: false, hasHistory: true });

    await handleThreadReply(
      makeEventData('om_cold_first', '重启之后的第一条真实消息', anchor),
      makeCtx(anchor, 'om_cold_first'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const opening = forkInputs()[0]!.content;
    expect(opening).toContain('<botmux_routing>');
    expect(opening).toContain('<user_message>\n重启之后的第一条真实消息\n</user_message>');
    expect(opening).not.toContain('<botmux_reminder>');
    expect(mocks.forkWorker.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ resume: false, turnId: 'om_cold_first' }));
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('worker-null refork + auto hook: opening 轮写合法 sidecar（非 speculative follow-up reminder）', async () => {
    // 三审发现：opening 分支曾无条件先跑 buildReforkCliInput（有写 sidecar 的副作用），
    // 结果被 buildNewTopicCliInput 覆盖丢弃，但 sidecar 已写入 opening 的 turnId，
    // opening 的 hook 会领到这份没发出去的 speculative reminder → 双注入。
    // 修复后 opening 分支直接用 buildNewTopicCliInput。#794 后续后 opening 也走 hook
    // 注入：写的是**合法** opening sidecar（whiteboard/sender/mentions，无 follow-up
    // reminder），opening 内容只剩正文。本测试锁住：sidecar 是 opening envelope（claim
    // 回的内容不含 <botmux_reminder>），不是 speculative follow-up reminder。
    const anchor = 'om_hook_opening_root';
    const ds = seedEmptyStarted(anchor, { live: false, hasHistory: true, cliId: 'claude-code' });
    ds.session.backendType = 'tmux';
    // 切到 claude-code + auto hook + preflight 通过
    const bot = registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      oncallChats: [{ chatId: CHAT, workingDir: '/tmp' }],
    });
    bot.resolvedAllowedUsers = [OWNER];
    bot.botName = 'TestBot';
    bot.botOpenId = 'ou_selfbot';
    preflightMock.mockReturnValue(true);

    await handleThreadReply(
      makeEventData('om_hook_first', '第一条消息', anchor),
      makeCtx(anchor, 'om_hook_first'),
    );

    // opening 走 hook 模式：PTY 文本只剩正文，无 <user_message> 外壳 / reminder
    const opening = forkInputs()[0]!.content;
    expect(opening).toBe('第一条消息');
    expect(opening).not.toContain('<user_message>');
    expect(opening).not.toContain('<botmux_reminder>');
    // sidecar 是合法 opening envelope：claim 回的内容含 sender，不含 follow-up reminder
    // （若写的是 speculative buildReforkCliInput sidecar，envelope 会含 <botmux_reminder>）
    const envelope = claimPromptContext(ds.session.sessionId, 'om_hook_first', fingerprintPromptText(opening), prefixOf(opening));
    expect(envelope).toBeDefined();
    expect(envelope).toContain('<sender ');
    expect(envelope).not.toContain('<botmux_reminder>');
  });

  it('worker-null refork keeps --resume when a non-IM path already fed the CLI', async () => {
    // Scheduler / webhook trigger / doc comment can inject a turn into an
    // empty-started session without being a *user* turn, so the marker survives.
    // That CLI now has real history: the opening must not cold-spawn over it.
    const anchor = 'om_prior_input_root';
    const ds = seedEmptyStarted(anchor, { live: false, hasHistory: true });
    // Both mirrors, exactly as restoreActiveSessions / rememberLastCliInput leave them.
    ds.lastCliInput = '<user_message>\n定时任务的一轮\n</user_message>';
    ds.session.lastCliInput = ds.lastCliInput;

    await handleThreadReply(
      makeEventData('om_after_schedule', '人类的第一条消息', anchor),
      makeCtx(anchor, 'om_after_schedule'),
    );

    const opening = forkInputs()[0]!.content;
    expect(opening).toContain('<botmux_routing>');
    expect(mocks.forkWorker.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ resume: true, turnId: 'om_after_schedule' }));
  });

  it('worker-null refork without the marker keeps the ordinary resume follow-up path', async () => {
    const anchor = 'om_plain_refork_root';
    seedEmptyStarted(anchor, { live: false, hasHistory: true, pending: false });

    await handleThreadReply(
      makeEventData('om_plain_cold', '普通冷启回话', anchor),
      makeCtx(anchor, 'om_plain_cold'),
    );

    expect(mocks.forkWorker).toHaveBeenCalledTimes(1);
    const content = forkInputs()[0]!.content;
    expect(content).toContain('<botmux_reminder>');
    expect(content).not.toContain('<botmux_routing>');
    expect(mocks.forkWorker.mock.calls[0]?.[2]).toEqual(expect.objectContaining({ resume: true, turnId: 'om_plain_cold' }));
  });

  // ─── restart durability ─────────────────────────────────────────────────────

  it('survives a daemon restart: the marker lives on the persisted Session record', async () => {
    const anchor = 'om_restart_root';
    const ds = seedEmptyStarted(anchor, { live: false, hasHistory: true });
    // Simulate restore: a brand-new DaemonSession wrapper around the SAME
    // persisted Session object that was read back from disk.
    const persisted = JSON.parse(JSON.stringify(ds.session));
    expect(persisted.initialUserTurnPending).toBe(true);
    activeSessions.clear();

    const restored = {
      ...ds,
      worker: null,
      hasHistory: true,
      session: persisted,
    } as unknown as DaemonSession;
    activeSessions.set(sessionKey(anchor, APP), restored);

    await handleThreadReply(
      makeEventData('om_after_restart', '重启后第一条', anchor),
      makeCtx(anchor, 'om_after_restart'),
    );

    expect(forkInputs()[0]!.content).toContain('<botmux_routing>');
    expect(restored.session.initialUserTurnPending).toBeUndefined();
  });

  // ─── concurrency ────────────────────────────────────────────────────────────

  it('two back-to-back first messages produce exactly one opener', async () => {
    const anchor = 'om_race_root';
    seedEmptyStarted(anchor);

    await Promise.all([
      handleThreadReply(makeEventData('om_race_a', '第一条', anchor), makeCtx(anchor, 'om_race_a')),
      handleThreadReply(makeEventData('om_race_b', '第二条', anchor), makeCtx(anchor, 'om_race_b')),
    ]);

    const openings = liveInputs().filter(p => p.content.includes('<botmux_routing>'));
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(2);
    expect(openings).toHaveLength(1);
  });

  // ─── control traffic must not consume the state ─────────────────────────────

  it('a botmux daemon command does not consume the pending opening', async () => {
    const anchor = 'om_cmd_root';
    const ds = seedEmptyStarted(anchor);

    await handleThreadReply(
      makeEventData('om_status', '/status', anchor),
      makeCtx(anchor, 'om_status'),
    );

    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ds.session.initialUserTurnPending).toBe(true);

    await handleThreadReply(
      makeEventData('om_after_cmd', '现在才是真正的任务', anchor),
      makeCtx(anchor, 'om_after_cmd'),
    );
    expect(liveInputs()[0]!.content).toContain('<botmux_routing>');
  });

  it('a raw CLI passthrough command keeps its literal contract and does not consume the state', async () => {
    const anchor = 'om_passthrough_root';
    const ds = seedEmptyStarted(anchor);

    await handleThreadReply(
      makeEventData('om_model', '/model opus', anchor),
      makeCtx(anchor, 'om_model'),
    );

    // Literal command straight to the CLI — never wrapped in botmux XML.
    expect(ds.worker.send).toHaveBeenCalledWith({
      type: 'raw_input',
      content: '/model opus',
      turnId: 'om_model',
      turnCallerOpenId: 'ou_owner',
      trustedController: {
        senderType: 'user',
        requestLarkAppId: APP,
        requestUserOpenId: OWNER,
      },
    });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ds.session.initialUserTurnPending).toBe(true);
  });

  // ─── skill-injection modes, asserted by capability ──────────────────────────

  for (const mode of ['prompt', 'off', 'global'] as const) {
    for (const cliId of ['codex', 'claude-code'] as CliId[]) {
      it(`opening honours skillInjection=${mode} for ${cliId} (capability-derived)`, async () => {
        writeGlobalConfig({ skills: { builtinInjection: mode } });
        writeBots([{ larkAppId: APP, larkAppSecret: 's', cliId }]);
        const anchor = `om_mode_${mode}_${cliId}`;
        seedEmptyStarted(anchor, { cliId });

        await handleThreadReply(
          makeEventData(`${anchor}_msg`, '开工', anchor),
          makeCtx(anchor, `${anchor}_msg`),
        );

        const opening = liveInputs()[0]!.content;
        const { inlineRouting, builtinBlock } = openingExpectations(cliId, mode);

        if (inlineRouting) {
          expect(opening).toContain('<botmux_routing>');
          expect(opening).toContain('botmux send');
        } else {
          // dynamic / session-context CLI: routing + skills ride the CLI's own
          // native injection channel, so the turn must not duplicate them.
          expect(opening).not.toContain('<botmux_routing>');
          expect(opening).not.toContain('<botmux_builtin_skills>');
        }

        if (builtinBlock === 'catalog') {
          expect(opening).toContain('<botmux_builtin_skills>');
          expect(opening).toContain('botmux-send');
        } else if (builtinBlock === 'pointer') {
          expect(opening).toContain('<botmux_builtin_skills>');
          expect(opening).toContain('botmux --help');
          expect(opening).not.toContain('- botmux-send:');
        } else {
          expect(opening).not.toContain('<botmux_builtin_skills>');
        }
        // Always a real user turn, never an empty boilerplate opening — and
        // never the follow-up envelope (the single mode-independent tell that
        // this went through buildNewTopicCliInput, incl. for claude-family).
        expect(opening).toContain('<user_message>\n开工\n</user_message>');
        expect(opening).not.toContain('<botmux_reminder>');
      });
    }
  }

  // ─── adopt / bridge must never be touched ───────────────────────────────────

  it('adopt-bridge sessions never receive a botmux opening envelope', async () => {
    const anchor = 'om_adopt_root';
    const ds = seedEmptyStarted(anchor, { adoptedFrom: 'tmux:user-session' });

    await handleThreadReply(
      makeEventData('om_adopt_msg', '桥接会话的一条消息', anchor),
      makeCtx(anchor, 'om_adopt_msg'),
    );

    const content = liveInputs()[0]!.content;
    expect(content).not.toContain('<botmux_routing>');
    expect(content).not.toContain('<user_message>');
    expect(content).toContain('桥接会话的一条消息');
    // Bridge sessions must not consume (or even see) the marker.
    expect(ds.session.initialUserTurnPending).toBe(true);
  });

  // ─── failure handling ───────────────────────────────────────────────────────

  it.each([
    { label: 'live builder', live: true, failure: 'builder' as const },
    { label: 'live acknowledgement', live: true, failure: 'ack' as const },
    { label: 'cold builder', live: false, failure: 'builder' as const },
    { label: 'cold acknowledgement', live: false, failure: 'ack' as const },
  ])('$label failure returns the opening marker and the retry still opens', async ({ live, failure }) => {
    const anchor = `om_${live ? 'live' : 'cold'}_${failure}_failure_root`;
    const ds = seedEmptyStarted(anchor, { live });
    const expectedError = failure === 'builder' ? 'opening builder failure' : 'opening acknowledgement failure';
    if (failure === 'builder') {
      mocks.buildNewTopicCliInput.mockImplementationOnce(() => { throw new Error(expectedError); });
    } else {
      getBot(APP).config.oncallGroup = { chatIds: [CHAT] } as any;
      mocks.registerOncallTurn.mockImplementationOnce(() => { throw new Error(expectedError); });
    }

    await expect(handleThreadReply(
      makeEventData(`om_${live ? 'live' : 'cold'}_${failure}_first`, 'first task', anchor),
      makeCtx(anchor, `om_${live ? 'live' : 'cold'}_${failure}_first`),
    )).rejects.toThrow(expectedError);
    getBot(APP).config.oncallGroup = undefined;
    expect(mocks.forkWorker).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ds.session.initialUserTurnPending).toBe(true);

    await handleThreadReply(
      makeEventData(`om_${live ? 'live' : 'cold'}_${failure}_retry`, 'retry task', anchor),
      makeCtx(anchor, `om_${live ? 'live' : 'cold'}_${failure}_retry`),
    );
    const retry = live ? liveInputs()[0]!.content : forkInputs()[0]!.content;
    expect(retry).toContain('<botmux_routing>');
    expect(retry).toContain('retry task');
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('a rejected live send restores the pending opening for the next message', async () => {
    const anchor = 'om_reject_root';
    const ds = seedEmptyStarted(anchor);
    ds.currentTurnId = 'om_previous_accepted';
    mocks.sendWorkerInput.mockReturnValueOnce(false);

    await handleThreadReply(
      makeEventData('om_rejected', '这条会被 worker 拒绝', anchor),
      makeCtx(anchor, 'om_rejected'),
    );

    // The opening WAS built and offered …
    expect(liveInputs()[0]!.content).toContain('<botmux_routing>');
    // … but the worker refused it, so the one-shot state goes back.
    expect(ds.session.initialUserTurnPending).toBe(true);
    // The rejected turn never became authoritative. Keeping the previous
    // lineage lets its late nothing-to-send terminal still close the live card.
    expect(ds.currentTurnId).toBe('om_previous_accepted');

    await handleThreadReply(
      makeEventData('om_retry', '再试一次', anchor),
      makeCtx(anchor, 'om_retry'),
    );
    expect(liveInputs()[1]!.content).toContain('<botmux_routing>');
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(ds.currentTurnId).toBe('om_retry');
  });

  it('a throwing cold fork restores the pending opening', async () => {
    const anchor = 'om_fork_boom_root';
    const ds = seedEmptyStarted(anchor, { live: false, hasHistory: true });
    mocks.forkWorker.mockImplementationOnce(() => { throw new Error('fork boom'); });

    await expect(handleThreadReply(
      makeEventData('om_fork_boom', '冷启失败', anchor),
      makeCtx(anchor, 'om_fork_boom'),
    )).rejects.toThrow('fork boom');

    expect(forkInputs()[0]!.content).toContain('<botmux_routing>');
    expect(ds.session.initialUserTurnPending).toBe(true);
  });

  it('a rejected cold fork restores the pending opening without recording a phantom turn', async () => {
    const anchor = 'om_fork_reject_root';
    const ds = seedEmptyStarted(anchor, { live: false, hasHistory: true });
    mocks.forkWorker.mockReturnValueOnce(false);

    await handleThreadReply(
      makeEventData('om_fork_rejected', '冷启拒绝', anchor),
      makeCtx(anchor, 'om_fork_rejected'),
    );

    expect(forkInputs()[0]!.content).toContain('<botmux_routing>');
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(ds.lastCliInput ?? ds.session.lastCliInput).toBeFalsy();

    await handleThreadReply(
      makeEventData('om_fork_retry', '冷启重试', anchor),
      makeCtx(anchor, 'om_fork_retry'),
    );
    expect(forkInputs()[1]!.content).toContain('<botmux_routing>');
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(ds.currentTurnId).toBe('om_fork_retry');
  });

  // ─── regression: a FAILED delivery must not poison last* / --resume ──────────
  //
  // The refork branch decides `resume` from `hadPriorCliInput`, i.e. whether the
  // session already has a real `lastCliInput`. An empty-started CLI never took a
  // real turn, so lastCliInput is unset and the opening must COLD-SPAWN
  // (resume:false). The bug: rememberLastCliInput ran BEFORE forkWorker, so a
  // throwing fork left lastCliInput populated with an input that never launched;
  // the retry then read it as prior history and wrongly resumed. The fix records
  // last* only AFTER delivery is confirmed.

  it('after a throwing cold fork, the RETRY still cold-spawns (resume:false), not resume:true', async () => {
    const anchor = 'om_fork_boom_retry_root';
    const ds = seedEmptyStarted(anchor, { live: false, hasHistory: true });
    mocks.forkWorker.mockImplementationOnce(() => { throw new Error('fork boom'); });

    await expect(handleThreadReply(
      makeEventData('om_boom_first', '冷启失败的第一条', anchor),
      makeCtx(anchor, 'om_boom_first'),
    )).rejects.toThrow('fork boom');

    // The failed attempt must NOT have recorded a phantom prior input …
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(ds.lastCliInput ?? ds.session.lastCliInput).toBeFalsy();

    // … so the retry re-opens AND cold-spawns (never --resume a never-run CLI).
    await handleThreadReply(
      makeEventData('om_boom_retry', '重试', anchor),
      makeCtx(anchor, 'om_boom_retry'),
    );
    const retryInput = forkInputs()[forkInputs().length - 1]!;
    expect(retryInput.content).toContain('<botmux_routing>');
    expect(mocks.forkWorker.mock.calls[mocks.forkWorker.mock.calls.length - 1]?.[2])
      .toEqual(expect.objectContaining({ resume: false, turnId: 'om_boom_retry' }));
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('a rejected live send that loses its worker still cold-spawns on the refork retry (resume:false)', async () => {
    // live worker rejects the opening (returns false) → marker restored. The
    // worker then dies before the next message, so the retry hits the
    // worker-null refork branch — which must still see no prior CLI input and
    // cold-spawn, not resume the empty CLI.
    const anchor = 'om_reject_then_dead_root';
    const ds = seedEmptyStarted(anchor, { hasHistory: true });
    mocks.sendWorkerInput.mockReturnValueOnce(false);

    await handleThreadReply(
      makeEventData('om_live_reject', '被拒的第一条', anchor),
      makeCtx(anchor, 'om_live_reject'),
    );
    // Offered as an opening, refused, marker returned, no phantom prior input.
    expect(liveInputs()[0]!.content).toContain('<botmux_routing>');
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(ds.lastCliInput ?? ds.session.lastCliInput).toBeFalsy();

    // Worker dies; next message re-forks cold.
    ds.worker = null;
    await handleThreadReply(
      makeEventData('om_after_death', '重试', anchor),
      makeCtx(anchor, 'om_after_death'),
    );
    const retryInput = forkInputs()[forkInputs().length - 1]!;
    expect(retryInput.content).toContain('<botmux_routing>');
    expect(mocks.forkWorker.mock.calls[mocks.forkWorker.mock.calls.length - 1]?.[2])
      .toEqual(expect.objectContaining({ resume: false, turnId: 'om_after_death' }));
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });
});

describe('computeCodexAppSteerable — fail-closed positive-human gate (R7-B1)', () => {
  const humanFacts = {
    humanSender: true,
    adopted: false,
    isForeignBot: false,
    isBotSenderType: false,
    explicitBotSteer: false,
    substituteTrigger: false,
    controlRewrite: false,
    messageListener: false,
    vcMeetingReceiver: false,
    vcMeetingImTurnOrigin: false,
    crossChatFollowUp: false,
  };

  it('authorizes ONLY a positive human sender with no special semantics', () => {
    expect(computeCodexAppSteerable({ ...humanFacts })).toBe(true);
  });

  it('is fail-closed: NO humanSender ⇒ serial even when every exclusion is absent (the fail-open root)', () => {
    // The bug codex caught: excluding a list of known non-human sources is not
    // enough — an un-enumerated non-user source (humanSender:false) must still be
    // denied. This is the core positive-assert guarantee.
    expect(computeCodexAppSteerable({ ...humanFacts, humanSender: false })).toBe(false);
  });

  it('each special-source fact independently forces serial', () => {
    for (const key of [
      'adopted', 'isForeignBot', 'isBotSenderType', 'substituteTrigger',
      'controlRewrite', 'messageListener', 'vcMeetingReceiver', 'vcMeetingImTurnOrigin', 'crossChatFollowUp',
    ] as const) {
      expect(computeCodexAppSteerable({ ...humanFacts, [key]: true })).toBe(false);
    }
  });

  it('a known peer bot (isForeignBot true / humanSender false) stays serial even if sender_type looked user-like', () => {
    // The known-peer fallback: an anomalous sender_type from a known peer must
    // NOT be authorized. Both the humanSender=false and isForeignBot=true facts
    // (which the daemon derives via isKnownPeerBot) independently deny it.
    expect(computeCodexAppSteerable({
      ...humanFacts, humanSender: false, isForeignBot: true,
    })).toBe(false);
  });

  it('authorizes a known peer bot only when it carries an explicit @steer directive', () => {
    const botFacts = {
      ...humanFacts,
      humanSender: false,
      isForeignBot: true,
      isBotSenderType: true,
    };
    expect(computeCodexAppSteerable({ ...botFacts })).toBe(false);
    expect(computeCodexAppSteerable({ ...botFacts, explicitBotSteer: true })).toBe(true);
  });

  it('keeps every special control lane serial even for explicit bot @steer', () => {
    const botFacts = {
      ...humanFacts,
      humanSender: false,
      isForeignBot: true,
      isBotSenderType: true,
      explicitBotSteer: true,
    };
    for (const key of [
      'adopted', 'substituteTrigger', 'controlRewrite', 'messageListener',
      'vcMeetingReceiver', 'vcMeetingImTurnOrigin',
    ] as const) {
      expect(computeCodexAppSteerable({ ...botFacts, [key]: true })).toBe(false);
    }
  });
});
