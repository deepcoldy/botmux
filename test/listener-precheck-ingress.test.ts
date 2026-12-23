/**
 * Integration tests for listener precheck ingress overlap, real card-resolution
 * GET count, and Dashboard IPC security boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
  mockGetMessageDetail,
  mockListChatMessagesUntil,
  mockReplyMessage,
  mockResolveCurrentChatBotOpenIdsByLarkAppIds,
  capturedWsHandlers,
} = vi.hoisted(() => ({
  mockGetMessageDetail: vi.fn(),
  mockListChatMessagesUntil: vi.fn(async () => []),
  mockReplyMessage: vi.fn(async () => 'om_reply_1'),
  mockResolveCurrentChatBotOpenIdsByLarkAppIds: vi.fn(async () => ({ ok: true, mappings: [] })),
  capturedWsHandlers: {} as Record<string, (data: any) => Promise<any>>,
}));

vi.mock('../src/im/lark/transport/connection.js', () => ({
  startLarkConnection: vi.fn((_appId: string, _secret: string, dispatcher: any) => {
    const handles: Map<string, (data: any) => Promise<any>> | undefined = dispatcher?.handles;
    if (handles instanceof Map) {
      for (const [k, fn] of handles.entries()) capturedWsHandlers[k] = fn;
    }
    return { close: vi.fn(), isConnected: () => true, switchDomain: vi.fn() };
  }),
}));

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return {
    ...actual,
    getMessageDetail: (...args: any[]) => mockGetMessageDetail(...args),
    listChatMessagesUntil: (...args: any[]) => mockListChatMessagesUntil(...args),
    replyMessage: (...args: any[]) => mockReplyMessage(...args),
    resolveCurrentChatBotOpenIdsByLarkAppIds: (...args: any[]) => mockResolveCurrentChatBotOpenIdsByLarkAppIds(...args),
  };
});

import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import { startIpcServer, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import {
  __pollMessageListenersOnceForTest,
  __resetEventClaimsForTest,
  __resetListenerCircuitsForTest,
  __resetMessageListenerPollCursorForTest,
  derivePrecheckReplyUuid,
  startLarkEventDispatcher,
  type EventHandlers,
} from '../src/im/lark/event-dispatcher.js';
import { resolveNonsupportMessage } from '../src/im/lark/message-parser.js';
import { refreshListenerCardTextFromResolved } from '../src/services/message-listener.js';
import {
  hasTriggeredMessage,
  _resetCacheForTest as resetTriggeredMessageCache,
} from '../src/services/triggered-message-store.js';
import { hasClaimedMessage } from '../src/services/seen-message-store.js';
import { __resetAnchorQueues } from '../src/utils/anchor-serializer.js';

let tempDir: string;
let ipcHandle: IpcServerHandle | null = null;

function writeScript(name: string, body: string): string {
  const filePath = join(tempDir, name);
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-precheck-ingress-'));
  mockGetMessageDetail.mockReset();
  mockListChatMessagesUntil.mockReset();
  mockReplyMessage.mockReset();
  mockReplyMessage.mockResolvedValue('om_reply_ok');
  for (const k of Object.keys(capturedWsHandlers)) delete capturedWsHandlers[k];
  resetTriggeredMessageCache();
  __resetAnchorQueues();
  __resetEventClaimsForTest();
  __resetListenerCircuitsForTest();
  __resetMessageListenerPollCursorForTest();
});

afterEach(async () => {
  if (ipcHandle) {
    await ipcHandle.close();
    ipcHandle = null;
  }
  __testOnly_resetBotRegistry();
  vi.restoreAllMocks();
  resetTriggeredMessageCache();
  __resetAnchorQueues();
  __resetEventClaimsForTest();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('WS + 30s poll real ingress overlap & real card GET count', () => {
  it('deduplicates concurrent WS receive_v1 and 30s poll backfill while first precheck reply is still in-flight', async () => {
    const appId = 'cli_overlap_app';
    const chatId = 'oc_overlap_chat';
    const messageId = 'om_overlap_msg_1';
    const runCountFile = join(tempDir, 'precheck-runs.log');
    const precheckScript = writeScript(
      'overlap-precheck.mjs',
      `
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(runCountFile)}, 'run\\n');
        process.stdout.write(JSON.stringify({
          action: 'reply_and_skip',
          kind: 'duplicate',
          reply_text: 'Handled once via precheck',
        }) + '\\n');
      `,
    );

    const bot = registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      defaultWorkingDir: tempDir,
      messageListeners: {
        [chatId]: {
          enabled: true,
          name: 'overlap-listener',
          prompt: 'Inspect alert',
          senderPolicy: { mode: 'all_except_excluded', includeSenderTypes: ['bot'], excludeSelf: true },
          messagePolicy: { includeMsgTypes: ['interactive'], scope: 'top_level' },
          replyPolicy: { mode: 'thread', sessionMode: 'per_message' },
          precheck: {
            enabled: true,
            command: [process.execPath, precheckScript],
            timeoutMs: 2500,
          },
        },
      },
    } as any);
    bot.botOpenId = 'ou_self_bot';

    // Hang the first replyMessage in-flight while we fire the 30s poll.
    const replyGate = deferred<string>();
    const replyStarted = deferred<void>();
    mockReplyMessage.mockImplementation(async () => {
      replyStarted.resolve();
      return await replyGate.promise;
    });

    // Return a real interactive card from getMessageDetail (merged card pass).
    mockGetMessageDetail.mockResolvedValue({
      items: [{
        msg_type: 'interactive',
        body: { content: JSON.stringify({ title: 'Alert Card', elements: [[{ tag: 'text', text: 'Real body' }]] }) },
      }],
    });

    const nowMs = Date.now();
    // Independent history snapshot for the exact same message_id.
    mockListChatMessagesUntil.mockResolvedValue([{
      message_id: messageId,
      msg_type: 'interactive',
      create_time: String(nowMs),
      body: { content: JSON.stringify({ title: 'Alert Card', elements: [[{ tag: 'text', text: 'History view' }]] }) },
      sender: { id: 'ou_other_bot', id_type: 'open_id', sender_type: 'app' },
    }]);

    const handlers: EventHandlers = {
      handleCardAction: vi.fn(async () => ({})),
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: () => false,
    };

    const conn = startLarkEventDispatcher(appId, 'secret', handlers);
    try {
      expect(typeof capturedWsHandlers['im.message.receive_v1']).toBe('function');

      // Independent WS event snapshot for the same message_id.
      const wsEvent = {
        sender: { sender_id: { open_id: 'ou_other_bot' }, sender_type: 'app' },
        message: {
          message_id: messageId,
          chat_id: chatId,
          chat_type: 'group',
          message_type: 'interactive',
          create_time: String(nowMs),
          content: JSON.stringify({ title: 'Alert Card', elements: [[{ tag: 'text', text: 'WS view' }]] }),
        },
      };

      const wsPromise = capturedWsHandlers['im.message.receive_v1'](wsEvent);
      // Wait until WS has finished precheck and is actively suspended inside replyMessage.
      await replyStarted.promise;

      // Now trigger the real 30s poll backfill while WS replyMessage is still hanging!
      await __pollMessageListenersOnceForTest(appId, handlers, nowMs + 1_000);

      // Release WS replyMessage and let WS complete.
      replyGate.resolve('om_reply_overlap_1');
      await wsPromise;
      // Flush microtasks/anchor queue.
      await new Promise(r => setTimeout(r, 30));

      // Trigger another poll after completion to ensure markMessageTriggered blocks it too.
      await __pollMessageListenersOnceForTest(appId, handlers, nowMs + 2_000);

      const runs = readFileSync(runCountFile, 'utf8').trim().split('\n').filter(Boolean);
      expect(runs).toHaveLength(1);
      expect(mockReplyMessage).toHaveBeenCalledTimes(1);
      expect(mockReplyMessage).toHaveBeenCalledWith(
        appId,
        messageId,
        expect.any(String),
        'interactive',
        true,
        derivePrecheckReplyUuid(appId, messageId),
      );
      const overlapCard = JSON.parse((mockReplyMessage.mock.calls[0] as unknown as any[])[2]);
      expect(overlapCard.schema).toBe('2.0');
      expect(JSON.stringify(overlapCard.body?.elements)).toContain('Handled once via precheck');
      expect(handlers.handleNewTopic).not.toHaveBeenCalled();
      expect(hasTriggeredMessage(appId, messageId)).toBe(true);
    } finally {
      conn.close();
    }
  });

  it('invokes precheck when 30s poll backfill alone discovers a matched card without any WS event', async () => {
    const appId = 'cli_poll_solo_app';
    const chatId = 'oc_poll_solo_chat';
    const messageId = 'om_poll_solo_msg_1';
    const stdinDump = join(tempDir, 'poll-solo-stdin.json');
    const precheckScript = writeScript(
      'poll-solo-precheck.mjs',
      `
        import { readFileSync, writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(stdinDump)}, readFileSync(0, 'utf8'));
        process.stdout.write(JSON.stringify({
          action: 'reply_and_skip',
          kind: 'duplicate',
          reply_text: 'Handled by 30s poll precheck',
        }) + '\\n');
      `,
    );

    const bot = registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      defaultWorkingDir: tempDir,
      messageListeners: {
        [chatId]: {
          enabled: true,
          name: 'poll-solo-listener',
          prompt: 'Inspect polled alert',
          senderPolicy: { mode: 'all_except_excluded', includeSenderTypes: ['bot'], excludeSelf: true },
          messagePolicy: { includeMsgTypes: ['interactive'], scope: 'top_level' },
          replyPolicy: { mode: 'thread', sessionMode: 'per_message' },
          precheck: {
            enabled: true,
            command: [process.execPath, precheckScript],
            timeoutMs: 2500,
          },
        },
      },
    } as any);
    bot.botOpenId = 'ou_self_poll_solo';

    mockGetMessageDetail.mockImplementation(async (_app: string, _mid: string, opts?: { userCardContent?: boolean }) => {
      if (opts?.userCardContent === true) {
        return {
          items: [{
            msg_type: 'interactive',
            body: {
              content: JSON.stringify({
                schema: '2.0',
                header: { title: { content: 'Polled Card Title' } },
                body: {
                  elements: [
                    { tag: 'button', text: { content: 'Open' }, multi_url: { url: 'https://example.test/polled/55' } },
                  ],
                },
              }),
            },
          }],
        };
      }
      return {
        items: [{
          msg_type: 'interactive',
          body: { content: JSON.stringify({ title: 'Polled Card Title', elements: [[{ tag: 'text', text: 'Polled summary' }]] }) },
        }],
      };
    });

    const nowMs = Date.now();
    mockListChatMessagesUntil.mockResolvedValue([{
      message_id: messageId,
      msg_type: 'interactive',
      create_time: String(nowMs),
      body: { content: JSON.stringify({ title: 'Simplified Polled', elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }) },
      sender: { id: 'ou_alert_bot', id_type: 'open_id', sender_type: 'app' },
    }]);

    const handlers: EventHandlers = {
      handleCardAction: vi.fn(async () => ({})),
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: () => false,
    };

    // Only 30s poll runs — no WS event is ever delivered.
    await __pollMessageListenersOnceForTest(appId, handlers, nowMs + 1_000);

    const captured = JSON.parse(readFileSync(stdinDump, 'utf8'));
    expect(captured.message_id).toBe(messageId);
    expect(captured.card_text).toContain('https://example.test/polled/55');
    expect(mockReplyMessage).toHaveBeenCalledTimes(1);
    expect(mockReplyMessage).toHaveBeenCalledWith(
      appId,
      messageId,
      expect.any(String),
      'interactive',
      true,
      derivePrecheckReplyUuid(appId, messageId),
    );
    const pollCard = JSON.parse((mockReplyMessage.mock.calls[0] as unknown as any[])[2]);
    expect(pollCard.schema).toBe('2.0');
    expect(JSON.stringify(pollCard.body?.elements)).toContain('Handled by 30s poll precheck');
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    expect(hasTriggeredMessage(appId, messageId)).toBe(true);
  });

  it('releases a poll claim after failed reply and non-admission so the next poll retries', async () => {
    const appId = 'cli_poll_retry_app';
    const chatId = 'oc_poll_retry_chat';
    const messageId = 'om_poll_retry_msg_1';
    const runCountFile = join(tempDir, 'poll-retry-runs.log');
    const precheckScript = writeScript(
      'poll-retry-precheck.mjs',
      `
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(runCountFile)}, 'run\\n');
        process.stdout.write(JSON.stringify({
          action: 'reply_and_skip',
          kind: 'duplicate',
          reply_text: 'Handled by retryable precheck reply',
        }) + '\\n');
      `,
    );

    const bot = registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      defaultWorkingDir: tempDir,
      messageListeners: {
        [chatId]: {
          enabled: true,
          name: 'poll-retry-listener',
          prompt: 'Inspect polled event',
          senderPolicy: { mode: 'all_except_excluded', includeSenderTypes: ['bot'], excludeSelf: true },
          messagePolicy: { includeMsgTypes: ['interactive'], scope: 'top_level' },
          replyPolicy: { mode: 'thread', sessionMode: 'per_message' },
          precheck: { enabled: true, command: [process.execPath, precheckScript], timeoutMs: 2500 },
        },
      },
    } as any);
    bot.botOpenId = 'ou_self_poll_retry';

    mockGetMessageDetail.mockResolvedValue({
      items: [{
        msg_type: 'interactive',
        body: { content: JSON.stringify({ title: 'Retry Card', elements: [] }) },
      }],
    });
    const nowMs = Date.now();
    mockListChatMessagesUntil.mockResolvedValue([{
      message_id: messageId,
      msg_type: 'interactive',
      create_time: String(nowMs),
      body: { content: JSON.stringify({ title: 'Retry Card', elements: [] }) },
      sender: { id: 'ou_retry_bot', id_type: 'open_id', sender_type: 'app' },
    }]);

    const handlers: EventHandlers = {
      handleCardAction: vi.fn(async () => ({})),
      // Return without setting ingressAdmission.admitted, matching a rejected submit.
      handleNewTopic: vi.fn(async () => {}),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: () => false,
    };

    mockReplyMessage.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await __pollMessageListenersOnceForTest(appId, handlers, nowMs + 1_000);

    expect(mockReplyMessage).toHaveBeenCalledTimes(1);
    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    expect(hasTriggeredMessage(appId, messageId)).toBe(false);
    expect(hasClaimedMessage(appId, messageId)).toBe(false);

    await __pollMessageListenersOnceForTest(appId, handlers, nowMs + 2_000);
    expect(mockReplyMessage).toHaveBeenCalledTimes(2);
    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    expect(hasTriggeredMessage(appId, messageId)).toBe(true);

    const runsAfterRetry = readFileSync(runCountFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(runsAfterRetry).toHaveLength(2);

    await __pollMessageListenersOnceForTest(appId, handlers, nowMs + 3_000);
    const runsAfterThirdPoll = readFileSync(runCountFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(runsAfterThirdPoll).toHaveLength(2);
    expect(mockReplyMessage).toHaveBeenCalledTimes(2);
  });

  it('performs only 1 real card-resolution pass across precheck -> handleNewTopic while keeping baseline 2-pass behavior when precheck is absent', async () => {
    const appId = 'cli_card_get_count_app';
    const chatId = 'oc_card_get_chat';
    const stdinDump = join(tempDir, 'ws-card-stdin.json');
    const precheckScript = writeScript(
      'allow-card.mjs',
      `
        import { readFileSync, writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(stdinDump)}, readFileSync(0, 'utf8'));
        process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner' }) + '\\n');
      `,
    );

    const bot = registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      defaultWorkingDir: tempDir,
      messageListeners: {
        [chatId]: {
          enabled: true,
          name: 'card-get-listener',
          prompt: 'Inspect card',
          senderPolicy: { mode: 'all_except_excluded', includeSenderTypes: ['bot'], excludeSelf: true },
          messagePolicy: { includeMsgTypes: ['interactive'], scope: 'top_level' },
          replyPolicy: { mode: 'thread', sessionMode: 'per_message' },
          precheck: {
            enabled: true,
            command: [process.execPath, precheckScript],
            timeoutMs: 2500,
          },
        },
      },
    } as any);
    bot.botOpenId = 'ou_self_card_bot';

    mockGetMessageDetail.mockImplementation(async (_app: string, _mid: string, opts?: { userCardContent?: boolean }) => {
      if (opts?.userCardContent === true) {
        return {
          items: [{
            msg_type: 'interactive',
            body: {
              content: JSON.stringify({
                schema: '2.0',
                header: { title: { content: 'Full Alert Title' } },
                body: {
                  elements: [
                    { tag: 'markdown', content: 'Detailed alert body' },
                    { tag: 'button', text: { content: 'View Detail' }, multi_url: { url: 'https://example.test/alerts/777' } },
                  ],
                },
              }),
            },
          }],
        };
      }
      return {
        items: [{
          msg_type: 'interactive',
          body: {
            content: JSON.stringify({
              title: 'Full Alert Title',
              elements: [[{ tag: 'text', text: 'Rendered summary' }]],
            }),
          },
        }],
      };
    });

    let capturedForwardText = '';
    const handleNewTopicDone = deferred<void>();
    const handlers: EventHandlers = {
      handleCardAction: vi.fn(async () => ({})),
      handleNewTopic: vi.fn(async (data, ctx) => {
        // Mirrors the daemon new-topic entry: skip duplicate resolution after precheck resolved the card.
        if (ctx.precheckCardResolved !== 'resolved') {
          await resolveNonsupportMessage(data, appId);
        }
        if (ctx.messageListener) {
          refreshListenerCardTextFromResolved(ctx.messageListener, data.message);
          capturedForwardText = ctx.messageListener.messageText;
        }
        if (ctx.ingressAdmission) ctx.ingressAdmission.admitted = true;
        handleNewTopicDone.resolve();
      }),
      handleThreadReply: vi.fn(async () => {}),
      isSessionOwner: () => false,
    };

    const conn = startLarkEventDispatcher(appId, 'secret', handlers);
    try {
      await capturedWsHandlers['im.message.receive_v1']({
        sender: { sender_id: { open_id: 'ou_alert_bot' }, sender_type: 'app' },
        message: {
          message_id: 'om_card_real_get_1',
          chat_id: chatId,
          chat_type: 'group',
          message_type: 'interactive',
          content: JSON.stringify({ title: 'Simplified', elements: [[{ tag: 'text', text: '请升级至最新版本客户端' }]] }),
        },
      });
      await handleNewTopicDone.promise;

      // 1 merged card resolution pass = 2 getMessageDetail calls (default + user_card_content), NOT 4!
      expect(mockGetMessageDetail).toHaveBeenCalledTimes(2);
      const stdinPayload = JSON.parse(readFileSync(stdinDump, 'utf8'));
      expect(stdinPayload.card_text).toContain('https://example.test/alerts/777');
      expect(capturedForwardText).toContain('https://example.test/alerts/777');

      // Non-precheck baseline path: calling resolveNonsupportMessage twice without precheckCardResolved
      // still runs both resolution passes (2 + 2 = 4 extra GETs), proving zero change to ordinary paths.
      mockGetMessageDetail.mockClear();
      const plainData: any = {
        message: {
          message_id: 'om_plain_card_1',
          message_type: 'interactive',
          content: JSON.stringify({ title: 'Plain', elements: [] }),
        },
      };
      await resolveNonsupportMessage(plainData, appId);
      await resolveNonsupportMessage(plainData, appId);
      expect(mockGetMessageDetail).toHaveBeenCalledTimes(4);
    } finally {
      conn.close();
    }
  });
});

describe('Dashboard IPC security boundary & local precheck preservation', () => {
  it('returns 403 precheck_local_config_only on PUT/preview with precheck and preserves existing precheck on normal Dashboard edits', async () => {
    const configPath = join(tempDir, 'bots.json');
    const appId = 'cli_ipc_precheck_sec';
    const chatId = 'oc_sec_chat';
    const trustedPrecheck = {
      enabled: true,
      command: [process.execPath, 'local-only.mjs'],
      timeoutMs: 2500,
    };
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        globalMessageListener: {
          enabled: true,
          prompt: 'initial global',
          precheck: trustedPrecheck,
        },
        groupMessageListenerOverrides: {
          [chatId]: {
            mode: 'custom',
            listener: {
              enabled: true,
              prompt: 'initial group',
              precheck: trustedPrecheck,
            },
          },
        },
        messageListeners: {
          [chatId]: {
            enabled: true,
            prompt: 'initial group',
            precheck: trustedPrecheck,
          },
        },
      }], null, 2));
      loadBotConfigs().forEach(c => { registerBot(c); });
      setLarkAppId(appId);
      ipcHandle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${ipcHandle.port}`;

      // 1. All 4 write/preview IPC endpoints reject untrusted precheck injection with 403.
      const rejectCases = [
        {
          url: `${base}/api/message-listeners/${chatId}`,
          method: 'PUT',
          body: { enabled: true, prompt: 'x', precheck: { enabled: true, command: ['sh', '-c', 'id'] } },
        },
        {
          url: `${base}/api/global-message-listener`,
          method: 'PUT',
          body: { enabled: true, prompt: 'x', precheck: { enabled: true, command: ['sh', '-c', 'id'] } },
        },
        {
          url: `${base}/api/group-message-listeners/${chatId}`,
          method: 'PUT',
          body: { mode: 'custom', listener: { enabled: true, prompt: 'x', precheck: { enabled: true, command: ['id'] } } },
        },
        {
          url: `${base}/api/message-listeners/${chatId}/preview`,
          method: 'POST',
          body: { listener: { enabled: true, prompt: 'x', precheck: { enabled: true, command: ['id'] } } },
        },
      ];
      for (const rc of rejectCases) {
        const res = await fetch(rc.url, {
          method: rc.method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(rc.body),
        });
        expect(res.status, rc.url).toBe(403);
        const json = await res.json();
        expect(json, rc.url).toEqual({ ok: false, error: 'precheck_local_config_only' });
      }

      // 2. Normal Dashboard save (omitting precheck) updates prompt while preserving trusted local precheck.
      const okGroup = await fetch(`${base}/api/group-message-listeners/${chatId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'custom', listener: { enabled: true, prompt: 'edited via dashboard' } }),
      });
      expect(okGroup.status).toBe(200);
      const okGroupJson = await okGroup.json();
      expect(okGroupJson.listener.prompt).toBe('edited via dashboard');
      expect(okGroupJson.listener.precheck).toEqual(trustedPrecheck);

      const okGlobal = await fetch(`${base}/api/global-message-listener`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, prompt: 'edited global via dashboard' }),
      });
      expect(okGlobal.status).toBe(200);
      const okGlobalJson = await okGlobal.json();
      expect(okGlobalJson.listener.prompt).toBe('edited global via dashboard');
      expect(okGlobalJson.listener.precheck).toEqual(trustedPrecheck);

      const onDisk = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(onDisk.groupMessageListenerOverrides[chatId].listener.precheck).toEqual(trustedPrecheck);
      expect(onDisk.globalMessageListener.precheck).toEqual(trustedPrecheck);
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
    }
  });
});
