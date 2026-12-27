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
      const session = {
        sessionId: `sess-refusal-${++seq}`,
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
    updateSession: mocks.updateSession,
    getSession: mocks.getSession,
    getOwnedSession: mocks.getSession,
    listSessionsStrict: mocks.listSessionsStrict,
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

import { registerBot } from '../src/bot-registry.js';
import {
  __testOnly_activeSessions as activeSessions,
  __testOnly_handleNewTopic as handleNewTopic,
  __testOnly_handleThreadReply as handleThreadReply,
} from '../src/daemon.js';

const APP = 'cli_dl_refusal_daemon';
const BOT_OPEN_ID = 'ou_dl_refusal_bot';
const CHAT = 'oc_dl_refusal_chat';
const OWNER = 'ou_dl_refusal_owner';
const PNG_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

type ResourceResponder = (
  req: IncomingMessage,
  res: ServerResponse,
  info: { messageId: string; fileKey: string; type: string },
) => void;

const servers: Array<() => Promise<void>> = [];
const forkedInputs: Array<{ ds: any; input: any }> = [];
const sentInputs: Array<{ ds: any; input: any }> = [];

async function startFixtureBot(onResource: ResourceResponder, lang: 'zh' | 'en' = 'zh') {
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
  });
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
): any {
  const rows: any[][] = [[{ tag: 'text', text }]];
  for (const imageKey of imageKeys) {
    rows.push([{ tag: 'img', image_key: imageKey }]);
  }
  return {
    sender: { sender_id: { open_id: OWNER }, sender_type: 'user' },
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
  activeSessions.clear();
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
  mocks.forkWorker.mockImplementation((ds: any, input: unknown) => {
    const worker = new EventEmitter() as any;
    worker.killed = false;
    worker.send = vi.fn();
    worker.kill = vi.fn();
    worker.pid = 4242;
    worker.stdout = new EventEmitter();
    worker.stderr = new EventEmitter();
    ds.worker = worker;
    ds.initialStartPending = false;
    forkedInputs.push({ ds, input });
    return true;
  });
  mocks.sendWorkerInput.mockImplementation((ds: any, input: unknown) => {
    sentInputs.push({ ds, input });
    return true;
  });
});

afterEach(async () => {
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
      expect(openingPrompt).toContain(`reason="${reason}"`);
      expect(openingPrompt).toContain(`code="${code}"`);
      const downloadedOk = forkedInputs[0]!.ds.pendingAttachments
        ?? forkedInputs[0]!.ds.session?.lastAttachments;
      // Available sibling image was still downloaded and attached to the prompt.
      const pathMatch = /path="([^"]+img_ok[^"]+)"/.exec(openingPrompt);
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
      expect(followUpPrompt).toContain(`reason="${reason}"`);
      expect(followUpPrompt).toContain(`code="${code}"`);
      expect(followUpPrompt).toMatch(/path="[^"]+img_ok[^"]+"/);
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
});
