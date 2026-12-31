/**
 * Real daemon inbound entry-point regression tests for Feishu resource download
 * refusals (`234009` external group, `234038` restricted/confidential mode).
 *
 * Drives REAL `handleNewTopic` and `handleThreadReply` -> REAL `downloadResources`
 * -> REAL `downloadMessageResource` -> REAL `@larksuiteoapi/node-sdk` Client
 * against a local synthetic HTTP server returning one-shot streamed HTTP 400
 * JSON errors. Never mocks `downloadResources` or `downloadMessageResource`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { Client } from '@larksuiteoapi/node-sdk';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/botmux-download-refusal-daemon-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  let seq = 0;
  const sessions = new Map<string, any>();
  return {
    dataDir,
    sessions,
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_top'),
    addReaction: vi.fn(async () => 'reaction_ok'),
    getChatMode: vi.fn(async () => 'group' as const),
    getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
    resolveSender: vi.fn(async (_appId: string, openId: string | undefined) => (
      openId ? { openId, type: 'user' as const } : undefined
    )),
    createSession: vi.fn((chatId: string, rootMessageId: string, title: string, chatType?: 'group' | 'p2p') => {
      const session: Record<string, unknown> = {
        sessionId: `sess-refusal-${++seq}`,
        chatId,
        rootMessageId,
        title,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        chatType,
        ...(mocks.nextSessionPromptInjection ? { promptInjection: mocks.nextSessionPromptInjection } : {}),
      };
      sessions.set(session.sessionId as string, session);
      return session;
    }),
    createSessionWithOwnedMutation: vi.fn((input: any, mutate: (fresh: Map<string, any>, draft: any) => unknown) => {
      const draft: Record<string, unknown> = {
        sessionId: `sess-refusal-${++seq}`,
        chatId: input.chatId,
        rootMessageId: input.rootMessageId,
        title: input.title,
        status: 'active' as const,
        createdAt: new Date().toISOString(),
        chatType: input.chatType,
      };
      const rows = new Map(input.ownedSessionIds.map((id: string) => [id, structuredClone(sessions.get(id))]));
      const result = mutate(rows, draft);
      for (const [id, session] of rows) sessions.set(id, session);
      sessions.set(draft.sessionId as string, draft);
      return { session: draft, result, rows };
    }),
    mutateOwnedSessionsAtomically: vi.fn((ids: string[], mutate: (fresh: Map<string, any>) => unknown) => {
      const fresh = new Map(ids.map(id => [id, structuredClone(sessions.get(id))]));
      const result = mutate(fresh);
      for (const [id, session] of fresh) sessions.set(id, session);
      return { result, rows: fresh };
    }),
    listThreadMessages: vi.fn(async () => [] as any[]),
    listChatMessages: vi.fn(async () => [] as any[]),
    nextSessionPromptInjection: undefined as 'default' | 'none' | undefined,
    updateSession: vi.fn((session: any) => { sessions.set(session.sessionId, session); }),
    getSession: vi.fn((sessionId: string) => sessions.get(sessionId)),
    listSessionsStrict: vi.fn(() => [...sessions.values()]),
    closeSession: vi.fn((sessionId: string) => {
      const session = sessions.get(sessionId);
      if (session) session.status = 'closed';
    }),
    forkWorker: vi.fn(),
    sendWorkerInput: vi.fn(() => true),
    scanMultipleProjects: vi.fn(() => [] as any[]),
    getAvailableBots: vi.fn(async () => [] as any[]),
    offerResourceDownloadAuthorization: vi.fn(async () => 'delivered' as const),
    resolveUserToken: vi.fn(async () => null),
    resolveUserTokenWithScopes: vi.fn(async () => null),
  };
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
    addReaction: mocks.addReaction,
    getChatMode: mocks.getChatMode,
    getChatNameAndMode: mocks.getChatNameAndMode,
    listThreadMessages: mocks.listThreadMessages,
    listChatMessages: mocks.listChatMessages,
  };
});

vi.mock('../src/utils/user-token.js', async () => {
  const actual = await vi.importActual<any>('../src/utils/user-token.js');
  return {
    ...actual,
    resolveUserToken: mocks.resolveUserToken,
    resolveUserTokenWithScopes: mocks.resolveUserTokenWithScopes,
  };
});

vi.mock('../src/core/resource-download-authorization.js', async () => {
  const actual = await vi.importActual<any>('../src/core/resource-download-authorization.js');
  return {
    ...actual,
    offerResourceDownloadAuthorization: mocks.offerResourceDownloadAuthorization,
  };
});

vi.mock('../src/services/session-store.js', async () => {
  const actual = await vi.importActual<any>('../src/services/session-store.js');
  return {
    ...actual,
    createSession: mocks.createSession,
    createSessionWithOwnedMutation: mocks.createSessionWithOwnedMutation,
    updateSession: mocks.updateSession,
    getSession: mocks.getSession,
    getOwnedSession: mocks.getSession,
    listSessionsStrict: mocks.listSessionsStrict,
    mutateOwnedSessionsAtomically: mocks.mutateOwnedSessionsAtomically,
    closeSession: mocks.closeSession,
  };
});

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: mocks.forkWorker,
    sendWorkerInput: mocks.sendWorkerInput,
  };
});

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    getAvailableBots: mocks.getAvailableBots,
  };
});

vi.mock('../src/services/project-scanner.js', async () => {
  const actual = await vi.importActual<any>('../src/services/project-scanner.js');
  return { ...actual, scanMultipleProjects: mocks.scanMultipleProjects };
});

vi.mock('../src/im/lark/identity-cache.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/identity-cache.js');
  return { ...actual, resolveSender: (...args: any[]) => mocks.resolveSender(...args) };
});

import { getBot, registerBot } from '../src/bot-registry.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_driveCrossPrincipalInterruptions as driveCrossPrincipalInterruptions,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
} from '../src/daemon.js';
import { buildCodexAppTurnStartParams, parseCodexVersion } from '../src/adapters/cli/codex-app-turn.js';
import {
  downloadResources,
  formatAttachmentRefusalsHint,
  formatAttachmentRefusalsNotice,
  formatAttachmentsHint,
} from '../src/core/session-manager.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { createSuperAgentService } from '../src/core/superagent/service.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';

const APP = 'cli_dl_refusal_daemon';
const BOT_OPEN_ID = 'ou_dl_refusal_bot';
const CHAT = 'oc_dl_refusal_chat';
const OWNER = 'ou_dl_refusal_owner';
const PEER_BOT = 'ou_dl_refusal_peer_bot';
const PNG_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

type ResourceResponder = (
  req: IncomingMessage,
  res: ServerResponse,
  info: { messageId: string; fileKey: string; type: string },
) => void;

const servers: Array<() => Promise<void>> = [];
const forkedInputs: Array<{ ds: any; input: any }> = [];
const sentInputs: Array<{ ds: any; input: any }> = [];

async function startFixtureBot(
  onResource: ResourceResponder,
  lang: 'zh' | 'en' = 'zh',
  botOverrides: Record<string, unknown> = {},
) {
  const server = createServer((req, res) => {
    if (req.url?.includes('/auth/')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 0, tenant_access_token: 'test-app-token', expire: 7200 }));
      return;
    }
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const match = /\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(parsedUrl.pathname);
    if (!match) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 404, msg: 'not found' }));
      return;
    }
    onResource(req, res, {
      messageId: decodeURIComponent(match[1]),
      fileKey: decodeURIComponent(match[2]),
      type: parsedUrl.searchParams.get('type') ?? '',
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const noop = () => {};
  const realClient = new Client({
    appId: APP,
    appSecret: 'test-only-secret',
    domain: `http://127.0.0.1:${address.port}`,
    logger: { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop },
  });
  const bot = registerBot({
    larkAppId: APP,
    larkAppSecret: 'test-only-secret',
    cliId: 'claude-code',
    allowedUsers: [OWNER],
    defaultWorkingDir: '/tmp',
    disableStreamingCard: true,
    lang,
    ...botOverrides,
  } as any);
  mocks.nextSessionPromptInjection = bot.config.promptInjection;
  bot.client = realClient;
  bot.resolvedAllowedUsers = [OWNER];
  bot.botOpenId = BOT_OPEN_ID;

  servers.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  });
}

function postEventWithImageAndSibling(
  messageId: string,
  text: string,
  imageKeys: string[],
  rootId?: string,
  sender: Record<string, unknown> = { sender_id: { open_id: OWNER }, sender_type: 'user' },
): any {
  const rows: any[][] = [[{ tag: 'text', text }]];
  for (const imageKey of imageKeys) {
    rows.push([{ tag: 'img', image_key: imageKey }]);
  }
  return {
    sender,
    message: {
      message_id: messageId,
      ...(rootId ? { root_id: rootId } : {}),
      chat_id: CHAT,
      chat_type: 'group',
      message_type: 'post',
      content: JSON.stringify({ zh_cn: { title: '', content: rows } }),
      create_time: String(Date.now()),
    },
  };
}

function ctxFor(messageId: string, anchor = messageId): any {
  return {
    chatId: CHAT,
    messageId,
    chatType: 'group' as const,
    scope: 'thread' as const,
    anchor,
    larkAppId: APP,
  };
}

function replyTexts(): string[] {
  return mocks.replyMessage.mock.calls.map((call: any[]) => String(call[2] ?? ''));
}

beforeEach(() => {
  vi.clearAllMocks();
  mkdirSync(mocks.dataDir, { recursive: true });
  mocks.sessions.clear();
  mocks.nextSessionPromptInjection = undefined;
  activeSessions.clear();
  setActiveSessionsRegistry(activeSessions);
  forkedInputs.length = 0;
  sentInputs.length = 0;
  mocks.replyMessage.mockResolvedValue('om_reply');
  mocks.sendMessage.mockResolvedValue('om_top');
  mocks.addReaction.mockResolvedValue('reaction_ok');
  mocks.scanMultipleProjects.mockReturnValue([]);
  mocks.getAvailableBots.mockResolvedValue([]);
  mocks.offerResourceDownloadAuthorization.mockResolvedValue('delivered');
  mocks.resolveUserToken.mockResolvedValue(null);
  mocks.resolveUserTokenWithScopes.mockResolvedValue(null);
  mocks.forkWorker.mockImplementation((ds: any, input: unknown, opts?: any, admissionOpts?: any) => {
    const worker = new EventEmitter() as any;
    worker.killed = false;
    worker.send = vi.fn();
    worker.kill = vi.fn();
    worker.pid = 4242;
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    ds.worker = worker;
    ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
    ds.session.workerGeneration = ds.workerGeneration;
    opts?.onWorkerGenerationReserved?.(ds.workerGeneration);
    ds.session.backendType ??= 'tmux';
    try {
      const cfg = getBot(ds.larkAppId).config;
      ds.initConfig = {
        cliId: cfg.cliId,
        backendType: ds.session.backendType,
        codexRpcInput: cfg.codexRpcInput,
        promptInjection: ds.session.promptInjection ?? cfg.promptInjection,
      };
    } catch { /* test bot not registered */ }
    ds.initialStartPending = false;
    admissionOpts?.onAdmission?.('accepted');
    forkedInputs.push({ ds, input });
    return true;
  });
  mocks.sendWorkerInput.mockImplementation((ds: any, input: unknown) => {
    sentInputs.push({ ds, input });
    return true;
  });
});

afterEach(async () => {
  setActiveSessionsRegistry(undefined);
  await Promise.all(servers.splice(0).map(close => close()));
  await rm(mocks.dataDir, { recursive: true, force: true }).catch(() => undefined);
});

describe('daemon inbound download refusal (handleNewTopic & handleThreadReply)', () => {
  it.each([
    [234009, 'Lack of necessary permissions.', 'external_group'],
    [234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
  ] as const)(
    'handleNewTopic + handleThreadReply explain code %i without /login, keep text & available attachment, and inform CLI',
    async (code, msg, reason) => {
      await startFixtureBot((_req, res, { fileKey }) => {
        if (fileKey === 'img_refused') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code, msg }));
          return;
        }
        res.writeHead(200, { 'content-type': 'image/gif' });
        res.end(PNG_BYTES);
      });

      // 1) New topic with text + refused image + available image
      const rootId = `om_root_${code}`;
      await handleNewTopic(
        postEventWithImageAndSibling(rootId, '请先分析这段报错日志', ['img_refused', 'img_ok']),
        ctxFor(rootId),
      );

      expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
      expect(mocks.resolveUserTokenWithScopes).not.toHaveBeenCalled();
      const firstReplies = replyTexts();
      expect(firstReplies.some(text => text.includes('/login'))).toBe(false);
      if (reason === 'external_group') {
        expect(firstReplies.some(text => text.includes('外部群'))).toBe(true);
      } else {
        expect(firstReplies.some(text => /保密|防泄密|限制/.test(text))).toBe(true);
        expect(firstReplies.some(text => /粘贴|复制|截屏|重发/.test(text))).toBe(false);
      }
      expect(forkedInputs).toHaveLength(1);
      const openingPrompt = String(forkedInputs[0]!.input?.content ?? forkedInputs[0]!.input ?? '');
      expect(openingPrompt).toContain('请先分析这段报错日志');
      expect(openingPrompt).toContain('<unavailable_attachments');
      expect(openingPrompt).toContain(`<image n="1" reason="${reason}" code="${code}">`);
      // Available sibling image keeps its original per-type ordinal 2 (no collision with refused n="1").
      expect(openingPrompt).toMatch(/<image n="2" path="[^"]+img_ok[^"]+"/);
      expect(openingPrompt).not.toMatch(/<image n="1" path=/);
      const downloadedOk = forkedInputs[0]!.ds.pendingAttachments
        ?? forkedInputs[0]!.ds.session?.lastAttachments;
      // Available sibling image was still downloaded and attached to the prompt.
      const pathMatch = /<image n="2" path="([^"]+img_ok[^"]+)"/.exec(openingPrompt);
      expect(pathMatch?.[1]).toBeTruthy();
      expect(await readFile(pathMatch![1]!)).toEqual(PNG_BYTES);
      void downloadedOk;

      // 2) Thread follow-up in the same active session
      mocks.replyMessage.mockClear();
      const replyId = `om_reply_${code}`;
      await handleThreadReply(
        postEventWithImageAndSibling(replyId, '补充第二轮排查信息', ['img_refused', 'img_ok'], rootId),
        ctxFor(replyId, rootId),
      );

      expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
      expect(mocks.resolveUserTokenWithScopes).not.toHaveBeenCalled();
      const followUpReplies = replyTexts();
      expect(followUpReplies.some(text => text.includes('/login'))).toBe(false);
      if (reason === 'external_group') {
        expect(followUpReplies.some(text => text.includes('外部群'))).toBe(true);
      } else {
        expect(followUpReplies.some(text => /保密|防泄密|限制/.test(text))).toBe(true);
        expect(followUpReplies.some(text => /粘贴|复制|截屏|重发/.test(text))).toBe(false);
      }
      expect(sentInputs).toHaveLength(1);
      const followUpPrompt = String(sentInputs[0]!.input?.content ?? sentInputs[0]!.input ?? '');
      expect(followUpPrompt).toContain('补充第二轮排查信息');
      expect(followUpPrompt).toContain('<unavailable_attachments');
      expect(followUpPrompt).toContain(`<image n="1" reason="${reason}" code="${code}">`);
      expect(followUpPrompt).toMatch(/<image n="2" path="[^"]+img_ok[^"]+"/);
      expect(followUpPrompt).not.toMatch(/<image n="1" path=/);
    },
  );

  it('suppresses refusal chat reply for silent message listeners while still informing CLI', async () => {
    await startFixtureBot((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 234038,
        msg: 'Do not allow downloading of message resources in restricted mode.',
      }));
    });

    const msgId = 'om_silent_restricted';
    await handleNewTopic(
      postEventWithImageAndSibling(msgId, '后台监听捕获到消息', ['img_refused']),
      {
        ...ctxFor(msgId, msgId),
        messageListener: {
          name: 'silent-audit',
          prompt: '记录消息摘要',
          replyMode: 'none',
          workingDir: '/tmp',
          sourceMessageId: msgId,
          senderType: 'user',
          senderOpenId: OWNER,
          msgType: 'post',
          messageText: '后台监听捕获到消息',
          execution: { taskId: 'task_silent', runId: 'run_1' },
        },
      },
    );

    expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
    expect(mocks.replyMessage).not.toHaveBeenCalled();
    expect(forkedInputs).toHaveLength(1);
    const openingPrompt = String(forkedInputs[0]!.input?.content ?? forkedInputs[0]!.input ?? '');
    expect(openingPrompt).toContain('后台监听捕获到消息');
    expect(openingPrompt).toContain('<unavailable_attachments');
    expect(openingPrompt).toContain('reason="restricted"');
  });

  it('negative control: genuine 403 auth failure still triggers OAuth authorization offer without refusal notice', async () => {
    await startFixtureBot((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 234002, msg: 'unauthorized' }));
    });

    const msgId = 'om_genuine_auth';
    await handleNewTopic(
      postEventWithImageAndSibling(msgId, '请看这张截图', ['img_need_auth']),
      ctxFor(msgId),
    );

    expect(mocks.offerResourceDownloadAuthorization).toHaveBeenCalledTimes(1);
    expect(replyTexts()).toEqual([]);
    expect(forkedInputs).toHaveLength(1);
    const openingPrompt = String(forkedInputs[0]!.input?.content ?? forkedInputs[0]!.input ?? '');
    expect(openingPrompt).toContain('请看这张截图');
    expect(openingPrompt).not.toContain('<unavailable_attachments');
  });

  it('does not offer human OAuth or login text when a bot sender image download fails', async () => {
    await startFixtureBot((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 234002, msg: 'cross-app resource denied' }));
    }, 'zh', { allowedChatGroups: [CHAT] });

    const botSender = {
      sender_id: { open_id: PEER_BOT, app_id: 'cli_dl_refusal_peer' },
      sender_type: 'app',
    };
    const rootId = 'om_bot_sender_root';
    await handleNewTopic(
      postEventWithImageAndSibling(rootId, '机器人卡片正文', ['img_bot_cross_app'], undefined, botSender),
      ctxFor(rootId),
    );

    expect(mocks.resolveUserTokenWithScopes).not.toHaveBeenCalled();
    expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
    expect(replyTexts()).toEqual([]);
    expect(forkedInputs).toHaveLength(1);
    const openingPrompt = String(forkedInputs[0]!.input?.content ?? forkedInputs[0]!.input ?? '');
    expect(openingPrompt).toContain('机器人卡片正文');
    expect(openingPrompt).not.toContain('img_bot_cross_app');

    const replyId = 'om_bot_sender_reply';
    await handleThreadReply(
      postEventWithImageAndSibling(replyId, '机器人续聊正文', ['img_bot_cross_app'], rootId, botSender),
      ctxFor(replyId, rootId),
    );

    expect(mocks.resolveUserTokenWithScopes).not.toHaveBeenCalled();
    expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
    expect(replyTexts()).toEqual([]);
    expect(sentInputs).toHaveLength(1);
    const followUpPrompt = String(sentInputs[0]!.input?.content ?? sentInputs[0]!.input ?? '');
    expect(followUpPrompt).toContain('机器人续聊正文');
    expect(followUpPrompt).not.toContain('img_bot_cross_app');
  });

  it.each([
    ['app id without sender_type', { sender_id: { open_id: PEER_BOT, app_id: 'cli_dl_refusal_peer' } }],
    ['self open id without sender_type', { sender_id: { open_id: BOT_OPEN_ID } }],
  ])('classifies %s as a bot for resource downloads', async (_label, botSender) => {
    await startFixtureBot((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 234002, msg: 'cross-app resource denied' }));
    }, 'zh', { allowedChatGroups: [CHAT] });

    const rootId = `om_bot_missing_type_${_label.includes('self') ? 'self' : 'app'}`;
    await handleNewTopic(
      postEventWithImageAndSibling(rootId, '缺少 sender_type 的机器人正文', ['img_bot_missing_type'], undefined, botSender),
      ctxFor(rootId),
    );

    expect(mocks.resolveUserTokenWithScopes).not.toHaveBeenCalled();
    expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
    expect(forkedInputs).toHaveLength(1);
    const prompt = String(forkedInputs[0]!.input?.content ?? forkedInputs[0]!.input ?? '');
    expect(prompt).toContain('缺少 sender_type 的机器人正文');
  });

  it('treats a cancelled authorization offer as terminal without legacy login text', async () => {
    await startFixtureBot((_req, res) => {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 234002, msg: 'unauthorized' }));
    });
    mocks.offerResourceDownloadAuthorization.mockResolvedValueOnce('cancelled');

    const msgId = 'om_cancelled_auth';
    await handleNewTopic(
      postEventWithImageAndSibling(msgId, '取消授权后的正文', ['img_need_auth']),
      ctxFor(msgId),
    );

    expect(mocks.offerResourceDownloadAuthorization).toHaveBeenCalledOnce();
    expect(replyTexts()).toEqual([]);
    expect(forkedInputs).toHaveLength(1);
  });

  it('suppresses bot audio notices in a silent message-listener thread reply', async () => {
    const voice = await import('../src/services/voice/index.js');
    const asrCfg = vi.spyOn(voice, 'resolveAsrConfig').mockReturnValue({
      baseUrl: 'http://asr.example/v1', model: 'whisper-1', timeoutMs: 1000,
    } as any);
    try {
      await startFixtureBot((_req, res) => {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234002, msg: 'cross-app resource denied' }));
      });

      const rootId = 'om_silent_audio_root';
      await handleNewTopic(
        postEventWithImageAndSibling(rootId, '静默监听话题正文', [], undefined),
        ctxFor(rootId),
      );
      mocks.replyMessage.mockClear();

      const replyId = 'om_silent_audio_reply';
      const audioEvent = {
        sender: { sender_id: { open_id: PEER_BOT, app_id: 'cli_dl_refusal_peer' }, sender_type: 'app' },
        message: {
          message_id: replyId,
          root_id: rootId,
          thread_id: rootId,
          chat_id: CHAT,
          chat_type: 'group',
          message_type: 'audio',
          content: JSON.stringify({ file_key: 'file_audio_bot', duration: 1000 }),
          create_time: String(Date.now()),
        },
      };
      await handleThreadReply(audioEvent, {
        ...ctxFor(replyId, rootId),
        messageListener: {
          name: 'silent-audit', prompt: 'p', replyMode: 'none', sourceMessageId: rootId,
        },
      });

      // Both the progress placeholder and the failure notice stay local.
      expect(replyTexts()).toEqual([]);
    } finally {
      asrCfg.mockRestore();
    }
  });

  it('delivers the bot audio failure notice in an ordinary group thread reply', async () => {
    const voice = await import('../src/services/voice/index.js');
    const asrCfg = vi.spyOn(voice, 'resolveAsrConfig').mockReturnValue({
      baseUrl: 'http://asr.example/v1', model: 'whisper-1', timeoutMs: 1000,
    } as any);
    try {
      await startFixtureBot((_req, res) => {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234002, msg: 'cross-app resource denied' }));
      });

      const rootId = 'om_audio_root';
      await handleNewTopic(
        postEventWithImageAndSibling(rootId, '普通话题正文', [], undefined),
        ctxFor(rootId),
      );
      mocks.replyMessage.mockClear();

      const replyId = 'om_audio_reply';
      const audioEvent = {
        sender: { sender_id: { open_id: PEER_BOT, app_id: 'cli_dl_refusal_peer' }, sender_type: 'app' },
        message: {
          message_id: replyId,
          root_id: rootId,
          thread_id: rootId,
          chat_id: CHAT,
          chat_type: 'group',
          message_type: 'audio',
          content: JSON.stringify({ file_key: 'file_audio_bot', duration: 1000 }),
          create_time: String(Date.now()),
        },
      };
      await handleThreadReply(audioEvent, ctxFor(replyId, rootId));

      expect(replyTexts().some(text => text.includes('语音下载失败'))).toBe(true);
    } finally {
      asrCfg.mockRestore();
    }
  });

  it('negative control: HTTP 503 transient failure does not trigger refusal notice or OAuth card', async () => {
    await startFixtureBot((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 99991500, msg: 'temporarily unavailable' }));
    });

    const msgId = 'om_transient_503';
    await handleNewTopic(
      postEventWithImageAndSibling(msgId, '临时故障测试正文', ['img_503']),
      ctxFor(msgId),
    );

    expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
    expect(mocks.resolveUserTokenWithScopes).not.toHaveBeenCalled();
    expect(replyTexts()).toEqual([]);
    expect(forkedInputs).toHaveLength(1);
    const openingPrompt = String(forkedInputs[0]!.input?.content ?? forkedInputs[0]!.input ?? '');
    expect(openingPrompt).toContain('临时故障测试正文');
    expect(openingPrompt).not.toContain('<unavailable_attachments');
  });

  it('supports English bot locale cleanly and avoids confidential bypass suggestions', async () => {
    await startFixtureBot((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 234038,
        msg: 'Do not allow downloading of message resources in restricted mode.',
      }));
    }, 'en');

    const msgId = 'om_en_restricted';
    await handleNewTopic(
      postEventWithImageAndSibling(msgId, 'Please review the text summary', ['img_secret_1', 'img_secret_2']),
      ctxFor(msgId),
    );

    expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
    const notices = replyTexts();
    // Two refused images with the same reason produce one deduplicated notice.
    expect(notices).toHaveLength(1);
    expect(notices[0]!.toLowerCase()).toContain('restricted');
    expect(notices[0]!.toLowerCase()).not.toMatch(/\/login|paste|copy|screenshot|resend/);
    expect(forkedInputs).toHaveLength(1);
    const openingPrompt = String(forkedInputs[0]!.input?.content ?? forkedInputs[0]!.input ?? '');
    expect(openingPrompt).toContain('<image n="1" reason="restricted" code="234038">');
    expect(openingPrompt).toContain('<image n="2" reason="restricted" code="234038">');
  });

  it('reuses prepared downloadRefusals on CAS-loser handoff without re-downloading or double-notifying', async () => {
    const resourceHits: string[] = [];
    await startFixtureBot((_req, res, { fileKey }) => {
      resourceHits.push(fileKey);
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end(PNG_BYTES);
    });

    // Establish an active session first.
    const rootId = 'om_handoff_root';
    await handleNewTopic(
      postEventWithImageAndSibling(rootId, '初始化会话', []),
      ctxFor(rootId),
    );
    expect(forkedInputs).toHaveLength(1);
    mocks.replyMessage.mockClear();
    resourceHits.length = 0;

    // Deliver a prepared CAS-loser handoff carrying already-classified refusals.
    const replyId = 'om_handoff_loser';
    const event = postEventWithImageAndSibling(replyId, '竞争失败后的交接正文', ['img_refused'], rootId);
    await (handleThreadReply as any)(event, ctxFor(replyId, rootId), {
      parsed: {
        messageId: replyId,
        rootId,
        senderId: OWNER,
        senderType: 'user',
        msgType: 'post',
        content: '竞争失败后的交接正文\n[图片 1]',
        createTime: String(Date.now()),
      },
      resources: [{ type: 'image', key: 'img_refused', name: 'img_refused.jpg' }],
      attachments: [],
      downloadRefusals: [{ type: 'image', index: 1, reason: 'external_group', code: 234009 }],
      quotaChecked: true,
      queueAlreadyAppended: false,
      senderResolved: true,
      sender: { openId: OWNER, type: 'user' },
    });

    // Must not download again or post a duplicate chat notice, while still informing the CLI.
    expect(resourceHits).toEqual([]);
    expect(replyTexts()).toEqual([]);
    expect(mocks.offerResourceDownloadAuthorization).not.toHaveBeenCalled();
    expect(sentInputs).toHaveLength(1);
    const followUpPrompt = String(sentInputs[0]!.input?.content ?? sentInputs[0]!.input ?? '');
    expect(followUpPrompt).toContain('竞争失败后的交接正文');
    expect(followUpPrompt).toContain('<unavailable_attachments');
    expect(followUpPrompt).toContain('reason="external_group"');
    expect(followUpPrompt).toContain('code="234009"');
  });

  it('zero-injection Codex RPC bot preserves sanitized refusal facts in actual structured turn/start params for both new topic and follow-up', async () => {
    await startFixtureBot((_req, res, { fileKey }) => {
      if (fileKey === 'img_refused_zero') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 234038,
          msg: 'Do not allow downloading of message resources in restricted mode.',
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end(PNG_BYTES);
    }, 'zh', {
      cliId: 'codex',
      codexRpcInput: true,
      promptInjection: 'none',
      backendType: 'tmux',
    });

    const version = parseCodexVersion('codex-cli 0.135.0');
    const rootId = 'om_zero_rpc_root';
    await handleNewTopic(
      postEventWithImageAndSibling(rootId, '零注入开场正文', ['img_refused_zero', 'img_ok_zero']),
      ctxFor(rootId),
    );
    expect(forkedInputs).toHaveLength(1);
    const openPayload = forkedInputs[0]!.input;
    const openTurn = buildCodexAppTurnStartParams({
      threadId: 'thr-zero-open',
      cwd: '/tmp',
      legacyContent: String(openPayload?.content ?? ''),
      codexAppInput: openPayload?.codexAppInput,
      codexVersion: version,
      pathExists: () => true,
    });
    expect(openTurn.structured).toBe(true);
    expect(openTurn.params.input[0]).toMatchObject({ type: 'text', text: '零注入开场正文\n[图片 1]\n[图片 2]' });
    const openRefusal = openTurn.params.additionalContext?.botmux_unavailable_attachments;
    expect(openRefusal?.kind).toBe('untrusted');
    expect(openRefusal?.value).toContain('[image 1:');
    expect(openRefusal?.value).toMatch(/保密|防泄密|限制/);
    expect(openRefusal?.value).not.toContain('<unavailable_attachments');
    expect(openRefusal?.value).not.toContain('hint=');
    expect(openRefusal?.value).not.toContain('img_refused_zero');
    expect(openRefusal?.value).not.toContain('Do not allow downloading');
    expect(openRefusal?.value).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
    const openAttach = openTurn.params.additionalContext?.botmux_attachments;
    expect(openAttach?.kind).toBe('untrusted');
    expect(openAttach?.value).toMatch(/<image n="2" path="[^"]+img_ok_zero[^"]+"/);
    expect(openAttach?.value).not.toMatch(/<image n="1" path=/);

    // Follow-up in the same active zero-injection session.
    const replyId = 'om_zero_rpc_reply';
    await handleThreadReply(
      postEventWithImageAndSibling(replyId, '零注入续聊正文', ['img_refused_zero', 'img_ok_zero'], rootId),
      ctxFor(replyId, rootId),
    );
    expect(sentInputs).toHaveLength(1);
    const followPayload = sentInputs[0]!.input;
    const followTurn = buildCodexAppTurnStartParams({
      threadId: 'thr-zero-follow',
      cwd: '/tmp',
      legacyContent: String(followPayload?.content ?? ''),
      codexAppInput: followPayload?.codexAppInput,
      codexVersion: version,
      pathExists: () => true,
    });
    expect(followTurn.structured).toBe(true);
    expect(followTurn.params.input[0]).toMatchObject({ type: 'text', text: '零注入续聊正文\n[图片 1]\n[图片 2]' });
    const followRefusal = followTurn.params.additionalContext?.botmux_unavailable_attachments;
    expect(followRefusal?.kind).toBe('untrusted');
    expect(followRefusal?.value).toContain('[image 1:');
    expect(followRefusal?.value).toMatch(/保密|防泄密|限制/);
    expect(followRefusal?.value).not.toContain('<unavailable_attachments');
    expect(followRefusal?.value).not.toContain('hint=');
    expect(followRefusal?.value).not.toContain('img_refused_zero');
    expect(followRefusal?.value).not.toContain('Do not allow downloading');
    expect(followRefusal?.value).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
    const followAttach = followTurn.params.additionalContext?.botmux_attachments;
    expect(followAttach?.kind).toBe('untrusted');
    expect(followAttach?.value).toMatch(/<image n="2" path="[^"]+img_ok_zero[^"]+"/);
    expect(followAttach?.value).not.toMatch(/<image n="1" path=/);
  });

  it('Super-Agent inbound deduplicates refusal notice on concurrent convergence/passthrough, respects silent listener, keeps distinct messages, and preserves n=2 ordinal', async () => {
    let barrierTarget = 0;
    let barrierArrived = 0;
    let releaseBarrier: (() => void) | undefined;
    let barrierPromise: Promise<void> | undefined;
    const armBarrier = (count: number) => {
      barrierTarget = count;
      barrierArrived = 0;
      barrierPromise = new Promise<void>(resolve => { releaseBarrier = resolve; });
    };

    await startFixtureBot((_req, res, { fileKey }) => {
      if (fileKey === 'img_refused_sa') {
        const respond = () => {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            code: 234038,
            msg: 'Do not allow downloading of message resources in restricted mode.',
          }));
        };
        if (barrierTarget > 0) {
          barrierArrived += 1;
          if (barrierArrived >= barrierTarget) releaseBarrier?.();
          void barrierPromise?.then(respond);
          return;
        }
        respond();
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end(PNG_BYTES);
    });

    const localRouterTurns: Array<{ prompt: string; turnId: string }> = [];
    const localWorkerTurns: Array<{ prompt: string; turnId: string }> = [];
    const sessionReplies: Array<{ anchor: string; text: string }> = [];
    const service = createSuperAgentService({
      larkAppId: APP,
      dataDir: mocks.dataDir,
      getConfig: () => ({
        enabled: true,
        includeDm: true,
        routerSessionMode: 'unified',
        globalChatIds: ['oc_sa_group'],
        routerHomeChatId: 'oc_sa_home',
        defaultWorkerChatId: 'oc_sa_worker',
        maxInlineTickets: 12,
        maxHandbacksPerMessage: 2,
        stickySingleActiveWindowMs: 0,
      }),
      isOwnerOpenId: id => id === OWNER,
      getChatMode: async () => 'group',
      sendText: async () => 'om_sa_sent',
      replyText: async () => 'om_sa_replied',
      deliverLocalRouterTurn: async input => { localRouterTurns.push({ prompt: input.prompt, turnId: input.turnId }); },
      deliverLocalWorkerTurn: async input => {
        localWorkerTurns.push({ prompt: input.prompt, turnId: input.turnId });
        return { sessionId: 'sess_sa_w', created: false };
      },
      now: () => 1_700_000_000_000,
    });

    try {
      const notifyFn = loadDaemonFunction<any>('notifyDaemonResourceDownloadRefusal', {
        resourceAuthReplySuppressed: (_appId: string, _anchor: string, silent: boolean) => silent,
        formatAttachmentRefusalsNotice,
        localeForBot: () => 'zh',
        sessionReply: async (anchor: string, text: string) => {
          sessionReplies.push({ anchor, text });
          return 'om_notice';
        },
      });
      const dispatchSa = loadDaemonFunction<any>('tryDispatchSuperAgentInbound', {
        activeSuperAgentService: service,
        formatAttachmentsHint,
        formatAttachmentRefusalsHint,
        localeForBot: () => 'zh',
        resolveAssistantSpawn: () => ({ kind: 'default' }),
        downloadResources,
        offerDaemonResourceDownloadAuthorization: mocks.offerResourceDownloadAuthorization,
        crossChatFollowUpIsCurrent: () => true,
        sessionReply: async (anchor: string, text: string) => {
          sessionReplies.push({ anchor, text });
          return 'om_notice';
        },
        tr: (k: string) => k,
        notifyDaemonResourceDownloadRefusal: notifyFn,
        markIngressAdmitted: () => {},
        logger: { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} },
      });

      const resources = [
        { type: 'image' as const, key: 'img_refused_sa', name: 'img_refused_sa.jpg' },
        { type: 'image' as const, key: 'img_ok_sa', name: 'img_ok_sa.jpg' },
      ];

      // 1) Concurrent duplicate on convergence (router_converge) -> only 1 refusal notice & n=2 sibling ordinal.
      armBarrier(2);
      const convResults = await Promise.all([
        dispatchSa({ anchor: 'om_sa_conv_dup' }, {
          larkAppId: APP, chatId: 'oc_sa_group', chatType: 'group', scope: 'chat',
          messageId: 'om_sa_conv_dup', text: '汇聚消息正文\n[图片 1]\n[图片 2]', senderOpenId: OWNER, resources,
        }),
        dispatchSa({ anchor: 'om_sa_conv_dup' }, {
          larkAppId: APP, chatId: 'oc_sa_group', chatType: 'group', scope: 'chat',
          messageId: 'om_sa_conv_dup', text: '汇聚消息正文\n[图片 1]\n[图片 2]', senderOpenId: OWNER, resources,
        }),
      ]);
      expect(convResults).toEqual([true, true]);
      expect(localRouterTurns).toHaveLength(1);
      expect(sessionReplies).toHaveLength(1);
      expect(localRouterTurns[0]!.prompt).toContain('<image n="1" reason="restricted" code="234038">');
      expect(localRouterTurns[0]!.prompt).toMatch(/<image n="2" path="[^"]+img_ok_sa[^"]+"/);
      expect(localRouterTurns[0]!.prompt).not.toMatch(/<image n="1" path=/);

      // 2) Concurrent duplicate on passthrough (#T-1) -> only 1 refusal notice & n=2 sibling ordinal.
      await service.handleCli(
        { action: 'route', isNew: true, title: '直通工单', brief: '测试直通拒绝去重' },
        { sessionId: 'sess_r', larkAppId: APP, chatId: 'oc_sa_home', chatType: 'p2p' },
      );
      sessionReplies.length = 0;
      localWorkerTurns.length = 0;
      armBarrier(2);
      const ptResults = await Promise.all([
        dispatchSa({ anchor: 'om_sa_pt_dup' }, {
          larkAppId: APP, chatId: 'oc_sa_group', chatType: 'group', scope: 'chat',
          messageId: 'om_sa_pt_dup', text: '#T-1 直通消息正文\n[图片 1]\n[图片 2]', senderOpenId: OWNER, resources,
        }),
        dispatchSa({ anchor: 'om_sa_pt_dup' }, {
          larkAppId: APP, chatId: 'oc_sa_group', chatType: 'group', scope: 'chat',
          messageId: 'om_sa_pt_dup', text: '#T-1 直通消息正文\n[图片 1]\n[图片 2]', senderOpenId: OWNER, resources,
        }),
      ]);
      expect(ptResults).toEqual([true, true]);
      expect(localWorkerTurns).toHaveLength(1);
      expect(sessionReplies).toHaveLength(1);
      expect(localWorkerTurns[0]!.prompt).toContain('<image n="1" reason="restricted" code="234038">');
      expect(localWorkerTurns[0]!.prompt).toMatch(/<image n="2" path="[^"]+img_ok_sa[^"]+"/);
      expect(localWorkerTurns[0]!.prompt).not.toMatch(/<image n="1" path=/);

      // 3) Silent message listener -> 0 chat notices, refusal block still delivered.
      barrierTarget = 0;
      sessionReplies.length = 0;
      localRouterTurns.length = 0;
      await dispatchSa({ anchor: 'om_sa_silent', messageListener: { replyMode: 'none' } }, {
        larkAppId: APP, chatId: 'oc_sa_group', chatType: 'group', scope: 'chat',
        messageId: 'om_sa_silent', text: '静默监听正文\n[图片 1]', senderOpenId: OWNER,
        resources: [resources[0]!],
      });
      expect(sessionReplies).toEqual([]);
      expect(localRouterTurns).toHaveLength(1);
      expect(localRouterTurns[0]!.prompt).toContain('<image n="1" reason="restricted" code="234038">');

      // 4) Two distinct messages must NOT falsely deduplicate each other.
      sessionReplies.length = 0;
      await dispatchSa({ anchor: 'om_sa_diff_1' }, {
        larkAppId: APP, chatId: 'oc_sa_group', chatType: 'group', scope: 'chat',
        messageId: 'om_sa_diff_1', text: '不同消息一', senderOpenId: OWNER,
        resources: [resources[0]!],
      });
      await dispatchSa({ anchor: 'om_sa_diff_2' }, {
        larkAppId: APP, chatId: 'oc_sa_group', chatType: 'group', scope: 'chat',
        messageId: 'om_sa_diff_2', text: '不同消息二', senderOpenId: OWNER,
        resources: [resources[0]!],
      });
      expect(sessionReplies.map(r => r.anchor)).toEqual(['om_sa_diff_1', 'om_sa_diff_2']);
    } finally {
      service.close();
    }
  });

  it('cross-principal independent session preserves proposer sanitized refusals in legacy + Codex RPC structured opening, strictly isolated from owner and other principals', async () => {
    const previousXpi = process.env.BOTMUX_XPI_ENABLED;
    process.env.BOTMUX_XPI_ENABLED = 'true';
    const PROPOSER_B = 'ou_proposer_b';
    const PROPOSER_C = 'ou_proposer_c';
    let topSeq = 0;
    mocks.sendMessage.mockImplementation(async () => `om_xpi_child_root_${++topSeq}`);

    await startFixtureBot((_req, res, { fileKey }) => {
      if (fileKey === 'img_b_234009') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234009, msg: 'B_RAW_SECRET_EXTERNAL_BODY' }));
        return;
      }
      if (fileKey === 'img_b_234038') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234038, msg: 'B_RAW_SECRET_CONFIDENTIAL_BODY' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end(PNG_BYTES);
    }, 'zh', {
      cliId: 'codex',
      codexRpcInput: true,
      codexAppCleanInput: true,
      allowedUsers: [OWNER, PROPOSER_B, PROPOSER_C],
    });
    getBot(APP).resolvedAllowedUsers = [OWNER, PROPOSER_B, PROPOSER_C];

    const version = parseCodexVersion('codex-cli 0.135.0')!;
    const runIndependentCase = async (opts: {
      rootId: string;
      promptInjection: 'default' | 'none';
      proposerImageKeys: string[];
      proposerText: string;
      simulateQueuedRestart?: boolean;
    }) => {
      mocks.nextSessionPromptInjection = opts.promptInjection;
      forkedInputs.length = 0;
      await handleNewTopic(
        postEventWithImageAndSibling(opts.rootId, '主人A的正在执行任务', []),
        ctxFor(opts.rootId),
      );
      expect(forkedInputs).toHaveLength(1);
      const sourceDs = forkedInputs[0]!.ds;
      sourceDs.session.cliId = 'codex';
      sourceDs.session.backendType = 'hc';
      sourceDs.session.promptInjection = opts.promptInjection;
      sourceDs.workingDir = '/tmp';
      sourceDs.session.workingDir = '/tmp';
      // Pollute sourceDs with owner A's own refusal AND another principal C's queued XPI refusal/text.
      // Neither may EVER leak into proposer B's independent child session!
      sourceDs.pendingAttachmentRefusals = [{ type: 'file', index: 1, reason: 'restricted', code: 234038 }];
      sourceDs.session.crossPrincipalInterruptions = [{
        version: 1,
        id: `xpi_other_${opts.rootId}`,
        ownerTurnId: opts.rootId,
        owner: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
        proposer: { requestLarkAppId: APP, requestUserOpenId: PROPOSER_C, senderType: 'user' as const },
        phase: 'awaiting_classification',
        messages: [{
          turnId: `om_c_${opts.rootId}`,
          text: 'PRINCIPAL_C_PRIVATE_SECRET_TEXT',
          userPrompt: 'PRINCIPAL_C_PRIVATE_SECRET_TEXT',
          createdAt: new Date().toISOString(),
          attachmentRefusals: [{ type: 'video', index: 1, reason: 'restricted', code: 234038 }],
        }],
      }];
      sourceDs.activeInteractiveTurn = {
        turnId: opts.rootId,
        caller: { requestLarkAppId: APP, requestUserOpenId: OWNER, senderType: 'user' as const },
        userPrompt: '主人A的正在执行任务',
        startedAt: Date.now(),
      };
      mocks.sessions.set(sourceDs.session.sessionId, sourceDs.session);

      const bMsgId = `om_b_${opts.rootId}`;
      const bEvent = postEventWithImageAndSibling(
        bMsgId,
        opts.proposerText,
        opts.proposerImageKeys,
        opts.rootId,
      );
      bEvent.sender = { sender_id: { open_id: PROPOSER_B }, sender_type: 'user' };
      forkedInputs.length = 0;

      await handleThreadReply(bEvent, ctxFor(bMsgId, opts.rootId));
      // Proposer B selects independent session via the real choice reply path
      const bChoiceId = `om_b_choice_${opts.rootId}`;
      await handleThreadReply(
        {
          sender: { sender_id: { open_id: PROPOSER_B }, sender_type: 'user' },
          message: {
            message_id: bChoiceId,
            root_id: opts.rootId,
            chat_id: CHAT,
            chat_type: 'group',
            message_type: 'text',
            content: JSON.stringify({ text: '另开任务' }),
            create_time: String(Date.now()),
          },
        },
        ctxFor(bChoiceId, opts.rootId),
      );

      // Shared non-git cwd with active owner turn enters `independent_queued`.
      const bRecord = sourceDs.session.crossPrincipalInterruptions?.find((r: any) =>
        r.proposer?.requestUserOpenId === PROPOSER_B);
      expect(bRecord).toBeDefined();
      expect(bRecord.phase).toBe('independent_queued');

      if (opts.simulateQueuedRestart) {
        // Simulate daemon restart while queued: clone persisted session row & clear volatile child buffers
        sourceDs.session = structuredClone(sourceDs.session);
        mocks.sessions.set(sourceDs.session.sessionId, sourceDs.session);
        const existingChild = [...activeSessions.values()].find(
          item => item.session.sessionId === bRecord.independentChildSessionId,
        );
        if (existingChild) {
          existingChild.pendingPrompt = undefined;
          existingChild.pendingCodexAppText = undefined;
          existingChild.pendingAttachments = undefined;
          existingChild.pendingAttachmentRefusals = undefined;
        }
      }

      // Move principal C out of queue head or remove so driveCrossPrincipalInterruptions runs B's record
      sourceDs.session.crossPrincipalInterruptions = sourceDs.session.crossPrincipalInterruptions
        .filter((r: any) => r.proposer?.requestUserOpenId === PROPOSER_B);
      // Owner A's turn finishes and releases the shared-cwd lease -> independent child launches!
      sourceDs.activeInteractiveTurn = undefined;
      sourceDs.session.xpiSharedCwdAdmissionLease = undefined;
      mocks.sessions.set(sourceDs.session.sessionId, sourceDs.session);
      await driveCrossPrincipalInterruptions(sourceDs);
      expect(forkedInputs).toHaveLength(1);
      const childPayload = forkedInputs[0]!.input;
      const childTurn = buildCodexAppTurnStartParams({
        threadId: `thr-${opts.rootId}`,
        cwd: '/tmp',
        legacyContent: String(childPayload?.content ?? ''),
        codexAppInput: childPayload?.codexAppInput,
        codexVersion: version,
        pathExists: () => true,
      });
      return { childPayload, childTurn, childDs: forkedInputs[0]!.ds };
    };

    try {
      // 1) Normal mode + queued restart: B has refused image #1 (234009) + valid image #2
      const normal = await runIndependentCase({
        rootId: 'om_xpi_normal_root',
        promptInjection: 'default',
        proposerImageKeys: ['img_b_234009', 'img_b_ok'],
        proposerText: '主体B独立任务正文',
        simulateQueuedRestart: true,
      });
      expect(String(normal.childPayload.content)).toContain('主体B独立任务正文');
      expect(String(normal.childPayload.content)).toContain('<image n="1" reason="external_group" code="234009">');
      expect(String(normal.childPayload.content)).toMatch(/<image n="2" path="[^"]+img_b_ok[^"]+"/);
      expect(normal.childTurn.structured).toBe(true);
      expect(normal.childTurn.params.input[0]).toMatchObject({ type: 'text', text: '主体B独立任务正文\n[图片 1]\n[图片 2]' });
      const normalRefusal = normal.childTurn.params.additionalContext?.botmux_unavailable_attachments;
      expect(normalRefusal?.kind).toBe('untrusted');
      expect(normalRefusal?.value).toContain('<image n="1" reason="external_group" code="234009">');
      expect(normal.childTurn.params.additionalContext?.botmux_attachments?.value).toMatch(/<image n="2" path="[^"]+img_b_ok[^"]+"/);
      // Strict isolation: zero leak of owner A (234038 file), principal C (234038 video + secret text), or raw body/key
      const normalSerialized = JSON.stringify({ content: normal.childPayload.content, params: normal.childTurn.params });
      expect(normalSerialized).not.toContain('234038');
      expect(normalSerialized).not.toContain('PRINCIPAL_C_PRIVATE_SECRET_TEXT');
      expect(normalSerialized).not.toContain('B_RAW_SECRET_EXTERNAL_BODY');
      expect(normalSerialized).not.toContain('img_b_234009');
      expect(normal.childDs.pendingAttachmentRefusals).toBeUndefined();

      // 2) Zero-injection mode: B has refused image #1 (234038) + valid image #2 -> zero extra instructions
      const zero = await runIndependentCase({
        rootId: 'om_xpi_zero_root',
        promptInjection: 'none',
        proposerImageKeys: ['img_b_234038', 'img_b_ok'],
        proposerText: '主体B零注入独立任务',
      });
      expect(String(zero.childPayload.content)).toContain('主体B零注入独立任务');
      expect(String(zero.childPayload.content)).toContain('[image 1:');
      expect(String(zero.childPayload.content)).toContain('234038');
      expect(String(zero.childPayload.content)).not.toContain('<unavailable_attachments');
      expect(String(zero.childPayload.content)).not.toContain('hint=');
      expect(zero.childTurn.structured).toBe(true);
      expect(zero.childTurn.params.input[0]).toMatchObject({ type: 'text', text: '主体B零注入独立任务\n[图片 1]\n[图片 2]' });
      const zeroRefusal = zero.childTurn.params.additionalContext?.botmux_unavailable_attachments;
      expect(zeroRefusal?.kind).toBe('untrusted');
      expect(zeroRefusal?.value).toContain('[image 1:');
      expect(zeroRefusal?.value).toContain('234038');
      expect(zeroRefusal?.value).not.toContain('<unavailable_attachments');
      expect(zeroRefusal?.value).not.toContain('hint=');
      expect(zeroRefusal?.value).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
      const zeroSerialized = JSON.stringify({ content: zero.childPayload.content, params: zero.childTurn.params });
      expect(zeroSerialized).not.toContain('PRINCIPAL_C_PRIVATE_SECRET_TEXT');
      expect(zeroSerialized).not.toContain('B_RAW_SECRET_CONFIDENTIAL_BODY');
      expect(zeroSerialized).not.toContain('img_b_234038');

      // 3) Strict isolation negative control: B has NO refused attachments while owner A & principal C DO
      const cleanB = await runIndependentCase({
        rootId: 'om_xpi_clean_b_root',
        promptInjection: 'default',
        proposerImageKeys: ['img_b_ok'],
        proposerText: '主体B无拒绝附件任务',
      });
      expect(String(cleanB.childPayload.content)).not.toContain('<unavailable_attachments');
      expect(String(cleanB.childPayload.content)).not.toContain('234038');
      expect(String(cleanB.childPayload.content)).not.toContain('PRINCIPAL_C_PRIVATE_SECRET_TEXT');
      expect(cleanB.childTurn.params.additionalContext?.botmux_unavailable_attachments).toBeUndefined();
    } finally {
      if (previousXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = previousXpi;
    }
  });

  it('pendingRepo follower tail captures sanitized openingSource.attachmentRefusals without leaking keys or raw body', async () => {
    await startFixtureBot((_req, res, { fileKey }) => {
      if (fileKey === 'img_tail_234009') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234009, msg: 'TAIL_SECRET_RAW_BODY' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end(PNG_BYTES);
    }, 'zh', {
      cliId: 'codex',
      codexRpcInput: true,
      codexAppCleanInput: true,
      defaultWorkingDir: undefined,
    });
    mocks.scanMultipleProjects.mockReturnValue([{ name: 'proj', path: '/tmp', type: 'repo', branch: 'main' }]);

    const rootId = 'om_pending_tail_root';
    await handleNewTopic(
      postEventWithImageAndSibling(rootId, 'M1待选仓首轮', []),
      ctxFor(rootId),
    );
    const ds = [...activeSessions.values()].find(s => s.session.rootMessageId === rootId)!;
    expect(ds.pendingRepo).toBe(true);

    const followId = 'om_pending_tail_m2';
    await handleThreadReply(
      postEventWithImageAndSibling(followId, 'M2排队跟进', ['img_tail_234009', 'img_tail_ok'], rootId),
      ctxFor(followId, rootId),
    );
    const tailEntry = ds.session.queuedActivationTail?.find((e: any) => e.turnId === followId);
    expect(tailEntry?.openingSource?.attachmentRefusals).toEqual([
      { type: 'image', index: 1, reason: 'external_group', code: 234009 },
    ]);
    expect(JSON.stringify(tailEntry?.openingSource)).not.toContain('TAIL_SECRET_RAW_BODY');
    expect(JSON.stringify(tailEntry?.openingSource)).not.toContain('img_tail_234009');
  });

  it('live worker rerouteEnvelope and worker-null queued refork preserve sanitized attachmentRefusals without leaking raw body or keys', async () => {
    await startFixtureBot((_req, res, { fileKey }) => {
      if (fileKey === 'img_reroute_234038') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234038, msg: 'REROUTE_RAW_SECRET_BODY' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end(PNG_BYTES);
    }, 'zh', {
      cliId: 'codex',
      codexRpcInput: true,
      codexAppCleanInput: true,
    });

    const version = parseCodexVersion('codex-cli 0.135.0')!;
    const rootId = 'om_reroute_root';
    await handleNewTopic(
      postEventWithImageAndSibling(rootId, '初始化会话', []),
      ctxFor(rootId),
    );
    const ds = [...activeSessions.values()].find(s => s.session.rootMessageId === rootId)!;
    ds.session.cliId = 'codex';
    ds.session.backendType = 'hc';

    // 1) Live worker turn attaches sanitized attachmentRefusals to rerouteEnvelope
    const replyId = 'om_reroute_reply';
    await handleThreadReply(
      postEventWithImageAndSibling(replyId, '热路径回复正文', ['img_reroute_234038', 'img_reroute_ok'], rootId),
      ctxFor(replyId, rootId),
    );
    expect(sentInputs).toHaveLength(1);
    expect(sentInputs[0]!.input.rerouteEnvelope?.attachmentRefusals).toEqual([
      { type: 'image', index: 1, reason: 'restricted', code: 234038 },
    ]);
    expect(JSON.stringify(sentInputs[0]!.input.rerouteEnvelope)).not.toContain('REROUTE_RAW_SECRET_BODY');
    expect(JSON.stringify(sentInputs[0]!.input.rerouteEnvelope)).not.toContain('img_reroute_234038');

    // 2) Worker-null queued session refork preserves queuedAttachmentRefusals in actual Codex App structured turn
    ds.worker = null;
    ds.hasHistory = false;
    ds.session.cliId = 'codex-app';
    ds.session.queued = true;
    ds.session.queuedPrompt = '排队任务正文\n[图片 1]';
    ds.session.queuedCodexAppText = '排队任务正文\n[图片 1]';
    ds.session.queuedAttachmentRefusals = [{ type: 'image', index: 1, reason: 'external_group', code: 234009 }];
    ds.pendingAttachmentRefusals = undefined;
    forkedInputs.length = 0;

    const wakeId = 'om_queued_refork_wake';
    await handleThreadReply(
      postEventWithImageAndSibling(wakeId, '唤醒补充文字', [], rootId),
      ctxFor(wakeId, rootId),
    );
    expect(forkedInputs).toHaveLength(1);
    const wakeTurn = buildCodexAppTurnStartParams({
      threadId: 'thr-queued-wake',
      cwd: '/tmp',
      legacyContent: String(forkedInputs[0]!.input?.content ?? ''),
      codexAppInput: forkedInputs[0]!.input?.codexAppInput,
      codexVersion: version,
      pathExists: () => true,
    });
    expect(wakeTurn.structured).toBe(true);
    expect(wakeTurn.params.additionalContext?.botmux_unavailable_attachments?.kind).toBe('untrusted');
    expect(wakeTurn.params.additionalContext?.botmux_unavailable_attachments?.value).toContain('234009');
  });
});
