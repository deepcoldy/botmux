/**
 * Regression tests for skipping late first-time Feishu/Lark `im.message.receive_v1`
 * redeliveries of messages that were already recalled or deleted before arrival.
 *
 * Covers both pure unit behavior (`checkLateInboundMessageRecalled`) and full
 * real-entry integration through `createLarkEventDispatcherRuntime` against a
 * real local loopback Fake Feishu HTTP server, real `getMessageDetail`/`larkGet`,
 * real disk-backed `seen-message-store`, real SQLite `group-context-store`,
 * real `visible-thread-fallback`, real `BotLoopBreaker`, real `BotRoundGuardStore`,
 * and real `InputCaptureRuntime`.
 */
import './helpers/require-fenced-data-dir.js';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const transports = vi.hoisted(() => new Map<string, { dispatcher: any; lifecycle: any }>());

vi.mock('../src/im/lark/transport/connection.js', () => ({
  startLarkConnection: vi.fn((appId: string, _secret: string, dispatcher: any, _brand: unknown, lifecycle: any) => {
    transports.set(appId, { dispatcher, lifecycle });
    return { close: vi.fn(), isConnected: () => true, switchDomain: () => false };
  }),
}));

import { __testOnly_resetBotRegistry, registerBot, reloadBotOpenApiBaseUrl, type BotConfig } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { messageAckRegistry } from '../src/core/steward/message-ack.js';
import { setSessionHistoryLiveObserver } from '../src/dashboard/session-history-live-bridge.js';
import { resetAssistantMultiUserNoticesForTest } from '../src/im/lark/assistant-command.js';
import { MessageWithdrawnError } from '../src/im/lark/client.js';
import {
  __pollMessageListenersOnceForTest,
  __recoverDurablePrimaryIngressOnceForTest,
  __resetChatStatsForTest,
  __resetEventClaimsForTest,
  createLarkEventDispatcherRuntime,
  markForwardFollowupsSessionsReady,
  type EventHandlers,
} from '../src/im/lark/event-dispatcher.js';
import {
  LATE_INBOUND_RECALL_CHECK_AGE_MS,
  checkLateInboundMessageRecalled,
  isLateInboundMessageAge,
  isMessagePayloadMarkedDeleted,
} from '../src/im/lark/late-recalled-message.js';
import {
  LARK_CODE_APP_SCOPE_MISSING,
  LARK_CODE_FREQUENCY_LIMITED,
  LARK_CODE_MESSAGE_DELETED,
  LARK_CODE_MESSAGE_INVISIBLE,
  LARK_CODE_MESSAGE_WITHDRAWN,
  LARK_CODE_MONTHLY_QUOTA_EXCEEDED,
  LarkApiError,
} from '../src/im/lark/lark-errors.js';
import { _resetReverifyForTest, reverifyPendingCount } from '../src/im/lark/mention-reverify.js';
import { threadPositionCache } from '../src/im/lark/thread-position-cache.js';
import {
  clearVisibleThreadMessages,
  getVisibleThreadMessage,
  rememberVisibleThreadMessage,
} from '../src/im/lark/visible-thread-fallback.js';
import { BotLoopBreaker, botLoopKey } from '../src/services/bot-loop-breaker.js';
import { getBotRoundGuardStore, invalidateBotRoundGuardStore } from '../src/services/bot-round-guard.js';
import {
  _resetGroupContextIngestForTest,
  ingestGroupContextEvent,
  setGroupContextSettingsResolver,
} from '../src/services/group-context-ingest.js';
import {
  _resetGroupContextStoreForTest,
  getGroupContextMessage,
  listGroupContextMessages,
  upsertGroupContextMessage,
} from '../src/services/group-context-store.js';
import { OncallPrivateIntakeStore } from '../src/services/oncall-private-intake.js';
import {
  _resetCacheForTest as resetSeenMessages,
  claimMessageOnce,
  claimTimes,
  hasClaimedMessage,
  hasRecalledMessage,
  recordRecalledMessage,
} from '../src/services/seen-message-store.js';
import {
  isSubstituteEnabledForChat,
} from '../src/services/substitute-chat-toggle-store.js';
import { _resetCacheForTest as resetTriggeredMessages, markMessageTriggered } from '../src/services/triggered-message-store.js';
import { __resetAnchorQueues } from '../src/utils/anchor-serializer.js';

// ─── Part A: Pure unit tests ────────────────────────────────────────────────

describe('checkLateInboundMessageRecalled (unit)', () => {
  const NOW = 1_750_000_000_000;
  const LATE_TIME = String(NOW - LATE_INBOUND_RECALL_CHECK_AGE_MS - 60_000);
  const FRESH_TIME = String(NOW - 10_000);

  it('skips lookup for fresh, boundary-age, future, or unparseable createTime and missing messageId', async () => {
    const getMessageDetail = vi.fn(async () => ({ items: [{ message_id: 'om_any', deleted: true }] }));

    for (const [label, messageId, createTime] of [
      ['fresh', 'om_fresh', FRESH_TIME],
      ['exact boundary', 'om_boundary', String(NOW - LATE_INBOUND_RECALL_CHECK_AGE_MS)],
      ['future skew', 'om_future', String(NOW + 30_000)],
      ['missing createTime', 'om_no_time', undefined],
      ['empty createTime', 'om_empty_time', ''],
      ['whitespace createTime', 'om_blank_time', '   '],
      ['non-numeric createTime', 'om_nan_time', 'not-a-timestamp'],
      ['zero createTime', 'om_zero_time', '0'],
      ['negative createTime', 'om_neg_time', '-1000'],
      ['missing messageId', '', LATE_TIME],
      ['undefined messageId', undefined, LATE_TIME],
    ] as const) {
      const result = await checkLateInboundMessageRecalled({
        larkAppId: 'cli_unit_1',
        messageId,
        chatId: 'oc_chat_1',
        createTime,
        now: NOW,
        getMessageDetail,
      });
      expect(result.gone, label).toBe(false);
    }

    expect(getMessageDetail).not.toHaveBeenCalled();
    expect(isLateInboundMessageAge(FRESH_TIME, NOW)).toBe(false);
    expect(isLateInboundMessageAge(LATE_TIME, NOW)).toBe(true);
    expect(isLateInboundMessageAge('   ', NOW)).toBe(false);
    expect(isMessagePayloadMarkedDeleted({ deleted: true })).toBe(true);
    expect(isMessagePayloadMarkedDeleted({ recalled: true })).toBe(true);
    expect(isMessagePayloadMarkedDeleted({ is_recalled: true })).toBe(true);
    expect(isMessagePayloadMarkedDeleted({ deleted: false })).toBe(false);
  });

  it.each([
    [
      'readback item deleted=true (ignoring unrelated child items)',
      async () => ({
        items: [
          { message_id: 'om_child', chat_id: 'oc_chat_1', deleted: false },
          { message_id: 'om_target', chat_id: 'oc_chat_1', deleted: true },
        ],
      }),
      'readback_deleted',
    ],
    [
      'readback item is_recalled=true',
      async () => ({ items: [{ message_id: 'om_target', chat_id: 'oc_chat_1', is_recalled: true }] }),
      'readback_deleted',
    ],
    [
      'readback item recalled=true',
      async () => ({ items: [{ message_id: 'om_target', chat_id: 'oc_chat_1', recalled: true }] }),
      'readback_deleted',
    ],
    [
      'LarkApiError 230011 (withdrawn)',
      async () => { throw new LarkApiError('Failed to get message (code: 230011)', LARK_CODE_MESSAGE_WITHDRAWN); },
      'error_withdrawn',
    ],
    [
      'Axios HTTP 400 with code 230011',
      async () => {
        const err: any = new Error('Request failed with status code 400');
        err.response = { status: 400, data: { code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn' } };
        throw err;
      },
      'error_withdrawn',
    ],
    [
      'MessageWithdrawnError',
      async () => { throw new MessageWithdrawnError('om_target'); },
      'error_withdrawn',
    ],
    [
      'LarkApiError 230110 (deleted)',
      async () => { throw new LarkApiError('Failed to get message (code: 230110)', LARK_CODE_MESSAGE_DELETED); },
      'error_deleted',
    ],
    [
      'Axios HTTP 400 with code 230110',
      async () => {
        const err: any = new Error('Request failed with status code 400');
        err.response = { status: 400, data: { code: LARK_CODE_MESSAGE_DELETED, msg: 'deleted' } };
        throw err;
      },
      'error_deleted',
    ],
  ])('returns gone=true on authoritative confirmation: %s', async (_label, impl, expectedReason) => {
    const getMessageDetail = vi.fn(impl);
    const result = await checkLateInboundMessageRecalled({
      larkAppId: 'cli_unit_1',
      messageId: 'om_target',
      chatId: 'oc_chat_1',
      createTime: LATE_TIME,
      now: NOW,
      getMessageDetail,
    });
    expect(result).toEqual({ gone: true, reason: expectedReason });
    expect(getMessageDetail).toHaveBeenCalledTimes(1);
    expect(getMessageDetail).toHaveBeenCalledWith(
      'cli_unit_1',
      'om_target',
      expect.objectContaining({
        userCardContent: false,
        timeoutMs: expect.any(Number),
        signal: expect.any(AbortSignal),
      }),
    );
  });

  it.each([
    [
      'message still exists (deleted: false)',
      async () => ({ items: [{ message_id: 'om_target', chat_id: 'oc_chat_1', deleted: false }] }),
      'present',
    ],
    [
      'only a different merge_forward child is deleted',
      async () => ({
        items: [
          { message_id: 'om_other_child', chat_id: 'oc_chat_1', deleted: true },
          { message_id: 'om_target', chat_id: 'oc_chat_1', deleted: false },
        ],
      }),
      'present',
    ],
    [
      'target message missing from items',
      async () => ({ items: [{ message_id: 'om_other', chat_id: 'oc_chat_1', deleted: true }] }),
      'unconfirmed',
    ],
    [
      'returned item chat_id disagrees with expected chatId',
      async () => ({ items: [{ message_id: 'om_target', chat_id: 'oc_other_chat', deleted: true }] }),
      'unconfirmed',
    ],
    [
      'permission denied (99991672)',
      async () => { throw new LarkApiError('Access denied (code: 99991672)', LARK_CODE_APP_SCOPE_MISSING); },
      'lookup_failed',
    ],
    [
      'rate limited (99991400)',
      async () => { throw new LarkApiError('rate limited (code: 99991400)', LARK_CODE_FREQUENCY_LIMITED); },
      'lookup_failed',
    ],
    [
      'monthly quota exceeded (99991403)',
      async () => { throw new LarkApiError('quota exceeded (code: 99991403)', LARK_CODE_MONTHLY_QUOTA_EXCEEDED); },
      'lookup_failed',
    ],
    [
      'message invisible (230050)',
      async () => { throw new LarkApiError('invisible (code: 230050)', LARK_CODE_MESSAGE_INVISIBLE); },
      'lookup_failed',
    ],
    [
      'HTTP 500 server error',
      async () => {
        const err: any = new Error('Internal Server Error');
        err.response = { status: 500, data: { code: 99991500, msg: 'internal' } };
        throw err;
      },
      'lookup_failed',
    ],
    [
      'plain Error mentioning 230011 in free text without structured code',
      async () => { throw new Error('proxy text mentioning 230011 is not a structured Lark code'); },
      'lookup_failed',
    ],
  ])('fails open (gone=false) when %s', async (_label, impl, expectedReason) => {
    const result = await checkLateInboundMessageRecalled({
      larkAppId: 'cli_unit_1',
      messageId: 'om_target',
      chatId: 'oc_chat_1',
      createTime: LATE_TIME,
      now: NOW,
      getMessageDetail: vi.fn(impl),
    });
    expect(result.gone).toBe(false);
    expect(result.reason).toBe(expectedReason);
  });

  it('bounds hung lookups with a hard timeout, aborts the signal, and suppresses late rejections', async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      let rejectLater!: (err: Error) => void;
      const getMessageDetail = vi.fn((_app: string, _id: string, opts: { signal?: AbortSignal }) => {
        capturedSignal = opts.signal;
        return new Promise((_resolve, reject) => {
          rejectLater = reject;
        });
      });

      const pending = checkLateInboundMessageRecalled({
        larkAppId: 'cli_unit_1',
        messageId: 'om_hung',
        chatId: 'oc_chat_1',
        createTime: LATE_TIME,
        now: NOW,
        timeoutMs: 250,
        getMessageDetail,
      });

      await vi.advanceTimersByTimeAsync(250);
      const result = await pending;
      expect(result).toEqual({ gone: false, reason: 'timeout' });
      expect(capturedSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Late rejection after timeout must not surface as unhandledRejection.
      rejectLater(new Error('late socket close'));
      await Promise.resolve();
    } finally {
      vi.useRealTimers();
    }
  });

  it('propagates parent AbortSignal cancellation cleanly without waiting for timeout', async () => {
    const parent = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const getMessageDetail = vi.fn((_app: string, _id: string, opts: { signal?: AbortSignal }) => {
      capturedSignal = opts.signal;
      return new Promise(() => {});
    });

    const pending = checkLateInboundMessageRecalled({
      larkAppId: 'cli_unit_1',
      messageId: 'om_abort',
      chatId: 'oc_chat_1',
      createTime: LATE_TIME,
      now: NOW,
      timeoutMs: 10_000,
      signal: parent.signal,
      getMessageDetail,
    });

    parent.abort(new Error('leadership lost'));
    const result = await pending;
    expect(result).toEqual({ gone: false, reason: 'aborted' });
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe('seen-message-store scoped recall evidence persistence & isolation (unit)', () => {
  it('persists across cache reset (restart), isolates app/domain/chat/tenant/TTL, and does not pollute delivery claims', () => {
    resetSeenMessages();
    const baseNow = Date.now();
    const scopeA = { chatId: 'oc_unit_a', domainScope: 'feishu|https://open.feishu.cn', tenantKey: 'tenant_1' };
    const scopeLark = { chatId: 'oc_unit_a', domainScope: 'lark|https://open.larksuite.com', tenantKey: 'tenant_1' };

    recordRecalledMessage('cli_store_a', 'om_store_1', scopeA, baseNow);
    // Must not pollute ordinary delivery claims or outage-recovery watermarks.
    expect(hasClaimedMessage('cli_store_a', 'om_store_1', baseNow)).toBe(false);
    expect(claimTimes('cli_store_a', baseNow).latestAt).toBeUndefined();

    // Simulate restart (drop in-memory cache, keep disk sidecar).
    resetSeenMessages();

    expect(hasRecalledMessage('cli_store_a', 'om_store_1', scopeA, baseNow + 5_000)).toBe(true);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', { chatId: 'oc_unit_a', domainScope: scopeA.domainScope }, baseNow + 5_000)).toBe(true);

    // Negative isolation checks: app, domain/brand, chat, tenant, expiry (past 24h).
    expect(hasRecalledMessage('cli_store_b', 'om_store_1', scopeA, baseNow + 5_000)).toBe(false);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', scopeLark, baseNow + 5_000)).toBe(false);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', { ...scopeA, chatId: 'oc_unit_b' }, baseNow + 5_000)).toBe(false);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', { ...scopeA, tenantKey: 'tenant_2' }, baseNow + 5_000)).toBe(false);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', scopeA, baseNow + 25 * 60 * 60_000)).toBe(false);

    // Multi-tenant coexistence: tenant_2 recall coexists with tenant_1 without overwriting it.
    recordRecalledMessage('cli_store_a', 'om_store_1', { ...scopeA, tenantKey: 'tenant_2' }, baseNow + 1_000);
    resetSeenMessages();
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', scopeA, baseNow + 6_000)).toBe(true);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', { ...scopeA, tenantKey: 'tenant_2' }, baseNow + 6_000)).toBe(true);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', { ...scopeA, tenantKey: 'tenant_3' }, baseNow + 6_000)).toBe(false);

    // Multi-domain coexistence on same (app, chat, messageId).
    recordRecalledMessage('cli_store_a', 'om_store_1', scopeLark, baseNow + 2_000);
    resetSeenMessages();
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', scopeA, baseNow + 7_000)).toBe(true);
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', scopeLark, baseNow + 7_000)).toBe(true);

    // Unscoped tenant (e.g. history recovery) matches tenant-scoped WS lookup on same (app, domain, chat).
    expect(hasRecalledMessage('cli_store_a', 'om_store_1', { chatId: 'oc_unit_a', domainScope: scopeA.domainScope, unscopedOnly: true }, baseNow + 7_000)).toBe(false);
    recordRecalledMessage('cli_store_a', 'om_hist_notenant', { chatId: 'oc_unit_a', domainScope: scopeA.domainScope }, baseNow);
    resetSeenMessages();
    expect(hasRecalledMessage('cli_store_a', 'om_hist_notenant', scopeA, baseNow + 5_000)).toBe(true);
    expect(hasRecalledMessage('cli_store_a', 'om_hist_notenant', { chatId: 'oc_unit_a', domainScope: scopeA.domainScope, unscopedOnly: true }, baseNow + 5_000)).toBe(true);
    expect(hasRecalledMessage('cli_store_a', 'om_hist_notenant', { ...scopeA, chatId: 'oc_unit_b' }, baseNow + 5_000)).toBe(false);

    // Already-expired recall timestamps (>24h old) must not be appended to the NDJSON sidecar.
    const expiredStoreId = 'om_store_expired_direct';
    recordRecalledMessage('cli_store_a', expiredStoreId, scopeA, baseNow - 25 * 60 * 60_000);
    const storeEvidencePath = join(config.session.dataDir, 'dedup', 'seen-message-evidence-cli_store_a.ndjson');
    expect(readFileSync(storeEvidencePath, 'utf8')).not.toContain(expiredStoreId);
  });
});

// ─── Part B: End-to-end integration against real event-dispatcher + fake Feishu HTTP server ───

type FakeMessageBehavior =
  | { kind: 'item'; item: Record<string, unknown> }
  | { kind: 'sequence'; items: Record<string, unknown>[] }
  | { kind: 'httpError'; status: number; code: number; msg: string }
  | { kind: 'codeError'; code: number; msg: string }
  | { kind: 'destroySocket' }
  | { kind: 'hold'; release: Promise<void>; onHit?: () => void; thenItem?: Record<string, unknown> };

interface RecordedLookup {
  appId: string;
  messageId: string;
  query: string;
}

interface RecordedOutbound {
  op: 'reply' | 'create' | 'forward';
  appId: string;
  targetId?: string;
}

describe('late recalled inbound redelivery via real event-dispatcher entry', () => {
  const USER_OPEN_ID = 'ou_test_owner_001';
  const STRANGER_OPEN_ID = 'ou_test_stranger_002';
  const TEAMMATE_OPEN_ID = 'ou_test_teammate_003';
  const PEER_BOT_APP_ID = 'cli_peer_bot_009';
  const PEER_BOT_OPEN_ID = 'ou_peer_bot_009';

  let server: http.Server;
  let baseUrl = '';
  let appSeq = 0;

  const tokenToApp = new Map<string, string>();
  const chatModes = new Map<string, 'p2p' | 'group' | 'topic'>();
  const chatModeErrors = new Set<string>();
  const chatUserCounts = new Map<string, number>();
  const chatHistoryRows = new Map<string, Record<string, unknown>[]>();
  const listedChats = new Map<string, Array<{ chat_id: string; name: string; chat_status?: string; chat_mode?: string }>>();
  const messageBehaviors = new Map<string, FakeMessageBehavior>();
  const lookupLog: RecordedLookup[] = [];
  const outboundCalls: RecordedOutbound[] = [];
  const cleanups: Array<() => void> = [];

  const behaviorKey = (appId: string, messageId: string) => `${appId}\0${messageId}`;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          let appId = 'unknown';
          try { appId = JSON.parse(body || '{}').app_id ?? 'unknown'; } catch { /* ignore */ }
          const token = `tok_${appId}`;
          tokenToApp.set(token, appId);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: token, expire: 7200 }));
          return;
        }

        const auth = String(req.headers.authorization ?? '');
        const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
        const appId = tokenToApp.get(token) ?? 'unknown';

        if (req.method === 'GET' && url.pathname === '/open-apis/im/v1/chats') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { items: listedChats.get(appId) ?? [], has_more: false } }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/open-apis/im/v1/messages') {
          const containerId = url.searchParams.get('container_id') ?? '';
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { items: chatHistoryRows.get(containerId) ?? [], has_more: false } }));
          return;
        }

        const chatMatch = /^\/open-apis\/im\/v1\/chats\/([^/]+)$/.exec(url.pathname);
        if (req.method === 'GET' && chatMatch) {
          const chatId = decodeURIComponent(chatMatch[1]!);
          if (chatModeErrors.has(chatId)) {
            res.writeHead(500, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 99991500, msg: 'internal' }));
            return;
          }
          const mode = chatModes.get(chatId) ?? 'group';
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              chat_id: chatId,
              chat_mode: mode,
              name: 'SyntheticChat',
              ...(mode === 'p2p'
              ? { user_count: '1', bot_count: '1' }
              : { user_count: String(chatUserCounts.get(chatId) ?? 3), bot_count: '2' }),
            },
          }));
          return;
        }

        const msgMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
        if (req.method === 'GET' && msgMatch) {
          const messageId = decodeURIComponent(msgMatch[1]!);
          lookupLog.push({ appId, messageId, query: url.search });
          const behavior = messageBehaviors.get(behaviorKey(appId, messageId))
            ?? messageBehaviors.get(messageId);
          if (!behavior) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 0, msg: 'ok', data: { items: [] } }));
            return;
          }
          if (behavior.kind === 'destroySocket') {
            req.socket.destroy();
            return;
          }
          if (behavior.kind === 'sequence') {
            const item = behavior.items.shift()
              ?? { message_id: messageId, chat_id: '', deleted: false };
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 0, msg: 'ok', data: { items: [item] } }));
            return;
          }
          if (behavior.kind === 'hold') {
            behavior.onHit?.();
            void behavior.release.then(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({
                  code: 0,
                  msg: 'ok',
                  data: { items: behavior.thenItem ? [behavior.thenItem] : [] },
                }));
              }
            });
            return;
          }
          if (behavior.kind === 'httpError') {
            res.writeHead(behavior.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: behavior.code, msg: behavior.msg }));
            return;
          }
          if (behavior.kind === 'codeError') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: behavior.code, msg: behavior.msg }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 0, msg: 'ok', data: { items: [behavior.item] } }));
          return;
        }

        const forwardMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/forward$/.exec(url.pathname);
        if (req.method === 'POST' && forwardMatch) {
          const messageId = decodeURIComponent(forwardMatch[1]!);
          outboundCalls.push({ op: 'forward', appId, targetId: messageId });
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              message_id: `om_out_fwd_${outboundCalls.length}`,
              chat_id: `oc_dm_fwd_${outboundCalls.length}`,
              msg_type: 'text',
              body: { content: JSON.stringify({ text: 'forwarded' }) },
            },
          }));
          return;
        }

        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 404, msg: `unhandled ${req.method} ${url.pathname}` }));
      });
    });

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  beforeEach(() => {
    tokenToApp.clear();
    chatModes.clear();
    chatModeErrors.clear();
    chatUserCounts.clear();
    chatHistoryRows.clear();
    listedChats.clear();
    messageBehaviors.clear();
    lookupLog.length = 0;
    outboundCalls.length = 0;
    transports.clear();
    setSessionHistoryLiveObserver(undefined);
    resetAssistantMultiUserNoticesForTest();
    rmSync(join(config.session.dataDir, 'substitute-chat-toggles.json'), { force: true });
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    __resetChatStatsForTest();
    _resetReverifyForTest();
    __resetAnchorQueues();
    resetSeenMessages();
    resetTriggeredMessages();
    _resetGroupContextIngestForTest();
    clearVisibleThreadMessages();
  });

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
    setSessionHistoryLiveObserver(undefined);
    resetAssistantMultiUserNoticesForTest();
    rmSync(join(config.session.dataDir, 'substitute-chat-toggles.json'), { force: true });
    _resetGroupContextStoreForTest();
    _resetGroupContextIngestForTest();
    invalidateBotRoundGuardStore(config.session.dataDir);
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    __resetChatStatsForTest();
    _resetReverifyForTest();
    __resetAnchorQueues();
    resetSeenMessages();
    resetTriggeredMessages();
    clearVisibleThreadMessages();
  });

  interface TestBot {
    appId: string;
    botOpenId: string;
    woke: Array<{ handler: 'new-topic' | 'thread-reply'; messageId: string; chatId: string; forwardSeedId?: string }>;
    handlers: EventHandlers;
    runtime: ReturnType<typeof createLarkEventDispatcherRuntime>;
    receive: (event: any) => any;
    recall: (event: any) => any;
    update: (event: any) => any;
  }

  function createBot(opts: {
    appId?: string;
    botOpenId?: string;
    allowedUsers?: string[];
    configPatch?: Partial<BotConfig>;
    runtimeOptions?: Parameters<typeof createLarkEventDispatcherRuntime>[5];
    handlersPatch?: Partial<EventHandlers>;
  } = {}): TestBot {
    appSeq += 1;
    const appId = opts.appId ?? `cli_late_recall_${appSeq}`;
    const botOpenId = opts.botOpenId ?? `ou_bot_late_${appSeq}`;
    const state = registerBot({
      name: `Bot${appSeq}`,
      larkAppId: appId,
      larkAppSecret: `sec_${appId}`,
      cliId: 'claude-code',
      allowedUsers: opts.allowedUsers ?? [USER_OPEN_ID],
      openApiBaseUrl: baseUrl,
      ...opts.configPatch,
    });
    state.botOpenId = botOpenId;
    state.botName = `Bot${appSeq}`;
    // Intercept SDK outbound write primitives on the real client so replyMessage /
    // sendUserMessage / forwardMessageReceipt actually succeed & record calls without
    // tripping @larksuiteoapi/node-sdk's `:port` path-param parser on 127.0.0.1:<port>,
    // while keeping ALL read APIs (getMessageDetail/larkGet/getChatInfo) 100% live HTTP.
    const msgApi = (state.client as any).im.v1.message;
    msgApi.reply = async (args: any) => {
      outboundCalls.push({ op: 'reply', appId, targetId: args?.path?.message_id });
      return { code: 0, msg: 'ok', data: { message_id: `om_out_reply_${outboundCalls.length}` } };
    };
    msgApi.create = async (args: any) => {
      outboundCalls.push({ op: 'create', appId, targetId: args?.data?.receive_id });
      return { code: 0, msg: 'ok', data: { message_id: `om_out_create_${outboundCalls.length}`, chat_id: `oc_dm_${outboundCalls.length}` } };
    };
    msgApi.forward = async (args: any) => {
      outboundCalls.push({ op: 'forward', appId, targetId: args?.path?.message_id });
      return {
        code: 0,
        msg: 'ok',
        data: {
          message_id: `om_out_fwd_${outboundCalls.length}`,
          chat_id: `oc_dm_fwd_${outboundCalls.length}`,
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'forwarded' }) },
        },
      };
    };

    markForwardFollowupsSessionsReady(appId);

    const woke: TestBot['woke'] = [];
    const handlers: EventHandlers = {
      handleNewTopic: async (_data, ctx) => {
        woke.push({
          handler: 'new-topic',
          messageId: ctx.messageId,
          chatId: ctx.chatId,
          ...(ctx.forwardSeedData?.message?.message_id ? { forwardSeedId: ctx.forwardSeedData.message.message_id } : {}),
        });
        if (ctx.ingressAdmission) ctx.ingressAdmission.admitted = true;
      },
      handleThreadReply: async (_data, ctx) => {
        woke.push({
          handler: 'thread-reply',
          messageId: ctx.messageId,
          chatId: ctx.chatId,
          ...(ctx.forwardSeedData?.message?.message_id ? { forwardSeedId: ctx.forwardSeedData.message.message_id } : {}),
        });
        if (ctx.ingressAdmission) ctx.ingressAdmission.admitted = true;
      },
      handleCardAction: async () => undefined,
      isSessionOwner: () => false,
      resolveDurableSession: (ctx) => ({
        sessionId: `sess_${ctx.anchor}`,
        larkAppId: appId,
        chatId: ctx.chatId,
        scope: ctx.scope,
        anchor: ctx.anchor,
        status: 'active',
      } as any),
      ...opts.handlersPatch,
    };
    const runtime = createLarkEventDispatcherRuntime(
      appId,
      `sec_${appId}`,
      handlers,
      'feishu',
      undefined,
      opts.runtimeOptions ?? {},
    );
    runtime.connect();
    cleanups.push(() => runtime.close());
    const dispatcher = transports.get(appId)!.dispatcher;
    return {
      appId,
      botOpenId,
      woke,
      handlers,
      runtime,
      receive: (event: any) => dispatcher.handles.get('im.message.receive_v1')(event),
      recall: (event: any) => dispatcher.handles.get('im.message.recalled_v1')(event),
      update: (event: any) => dispatcher.handles.get('im.message.updated_v1')(event),
    };
  }

  const dmEvent = (messageId: string, chatId: string, text: string, createTime: string, openId = USER_OPEN_ID) => ({
    header: { event_id: `evt_${messageId}_${Math.random().toString(36).slice(2, 6)}`, event_type: 'im.message.receive_v1' },
    sender: { sender_id: { open_id: openId }, sender_type: 'user' },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: 'text',
      create_time: createTime,
      content: JSON.stringify({ text }),
    },
  });

  const groupEvent = (
    messageId: string,
    chatId: string,
    text: string,
    createTime: string,
    opts: {
      openId?: string;
      senderType?: 'user' | 'app';
      senderAppId?: string;
      mentionBotOpenId?: string;
      extraMentions?: Array<{ key: string; name: string; id: { open_id: string } }>;
      rootId?: string;
      parentId?: string;
      threadId?: string;
      messageType?: string;
      rawContent?: string;
    } = {},
  ) => ({
    header: { event_id: `evt_${messageId}_${Math.random().toString(36).slice(2, 6)}`, event_type: 'im.message.receive_v1' },
    sender: {
      sender_id: {
        open_id: opts.openId ?? USER_OPEN_ID,
        ...(opts.senderAppId ? { app_id: opts.senderAppId } : {}),
      },
      sender_type: opts.senderType ?? 'user',
    },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'group',
      message_type: opts.messageType ?? 'text',
      create_time: createTime,
      ...(opts.rootId ? { root_id: opts.rootId } : {}),
      ...(opts.parentId ? { parent_id: opts.parentId } : {}),
      ...(opts.threadId ? { thread_id: opts.threadId } : {}),
      content: opts.rawContent ?? JSON.stringify({ text: opts.mentionBotOpenId ? `@_user_1 ${text}` : text }),
      ...(opts.mentionBotOpenId || opts.extraMentions
        ? {
            mentions: [
              ...(opts.mentionBotOpenId
                ? [{ key: '@_user_1', name: 'Bot', id: { open_id: opts.mentionBotOpenId } }]
                : []),
              ...(opts.extraMentions ?? []),
            ],
          }
        : {}),
    },
  });

  const sentAgo = (ms: number) => String(Date.now() - ms);

  it.each([
    [
      'readback deleted=true',
      (id: string, chatId: string): FakeMessageBehavior => ({
        kind: 'item',
        item: { message_id: id, chat_id: chatId, msg_type: 'text', deleted: true, body: { content: 'This message was recalled' } },
      }),
    ],
    [
      'HTTP 400 code 230011 (withdrawn)',
      (): FakeMessageBehavior => ({ kind: 'httpError', status: 400, code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn' }),
    ],
    [
      'HTTP 200 code 230110 (deleted)',
      (): FakeMessageBehavior => ({ kind: 'codeError', code: LARK_CODE_MESSAGE_DELETED, msg: 'deleted' }),
    ],
  ])('skips late recalled DM and group @mention (%s) and delivers a subsequent normal question', async (_label, makeBehavior) => {
    const bot = createBot();
    const dmChat = 'oc_dm_recalled';
    const grpChat = 'oc_grp_recalled';
    chatModes.set(dmChat, 'p2p');
    chatModes.set(grpChat, 'group');

    messageBehaviors.set(behaviorKey(bot.appId, 'om_dm_old_gone'), makeBehavior('om_dm_old_gone', dmChat));
    messageBehaviors.set(behaviorKey(bot.appId, 'om_grp_old_gone'), makeBehavior('om_grp_old_gone', grpChat));

    const lateTime = sentAgo(65 * 60_000);
    const freshTime = sentAgo(5_000);

    bot.receive(dmEvent('om_dm_old_gone', dmChat, 'recalled DM question', lateTime));
    bot.receive(dmEvent('om_dm_next', dmChat, 'normal DM follow-up', freshTime));
    bot.receive(groupEvent('om_grp_old_gone', grpChat, 'recalled group question', lateTime, { mentionBotOpenId: bot.botOpenId }));
    bot.receive(groupEvent('om_grp_next', grpChat, 'normal group follow-up', freshTime, { mentionBotOpenId: bot.botOpenId }));

    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId).sort()).toEqual(['om_dm_next', 'om_grp_next']);
    });

    expect(outboundCalls).toEqual([]);
    expect(lookupLog.map(l => l.messageId).sort()).toEqual(['om_dm_old_gone', 'om_grp_old_gone']);
    expect(lookupLog.every(l => !l.query.includes('user_card_content'))).toBe(true);
  });

  it('delivers fresh messages without any readback lookup and delivers late still-existing messages once', async () => {
    const bot = createBot();
    const dmChat = 'oc_dm_controls';
    chatModes.set(dmChat, 'p2p');

    messageBehaviors.set(behaviorKey(bot.appId, 'om_fresh_ok'), {
      kind: 'item',
      item: { message_id: 'om_fresh_ok', chat_id: dmChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(bot.appId, 'om_late_alive'), {
      kind: 'item',
      item: { message_id: 'om_late_alive', chat_id: dmChat, msg_type: 'text', deleted: false },
    });

    bot.receive(dmEvent('om_fresh_ok', dmChat, 'fresh prompt', sentAgo(5_000)));
    bot.receive(dmEvent('om_late_alive', dmChat, 'late still-existing prompt', sentAgo(65 * 60_000)));

    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_fresh_ok', 'om_late_alive']);
    });
    expect(lookupLog.map(l => l.messageId)).toEqual(['om_late_alive']);
  });

  it.each([
    ['HTTP 500 server error', { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' } as FakeMessageBehavior],
    ['permission denied (99991672)', { kind: 'httpError', status: 403, code: LARK_CODE_APP_SCOPE_MISSING, msg: 'no scope' } as FakeMessageBehavior],
    ['rate limited (99991400)', { kind: 'httpError', status: 429, code: LARK_CODE_FREQUENCY_LIMITED, msg: 'rate limited' } as FakeMessageBehavior],
    ['socket disconnect', { kind: 'destroySocket' } as FakeMessageBehavior],
  ])('fails open and delivers a late message once when readback hits %s', async (_label, behavior) => {
    const bot = createBot();
    const dmChat = 'oc_dm_failopen';
    chatModes.set(dmChat, 'p2p');
    messageBehaviors.set(behaviorKey(bot.appId, 'om_late_err'), behavior);

    bot.receive(dmEvent('om_late_err', dmChat, 'important delayed prompt', sentAgo(10 * 60_000)));

    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_late_err']);
    });
    expect(lookupLog.map(l => l.messageId)).toEqual(['om_late_err']);
  });

  it('does not query Feishu for unaddressed late group chatter or target-only /grant mentions', async () => {
    const bot = createBot();
    const grpChat = 'oc_grp_chatter';
    chatModes.set(grpChat, 'group');

    bot.receive(groupEvent('om_late_chatter', grpChat, 'just chatting without mention', sentAgo(15 * 60_000)));
    // `@OtherBot /grant @ThisBot`: ThisBot is only the target of /grant, never addressed.
    bot.receive(groupEvent('om_late_grant_target', grpChat, '', sentAgo(15 * 60_000), {
      rawContent: JSON.stringify({ text: '@_user_1 /grant @_user_2' }),
      extraMentions: [
        { key: '@_user_1', name: 'OtherBot', id: { open_id: PEER_BOT_OPEN_ID } },
        { key: '@_user_2', name: 'ThisBot', id: { open_id: bot.botOpenId } },
      ],
    }));
    bot.receive(groupEvent('om_fresh_ping', grpChat, 'ping bot', sentAgo(2_000), { mentionBotOpenId: bot.botOpenId }));

    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_fresh_ping']);
    });
    expect(lookupLog).toEqual([]);
  });

  it('keeps teammate group context intact, never persists recalled text, and emits live history recall', async () => {
    const bot = createBot();
    const grpChat = 'oc_grp_ctx_preserve';
    chatModes.set(grpChat, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    const liveEvents: Array<{ kind: string; messageId?: string }> = [];
    setSessionHistoryLiveObserver(ev => liveEvents.push({
      kind: ev.kind,
      messageId: ev.kind === 'recall' ? ev.messageId : ev.message?.message?.message_id,
    }));

    messageBehaviors.set(behaviorKey(bot.appId, 'om_recalled_secret'), {
      kind: 'item',
      item: { message_id: 'om_recalled_secret', chat_id: grpChat, msg_type: 'text', deleted: true },
    });

    bot.receive(groupEvent('om_teammate_line', grpChat, 'release branch is ready', sentAgo(20_000), { openId: TEAMMATE_OPEN_ID }));
    bot.receive(groupEvent('om_recalled_secret', grpChat, 'sensitive recalled prompt', sentAgo(65 * 60_000), { mentionBotOpenId: bot.botOpenId }));
    bot.receive(groupEvent('om_real_ask', grpChat, 'what is the release status?', sentAgo(2_000), { mentionBotOpenId: bot.botOpenId }));

    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_real_ask']);
    });

    const stored = listGroupContextMessages(bot.appId, grpChat).messages;
    const teammateRow = stored.find(m => m.messageId === 'om_teammate_line');
    const recalledRows = stored.filter(m => m.messageId === 'om_recalled_secret');
    expect(teammateRow).toMatchObject({ deleted: false, text: 'release branch is ready' });
    expect(recalledRows).toHaveLength(1);
    expect(recalledRows[0]).toMatchObject({ deleted: true, text: '' });
    expect(JSON.stringify(stored)).not.toContain('sensitive recalled prompt');
    expect(liveEvents.some(e => e.kind === 'recall' && e.messageId === 'om_recalled_secret')).toBe(true);
  });

  it('deduplicates repeated redeliveries across restarts without extra lookups', async () => {
    const appId = `cli_persist_restart_${++appSeq}`;
    const botOpenId = `ou_bot_persist_${appSeq}`;
    const dmChat = 'oc_dm_restart';
    chatModes.set(dmChat, 'p2p');

    messageBehaviors.set(behaviorKey(appId, 'om_dup_recalled'), {
      kind: 'httpError',
      status: 400,
      code: LARK_CODE_MESSAGE_WITHDRAWN,
      msg: 'withdrawn',
    });
    messageBehaviors.set(behaviorKey(appId, 'om_dup_alive'), {
      kind: 'item',
      item: { message_id: 'om_dup_alive', chat_id: dmChat, msg_type: 'text', deleted: false },
    });

    const firstBoot = createBot({ appId, botOpenId });
    const lateTime = sentAgo(20 * 60_000);
    firstBoot.receive(dmEvent('om_dup_recalled', dmChat, 'recalled once', lateTime));
    firstBoot.receive(dmEvent('om_dup_alive', dmChat, 'alive once', lateTime));

    await vi.waitFor(() => {
      expect(firstBoot.woke.map(w => w.messageId)).toEqual(['om_dup_alive']);
    });
    expect(lookupLog.map(l => l.messageId)).toEqual(['om_dup_recalled', 'om_dup_alive']);

    firstBoot.runtime.close();
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    resetSeenMessages();
    resetTriggeredMessages();
    transports.clear();

    const secondBoot = createBot({ appId, botOpenId });
    secondBoot.receive(dmEvent('om_dup_recalled', dmChat, 'recalled once', lateTime));
    secondBoot.receive(dmEvent('om_dup_alive', dmChat, 'alive once', lateTime));
    secondBoot.receive(dmEvent('om_after_restart', dmChat, 'fresh after restart', sentAgo(2_000)));

    await vi.waitFor(() => {
      expect(secondBoot.woke.map(w => w.messageId)).toEqual(['om_after_restart']);
    });
    expect(lookupLog.map(l => l.messageId)).toEqual(['om_dup_recalled', 'om_dup_alive']);
  });

  it('isolates lookups and outcomes across different apps and concurrent chats', async () => {
    const botA = createBot();
    const botB = createBot();
    const sharedChat = 'oc_grp_multi_app';
    const otherChat = 'oc_dm_other';
    chatModes.set(sharedChat, 'group');
    chatModes.set(otherChat, 'p2p');

    messageBehaviors.set(behaviorKey(botA.appId, 'om_shared_late'), {
      kind: 'item',
      item: { message_id: 'om_shared_late', chat_id: sharedChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(botB.appId, 'om_shared_late'), {
      kind: 'httpError',
      status: 403,
      code: LARK_CODE_APP_SCOPE_MISSING,
      msg: 'no scope for app B',
    });

    const lateTime = sentAgo(30 * 60_000);
    botA.receive(groupEvent('om_shared_late', sharedChat, 'late shared', lateTime, { mentionBotOpenId: botA.botOpenId }));
    botB.receive(groupEvent('om_shared_late', sharedChat, 'late shared', lateTime, { mentionBotOpenId: botB.botOpenId }));
    botA.receive(dmEvent('om_other_chat_fresh', otherChat, 'separate chat prompt', sentAgo(2_000)));

    await vi.waitFor(() => {
      expect(botA.woke.map(w => w.messageId)).toEqual(['om_other_chat_fresh']);
      expect(botB.woke.map(w => w.messageId)).toEqual(['om_shared_late']);
    });
    expect(lookupLog).toEqual(expect.arrayContaining([
      expect.objectContaining({ appId: botA.appId, messageId: 'om_shared_late' }),
      expect.objectContaining({ appId: botB.appId, messageId: 'om_shared_late' }),
    ]));
    expect(lookupLog.filter(l => l.messageId === 'om_other_chat_fresh')).toEqual([]);
  });

  it('does not issue redundant readbacks for alive lark-history backfill events, but drops deleted payloads', async () => {
    const bot = createBot();
    const dmChat = 'oc_dm_history';
    chatModes.set(dmChat, 'p2p');
    messageBehaviors.set(behaviorKey(bot.appId, 'om_from_history'), {
      kind: 'item',
      item: { message_id: 'om_from_history', chat_id: dmChat, msg_type: 'text', deleted: true },
    });

    const historyAlive = {
      ...dmEvent('om_from_history', dmChat, 'backfilled prompt', sentAgo(45 * 60_000)),
      __durableRecovery: { source: 'lark-history', ingressGap: true },
    };
    const historyDeleted = {
      ...dmEvent('om_from_history_deleted', dmChat, 'already marked deleted', sentAgo(45 * 60_000)),
      __durableRecovery: { source: 'lark-history' },
    };
    (historyDeleted.message as any).deleted = true;

    bot.receive(historyDeleted);
    bot.receive(historyAlive);

    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_from_history']);
    });
    expect(lookupLog).toEqual([]);
  });

  it('skips late recalled dispatcher slash commands, group grant cards, p2p denied replies, and p2p owner-DM grants (with positive fresh controls)', async () => {
    // 1. Dispatcher slash command (/substitute off) + group grant card + p2pDeniedReply
    const bot1 = createBot({
      configPatch: {
        p2pDeniedReply: 'Unauthorized DM notice',
        substituteMode: { enabled: true, targets: [{ openId: TEAMMATE_OPEN_ID }] },
      },
    });
    const grpChat = 'oc_grp_cmd_guard';
    const strangerDm1 = 'oc_dm_stranger_1';
    chatModes.set(grpChat, 'group');
    chatModes.set(strangerDm1, 'p2p');

    const lateTime = sentAgo(30 * 60_000);
    messageBehaviors.set(behaviorKey(bot1.appId, 'om_recalled_sub_cmd'), {
      kind: 'item',
      item: { message_id: 'om_recalled_sub_cmd', chat_id: grpChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(bot1.appId, 'om_recalled_grp_grant'), {
      kind: 'item',
      item: { message_id: 'om_recalled_grp_grant', chat_id: grpChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(bot1.appId, 'om_recalled_p2p_denied'), {
      kind: 'httpError',
      status: 400,
      code: LARK_CODE_MESSAGE_WITHDRAWN,
      msg: 'withdrawn',
    });

    bot1.receive(groupEvent('om_recalled_sub_cmd', grpChat, '/substitute off', lateTime, { mentionBotOpenId: bot1.botOpenId }));
    bot1.receive(groupEvent('om_recalled_grp_grant', grpChat, 'stranger ask', lateTime, {
      openId: STRANGER_OPEN_ID,
      mentionBotOpenId: bot1.botOpenId,
    }));
    bot1.receive(dmEvent('om_recalled_p2p_denied', strangerDm1, 'stranger dm', lateTime, STRANGER_OPEN_ID));
    bot1.receive(groupEvent('om_sentinel_1', grpChat, 'sentinel', sentAgo(1_000), { mentionBotOpenId: bot1.botOpenId }));

    await vi.waitFor(() => {
      expect(bot1.woke.map(w => w.messageId)).toEqual(['om_sentinel_1']);
    });
    await vi.waitFor(() => {
      expect(lookupLog.map(l => l.messageId)).toEqual(expect.arrayContaining([
        'om_recalled_sub_cmd',
        'om_recalled_grp_grant',
        'om_recalled_p2p_denied',
      ]));
    });
    expect(isSubstituteEnabledForChat(bot1.appId, grpChat)).toBe(true);
    expect(outboundCalls).toEqual([]);

    // Positive fresh controls prove these exact paths DO mutate state / emit outbound calls when not recalled.
    bot1.receive(groupEvent('om_fresh_sub_cmd', grpChat, '/substitute off', sentAgo(1_000), { mentionBotOpenId: bot1.botOpenId }));
    bot1.receive(groupEvent('om_fresh_grp_grant', grpChat, 'stranger fresh', sentAgo(1_000), {
      openId: STRANGER_OPEN_ID,
      mentionBotOpenId: bot1.botOpenId,
    }));
    bot1.receive(dmEvent('om_fresh_p2p_denied', strangerDm1, 'stranger fresh dm', sentAgo(1_000), STRANGER_OPEN_ID));

    await vi.waitFor(() => {
      expect(isSubstituteEnabledForChat(bot1.appId, grpChat)).toBe(false);
      expect(outboundCalls.some(c => c.targetId === 'om_fresh_grp_grant')).toBe(true);
      expect(outboundCalls.some(c => c.targetId === 'om_fresh_p2p_denied')).toBe(true);
    });

    // 2. grantRequestToOwnerDm path (late recalled skipped vs fresh emits owner DM)
    outboundCalls.length = 0;
    const bot2 = createBot({ configPatch: { grantRequestToOwnerDm: true } });
    const strangerDm2 = 'oc_dm_stranger_2';
    chatModes.set(strangerDm2, 'p2p');
    messageBehaviors.set(behaviorKey(bot2.appId, 'om_recalled_p2p_grant'), {
      kind: 'item',
      item: { message_id: 'om_recalled_p2p_grant', chat_id: strangerDm2, msg_type: 'text', deleted: true },
    });

    bot2.receive(dmEvent('om_recalled_p2p_grant', strangerDm2, 'recalled grant ask', lateTime, STRANGER_OPEN_ID));
    bot2.receive(dmEvent('om_owner_sentinel_2', 'oc_dm_owner_2', 'sentinel', sentAgo(1_000), USER_OPEN_ID));
    await vi.waitFor(() => {
      expect(bot2.woke.map(w => w.messageId)).toEqual(['om_owner_sentinel_2']);
      expect(lookupLog.some(l => l.messageId === 'om_recalled_p2p_grant')).toBe(true);
    });
    expect(outboundCalls).toEqual([]);

    bot2.receive(dmEvent('om_fresh_p2p_grant', strangerDm2, 'fresh grant ask', sentAgo(1_000), STRANGER_OPEN_ID));
    await vi.waitFor(() => {
      expect(outboundCalls.some(c => c.appId === bot2.appId && c.targetId === USER_OPEN_ID)).toBe(true);
    });
  });

  it('skips late recalled bot-to-bot @mentions, bot listeners, assistant multi-user notices, and oncall-private-intake across restarts', async () => {
    const appId = `cli_secondary_stages_${++appSeq}`;
    const botOpenId = `ou_secondary_${appSeq}`;
    const grpChat = 'oc_grp_bot_stages';
    const oncallChat = 'oc_grp_oncall_private';
    chatModes.set(grpChat, 'group');
    chatModes.set(oncallChat, 'group');

    const bot = createBot({
      appId,
      botOpenId,
      allowedUsers: [USER_OPEN_ID, PEER_BOT_OPEN_ID],
      configPatch: {
        oncallGroup: { enabled: true, chatIds: [oncallChat], privateIntakeChatIds: [oncallChat] },
        groupMessageListenerOverrides: {
          [grpChat]: {
            mode: 'custom',
            listener: {
              enabled: true,
              prompt: 'watch bot alerts',
              senderPolicy: { mode: 'all_except_excluded', includeSenderTypes: ['bot'] },
              messagePolicy: { includeMsgTypes: ['text'], scope: 'all' },
              replyPolicy: { mode: 'thread', sessionMode: 'per_message' },
            },
          },
        },
      },
    });

    const lateTime = sentAgo(15 * 60_000);
    messageBehaviors.set(behaviorKey(appId, 'om_bot_recalled'), {
      kind: 'httpError',
      status: 400,
      code: LARK_CODE_MESSAGE_WITHDRAWN,
      msg: 'withdrawn',
    });
    messageBehaviors.set(behaviorKey(appId, 'om_bot_listener_recalled'), {
      kind: 'item',
      item: { message_id: 'om_bot_listener_recalled', chat_id: grpChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(appId, 'om_oncall_recalled'), {
      kind: 'item',
      item: { message_id: 'om_oncall_recalled', chat_id: oncallChat, msg_type: 'text', deleted: true },
    });

    bot.receive(groupEvent('om_bot_recalled', grpChat, 'peer bot ping', lateTime, {
      openId: PEER_BOT_OPEN_ID,
      senderType: 'app',
      senderAppId: PEER_BOT_APP_ID,
      mentionBotOpenId: botOpenId,
    }));
    bot.receive(groupEvent('om_bot_listener_recalled', grpChat, 'peer bot alert', lateTime, {
      openId: PEER_BOT_OPEN_ID,
      senderType: 'app',
      senderAppId: PEER_BOT_APP_ID,
    }));
    bot.receive(groupEvent('om_oncall_recalled', oncallChat, 'private intake recalled', lateTime, {
      mentionBotOpenId: botOpenId,
    }));
    bot.receive(groupEvent('om_grp_sentinel', grpChat, 'sentinel', sentAgo(1_000), { mentionBotOpenId: botOpenId }));

    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_grp_sentinel']);
      expect(lookupLog.some(l => l.messageId === 'om_oncall_recalled')).toBe(true);
    });
    expect(outboundCalls).toEqual([]);

    // Restart + transient 500 on redelivery of the previously skipped oncall-private-intake must NOT forward.
    bot.runtime.close();
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    resetSeenMessages();
    resetTriggeredMessages();
    transports.clear();

    messageBehaviors.set(behaviorKey(appId, 'om_oncall_recalled'), {
      kind: 'httpError',
      status: 500,
      code: 99991500,
      msg: 'transient error',
    });
    const lookupsBeforeRestart = lookupLog.length;
    const rebooted = createBot({
      appId,
      botOpenId,
      allowedUsers: [USER_OPEN_ID, PEER_BOT_OPEN_ID],
      configPatch: { oncallGroup: { enabled: true, chatIds: [oncallChat], privateIntakeChatIds: [oncallChat] } },
    });
    rebooted.receive(groupEvent('om_oncall_recalled', oncallChat, 'private intake recalled', lateTime, {
      mentionBotOpenId: botOpenId,
    }));
    rebooted.receive(dmEvent('om_reboot_sentinel', 'oc_dm_reboot', 'ok', sentAgo(1_000)));
    await vi.waitFor(() => {
      expect(rebooted.woke.map(w => w.messageId)).toEqual(['om_reboot_sentinel']);
    });
    expect(lookupLog.length).toBe(lookupsBeforeRestart);
    expect(outboundCalls).toEqual([]);

    // Positive fresh control: a fresh oncall private-intake mention actually forwards to DM.
    rebooted.receive(groupEvent('om_oncall_fresh', oncallChat, 'fresh private intake', sentAgo(1_000), {
      mentionBotOpenId: botOpenId,
    }));
    await vi.waitFor(() => {
      expect(outboundCalls.some(c => c.op === 'forward' && c.targetId === 'om_oncall_fresh')).toBe(true);
    });

    // Assistant multi-user group off: late recalled @mention neither replies nor writes group-context tombstone.
    outboundCalls.length = 0;
    const assistantBot = createBot({
      configPatch: { assistantMode: true, assistantGroupChat: false },
    });
    const multiGrp = 'oc_grp_assistant_multi';
    chatModes.set(multiGrp, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    messageBehaviors.set(behaviorKey(assistantBot.appId, 'om_assistant_recalled'), {
      kind: 'item',
      item: { message_id: 'om_assistant_recalled', chat_id: multiGrp, msg_type: 'text', deleted: true },
    });
    assistantBot.receive(groupEvent('om_assistant_recalled', multiGrp, 'recalled ping', lateTime, {
      mentionBotOpenId: assistantBot.botOpenId,
    }));
    await vi.waitFor(() => {
      expect(lookupLog.some(l => l.messageId === 'om_assistant_recalled')).toBe(true);
    });
    expect(outboundCalls).toEqual([]);
    expect(listGroupContextMessages(assistantBot.appId, multiGrp).messages).toEqual([]);

    // Positive fresh control: a fresh @mention in multi-user group DOES emit the assistant notice.
    assistantBot.receive(groupEvent('om_assistant_fresh', multiGrp, 'fresh ping', sentAgo(1_000), {
      mentionBotOpenId: assistantBot.botOpenId,
    }));
    await vi.waitFor(() => {
      expect(outboundCalls.some(c => c.targetId === 'om_assistant_fresh')).toBe(true);
    });
  });

  it('guards captureHumanInput against late recalled messages in both standalone and durable-primary', async () => {
    const dmChat = 'oc_dm_capture';
    chatModes.set(dmChat, 'p2p');
    const lateTime = sentAgo(10 * 60_000);
    const capturedStandalone: string[] = [];

    const standaloneBot = createBot({
      handlersPatch: {
        hasPendingHumanInputCapture: (data) => data?.message?.chat_id === dmChat,
        captureHumanInput: (data) => {
          capturedStandalone.push(data.message.message_id);
          return true;
        },
      },
    });
    messageBehaviors.set(behaviorKey(standaloneBot.appId, 'om_cap_recalled'), {
      kind: 'item',
      item: { message_id: 'om_cap_recalled', chat_id: dmChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(standaloneBot.appId, 'om_cap_alive'), {
      kind: 'item',
      item: { message_id: 'om_cap_alive', chat_id: dmChat, msg_type: 'text', deleted: false },
    });

    await standaloneBot.receive(dmEvent('om_cap_recalled', dmChat, 'recalled approval', lateTime));
    await standaloneBot.receive(dmEvent('om_cap_alive', dmChat, 'real approval', lateTime));
    expect(capturedStandalone).toEqual(['om_cap_alive']);
    expect(standaloneBot.woke).toEqual([]);

    // Durable-primary capture path
    const capturedPrimary: string[] = [];
    const primaryBot = createBot({
      runtimeOptions: { enqueuePrimary: vi.fn(async () => ({ kind: 'inserted' })) },
      handlersPatch: {
        hasPendingHumanInputCapture: (data) => data?.message?.chat_id === dmChat,
        captureHumanInput: (data) => {
          capturedPrimary.push(data.message.message_id);
          return true;
        },
      },
    });
    messageBehaviors.set(behaviorKey(primaryBot.appId, 'om_pri_cap_recalled'), {
      kind: 'httpError',
      status: 400,
      code: LARK_CODE_MESSAGE_WITHDRAWN,
      msg: 'withdrawn',
    });
    const res = await primaryBot.runtime.processDurableMessage(
      {
        eventId: `im.message.receive_v1:${primaryBot.appId}:om_pri_cap_recalled`,
        eventType: 'lark.im.message.receive_v1',
        larkAppId: primaryBot.appId,
        messageId: 'om_pri_cap_recalled',
        partitionKey: `${primaryBot.appId}:${dmChat}`,
        data: dmEvent('om_pri_cap_recalled', dmChat, 'recalled primary approval', lateTime),
      },
      { signal: new AbortController().signal, claim: { attempts: 1, event: { createdAt: Date.now() } } } as any,
    );
    expect(res).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(capturedPrimary).toEqual([]);
  });

  it('prevents visible-thread-fallback and group-context leaks during lookup, on primary abort, and on persist failure', async () => {
    const grpChat = 'oc_grp_abort_safety';
    chatModes.set(grpChat, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    const lateTime = sentAgo(15 * 60_000);

    const persistCalls: any[] = [];
    const primaryBot = createBot({
      runtimeOptions: {
        enqueuePrimary: vi.fn(async () => ({ kind: 'inserted' })),
        persistPrimaryGroupContextRecall: async (input) => {
          persistCalls.push(input);
          if (input.messageId === 'om_persist_fail') throw new Error('primary recall DB unavailable');
        },
      },
    });
    rememberVisibleThreadMessage(primaryBot.appId, 'om_root_safe', 'om_prior_valid');

    let hitLookup!: () => void;
    let releaseLookup!: () => void;
    const hitPromise = new Promise<void>(r => { hitLookup = r; });
    messageBehaviors.set(behaviorKey(primaryBot.appId, 'om_pri_abort_leak'), {
      kind: 'hold',
      onHit: hitLookup,
      release: new Promise<void>(r => { releaseLookup = r; }),
      thenItem: { message_id: 'om_pri_abort_leak', chat_id: grpChat, deleted: true },
    });

    const ac = new AbortController();
    const pending = primaryBot.runtime.processDurableMessage(
      {
        eventId: `im.message.receive_v1:${primaryBot.appId}:om_pri_abort_leak`,
        eventType: 'lark.im.message.receive_v1',
        larkAppId: primaryBot.appId,
        messageId: 'om_pri_abort_leak',
        partitionKey: `${primaryBot.appId}:${grpChat}`,
        data: groupEvent('om_pri_abort_leak', grpChat, 'SECRET_RECALLED_ABORT', lateTime, {
          mentionBotOpenId: primaryBot.botOpenId,
          rootId: 'om_root_safe',
          threadId: 'omt_safe',
        }),
      },
      { signal: ac.signal, claim: { attempts: 1, event: { createdAt: Date.now() } } } as any,
    );

    await hitPromise;
    // During in-flight lookup, visible-thread-fallback must NOT be speculatively overwritten.
    expect(getVisibleThreadMessage(primaryBot.appId, 'om_root_safe')).toBe('om_prior_valid');

    ac.abort(new Error('lease lost'));
    await expect(pending).rejects.toThrow('lease lost');
    releaseLookup();

    // After abort: neither visible-thread-fallback nor group-context-store is poisoned.
    expect(getVisibleThreadMessage(primaryBot.appId, 'om_root_safe')).toBe('om_prior_valid');
    expect(listGroupContextMessages(primaryBot.appId, grpChat).messages).toEqual([]);

    // Primary persistPrimaryGroupContextRecall failure must propagate (not falsely complete as ignored).
    messageBehaviors.set(behaviorKey(primaryBot.appId, 'om_persist_fail'), {
      kind: 'item',
      item: { message_id: 'om_persist_fail', chat_id: grpChat, msg_type: 'text', deleted: true },
    });
    await expect(primaryBot.runtime.processDurableMessage(
      {
        eventId: `im.message.receive_v1:${primaryBot.appId}:om_persist_fail`,
        eventType: 'lark.im.message.receive_v1',
        larkAppId: primaryBot.appId,
        messageId: 'om_persist_fail',
        partitionKey: `${primaryBot.appId}:${grpChat}`,
        data: groupEvent('om_persist_fail', grpChat, 'recalled persist fail', lateTime, {
          mentionBotOpenId: primaryBot.botOpenId,
        }),
      },
      { signal: new AbortController().signal, claim: { attempts: 1, event: { createdAt: Date.now() } } } as any,
    )).rejects.toThrow('primary recall DB unavailable');
    expect(persistCalls).toHaveLength(1);
  });

  it('prevents late recalled human messages from resetting BotLoopBreaker/BotRoundGuard, stealing forwardFollowups, or bypassing updated_v1/primary-history deleted flags', async () => {
    const grpChat = 'oc_grp_side_effects';
    chatModes.set(grpChat, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    const lateTime = sentAgo(15 * 60_000);

    const bot = createBot({
      configPatch: { chatMentionModes: { oc_topic_fwd_seed: 'never' } },
    });
    // 1. Pre-trip BotLoopBreaker and park a held message in BotRoundGuardStore.
    const breaker = BotLoopBreaker.open(config.session.dataDir, bot.appId);
    const loopKey = botLoopKey(grpChat, 'om_root_side', PEER_BOT_OPEN_ID);
    expect(breaker.admitBotMessage(loopKey, 'om_b1', 1)).toBe(true);
    expect(breaker.admitBotMessage(loopKey, 'om_b2', 1)).toBe(false);

    const roundStore = getBotRoundGuardStore(config.session.dataDir);
    const r1 = roundStore.evaluateInboundBotTrigger({
      appId: bot.appId,
      chatId: grpChat,
      rootId: 'om_root_side',
      peerKey: PEER_BOT_APP_ID,
      peerAppId: PEER_BOT_APP_ID,
      messageId: 'om_peer_1',
      policy: { mode: 'confirm', maxRounds: 1 } as any,
      payload: { message: { message_id: 'om_peer_1' } },
      replyInThread: true,
    });
    expect(r1.decision).toBe('allow');
    roundStore.recordEffectiveReply({
      appId: bot.appId,
      triggerMessageId: 'om_peer_1',
      replyMessageId: 'om_reply_1',
    });
    const heldDecision = roundStore.evaluateInboundBotTrigger({
      appId: bot.appId,
      chatId: grpChat,
      rootId: 'om_root_side',
      peerKey: PEER_BOT_APP_ID,
      peerAppId: PEER_BOT_APP_ID,
      messageId: 'om_peer_held',
      policy: { mode: 'confirm', maxRounds: 1 } as any,
      payload: { message: { message_id: 'om_peer_held' } },
      replyInThread: true,
    });
    expect(heldDecision.decision).toBe('confirm_new');

    // Late recalled human message must NOT wipe BotLoopBreaker or invalidate BotRoundGuard.
    messageBehaviors.set(behaviorKey(bot.appId, 'om_human_recalled_side'), {
      kind: 'item',
      item: { message_id: 'om_human_recalled_side', chat_id: grpChat, msg_type: 'text', deleted: true },
    });
    bot.receive(groupEvent('om_human_recalled_side', grpChat, 'recalled human msg', lateTime, {
      mentionBotOpenId: bot.botOpenId,
      rootId: 'om_root_side',
      threadId: 'omt_root_side',
    }));
    await vi.waitFor(() => {
      expect(lookupLog.some(l => l.messageId === 'om_human_recalled_side')).toBe(true);
    });
    // Wait for settlement via fresh sentinel in a different chat.
    chatModes.set('oc_dm_settle', 'p2p');
    bot.receive(dmEvent('om_side_settle', 'oc_dm_settle', 'done', sentAgo(1_000)));
    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_side_settle']);
    });

    expect(breaker.admitBotMessage(loopKey, 'om_b3', 1)).toBe(false);
    expect(roundStore.isHeldMessageInvalidatedByHumanReset({
      appId: bot.appId,
      messageId: 'om_peer_held',
      chatId: grpChat,
      peerAppId: PEER_BOT_APP_ID,
    })).toBe(false);

    // 1b. Late recalled reply must NOT steal a held forwardFollowups seed.
    const origWait = config.daemon.forwardFollowupWaitMs;
    (config.daemon as any).forwardFollowupWaitMs = 2_000;
    try {
      const topicChat = 'oc_topic_fwd_seed';
      chatModes.set(topicChat, 'topic');
      messageBehaviors.set(behaviorKey(bot.appId, 'om_recalled_clarif'), {
        kind: 'item',
        item: { message_id: 'om_recalled_clarif', chat_id: topicChat, msg_type: 'text', deleted: true },
      });
      bot.receive({
        header: { event_id: 'evt_seed_fwd', event_type: 'im.message.receive_v1' },
        sender: { sender_id: { open_id: USER_OPEN_ID }, sender_type: 'user' },
        message: {
          message_id: 'om_seed_fwd',
          chat_id: topicChat,
          chat_type: 'group',
          message_type: 'merge_forward',
          create_time: sentAgo(1_000),
          content: JSON.stringify({ text: 'forwarded chat' }),
        },
      });
      await new Promise(r => setTimeout(r, 40));
      bot.receive({
        header: { event_id: 'evt_recalled_clarif', event_type: 'im.message.receive_v1' },
        sender: { sender_id: { open_id: USER_OPEN_ID }, sender_type: 'user' },
        message: {
          message_id: 'om_recalled_clarif',
          chat_id: topicChat,
          chat_type: 'group',
          message_type: 'text',
          root_id: 'om_seed_fwd',
          thread_id: 'omt_seed_fwd',
          create_time: lateTime,
          content: JSON.stringify({ text: 'recalled follow-up' }),
        },
      });
      await vi.waitFor(() => {
        expect(lookupLog.some(l => l.messageId === 'om_recalled_clarif')).toBe(true);
      });
      expect(bot.woke.some(w => w.messageId === 'om_seed_fwd' || w.messageId === 'om_recalled_clarif')).toBe(false);

      // Subsequent real follow-up pairs cleanly with the preserved seed.
      bot.receive({
        header: { event_id: 'evt_real_clarif', event_type: 'im.message.receive_v1' },
        sender: { sender_id: { open_id: USER_OPEN_ID }, sender_type: 'user' },
        message: {
          message_id: 'om_real_clarif',
          chat_id: topicChat,
          chat_type: 'group',
          message_type: 'text',
          root_id: 'om_seed_fwd',
          thread_id: 'omt_seed_fwd',
          create_time: sentAgo(500),
          content: JSON.stringify({ text: 'please summarize this forward' }),
        },
      });
      await vi.waitFor(() => {
        expect(bot.woke.some(w => w.messageId === 'om_real_clarif' && w.forwardSeedId === 'om_seed_fwd')).toBe(true);
      });
    } finally {
      (config.daemon as any).forwardFollowupWaitMs = origWait;
    }

    // 2. im.message.updated_v1 whose readback is deleted=true must write tombstone only and never wake bot.
    messageBehaviors.set(behaviorKey(bot.appId, 'om_upd_recalled'), {
      kind: 'item',
      item: {
        message_id: 'om_upd_recalled',
        chat_id: grpChat,
        msg_type: 'text',
        deleted: true,
        create_time: lateTime,
        body: { content: JSON.stringify({ text: '@_user_1 This message was recalled' }) },
        mentions: [{ key: '@_user_1', name: 'Bot', id: bot.botOpenId, id_type: 'open_id' }],
        sender: { id: USER_OPEN_ID, id_type: 'open_id', sender_type: 'user' },
      },
    });
    await bot.update({ header: { event_id: 'evt_upd_recalled' }, message: { message_id: 'om_upd_recalled', chat_id: grpChat } });
    await vi.waitFor(() => {
      expect(lookupLog.some(l => l.messageId === 'om_upd_recalled')).toBe(true);
    });
    expect(bot.woke.some(w => w.messageId === 'om_upd_recalled')).toBe(false);
    expect(listGroupContextMessages(bot.appId, grpChat).messages.find(m => m.messageId === 'om_upd_recalled')).toMatchObject({
      deleted: true,
      text: '',
    });

    // 3. recoverDurablePrimaryIngressOnce skips rows already marked deleted=true while keeping alive rows.
    listedChats.set(bot.appId, [{ chat_id: grpChat, name: 'Test', chat_status: 'normal', chat_mode: 'group' }]);
    chatHistoryRows.set(grpChat, [
      {
        message_id: 'om_pri_hist_deleted',
        chat_id: grpChat,
        msg_type: 'text',
        deleted: true,
        create_time: sentAgo(60_000),
        body: { content: JSON.stringify({ text: 'recalled in history' }) },
        sender: { id: USER_OPEN_ID, id_type: 'open_id', sender_type: 'user' },
      },
      {
        message_id: 'om_pri_hist_alive',
        chat_id: grpChat,
        msg_type: 'text',
        deleted: false,
        create_time: sentAgo(50_000),
        body: { content: JSON.stringify({ text: 'alive in history' }) },
        sender: { id: USER_OPEN_ID, id_type: 'open_id', sender_type: 'user' },
      },
    ]);
    const enqueuedPrimary: any[] = [];
    await __recoverDurablePrimaryIngressOnceForTest({
      larkAppId: bot.appId,
      enqueue: async (item) => { enqueuedPrimary.push(item); },
      now: Date.now(),
    });
    expect(enqueuedPrimary.map(e => e.data.message.message_id)).toEqual(['om_pri_hist_alive']);
  });

  it('honors a mid-flight im.message.recalled_v1 arriving while a slow getMessageDetail fails open', async () => {
    const bot = createBot();
    const grpChat = 'oc_grp_race_recall';
    chatModes.set(grpChat, 'group');
    const lateTime = sentAgo(15 * 60_000);

    let hitLookup!: () => void;
    let releaseLookup!: () => void;
    const hitPromise = new Promise<void>(r => { hitLookup = r; });
    messageBehaviors.set(behaviorKey(bot.appId, 'om_race_recalled_v1'), {
      kind: 'hold',
      onHit: hitLookup,
      release: new Promise<void>(r => { releaseLookup = r; }),
      // Returns empty items (would fail open on its own), testing that local recalled_v1 still wins.
    });

    bot.receive(groupEvent('om_race_recalled_v1', grpChat, 'racing recall', lateTime, { mentionBotOpenId: bot.botOpenId }));
    await hitPromise;
    await bot.recall({ event: { chat_id: grpChat, message_id: 'om_race_recalled_v1', recall_time: String(Date.now()) } });
    releaseLookup();

    bot.receive(groupEvent('om_race_after', grpChat, 'after race', sentAgo(1_000), { mentionBotOpenId: bot.botOpenId }));
    await vi.waitFor(() => {
      expect(bot.woke.map(w => w.messageId)).toEqual(['om_race_after']);
    });
  });

  it('handles durable-primary processDurableMessage: ignores late recalled and admits late alive', async () => {
    const bot = createBot({ runtimeOptions: { enqueuePrimary: vi.fn(async () => ({ kind: 'inserted' })) } });
    const dmChat = 'oc_dm_primary';
    chatModes.set(dmChat, 'p2p');

    const lateTime = sentAgo(25 * 60_000);
    messageBehaviors.set(behaviorKey(bot.appId, 'om_pri_recalled'), {
      kind: 'item',
      item: { message_id: 'om_pri_recalled', chat_id: dmChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(bot.appId, 'om_pri_alive'), {
      kind: 'item',
      item: { message_id: 'om_pri_alive', chat_id: dmChat, msg_type: 'text', deleted: false },
    });

    const makeClaim = (messageId: string, data: any) => ({
      eventId: `im.message.receive_v1:${bot.appId}:${messageId}`,
      eventType: 'lark.im.message.receive_v1' as const,
      larkAppId: bot.appId,
      messageId,
      partitionKey: `${bot.appId}:${dmChat}`,
      data,
    });
    const makeCtx = (signal: AbortSignal) => ({
      signal,
      claim: { attempts: 1, event: { createdAt: Date.now() } },
    }) as any;

    const resRecalled = await bot.runtime.processDurableMessage(
      makeClaim('om_pri_recalled', dmEvent('om_pri_recalled', dmChat, 'recalled in primary', lateTime)),
      makeCtx(new AbortController().signal),
    );
    expect(resRecalled).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(bot.woke).toEqual([]);

    const resAlive = await bot.runtime.processDurableMessage(
      makeClaim('om_pri_alive', dmEvent('om_pri_alive', dmChat, 'alive in primary', lateTime)),
      makeCtx(new AbortController().signal),
    );
    expect(resAlive.kind).toBe('admitted');
    expect(bot.woke.map(w => w.messageId)).toEqual(['om_pri_alive']);
  });

  it('keeps deferred observations after a standalone routing error when readback confirms alive', async () => {
    const bot = createBot({
      handlersPatch: {
        isSessionOwner: () => {
          throw new Error('REVIEW_ROUTING_ERROR');
        },
      },
    });
    const grpChat = 'oc_grp_standalone_error';
    chatModes.set(grpChat, 'topic');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    const messageId = 'om_standalone_error_alive';
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'item',
      item: { message_id: messageId, chat_id: grpChat, msg_type: 'text', deleted: false },
    });
    const event = groupEvent(messageId, grpChat, 'alive after routing error', sentAgo(15 * 60_000), {
      mentionBotOpenId: bot.botOpenId,
    });

    bot.receive(event);
    await vi.waitFor(() => {
      expect(lookupLog.map(l => l.messageId)).toContain(messageId);
      expect(listGroupContextMessages(bot.appId, grpChat).messages.some(m => m.messageId === messageId && !m.deleted)).toBe(true);
    });

    const lookupsAfterFirst = lookupLog.length;
    bot.receive(event);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(lookupLog).toHaveLength(lookupsAfterFirst);
    expect(listGroupContextMessages(bot.appId, grpChat).messages).toHaveLength(1);
  });

  it('rechecks a pre-ACK present verdict after capture declines and the event queues', async () => {
    const bot = createBot({
      handlersPatch: {
        hasPendingHumanInputCapture: () => true,
        captureHumanInput: () => false,
      },
    });
    const dmChat = 'oc_dm_verdict_queue';
    chatModes.set(dmChat, 'p2p');
    const messageId = 'om_verdict_queued';
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'sequence',
      items: [
        { message_id: messageId, chat_id: dmChat, msg_type: 'text', deleted: false },
        { message_id: messageId, chat_id: dmChat, msg_type: 'text', deleted: true },
      ],
    });

    bot.receive(dmEvent(messageId, dmChat, 'recalled while queued', sentAgo(15 * 60_000)));

    await vi.waitFor(() => {
      expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(2);
    });
    expect(bot.woke).toEqual([]);
  });

  it('checks recall before replying to an uncertain private-oncall receipt', async () => {
    const bot = createBot();
    const dmChat = 'oc_dm_receipt_unknown';
    chatModes.set(dmChat, 'p2p');
    const messageId = 'om_receipt_unknown_reply';
    new OncallPrivateIntakeStore(config.session.dataDir).beginDelivery(
      bot.appId,
      USER_OPEN_ID,
      'om_oncall_seed',
    );
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'item',
      item: { message_id: messageId, chat_id: dmChat, msg_type: 'text', deleted: true },
    });
    const event = dmEvent(messageId, dmChat, 'delayed follow-up', sentAgo(15 * 60_000));
    event.message.root_id = 'om_oncall_root';
    event.message.parent_id = 'om_oncall_root';

    bot.receive(event);

    await vi.waitFor(() => {
      expect(lookupLog.map(l => l.messageId)).toContain(messageId);
    });
    expect(outboundCalls.filter(call => call.op === 'reply')).toEqual([]);
  });

  it('cleans an existing alive row when primary history recovery sees deleted=true', async () => {
    const bot = createBot();
    const grpChat = 'oc_grp_history_deleted';
    const messageId = 'om_history_deleted_row';
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    upsertGroupContextMessage(bot.appId, {
      messageId,
      chatId: grpChat,
      rootId: '',
      threadId: '',
      parentId: '',
      senderId: USER_OPEN_ID,
      senderName: 'User',
      msgType: 'text',
      sourceAppId: bot.appId,
      text: 'cached while alive',
      rawText: 'cached while alive',
      createTime: Date.now() - 30_000,
      updateTime: Date.now() - 30_000,
    });
    chatHistoryRows.set(grpChat, [{
      message_id: messageId,
      chat_id: grpChat,
      chat_type: 'group',
      msg_type: 'text',
      create_time: String(Date.now() - 30_000),
      deleted: true,
      body: { content: JSON.stringify({ text: 'cached while alive' }) },
    }]);

    const enqueue = vi.fn();
    const persistRecall = vi.fn(async () => undefined);
    const summary = await __recoverDurablePrimaryIngressOnceForTest({
      larkAppId: bot.appId,
      enqueue,
      signal: new AbortController().signal,
      since: Date.now() - 60_000,
      listChats: async () => [{ chatId: grpChat, chatMode: 'group' as const }],
      persistPrimaryGroupContextRecall: persistRecall,
    });

    expect(summary.enqueued).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(persistRecall).toHaveBeenCalledWith(expect.objectContaining({
      larkAppId: bot.appId,
      chatId: grpChat,
      messageId,
    }));
    const latest = getGroupContextMessage(bot.appId, grpChat, messageId);
    expect(latest).toMatchObject({ messageId, deleted: true });
    const rows = listGroupContextMessages(bot.appId, grpChat).messages;
    expect(rows.filter(row => row.isLatest)).toHaveLength(1);
    expect(rows.filter(row => row.isLatest).every(row => row.deleted)).toBe(true);

    // The authoritative history row also claims the message for later realtime
    // redelivery; a transient readback 500 must not reopen it.
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError',
      status: 500,
      code: 99991500,
      msg: 'internal',
    });
    // Simulate restart: only the persisted seen-message claim can block the
    // redelivery, since the in-process recall cache was cleared.
    __resetEventClaimsForTest();
    bot.receive(groupEvent(messageId, grpChat, 'realtime after history recall', sentAgo(30_000), {
      mentionBotOpenId: bot.botOpenId,
    }));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(bot.woke).toEqual([]);
    expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(0);
  });

  const readbackErrors = [
    { kind: 'httpError', status: 400, code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn', gone: true },
    { kind: 'codeError', code: LARK_CODE_MESSAGE_DELETED, msg: 'deleted', gone: true },
    { kind: 'codeError', code: LARK_CODE_MESSAGE_INVISIBLE, msg: 'no access (code: 230011)', gone: false },
  ] as const;

  const authoritativeReadbackErrors = readbackErrors.filter(behavior => behavior.gone);

  it.each(readbackErrors)('handles structured edit readback error $code in durable primary', async behavior => {
    const persisted: string[] = [];
    const bot = createBot({
      runtimeOptions: {
        enqueuePrimary: async () => true,
        persistPrimaryGroupContextRecall: async r => { persisted.push(r.messageId); },
      },
    });
    const { appId } = bot;
    const chatId = 'oc_updated_readback';
    const messageId = 'om_updated_readback';
    const threadId = 'omt_updated_readback';
    const live: string[] = [];
    setSessionHistoryLiveObserver(ev => {
      if (ev.kind === 'recall' && ev.chatId === chatId) live.push(ev.messageId);
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    ingestGroupContextEvent(appId, groupEvent(messageId, chatId, 'original', sentAgo(5_000)));
    expect(getGroupContextMessage(appId, chatId, messageId)).toMatchObject({ deleted: false });
    await threadPositionCache.refresh(appId, [threadId], async () => 9)!.settled;
    threadPositionCache.observeMessage(appId, threadId, messageId);
    messageBehaviors.set(behaviorKey(appId, messageId), behavior);
    const result = await bot.runtime.processDurableMessage({
      larkAppId: appId, eventId: 'ev:upd_error', eventType: 'lark.im.message.updated_v1',
      partitionKey: `${appId}:${chatId}`, messageId,
      data: { header: { event_id: 'evt_upd' }, message: { message_id: messageId, chat_id: chatId } },
    }, {
      claim: { event: { createdAt: Date.now() } }, claimToken: 'tok_upd',
      signal: new AbortController().signal, isLeaseCurrent: () => true,
    } as any);
    if (behavior.gone) expect(result).toEqual({ kind: 'ignored', reason: 'message_recalled' });
    expect(getGroupContextMessage(appId, chatId, messageId)).toMatchObject({ deleted: behavior.gone });
    expect(persisted).toEqual(behavior.gone ? [messageId] : []);
    expect(live).toEqual(persisted);
    await threadPositionCache.refresh(appId, [threadId], async () => 8)?.settled;
    expect(threadPositionCache.get(appId, threadId)).toBe(behavior.gone ? 8 : 9);
    expect(bot.woke).toEqual([]);
  });

  it.each(readbackErrors)('settles mention reverify after structured readback error $code', async behavior => {
    const bot = createBot();
    const chatId = 'oc_reverify_error';
    const messageId = 'om_reverify_error';
    const live: string[] = [];
    setSessionHistoryLiveObserver(ev => {
      if (ev.kind === 'recall' && ev.chatId === chatId) live.push(ev.messageId);
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), behavior);
    const previousDelays = process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
    process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = '10,20,40';
    try {
      await bot.receive(groupEvent(messageId, chatId, '@_user_1 unresolved', sentAgo(5_000)));
      await vi.waitFor(() => {
        expect(lookupLog.some(l => l.messageId === messageId)).toBe(true);
        expect(reverifyPendingCount()).toBe(0);
      }, 5000);
      expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(behavior.gone ? 1 : 3);
      expect(getGroupContextMessage(bot.appId, chatId, messageId)).toMatchObject({ deleted: behavior.gone });
      expect(live).toEqual(behavior.gone ? [messageId] : []);
      expect(bot.woke).toEqual([]);
    } finally {
      if (previousDelays === undefined) delete process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
      else process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = previousDelays;
    }
  });

  it.each(authoritativeReadbackErrors)('clears chatless standalone updated recall $code through the real WS entry', async behavior => {
    const bot = createBot();
    const chatId = 'oc_chatless_standalone_fix';
    const messageId = 'om_chatless_standalone_fix';
    const live: string[] = [];
    setSessionHistoryLiveObserver(ev => {
      if (ev.kind === 'recall') live.push(ev.messageId);
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    ingestGroupContextEvent(bot.appId, groupEvent(messageId, chatId, 'original', sentAgo(5_000)));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), behavior);

    await bot.update({ header: { event_id: 'evt_chatless_standalone_fix' }, message: { message_id: messageId } });

    await vi.waitFor(() => expect(live).toContain(messageId));
    expect(getGroupContextMessage(bot.appId, chatId, messageId)).toMatchObject({ deleted: true });
    expect(bot.woke).toEqual([]);
  });

  it.each(authoritativeReadbackErrors)('restores chatless primary update partition and cleanup $code from the receive row', async behavior => {
    const chatId = 'oc_chatless_primary_receive_fix';
    const messageId = 'om_chatless_primary_receive_fix';
    const appId = `cli_chatless_primary_receive_fix_${behavior.code}`;
    const enqueued: any[] = [];
    const persisted: string[] = [];
    const bot = createBot({
      appId,
      runtimeOptions: {
        enqueuePrimary: async (input: any) => { enqueued.push(input); return true; },
        readPrimaryUpdatedPartitionKey: async () => `lark-message-routing:${appId}:${chatId}`,
        persistPrimaryGroupContextRecall: async r => { persisted.push(r.messageId); },
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), behavior);

    await bot.update({ header: { event_id: 'evt_chatless_primary_receive_fix' }, message: { message_id: messageId } });

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      eventId: `im.message.updated_v1:${bot.appId}:evt_chatless_primary_receive_fix`,
      partitionKey: `lark-message-routing:${bot.appId}:${chatId}`,
      authoritativeRecall: true,
      data: { message: { message_id: messageId, chat_id: chatId } },
    });
    // Ingress already proved the recall. A transient consumer readback failure
    // must not erase that conclusion or settle the durable row without cleanup.
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError', status: 500, code: 99991500, msg: 'internal',
    });
    const result = await bot.runtime.processDurableMessage({
      larkAppId: bot.appId,
      eventId: enqueued[0].eventId,
      eventType: 'lark.im.message.updated_v1',
      partitionKey: enqueued[0].partitionKey,
      messageId,
      authoritativeRecall: enqueued[0].authoritativeRecall,
      data: enqueued[0].data,
    }, {
      claim: { event: { createdAt: Date.now() } }, claimToken: 'tok_chatless_primary_receive',
      signal: new AbortController().signal, isLeaseCurrent: () => true,
    } as any);
    expect(result).toEqual({ kind: 'ignored', reason: 'message_recalled' });
    expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(1);
    expect(persisted).toEqual([messageId]);
    expect(getGroupContextMessage(bot.appId, chatId, messageId)).toMatchObject({ deleted: true });
  });

  it('preserves pre-ACK deleted-row confirmation through a consumer readback failure', async () => {
    const chatId = 'oc_chatless_primary_deleted_row';
    const messageId = 'om_chatless_primary_deleted_row';
    const appId = 'cli_chatless_primary_deleted_row';
    const enqueued: any[] = [];
    const persisted: string[] = [];
    const bot = createBot({
      appId,
      runtimeOptions: {
        enqueuePrimary: async (input: any) => { enqueued.push(input); return true; },
        persistPrimaryGroupContextRecall: async r => { persisted.push(r.messageId); },
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'item', item: { message_id: messageId, chat_id: chatId, deleted: true },
    });

    await bot.update({ header: { event_id: 'evt_chatless_primary_deleted_row' }, message: { message_id: messageId } });

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      partitionKey: `lark-message-routing:${appId}:${chatId}`,
      authoritativeRecall: true,
      data: { message: { message_id: messageId, chat_id: chatId } },
    });
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError', status: 500, code: 99991500, msg: 'internal',
    });
    const result = await bot.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: enqueued[0].eventId,
      eventType: 'lark.im.message.updated_v1',
      partitionKey: enqueued[0].partitionKey,
      messageId,
      authoritativeRecall: enqueued[0].authoritativeRecall,
      data: enqueued[0].data,
    }, {
      claim: { event: { createdAt: Date.now() } }, claimToken: 'tok_deleted_row',
      signal: new AbortController().signal, isLeaseCurrent: () => true,
    } as any);
    expect(result).toEqual({ kind: 'ignored', reason: 'message_recalled' });
    expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(1);
    expect(persisted).toEqual([messageId]);
  });

  it('falls back to the unique cached group-context chat for a chatless primary recall', async () => {
    const chatId = 'oc_chatless_primary_context_fix';
    const messageId = 'om_chatless_primary_context_fix';
    const enqueued: any[] = [];
    const bot = createBot({
      runtimeOptions: {
        enqueuePrimary: async (input: any) => { enqueued.push(input); return true; },
        readPrimaryUpdatedPartitionKey: async () => undefined,
        persistPrimaryGroupContextRecall: async () => {},
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    ingestGroupContextEvent(bot.appId, groupEvent(messageId, chatId, 'original', sentAgo(5_000)));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'codeError', code: LARK_CODE_MESSAGE_DELETED, msg: 'deleted',
    });

    await bot.update({ header: { event_id: 'evt_chatless_primary_context_fix' }, message: { message_id: messageId } });

    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      partitionKey: `lark-message-routing:${bot.appId}:${chatId}`,
      data: { message: { message_id: messageId, chat_id: chatId } },
    });
  });

  it('keeps a chatless primary recall retryable when receive and context chats disagree', async () => {
    const contextChatId = 'oc_chatless_primary_context_conflict';
    const receiveChatId = 'oc_chatless_primary_receive_conflict';
    const messageId = 'om_chatless_primary_conflict';
    const appId = 'cli_chatless_primary_conflict';
    const enqueued: any[] = [];
    const bot = createBot({
      appId,
      runtimeOptions: {
        enqueuePrimary: async (input: any) => { enqueued.push(input); return true; },
        readPrimaryUpdatedPartitionKey: async () => `lark-message-routing:${appId}:${receiveChatId}`,
        persistPrimaryGroupContextRecall: async () => {},
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    ingestGroupContextEvent(bot.appId, groupEvent(messageId, contextChatId, 'original', sentAgo(5_000)));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError', status: 400, code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn',
    });

    await expect(bot.update({
      header: { event_id: 'evt_chatless_primary_conflict' }, message: { message_id: messageId },
    })).rejects.toThrow();

    expect(enqueued).toEqual([]);
    expect(getGroupContextMessage(bot.appId, contextChatId, messageId)).toMatchObject({ deleted: false });
    expect(getGroupContextMessage(bot.appId, receiveChatId, messageId)).toBeUndefined();
  });

  it('retries partition recovery after a receive row arrives during the deferred ordering wait', async () => {
    const chatId = 'oc_chatless_primary_late_receive';
    const messageId = 'om_chatless_primary_late_receive';
    const appId = 'cli_chatless_primary_late_receive';
    const enqueued: any[] = [];
    let partitionReads = 0;
    const bot = createBot({
      appId,
      runtimeOptions: {
        enqueuePrimary: async (input: any) => { enqueued.push(input); return true; },
        readPrimaryUpdatedPartitionKey: async () => {
          partitionReads += 1;
          return partitionReads === 1 ? undefined : `lark-message-routing:${appId}:${chatId}`;
        },
        resolvePrimaryUpdatedOrdering: async (_data, options) => options?.deferrable
          ? { reason: 'receive-row-missing' }
          : { orderingKey: 'om_late_receive_root' },
        persistPrimaryGroupContextRecall: async () => {},
      },
    });
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError', status: 400, code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn',
    });

    await bot.update({ header: { event_id: 'evt_chatless_primary_late_receive' }, message: { message_id: messageId } });

    expect(partitionReads).toBe(2);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      partitionKey: `lark-message-routing:${appId}:${chatId}`,
      orderingKey: 'om_late_receive_root',
      authoritativeRecall: true,
      data: { message: { message_id: messageId, chat_id: chatId } },
    });
  });

  it('enqueues durable recall cleanup when a live update is later replayed as a duplicate with recall proof', async () => {
    const chatId = 'oc_live_then_duplicate_recall';
    const messageId = 'om_live_then_duplicate_recall';
    const appId = 'cli_live_then_duplicate_recall';
    const enqueued: any[] = [];
    const persisted: string[] = [];
    const live: string[] = [];
    let updateCalls = 0;
    setSessionHistoryLiveObserver(ev => {
      if (ev.kind === 'recall') live.push(ev.messageId);
    });
    const bot = createBot({
      appId,
      runtimeOptions: {
        enqueuePrimary: async (input: any) => {
          enqueued.push(input);
          if (input.eventType === 'lark.im.message.updated_v1') {
            updateCalls += 1;
            return { kind: updateCalls === 1 ? 'inserted' : 'duplicate' };
          }
          return { kind: 'inserted' };
        },
        readPrimaryUpdatedPartitionKey: async () => `lark-message-routing:${appId}:${chatId}`,
        persistPrimaryGroupContextRecall: async r => { persisted.push(r.messageId); },
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    ingestGroupContextEvent(appId, groupEvent(messageId, chatId, 'original', sentAgo(5_000)));
    messageBehaviors.set(behaviorKey(appId, messageId), {
      kind: 'item',
      item: {
        message_id: messageId, chat_id: chatId, deleted: false, msg_type: 'text',
        body: { content: JSON.stringify({ text: 'alive edit' }) }, mentions: [],
        sender: { id: USER_OPEN_ID, id_type: 'open_id', sender_type: 'user' },
      },
    });
    const rawUpdate = { header: { event_id: 'evt_live_then_duplicate_recall' }, message: { message_id: messageId } };
    await bot.update(rawUpdate);
    expect(enqueued).toHaveLength(1);
    await bot.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: enqueued[0].eventId,
      eventType: enqueued[0].eventType,
      partitionKey: enqueued[0].partitionKey,
      messageId,
      data: enqueued[0].data,
    }, {
      claim: { event: { createdAt: Date.now() } }, claimToken: 'tok_live_before_duplicate',
      signal: new AbortController().signal, isLeaseCurrent: () => true,
    } as any);

    messageBehaviors.set(behaviorKey(appId, messageId), {
      kind: 'httpError', status: 400, code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn',
    });
    await bot.update(rawUpdate);

    expect(enqueued).toHaveLength(3);
    expect(enqueued[2]).toMatchObject({
      eventId: `im.message.recalled_v1:${appId}:update-fallback:${messageId}`,
      eventType: 'lark.im.message.recalled_v1',
      partitionKey: `lark-message-routing:${appId}:${chatId}`,
      data: { message_id: messageId, chat_id: chatId },
    });
    expect(enqueued[2].data.recall_time).toBeUndefined();
    expect(live).toEqual([messageId]);
    const result = await bot.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: enqueued[2].eventId,
      eventType: enqueued[2].eventType,
      partitionKey: enqueued[2].partitionKey,
      messageId,
      data: enqueued[2].data,
    }, {
      claim: { event: { createdAt: Date.now() } }, claimToken: 'tok_duplicate_recall_cleanup',
      signal: new AbortController().signal, isLeaseCurrent: () => true,
    } as any);
    expect(result).toEqual({ kind: 'ignored', reason: 'durable primary group-context recall committed' });
    expect(persisted).toEqual([messageId]);
    expect(getGroupContextMessage(appId, chatId, messageId)).toMatchObject({ deleted: true });
  });

  it('reuses a fulfilled first detail lookup when deferred ordering later completes', async () => {
    const chatId = 'oc_deferred_reuse_fulfilled_detail';
    const messageId = 'om_deferred_reuse_fulfilled_detail';
    const enqueued: any[] = [];
    const bot = createBot({
      runtimeOptions: {
        enqueuePrimary: async (input: any) => { enqueued.push(input); return { kind: 'inserted' }; },
        resolvePrimaryUpdatedOrdering: async (_data, options) => options?.deferrable
          ? { reason: 'receive-row-missing' }
          : { orderingKey: 'om_deferred_reuse_root' },
      },
    });
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'item',
      item: { message_id: messageId, chat_id: chatId, deleted: false, msg_type: 'text', body: { content: '{}' }, mentions: [] },
    });

    await bot.update({ header: { event_id: 'evt_deferred_reuse_fulfilled' }, message: { message_id: messageId } });

    expect(enqueued).toHaveLength(1);
    expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(1);
  });

  it('rejects a chatless primary recall when cached message ownership is ambiguous', async () => {
    const receiveChatId = 'oc_chatless_primary_ambiguous_receive';
    const messageId = 'om_chatless_primary_ambiguous';
    const appId = 'cli_chatless_primary_ambiguous';
    const enqueued: any[] = [];
    const bot = createBot({
      appId,
      runtimeOptions: {
        enqueuePrimary: async (input: any) => { enqueued.push(input); return true; },
        readPrimaryUpdatedPartitionKey: async () => `lark-message-routing:${appId}:${receiveChatId}`,
        persistPrimaryGroupContextRecall: async () => {},
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    ingestGroupContextEvent(bot.appId, groupEvent(messageId, 'oc_chatless_primary_ambiguous_b', 'original B', sentAgo(5_000)));
    ingestGroupContextEvent(bot.appId, groupEvent(messageId, 'oc_chatless_primary_ambiguous_c', 'original C', sentAgo(5_000)));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError', status: 400, code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn',
    });

    await expect(bot.update({
      header: { event_id: 'evt_chatless_primary_ambiguous' }, message: { message_id: messageId },
    })).rejects.toThrow();
    expect(enqueued).toEqual([]);
  });

  it('uses the durable partition to clean a legacy chatless row recalled before consumption', async () => {
    const chatId = 'oc_legacy_chatless_primary_partition';
    const messageId = 'om_legacy_chatless_primary_partition';
    const persisted: string[] = [];
    const bot = createBot({
      runtimeOptions: {
        enqueuePrimary: async () => true,
        persistPrimaryGroupContextRecall: async r => { persisted.push(r.messageId); },
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'codeError', code: LARK_CODE_MESSAGE_DELETED, msg: 'deleted',
    });

    const result = await bot.runtime.processDurableMessage({
      larkAppId: bot.appId,
      eventId: `im.message.updated_v1:${bot.appId}:evt_legacy_chatless`,
      eventType: 'lark.im.message.updated_v1',
      partitionKey: `lark-message-routing:${bot.appId}:${chatId}`,
      messageId,
      data: { event_id: 'evt_legacy_chatless', message: { message_id: messageId } },
    }, {
      claim: { event: { createdAt: Date.now() } }, claimToken: 'tok_legacy_chatless',
      signal: new AbortController().signal, isLeaseCurrent: () => true,
    } as any);

    expect(result).toEqual({ kind: 'ignored', reason: 'message_recalled' });
    expect(persisted).toEqual([messageId]);
    expect(getGroupContextMessage(bot.appId, chatId, messageId)).toMatchObject({ deleted: true });
  });

  it('keeps a legacy durable recall retryable when cached ownership is ambiguous', async () => {
    const chatId = 'oc_legacy_chatless_ambiguous_receive';
    const messageId = 'om_legacy_chatless_ambiguous';
    const persisted: string[] = [];
    const bot = createBot({
      runtimeOptions: {
        enqueuePrimary: async () => true,
        persistPrimaryGroupContextRecall: async r => { persisted.push(r.messageId); },
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    ingestGroupContextEvent(bot.appId, groupEvent(messageId, 'oc_legacy_chatless_ambiguous_b', 'original B', sentAgo(5_000)));
    ingestGroupContextEvent(bot.appId, groupEvent(messageId, 'oc_legacy_chatless_ambiguous_c', 'original C', sentAgo(5_000)));
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError', status: 400, code: LARK_CODE_MESSAGE_WITHDRAWN, msg: 'withdrawn',
    });

    const result = await bot.runtime.processDurableMessage({
      larkAppId: bot.appId,
      eventId: `im.message.updated_v1:${bot.appId}:evt_legacy_ambiguous`,
      eventType: 'lark.im.message.updated_v1',
      partitionKey: `lark-message-routing:${bot.appId}:${chatId}`,
      messageId,
      data: { event_id: 'evt_legacy_ambiguous', message: { message_id: messageId } },
    }, {
      claim: { event: { createdAt: Date.now() } }, claimToken: 'tok_legacy_ambiguous',
      signal: new AbortController().signal, isLeaseCurrent: () => true,
    } as any);

    expect(result).toEqual({ kind: 'retry', reason: 'message_recalled_chat_ambiguous' });
    expect(persisted).toEqual([]);
  });

  it('writes updated-event recall tombstone even when chat-mode refresh fails', async () => {
    const bot = createBot();
    const grpChat = 'oc_updated_mode_error';
    const messageId = 'om_updated_mode_error';
    chatModes.set(grpChat, 'group');
    chatModeErrors.add(grpChat);
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    upsertGroupContextMessage(bot.appId, {
      messageId,
      chatId: grpChat,
      rootId: '',
      threadId: '',
      parentId: '',
      senderId: USER_OPEN_ID,
      senderName: 'User',
      msgType: 'text',
      sourceAppId: bot.appId,
      text: 'cached before deleted edit',
      rawText: 'cached before deleted edit',
      createTime: Date.now() - 30_000,
      updateTime: Date.now() - 30_000,
    });
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'item',
      item: { message_id: messageId, chat_id: grpChat, msg_type: 'text', deleted: true },
    });

    await bot.update({ header: { event_id: 'evt_updated_mode_error' }, message: { message_id: messageId, chat_id: grpChat } });

    await vi.waitFor(() => {
      expect(lookupLog.some(l => l.messageId === messageId)).toBe(true);
      expect(getGroupContextMessage(bot.appId, grpChat, messageId)).toMatchObject({ deleted: true });
    });

    const lookupsBeforeReceive = lookupLog.filter(l => l.messageId === messageId).length;
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError',
      status: 500,
      code: 99991500,
      msg: 'internal',
    });
    __resetEventClaimsForTest();
    bot.receive(groupEvent(messageId, grpChat, 'original receive after updated recall', sentAgo(30_000), {
      mentionBotOpenId: bot.botOpenId,
    }));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(lookupsBeforeReceive);
    expect(bot.woke).toEqual([]);
  });

  it('writes mention-reverify deleted-row cleanup instead of only stopping retries', async () => {
    const bot = createBot();
    const grpChat = 'oc_reverify_deleted';
    const messageId = 'om_reverify_deleted';
    chatModes.set(grpChat, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    upsertGroupContextMessage(bot.appId, {
      messageId,
      chatId: grpChat,
      rootId: '',
      threadId: '',
      parentId: '',
      senderId: USER_OPEN_ID,
      senderName: 'User',
      msgType: 'text',
      sourceAppId: bot.appId,
      text: 'unresolved mention',
      rawText: 'unresolved mention',
      createTime: Date.now() - 30_000,
      updateTime: Date.now() - 30_000,
    });
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'sequence',
      items: [
        {
          message_id: messageId,
          chat_id: grpChat,
          msg_type: 'text',
          body: { content: JSON.stringify({ text: '@_user_1 unresolved mention' }) },
          mentions: [],
        },
        {
          message_id: messageId,
          chat_id: grpChat,
          msg_type: 'text',
          deleted: true,
          body: { content: JSON.stringify({ text: '@_user_1 unresolved mention' }) },
        },
      ],
    });
    const previousDelays = process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
    process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = '10,20,40';
    try {
      await bot.update({ header: { event_id: 'evt_reverify_deleted' }, message: { message_id: messageId, chat_id: grpChat } });
      await vi.waitFor(() => {
        expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(2);
        expect(getGroupContextMessage(bot.appId, grpChat, messageId)).toMatchObject({ deleted: true });
      }, 5000);

      const lookupsBeforeReceive = lookupLog.filter(l => l.messageId === messageId).length;
      messageBehaviors.set(behaviorKey(bot.appId, messageId), {
        kind: 'httpError',
        status: 500,
        code: 99991500,
        msg: 'internal',
      });
      __resetEventClaimsForTest();
      bot.receive(groupEvent(messageId, grpChat, 'original receive after reverify recall', sentAgo(30_000), {
        mentionBotOpenId: bot.botOpenId,
      }));
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(lookupsBeforeReceive);
      expect(bot.woke).toEqual([]);
    } finally {
      if (previousDelays === undefined) delete process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
      else process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = previousDelays;
    }
  });

  it('primary ingress respects persistent recall claim before enqueue after memory reset', async () => {
    const enqueuePrimary = vi.fn(async () => ({ kind: 'inserted' as const }));
    const bot = createBot({ runtimeOptions: { enqueuePrimary } });
    const grpChat = 'oc_primary_recall_claim';
    const messageId = 'om_primary_recall_claim';
    chatModes.set(grpChat, 'group');
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'item',
      item: { message_id: messageId, chat_id: grpChat, msg_type: 'text', deleted: true },
    });

    await bot.runtime.processDurableMessage(
      {
        eventId: `im.message.updated_v1:${bot.appId}:${messageId}`,
        eventType: 'lark.im.message.updated_v1' as const,
        larkAppId: bot.appId,
        messageId,
        partitionKey: `${bot.appId}:${grpChat}`,
        data: { message: { message_id: messageId, chat_id: grpChat } },
      },
      { signal: new AbortController().signal, claim: { attempts: 1, event: { createdAt: Date.now() } } } as any,
    );
    await vi.waitFor(() => expect(lookupLog.some(l => l.messageId === messageId)).toBe(true));

    const lookupsBeforeReceive = lookupLog.filter(l => l.messageId === messageId).length;
    messageBehaviors.set(behaviorKey(bot.appId, messageId), {
      kind: 'httpError',
      status: 500,
      code: 99991500,
      msg: 'internal',
    });
    __resetEventClaimsForTest();
    bot.receive(groupEvent(messageId, grpChat, 'primary receive after recall', sentAgo(15 * 60_000), {
      mentionBotOpenId: bot.botOpenId,
    }));
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(enqueuePrimary).not.toHaveBeenCalled();
    expect(bot.woke).toEqual([]);
    expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(lookupsBeforeReceive);
  });

  it('group private-oncall ingress respects persistent recall claim while retaining triggered dedupe', async () => {
    const appId = `cli_oncall_claim_${++appSeq}`;
    const botOpenId = `ou_oncall_claim_${appSeq}`;
    const oncallChat = 'oc_oncall_recall_claim';
    const messageId = 'om_oncall_recall_claim';
    chatModes.set(oncallChat, 'group');
    const bot = createBot({
      appId,
      botOpenId,
      allowedUsers: [USER_OPEN_ID],
      configPatch: {
        oncallGroup: { enabled: true, chatIds: [oncallChat], privateIntakeChatIds: [oncallChat] },
      },
    });
    messageBehaviors.set(behaviorKey(appId, messageId), {
      kind: 'item',
      item: { message_id: messageId, chat_id: oncallChat, msg_type: 'text', deleted: true },
    });

    await bot.update({ header: { event_id: 'evt_oncall_recall_claim' }, message: { message_id: messageId, chat_id: oncallChat } });
    await vi.waitFor(() => expect(lookupLog.some(l => l.messageId === messageId)).toBe(true));

    const lookupsBeforeReceive = lookupLog.filter(l => l.messageId === messageId).length;
    messageBehaviors.set(behaviorKey(appId, messageId), {
      kind: 'httpError',
      status: 500,
      code: 99991500,
      msg: 'internal',
    });
    __resetEventClaimsForTest();
    bot.receive(groupEvent(messageId, oncallChat, 'oncall after recall claim', sentAgo(15 * 60_000), {
      mentionBotOpenId: botOpenId,
    }));
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(outboundCalls.filter(call => call.op === 'forward')).toEqual([]);
    expect(lookupLog.filter(l => l.messageId === messageId)).toHaveLength(lookupsBeforeReceive);
  });

  it('ordinary listener delivery claim does not suppress later private-oncall WS routing', async () => {
    const appId = `cli_oncall_poll_race_${++appSeq}`;
    const botOpenId = `ou_oncall_poll_${appSeq}`;
    const oncallChat = 'oc_oncall_poll_race';
    const messageId = 'om_oncall_poll_race';
    chatModes.set(oncallChat, 'group');
    const bot = createBot({
      appId,
      botOpenId,
      allowedUsers: [USER_OPEN_ID],
      configPatch: {
        oncallGroup: { enabled: true, chatIds: [oncallChat], privateIntakeChatIds: [oncallChat] },
      },
    });

    // Poll listener processed the unresolved mention first and wrote its normal
    // delivery claim, but private intake ownership returned without forwarding.
    expect(claimMessageOnce(appId, messageId)).toBe(true);

    bot.receive(groupEvent(messageId, oncallChat, 'mention resolved over WS', sentAgo(1_000), {
      mentionBotOpenId: botOpenId,
    }));

    await vi.waitFor(() => {
      expect(outboundCalls.some(call => call.op === 'forward' && call.targetId === messageId)).toBe(true);
    });
  });

  it('real listener poll with unresolved mention before private-oncall WS forwards exactly once, and stale listener poll skips recalled messages', async () => {
    const appId = `cli_real_poll_oncall_${++appSeq}`;
    const botOpenId = `ou_real_poll_oncall_${appSeq}`;
    const oncallChat = 'oc_real_poll_oncall';
    const listenerChat = 'oc_real_poll_listener';
    const msgOncall = 'om_real_poll_oncall_1';
    const msgRecalled = 'om_real_poll_recalled_1';
    const now = Date.now();
    chatModes.set(oncallChat, 'group');
    chatModes.set(listenerChat, 'group');

    const listenerRule = {
      enabled: true,
      prompt: 'listen',
      senderPolicy: { includeSenderTypes: ['user' as const] },
      messagePolicy: { includeMsgTypes: ['text' as const], scope: 'all' as const },
      replyPolicy: { mode: 'thread' as const, sessionMode: 'per_message' as const },
    };
    const bot = createBot({
      appId,
      botOpenId,
      allowedUsers: [USER_OPEN_ID],
      configPatch: {
        oncallGroup: { enabled: true, chatIds: [oncallChat], privateIntakeChatIds: [oncallChat] },
        allowedChatGroups: [oncallChat, listenerChat],
        groupMessageListenerOverrides: {
          [oncallChat]: { mode: 'custom', listener: listenerRule },
          [listenerChat]: { mode: 'custom', listener: listenerRule },
        },
      },
    });

    // Confirm msgRecalled is deleted via updated_v1 first (writes recall evidence only, no delivery claim).
    messageBehaviors.set(behaviorKey(appId, msgRecalled), {
      kind: 'item',
      item: { message_id: msgRecalled, chat_id: listenerChat, msg_type: 'text', deleted: true },
    });
    await bot.update({ header: { event_id: 'evt_poll_rec_upd' }, message: { message_id: msgRecalled, chat_id: listenerChat } });
    await vi.waitFor(() => {
      expect(hasRecalledMessage(appId, msgRecalled, { chatId: listenerChat, domainScope: `feishu|${baseUrl}` })).toBe(true);
    }, 3000);
    expect(hasClaimedMessage(appId, msgRecalled)).toBe(false);

    // History poll sees:
    //  1) msgOncall with unresolved mention in private-intake group (poll claims delivery, does NOT forward/trigger)
    //  2) msgRecalled as a stale non-deleted row in regular listener group (must be skipped via recall evidence!)
    chatHistoryRows.set(oncallChat, [{
      message_id: msgOncall,
      chat_id: oncallChat,
      chat_type: 'group',
      msg_type: 'text',
      create_time: String(now - 2_000),
      sender: { id: USER_OPEN_ID, sender_type: 'user', id_type: 'open_id' },
      body: { content: JSON.stringify({ text: '@_user_1 private help' }) },
      mentions: [],
    }]);
    chatHistoryRows.set(listenerChat, [{
      message_id: msgRecalled,
      chat_id: listenerChat,
      chat_type: 'group',
      msg_type: 'text',
      create_time: String(now - 2_000),
      sender: { id: USER_OPEN_ID, sender_type: 'user', id_type: 'open_id' },
      body: { content: JSON.stringify({ text: 'stale recalled listener row' }) },
      mentions: [],
    }]);

    await __pollMessageListenersOnceForTest(appId, bot.handlers, now);
    expect(hasClaimedMessage(appId, msgOncall)).toBe(true);
    expect(outboundCalls.filter(c => c.op === 'forward' && c.targetId === msgOncall)).toHaveLength(0);
    expect(bot.woke.filter(w => w.messageId === msgRecalled)).toEqual([]);

    // Realtime WS now arrives with resolved @bot mention for msgOncall -> forwards ONCE!
    const wsEv = groupEvent(msgOncall, oncallChat, 'private help', String(now - 2_000), { mentionBotOpenId: botOpenId });
    bot.receive(wsEv);
    await vi.waitFor(() => {
      expect(outboundCalls.filter(c => c.op === 'forward' && c.targetId === msgOncall)).toHaveLength(1);
    }, 3000);

    // Duplicate WS delivery of the same message_id must NOT forward a 2nd time!
    bot.receive({ ...wsEv, header: { ...wsEv.header, event_id: 'evt_dup_poll_ws' } });
    await new Promise(r => setTimeout(r, 120));
    expect(outboundCalls.filter(c => c.op === 'forward' && c.targetId === msgOncall)).toHaveLength(1);
  });

  it('persists history recall evidence across durable-primary restart without polluting seen-message watermarks or suppressing sibling messages', async () => {
    const appId = 'cli_primary_hist_reboot';
    const botOpenId = 'ou_bot_primary_hist_reboot';
    const grpChat = 'oc_primary_hist_reboot';
    const recalledId = 'om_primary_hist_recalled';
    const unmentionedRecalledId = 'om_primary_hist_unmentioned';
    const aliveId = 'om_primary_hist_alive';
    const now = Date.now();
    chatModes.set(grpChat, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));

    createBot({
      appId,
      botOpenId,
      runtimeOptions: { enqueuePrimary: async () => true },
    });
    chatHistoryRows.set(grpChat, [
      {
        message_id: recalledId,
        chat_id: grpChat,
        chat_type: 'group',
        msg_type: 'text',
        create_time: String(now - 5 * 60_000),
        deleted: true,
        body: { content: JSON.stringify({ text: 'deleted in outage' }) },
      },
      {
        message_id: unmentionedRecalledId,
        chat_id: grpChat,
        chat_type: 'group',
        msg_type: 'text',
        create_time: String(now - 10_000),
        deleted: true,
        body: { content: JSON.stringify({ text: 'unmentioned deleted' }) },
      },
    ]);
    await __recoverDurablePrimaryIngressOnceForTest({
      larkAppId: appId,
      enqueue: async () => true,
      now,
      since: now - 10 * 60_000,
      listChats: async () => [{ chatId: grpChat, chatMode: 'group' }],
    });

    // History recovery must NOT pollute seen-message-store claim watermarks.
    expect(hasClaimedMessage(appId, recalledId)).toBe(false);
    expect(claimTimes(appId).latestAt).toBeUndefined();

    // Simulate full durable-primary restart (in-memory recall map & bot registry wiped).
    while (cleanups.length > 0) cleanups.pop()!();
    transports.clear();
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    resetSeenMessages();

    const restarted = createBot({
      appId,
      botOpenId,
      runtimeOptions: { enqueuePrimary: async () => true },
    });
    messageBehaviors.set(behaviorKey(appId, recalledId), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });
    messageBehaviors.set(behaviorKey(appId, aliveId), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });

    const primaryCtx = () => ({
      claim: { event: { createdAt: now } },
      claimToken: 'tok_hist_reboot',
      signal: new AbortController().signal,
      isLeaseCurrent: () => true,
    } as any);

    const recalledRes = await restarted.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: `im.message.receive_v1:${appId}:${recalledId}`,
      eventType: 'lark.im.message.receive_v1',
      partitionKey: `${appId}:${grpChat}`,
      messageId: recalledId,
      data: groupEvent(recalledId, grpChat, 'stale redelivery after restart', String(now - 5 * 60_000), { mentionBotOpenId: botOpenId }),
    }, primaryCtx());
    expect(recalledRes).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(restarted.woke).toEqual([]);
    expect(lookupLog.filter(l => l.messageId === recalledId)).toHaveLength(0);
    expect(getGroupContextMessage(appId, grpChat, recalledId)).toMatchObject({ deleted: true });

    // Even a fresh-age unmentioned recalled redelivery must short-circuit before
    // BotLoopBreaker.humanMessage or group-context plaintext ingestion can run.
    const breaker = BotLoopBreaker.open(config.session.dataDir, appId);
    const loopKey = botLoopKey(grpChat, undefined, PEER_BOT_OPEN_ID);
    expect(breaker.admitBotMessage(loopKey, 'om_loop_1', 1)).toBe(true);
    expect(breaker.admitBotMessage(loopKey, 'om_loop_2', 1)).toBe(false);
    const unmentionedRes = await restarted.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: `im.message.receive_v1:${appId}:${unmentionedRecalledId}`,
      eventType: 'lark.im.message.receive_v1',
      partitionKey: `${appId}:${grpChat}`,
      messageId: unmentionedRecalledId,
      data: groupEvent(unmentionedRecalledId, grpChat, 'fresh unmentioned recalled text', String(now - 10_000)),
    }, primaryCtx());
    expect(unmentionedRes).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(breaker.admitBotMessage(loopKey, 'om_loop_3', 1)).toBe(false);
    expect(getGroupContextMessage(appId, grpChat, unmentionedRecalledId)).toMatchObject({ deleted: true });

    // An unconfirmed sibling message in the same chat still fails open on HTTP 500.
    const aliveRes = await restarted.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: `im.message.receive_v1:${appId}:${aliveId}`,
      eventType: 'lark.im.message.receive_v1',
      partitionKey: `${appId}:${grpChat}`,
      messageId: aliveId,
      data: groupEvent(aliveId, grpChat, 'valid delayed question', String(now - 5 * 60_000), { mentionBotOpenId: botOpenId }),
    }, primaryCtx());
    expect(aliveRes.kind).toBe('admitted');
    expect(restarted.woke.map(w => w.messageId)).toEqual([aliveId]);
  });

  it('prevents durable-primary captureHumanInput from accepting a fresh-age message already confirmed deleted in history', async () => {
    const appId = 'cli_primary_fresh_capture';
    const botOpenId = 'ou_bot_primary_fresh_cap';
    const grpChat = 'oc_primary_fresh_cap';
    const msgId = 'om_primary_fresh_cap';
    const now = Date.now();
    const captured: string[] = [];
    chatModes.set(grpChat, 'group');
    const bot = createBot({
      appId,
      botOpenId,
      runtimeOptions: { enqueuePrimary: async () => true },
      handlersPatch: {
        hasPendingHumanInputCapture: () => true,
        captureHumanInput: (d) => { captured.push(d.message.message_id); return true; },
      },
    });
    chatHistoryRows.set(grpChat, [{
      message_id: msgId,
      chat_id: grpChat,
      chat_type: 'group',
      msg_type: 'text',
      create_time: String(now - 15_000),
      deleted: true,
      body: { content: JSON.stringify({ text: 'yes' }) },
    }]);
    await __recoverDurablePrimaryIngressOnceForTest({
      larkAppId: appId,
      enqueue: async () => true,
      now,
      since: now - 60_000,
      listChats: async () => [{ chatId: grpChat, chatMode: 'group' }],
    });

    const res = await bot.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: `im.message.receive_v1:${appId}:${msgId}`,
      eventType: 'lark.im.message.receive_v1',
      partitionKey: `${appId}:${grpChat}`,
      messageId: msgId,
      data: groupEvent(msgId, grpChat, 'yes', String(now - 15_000), { mentionBotOpenId: botOpenId }),
    }, {
      claim: { event: { createdAt: now } },
      claimToken: 'tok_cap',
      signal: new AbortController().signal,
      isLeaseCurrent: () => true,
    } as any);

    expect(res).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(captured).toEqual([]);
    expect(lookupLog.filter(l => l.messageId === msgId)).toHaveLength(0);
  });

  it('isolates persisted recall evidence strictly by app, domain/brand, tenant, and chat', async () => {
    const appA = 'cli_iso_scope_a';
    const appB = 'cli_iso_scope_b';
    const chatA = 'oc_iso_chat_a';
    const chatB = 'oc_iso_chat_b';
    const msgChat = 'om_iso_chat';
    const msgBrand = 'om_iso_brand';
    const msgTenant = 'om_iso_tenant';
    const msgApp = 'om_iso_app';
    const now = Date.now();
    chatModes.set(chatA, 'group');
    chatModes.set(chatB, 'group');

    const botA = createBot({ appId: appA, botOpenId: 'ou_bot_iso_a' });
    const botB = createBot({ appId: appB, botOpenId: 'ou_bot_iso_b' });

    chatHistoryRows.set(chatA, [
      { message_id: msgChat, chat_id: chatA, chat_type: 'group', msg_type: 'text', create_time: String(now - 5 * 60_000), deleted: true, body: { content: '{}' } },
      { message_id: msgBrand, chat_id: chatA, chat_type: 'group', msg_type: 'text', create_time: String(now - 5 * 60_000), deleted: true, body: { content: '{}' } },
      { message_id: msgApp, chat_id: chatA, chat_type: 'group', msg_type: 'text', create_time: String(now - 5 * 60_000), deleted: true, body: { content: '{}' } },
    ]);
    await __recoverDurablePrimaryIngressOnceForTest({
      larkAppId: appA,
      enqueue: async () => true,
      now,
      since: now - 10 * 60_000,
      listChats: async () => [{ chatId: chatA, chatMode: 'group' }],
    });
    await botA.recall({
      header: { tenant_key: 'tenant_alpha' },
      event: { chat_id: chatA, message_id: msgTenant, recall_time: String(now) },
    });

    // Different chat_id on same app -> NOT suppressed.
    messageBehaviors.set(behaviorKey(appA, msgChat), { kind: 'item', item: { message_id: msgChat, chat_id: chatB, msg_type: 'text', deleted: false } });
    botA.receive(groupEvent(msgChat, chatB, 'valid in chat B', String(now - 5 * 60_000), { mentionBotOpenId: botA.botOpenId }));

    // Different tenant_key on same app & chat -> NOT suppressed.
    messageBehaviors.set(behaviorKey(appA, msgTenant), { kind: 'item', item: { message_id: msgTenant, chat_id: chatA, msg_type: 'text', deleted: false } });
    const tenantBEv = groupEvent(msgTenant, chatA, 'valid in tenant B', String(now - 5 * 60_000), { mentionBotOpenId: botA.botOpenId });
    (tenantBEv.header as any).tenant_key = 'tenant_beta';
    botA.receive(tenantBEv);

    // Different app on same chat -> NOT suppressed.
    messageBehaviors.set(behaviorKey(appB, msgApp), { kind: 'item', item: { message_id: msgApp, chat_id: chatA, msg_type: 'text', deleted: false } });
    botB.receive(groupEvent(msgApp, chatA, 'valid in app B', String(now - 5 * 60_000), { mentionBotOpenId: botB.botOpenId }));

    await vi.waitFor(() => {
      expect(botA.woke.map(w => w.messageId)).toEqual(expect.arrayContaining([msgChat, msgTenant]));
      expect(botB.woke.map(w => w.messageId)).toEqual([msgApp]);
    });

    // Different brand ('lark' vs 'feishu') on same appId & chatA -> NOT suppressed across restart.
    while (cleanups.length > 0) cleanups.pop()!();
    transports.clear();
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    resetSeenMessages();

    const botLarkBrand = createBot({ appId: appA, botOpenId: 'ou_bot_iso_a', configPatch: { brand: 'lark' } });
    messageBehaviors.set(behaviorKey(appA, msgBrand), { kind: 'item', item: { message_id: msgBrand, chat_id: chatA, msg_type: 'text', deleted: false } });
    botLarkBrand.receive(groupEvent(msgBrand, chatA, 'valid on lark brand', String(now - 5 * 60_000), { mentionBotOpenId: botLarkBrand.botOpenId }));
    await vi.waitFor(() => {
      expect(botLarkBrand.woke.map(w => w.messageId)).toEqual([msgBrand]);
    });
  });

  it('runs deleted cleanup before skipMessage in history recovery and refuses mismatched chat_id rows', async () => {
    const bot = createBot();
    const grpChat = 'oc_hist_skip_order';
    const otherChat = 'oc_hist_other_chat';
    const msgSkipped = 'om_hist_skip_order';
    const msgMismatch = 'om_hist_chat_mismatch';
    const now = Date.now();
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));

    upsertGroupContextMessage(bot.appId, {
      messageId: msgSkipped,
      chatId: grpChat,
      senderId: USER_OPEN_ID,
      senderType: 'user',
      msgType: 'text',
      text: 'cached before skipMessage',
      resourceRefs: [],
      createTime: now - 30_000,
      sourceAppId: bot.appId,
    });
    upsertGroupContextMessage(bot.appId, {
      messageId: msgMismatch,
      chatId: otherChat,
      senderId: USER_OPEN_ID,
      senderType: 'user',
      msgType: 'text',
      text: 'alive in other chat',
      resourceRefs: [],
      createTime: now - 30_000,
      sourceAppId: bot.appId,
    });

    chatHistoryRows.set(grpChat, [
      { message_id: msgSkipped, chat_id: grpChat, chat_type: 'group', msg_type: 'text', create_time: String(now - 30_000), deleted: true, body: { content: '{}' } },
      { message_id: msgMismatch, chat_id: otherChat, chat_type: 'group', msg_type: 'text', create_time: String(now - 30_000), deleted: true, body: { content: '{}' } },
    ]);

    const persistRecall = vi.fn(async () => undefined);
    const skipOrder: string[] = [];
    const summary = await __recoverDurablePrimaryIngressOnceForTest({
      larkAppId: bot.appId,
      enqueue: async () => true,
      now,
      since: now - 60_000,
      listChats: async () => [{ chatId: grpChat, chatMode: 'group' }],
      persistPrimaryGroupContextRecall: async (input) => {
        skipOrder.push(`persist:${input.messageId}`);
        await persistRecall(input);
      },
      skipMessage: (raw) => {
        skipOrder.push(`skip:${raw.message_id}`);
        return raw?.deleted === true;
      },
    });

    expect(summary.enqueued).toBe(0);
    expect(skipOrder.indexOf(`persist:${msgSkipped}`)).toBeGreaterThanOrEqual(0);
    expect(skipOrder.indexOf(`persist:${msgSkipped}`)).toBeLessThan(skipOrder.indexOf(`skip:${msgSkipped}`));
    expect(getGroupContextMessage(bot.appId, grpChat, msgSkipped)).toMatchObject({ deleted: true });
    expect(getGroupContextMessage(bot.appId, otherChat, msgMismatch)).toMatchObject({ deleted: false });
    expect(persistRecall).toHaveBeenCalledTimes(1);
  });

  it('handles updated_v1 deleted readback under cold chat-mode HTTP 500 across warm/cold/p2p/restart/chat-mismatch', async () => {
    const appId = 'cli_upd_cold_matrix';
    const botOpenId = 'ou_bot_upd_matrix';
    const warmGrp = 'oc_upd_warm_grp';
    const coldGrp = 'oc_upd_cold_grp';
    const coldDm = 'oc_upd_cold_dm';
    const mismatchChat = 'oc_upd_mismatch_other';
    const now = Date.now();
    const persisted: Array<{ chatId: string; messageId: string }> = [];

    const bot = createBot({
      appId,
      botOpenId,
      configPatch: { assistantMode: true, assistantAllowMultiUserGroups: false },
      runtimeOptions: {
        enqueuePrimary: async () => true,
        persistPrimaryGroupContextRecall: async (r) => { persisted.push({ chatId: r.chatId, messageId: r.messageId }); },
      },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    chatModes.set(warmGrp, 'group');
    chatModes.set(coldGrp, 'group');
    chatModes.set(coldDm, 'p2p');
    chatModeErrors.add(warmGrp);
    chatModeErrors.add(coldGrp);
    chatModeErrors.add(coldDm);

    upsertGroupContextMessage(appId, {
      messageId: 'om_upd_warm',
      chatId: warmGrp,
      senderId: USER_OPEN_ID,
      senderType: 'user',
      msgType: 'text',
      text: 'warm cached plaintext',
      resourceRefs: [],
      createTime: now - 30_000,
      sourceAppId: appId,
    });
    upsertGroupContextMessage(appId, {
      messageId: 'om_upd_mismatch',
      chatId: mismatchChat,
      senderId: USER_OPEN_ID,
      senderType: 'user',
      msgType: 'text',
      text: 'alive in mismatch chat',
      resourceRefs: [],
      createTime: now - 30_000,
      sourceAppId: appId,
    });

    messageBehaviors.set(behaviorKey(appId, 'om_upd_warm'), { kind: 'item', item: { message_id: 'om_upd_warm', chat_id: warmGrp, msg_type: 'text', deleted: true } });
    messageBehaviors.set(behaviorKey(appId, 'om_upd_cold_grp'), { kind: 'item', item: { message_id: 'om_upd_cold_grp', chat_id: coldGrp, msg_type: 'text', deleted: true } });
    messageBehaviors.set(behaviorKey(appId, 'om_upd_cold_dm'), { kind: 'item', item: { message_id: 'om_upd_cold_dm', chat_id: coldDm, msg_type: 'text', deleted: true } });
    messageBehaviors.set(behaviorKey(appId, 'om_upd_mismatch'), { kind: 'item', item: { message_id: 'om_upd_mismatch', chat_id: mismatchChat, msg_type: 'text', deleted: true } });

    const runUpd = (chatId: string, msgId: string) => bot.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: `im.message.updated_v1:${appId}:${msgId}`,
      eventType: 'lark.im.message.updated_v1',
      partitionKey: `${appId}:${chatId}`,
      messageId: msgId,
      data: { header: { event_id: `evt_${msgId}` }, message: { message_id: msgId, chat_id: chatId } },
    }, {
      claim: { event: { createdAt: now } },
      claimToken: `tok_${msgId}`,
      signal: new AbortController().signal,
      isLeaseCurrent: () => true,
    } as any);

    const warmRes = await runUpd(warmGrp, 'om_upd_warm');
    expect(warmRes).toEqual({ kind: 'ignored', reason: 'message_recalled' });
    expect(getGroupContextMessage(appId, warmGrp, 'om_upd_warm')).toMatchObject({ deleted: true });
    expect(persisted).toEqual([{ chatId: warmGrp, messageId: 'om_upd_warm' }]);

    const dmRetry = await runUpd(coldDm, 'om_upd_cold_dm');
    expect(dmRetry).toEqual({ kind: 'retry', reason: 'message_recalled_chat_mode_unknown' });
    expect(getGroupContextMessage(appId, coldDm, 'om_upd_cold_dm')).toBeUndefined();
    expect(persisted).toHaveLength(1);

    chatModeErrors.delete(coldDm);
    const dmSettled = await runUpd(coldDm, 'om_upd_cold_dm');
    expect(dmSettled).toEqual({ kind: 'ignored', reason: 'message_recalled' });
    expect(getGroupContextMessage(appId, coldDm, 'om_upd_cold_dm')).toBeUndefined();
    expect(persisted).toHaveLength(1);

    const grpRetry = await runUpd(coldGrp, 'om_upd_cold_grp');
    expect(grpRetry).toEqual({ kind: 'retry', reason: 'message_recalled_chat_mode_unknown' });
    expect(getGroupContextMessage(appId, coldGrp, 'om_upd_cold_grp')).toBeUndefined();

    const mismatchRes = await runUpd(warmGrp, 'om_upd_mismatch');
    expect(mismatchRes).toEqual({ kind: 'ignored', reason: 'message_recalled_chat_mismatch' });
    expect(getGroupContextMessage(appId, mismatchChat, 'om_upd_mismatch')).toMatchObject({ deleted: false });

    while (cleanups.length > 0) cleanups.pop()!();
    transports.clear();
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    resetSeenMessages();
    chatModeErrors.delete(coldGrp);

    const restarted = createBot({
      appId,
      botOpenId,
      runtimeOptions: {
        enqueuePrimary: async () => true,
        persistPrimaryGroupContextRecall: async (r) => { persisted.push({ chatId: r.chatId, messageId: r.messageId }); },
      },
    });
    const grpSettled = await restarted.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: `im.message.updated_v1:${appId}:om_upd_cold_grp`,
      eventType: 'lark.im.message.updated_v1',
      partitionKey: `${appId}:${coldGrp}`,
      messageId: 'om_upd_cold_grp',
      data: { header: { event_id: 'evt_om_upd_cold_grp_retry' }, message: { message_id: 'om_upd_cold_grp', chat_id: coldGrp } },
    }, {
      claim: { event: { createdAt: now } },
      claimToken: 'tok_retry',
      signal: new AbortController().signal,
      isLeaseCurrent: () => true,
    } as any);
    expect(grpSettled).toEqual({ kind: 'ignored', reason: 'message_recalled' });
    expect(getGroupContextMessage(appId, coldGrp, 'om_upd_cold_grp')).toMatchObject({ deleted: true });
    expect(persisted).toContainEqual({ chatId: coldGrp, messageId: 'om_upd_cold_grp' });

    lookupLog.length = 0;
    messageBehaviors.set(behaviorKey(appId, 'om_upd_warm'), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });
    const redeliveryRes = await restarted.runtime.processDurableMessage({
      larkAppId: appId,
      eventId: `im.message.receive_v1:${appId}:om_upd_warm`,
      eventType: 'lark.im.message.receive_v1',
      partitionKey: `${appId}:${warmGrp}`,
      messageId: 'om_upd_warm',
      data: groupEvent('om_upd_warm', warmGrp, 'delayed after updated_v1 deleted', String(now - 5 * 60_000), { mentionBotOpenId: botOpenId }),
    }, {
      claim: { event: { createdAt: now } },
      claimToken: 'tok_redeliv',
      signal: new AbortController().signal,
      isLeaseCurrent: () => true,
    } as any);
    expect(redeliveryRes).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(restarted.woke).toEqual([]);
    expect(lookupLog.filter(l => l.messageId === 'om_upd_warm')).toHaveLength(0);
  });

  it('persists mention-reverify deleted recall across restart, emits live recall, guards chat_id mismatch, and avoids p2p group-context writes', async () => {
    const appId = 'cli_reverify_full_guard';
    const botOpenId = 'ou_bot_reverify_full';
    const grpChat = 'oc_rev_grp';
    const otherChat = 'oc_rev_other';
    const dmChat = 'oc_rev_dm';
    const msgDeleted = 'om_rev_del_persist';
    const msgMismatch = 'om_rev_chat_mismatch';
    const msgDm = 'om_rev_dm_cold';
    const now = Date.now();
    const liveRecalls: string[] = [];
    setSessionHistoryLiveObserver(ev => {
      if (ev.kind === 'recall') liveRecalls.push(`${ev.chatId ?? ''}:${ev.messageId}`);
    });

    const bot1 = createBot({ appId, botOpenId });
    chatModes.set(grpChat, 'group');
    chatModes.set(otherChat, 'group');
    chatModes.set(dmChat, 'p2p');
    chatModeErrors.add(dmChat);
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));

    upsertGroupContextMessage(appId, {
      messageId: msgDeleted,
      chatId: grpChat,
      senderId: USER_OPEN_ID,
      senderType: 'user',
      msgType: 'text',
      text: 'cached unresolved mention',
      resourceRefs: [],
      createTime: now - 30_000,
      sourceAppId: appId,
    });
    upsertGroupContextMessage(appId, {
      messageId: msgMismatch,
      chatId: otherChat,
      senderId: USER_OPEN_ID,
      senderType: 'user',
      msgType: 'text',
      text: 'alive in other chat',
      resourceRefs: [],
      createTime: now - 30_000,
      sourceAppId: appId,
    });

    messageBehaviors.set(behaviorKey(appId, msgDeleted), {
      kind: 'sequence',
      items: [
        { message_id: msgDeleted, chat_id: grpChat, msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 unresolved' }) }, mentions: [] },
        { message_id: msgDeleted, chat_id: grpChat, msg_type: 'text', deleted: true, body: { content: JSON.stringify({ text: '@_user_1 unresolved' }) } },
      ],
    });
    messageBehaviors.set(behaviorKey(appId, msgMismatch), {
      kind: 'sequence',
      items: [
        { message_id: msgMismatch, chat_id: grpChat, msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 unresolved' }) }, mentions: [] },
        { message_id: msgMismatch, chat_id: otherChat, msg_type: 'text', deleted: true, body: { content: '{}' } },
      ],
    });
    messageBehaviors.set(behaviorKey(appId, msgDm), {
      kind: 'sequence',
      items: [
        { message_id: msgDm, chat_id: dmChat, msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 unresolved dm' }) }, mentions: [] },
        { message_id: msgDm, chat_id: dmChat, msg_type: 'text', deleted: true, body: { content: '{}' } },
      ],
    });

    const previousDelays = process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
    process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = '10,20,40';
    try {
      await bot1.update({ header: { event_id: 'evt_rev_full_1' }, message: { message_id: msgDeleted, chat_id: grpChat } });
      await bot1.update({ header: { event_id: 'evt_rev_full_2' }, message: { message_id: msgMismatch, chat_id: grpChat } });
      await bot1.update({ header: { event_id: 'evt_rev_full_3' }, message: { message_id: msgDm, chat_id: dmChat } });
      await vi.waitFor(() => {
        expect(lookupLog.filter(l => l.messageId === msgDeleted)).toHaveLength(2);
        expect(lookupLog.filter(l => l.messageId === msgMismatch)).toHaveLength(2);
        expect(lookupLog.filter(l => l.messageId === msgDm)).toHaveLength(2);
        expect(getGroupContextMessage(appId, grpChat, msgDeleted)).toMatchObject({ deleted: true });
      }, 5000);
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(lookupLog.filter(l => l.messageId === msgDeleted)).toHaveLength(2);
      expect(liveRecalls).toContain(`${grpChat}:${msgDeleted}`);
      expect(getGroupContextMessage(appId, otherChat, msgMismatch)).toMatchObject({ deleted: false });
      expect(liveRecalls).not.toContain(`${otherChat}:${msgMismatch}`);
      expect(getGroupContextMessage(appId, dmChat, msgDm)).toBeUndefined();
    } finally {
      if (previousDelays === undefined) delete process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
      else process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = previousDelays;
    }

    while (cleanups.length > 0) cleanups.pop()!();
    transports.clear();
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    resetSeenMessages();
    lookupLog.length = 0;

    const bot2 = createBot({ appId, botOpenId });
    messageBehaviors.set(behaviorKey(appId, msgDeleted), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });
    bot2.receive(groupEvent(msgDeleted, grpChat, 'delayed after reverify deleted', String(now - 5 * 60_000), { mentionBotOpenId: botOpenId }));
    await new Promise(resolve => setTimeout(resolve, 120));
    expect(bot2.woke).toEqual([]);
    expect(lookupLog.filter(l => l.messageId === msgDeleted)).toHaveLength(0);
  });

  it('suppresses recalled messages after restart in durable-primary inbox (ingress, capture & wake) and private-intake groups without swallowing ordinary seen-only or cross-scope messages', async () => {
    const primaryApp = 'cli_r4_primary_e2e';
    const primaryBotOpenId = 'ou_bot_r4_primary_e2e';
    const primaryChat = 'oc_r4_primary_e2e';
    const primaryOtherChat = 'oc_r4_primary_other_e2e';
    const pUpdWake = 'om_r4_p_upd_wake';
    const pUpdCap = 'om_r4_p_upd_cap';
    const pSeenOnly = 'om_r4_p_seen_only';
    const pValid500 = 'om_r4_p_valid_500';
    const now = Date.now();
    chatModes.set(primaryChat, 'group');
    chatModes.set(primaryOtherChat, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));

    const p1 = createBot({
      appId: primaryApp,
      botOpenId: primaryBotOpenId,
      runtimeOptions: { enqueuePrimary: async () => true, persistPrimaryGroupContextRecall: async () => {} },
    });
    for (const mid of [pUpdWake, pUpdCap]) {
      messageBehaviors.set(behaviorKey(primaryApp, mid), {
        kind: 'item',
        item: { message_id: mid, chat_id: primaryChat, msg_type: 'text', deleted: true },
      });
      await p1.runtime.processDurableMessage({
        larkAppId: primaryApp,
        eventId: `im.message.updated_v1:${primaryApp}:${mid}`,
        eventType: 'lark.im.message.updated_v1',
        partitionKey: `${primaryApp}:${primaryChat}`,
        messageId: mid,
        data: { header: { event_id: `evt_${mid}` }, message: { message_id: mid, chat_id: primaryChat } },
      }, {
        claim: { event: { createdAt: now } },
        claimToken: `tok_${mid}`,
        signal: new AbortController().signal,
        isLeaseCurrent: () => true,
      } as any);
    }
    claimMessageOnce(primaryApp, pSeenOnly);

    const oncallApp = 'cli_r4_oncall_e2e';
    const oncallOtherApp = 'cli_r4_oncall_other_e2e';
    const oncallBotOpenId = 'ou_bot_r4_oncall_e2e';
    const oncallChat = 'oc_r4_oncall_e2e';
    const oncallOtherChat = 'oc_r4_oncall_other_e2e';
    const ocUpd = 'om_r4_oc_upd';
    const ocRev = 'om_r4_oc_rev';
    const ocSeenOnly = 'om_r4_oc_seen_only';
    const ocValid500 = 'om_r4_oc_valid_500';
    chatModes.set(oncallChat, 'group');
    chatModes.set(oncallOtherChat, 'group');
    const oncallCfg: Partial<BotConfig> = {
      oncallGroup: {
        enabled: true,
        chatIds: [oncallChat, oncallOtherChat],
        privateIntakeChatIds: [oncallChat, oncallOtherChat],
      },
      allowedChatGroups: [oncallChat, oncallOtherChat],
    };

    const oc1 = createBot({ appId: oncallApp, botOpenId: oncallBotOpenId, configPatch: oncallCfg });
    messageBehaviors.set(behaviorKey(oncallApp, ocUpd), {
      kind: 'item',
      item: { message_id: ocUpd, chat_id: oncallChat, msg_type: 'text', deleted: true },
    });
    messageBehaviors.set(behaviorKey(oncallApp, ocRev), {
      kind: 'sequence',
      items: [
        { message_id: ocRev, chat_id: oncallChat, msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 help' }) }, mentions: [] },
        { message_id: ocRev, chat_id: oncallChat, msg_type: 'text', deleted: true, body: { content: '{}' } },
      ],
    });
    const prevDelays = process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
    process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = '10,20,40';
    try {
      await oc1.update({ header: { event_id: 'evt_oc_upd_e2e' }, message: { message_id: ocUpd, chat_id: oncallChat } });
      await oc1.update({ header: { event_id: 'evt_oc_rev_e2e' }, message: { message_id: ocRev, chat_id: oncallChat } });
      await vi.waitFor(() => {
        expect(lookupLog.filter(l => l.appId === oncallApp && l.messageId === ocRev)).toHaveLength(2);
      }, 5000);
    } finally {
      if (prevDelays === undefined) delete process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
      else process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = prevDelays;
    }
    claimMessageOnce(oncallApp, ocSeenOnly);

    while (cleanups.length > 0) cleanups.pop()!();
    transports.clear();
    __testOnly_resetBotRegistry();
    __resetEventClaimsForTest();
    resetSeenMessages();
    lookupLog.length = 0;
    outboundCalls.length = 0;

    const captured: string[] = [];
    const primaryEnqueued: string[] = [];
    const p2 = createBot({
      appId: primaryApp,
      botOpenId: primaryBotOpenId,
      runtimeOptions: {
        enqueuePrimary: async (input: any) => {
          primaryEnqueued.push(`${input?.data?.message?.chat_id ?? ''}:${input?.data?.message?.message_id ?? ''}`);
          return { kind: 'inserted' as const };
        },
        persistPrimaryGroupContextRecall: async () => {},
      },
      handlersPatch: {
        hasPendingHumanInputCapture: (d) => d.message.message_id === pUpdCap,
        captureHumanInput: (d) => {
          if (d.message.message_id !== pUpdCap) return false;
          captured.push(d.message.message_id);
          return true;
        },
      },
    });
    for (const mid of [pUpdWake, pUpdCap, pSeenOnly, pValid500]) {
      messageBehaviors.set(behaviorKey(primaryApp, mid), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });
    }
    p2.receive(groupEvent(pUpdWake, primaryChat, 'recalled ingress skip', String(now - 5 * 60_000), { mentionBotOpenId: primaryBotOpenId }));
    p2.receive(groupEvent(pSeenOnly, primaryChat, 'seen only ingress allow', String(now - 5 * 60_000), { mentionBotOpenId: primaryBotOpenId }));
    p2.receive(groupEvent(pUpdWake, primaryOtherChat, 'other chat ingress allow', String(now - 5 * 60_000), { mentionBotOpenId: primaryBotOpenId }));
    await vi.waitFor(() => {
      expect(primaryEnqueued).toEqual([
        `${primaryChat}:${pSeenOnly}`,
        `${primaryOtherChat}:${pUpdWake}`,
      ]);
    }, 3000);
    expect(hasClaimedMessage(primaryApp, pUpdWake)).toBe(false);
    expect(hasClaimedMessage(primaryApp, pUpdCap)).toBe(false);

    const pCtx = () => ({
      claim: { event: { createdAt: now } },
      claimToken: 'tok_r4_p2',
      signal: new AbortController().signal,
      isLeaseCurrent: () => true,
    } as any);
    expect(await p2.runtime.processDurableMessage({
      larkAppId: primaryApp, eventId: `ev:${pUpdWake}`, eventType: 'lark.im.message.receive_v1',
      partitionKey: `${primaryApp}:${primaryChat}`, messageId: pUpdWake,
      data: groupEvent(pUpdWake, primaryChat, 'recalled wake', String(now - 5 * 60_000), { mentionBotOpenId: primaryBotOpenId }),
    }, pCtx())).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(await p2.runtime.processDurableMessage({
      larkAppId: primaryApp, eventId: `ev:${pUpdCap}`, eventType: 'lark.im.message.receive_v1',
      partitionKey: `${primaryApp}:${primaryChat}`, messageId: pUpdCap,
      data: groupEvent(pUpdCap, primaryChat, 'recalled cap', String(now - 5 * 60_000), { mentionBotOpenId: primaryBotOpenId }),
    }, pCtx())).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(captured).toEqual([]);
    expect((await p2.runtime.processDurableMessage({
      larkAppId: primaryApp, eventId: `ev:${pSeenOnly}`, eventType: 'lark.im.message.receive_v1',
      partitionKey: `${primaryApp}:${primaryChat}`, messageId: pSeenOnly,
      data: groupEvent(pSeenOnly, primaryChat, 'seen only no recall', String(now - 5 * 60_000), { mentionBotOpenId: primaryBotOpenId }),
    }, pCtx())).kind).toBe('admitted');
    expect((await p2.runtime.processDurableMessage({
      larkAppId: primaryApp, eventId: `ev:${pValid500}`, eventType: 'lark.im.message.receive_v1',
      partitionKey: `${primaryApp}:${primaryChat}`, messageId: pValid500,
      data: groupEvent(pValid500, primaryChat, 'valid first 500', String(now - 5 * 60_000), { mentionBotOpenId: primaryBotOpenId }),
    }, pCtx())).kind).toBe('admitted');
    expect(p2.woke.map(w => w.messageId)).toEqual([pSeenOnly, pValid500]);
    expect(lookupLog.filter(l => l.appId === primaryApp && (l.messageId === pUpdWake || l.messageId === pUpdCap))).toHaveLength(0);

    const oc2 = createBot({ appId: oncallApp, botOpenId: oncallBotOpenId, configPatch: oncallCfg });
    const ocOther = createBot({ appId: oncallOtherApp, botOpenId: 'ou_bot_r4_oc_other', configPatch: oncallCfg });
    for (const mid of [ocUpd, ocRev, ocSeenOnly, ocValid500]) {
      messageBehaviors.set(behaviorKey(oncallApp, mid), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });
    }
    messageBehaviors.set(behaviorKey(oncallOtherApp, ocUpd), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });

    oc2.receive(groupEvent(ocUpd, oncallChat, 'recalled upd', String(now - 5 * 60_000), { mentionBotOpenId: oncallBotOpenId }));
    oc2.receive(groupEvent(ocRev, oncallChat, 'recalled rev', String(now - 5 * 60_000), { mentionBotOpenId: oncallBotOpenId }));
    oc2.receive(groupEvent(ocSeenOnly, oncallChat, 'seen only no recall', String(now - 5 * 60_000), { mentionBotOpenId: oncallBotOpenId }));
    oc2.receive(groupEvent(ocValid500, oncallChat, 'valid first 500', String(now - 5 * 60_000), { mentionBotOpenId: oncallBotOpenId }));
    oc2.receive(groupEvent(ocUpd, oncallOtherChat, 'same id in different chat', String(now - 5 * 60_000), { mentionBotOpenId: oncallBotOpenId }));
    ocOther.receive(groupEvent(ocUpd, oncallChat, 'same id in different app', String(now - 5 * 60_000), { mentionBotOpenId: 'ou_bot_r4_oc_other' }));

    await vi.waitFor(() => {
      const forwards = outboundCalls.filter(c => c.op === 'forward');
      expect(forwards).toHaveLength(4);
    }, 5000);
    expect(outboundCalls.filter(c => c.op === 'forward' && c.appId === oncallApp && c.targetId === ocRev)).toEqual([]);
    expect(outboundCalls.filter(c => c.op === 'forward' && c.appId === oncallApp && c.targetId === ocUpd)).toHaveLength(1);
    expect(outboundCalls.filter(c => c.op === 'forward').map(c => `${c.appId}:${c.targetId}`)).toEqual(expect.arrayContaining([
      `${oncallApp}:${ocSeenOnly}`,
      `${oncallApp}:${ocValid500}`,
      `${oncallApp}:${ocUpd}`,
      `${oncallOtherApp}:${ocUpd}`,
    ]));
  });

  it('hardens failover capture recall hydration, updated_v1 retry under 500, hot domain switch, cross-tenant re-entry, abort fencing, and runtime.close timer cleanup', async () => {
    const now = Date.now();
    const failApp = 'cli_adv_failover_cap';
    const failChat = 'oc_adv_failover_cap';
    const captured: string[] = [];
    chatModes.set(failChat, 'group');
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    const replica = createBot({
      appId: failApp,
      botOpenId: 'ou_bot_adv_fail',
      runtimeOptions: {
        enqueuePrimary: async () => true,
        readPrimaryGroupContextRecalls: async () => [
          { messageId: 'om_fo_fresh', recallTime: now - 5_000 },
          { messageId: 'om_fo_late', recallTime: now - 5_000 },
        ],
      },
      handlersPatch: {
        hasPendingHumanInputCapture: () => true,
        captureHumanInput: (d) => { captured.push(d.message.message_id); return true; },
      },
    });
    messageBehaviors.set(behaviorKey(failApp, 'om_fo_late'), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });
    const mkCtx = (signal?: AbortSignal) => ({
      claim: { event: { createdAt: now } },
      claimToken: 'tok_adv',
      signal: signal ?? new AbortController().signal,
      isLeaseCurrent: () => true,
    } as any);
    expect(await replica.runtime.processDurableMessage({
      larkAppId: failApp, eventId: 'ev:fo_fresh', eventType: 'lark.im.message.receive_v1',
      partitionKey: `${failApp}:${failChat}`, messageId: 'om_fo_fresh',
      data: groupEvent('om_fo_fresh', failChat, 'yes', String(now - 10_000), { mentionBotOpenId: replica.botOpenId }),
    }, mkCtx())).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(await replica.runtime.processDurableMessage({
      larkAppId: failApp, eventId: 'ev:fo_late', eventType: 'lark.im.message.receive_v1',
      partitionKey: `${failApp}:${failChat}`, messageId: 'om_fo_late',
      data: groupEvent('om_fo_late', failChat, 'yes', String(now - 5 * 60_000), { mentionBotOpenId: replica.botOpenId }),
    }, mkCtx())).toEqual({ kind: 'ignored', reason: 'late_message_recalled' });
    expect(captured).toEqual([]);

    const updApp = 'cli_adv_upd_retry500';
    const updChat = 'oc_adv_upd_retry500';
    chatModes.set(updChat, 'group');
    chatModeErrors.add(updChat);
    const persistedUpd: string[] = [];
    const updBot = createBot({
      appId: updApp,
      botOpenId: 'ou_bot_adv_upd',
      runtimeOptions: {
        enqueuePrimary: async () => true,
        persistPrimaryGroupContextRecall: async r => { persistedUpd.push(r.messageId); },
      },
    });
    messageBehaviors.set(behaviorKey(updApp, 'om_upd_retry500'), {
      kind: 'item',
      item: { message_id: 'om_upd_retry500', chat_id: updChat, msg_type: 'text', deleted: true },
    });
    const a1 = await updBot.runtime.processDurableMessage({
      larkAppId: updApp, eventId: 'ev:upd_r1', eventType: 'lark.im.message.updated_v1',
      partitionKey: `${updApp}:${updChat}`, messageId: 'om_upd_retry500',
      data: { header: { event_id: 'evt_r1' }, message: { message_id: 'om_upd_retry500', chat_id: updChat } },
    }, mkCtx());
    expect(a1).toEqual({ kind: 'retry', reason: 'message_recalled_chat_mode_unknown' });
    chatModeErrors.delete(updChat);
    messageBehaviors.set(behaviorKey(updApp, 'om_upd_retry500'), { kind: 'httpError', status: 500, code: 99991500, msg: 'internal' });
    const a2 = await updBot.runtime.processDurableMessage({
      larkAppId: updApp, eventId: 'ev:upd_r1', eventType: 'lark.im.message.updated_v1',
      partitionKey: `${updApp}:${updChat}`, messageId: 'om_upd_retry500',
      data: { header: { event_id: 'evt_r1' }, message: { message_id: 'om_upd_retry500', chat_id: updChat } },
    }, mkCtx());
    expect(a2).toEqual({ kind: 'retry', reason: 'message_recalled_readback_failed' });
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('leadership lost'));
    messageBehaviors.set(behaviorKey(updApp, 'om_upd_retry500'), {
      kind: 'item',
      item: { message_id: 'om_upd_retry500', chat_id: updChat, msg_type: 'text', deleted: true },
    });
    await expect(updBot.runtime.processDurableMessage({
      larkAppId: updApp, eventId: 'ev:upd_r1', eventType: 'lark.im.message.updated_v1',
      partitionKey: `${updApp}:${updChat}`, messageId: 'om_upd_retry500',
      data: { header: { event_id: 'evt_r1' }, message: { message_id: 'om_upd_retry500', chat_id: updChat } },
    }, mkCtx(abortCtrl.signal))).rejects.toThrow('leadership lost');
    expect(persistedUpd).toEqual([]);

    const hotApp = 'cli_adv_hot_domain';
    const hotChat = 'oc_adv_hot_domain';
    chatModes.set(hotChat, 'group');
    const hotBot = createBot({ appId: hotApp, botOpenId: 'ou_bot_adv_hot' });
    let releaseHold!: () => void;
    let hitHold!: () => void;
    const holdHit = new Promise<void>(r => { hitHold = r; });
    const holdRelease = new Promise<void>(r => { releaseHold = r; });
    messageBehaviors.set(behaviorKey(hotApp, 'om_hot_dom'), {
      kind: 'hold',
      release: holdRelease,
      onHit: hitHold,
      thenItem: { message_id: 'om_hot_dom', chat_id: hotChat, msg_type: 'text', deleted: true },
    });
    hotBot.receive(groupEvent('om_hot_dom', hotChat, 'late on domain A', String(now - 5 * 60_000), { mentionBotOpenId: hotBot.botOpenId }));
    await holdHit;
    const switchedUrl = 'https://open-alt.example.test';
    reloadBotOpenApiBaseUrl(hotApp, switchedUrl);
    releaseHold();
    await new Promise(r => setTimeout(r, 80));
    expect(hasRecalledMessage(hotApp, 'om_hot_dom', { chatId: hotChat, domainScope: `feishu|${baseUrl}` })).toBe(true);
    expect(hasRecalledMessage(hotApp, 'om_hot_dom', { chatId: hotChat, domainScope: `feishu|${switchedUrl}` })).toBe(false);

    const mtApp = 'cli_adv_mt_reentry';
    const mtChat = 'oc_adv_mt_reentry';
    chatModes.set(mtChat, 'group');
    const mtBot = createBot({ appId: mtApp, botOpenId: 'ou_bot_adv_mt' });
    await mtBot.recall({
      header: { tenant_key: 'tenant_A' },
      event: { chat_id: mtChat, message_id: 'om_mt_upd', recall_time: String(now) },
    });
    messageBehaviors.set(behaviorKey(mtApp, 'om_mt_upd'), {
      kind: 'item',
      item: {
        message_id: 'om_mt_upd',
        chat_id: mtChat,
        msg_type: 'text',
        deleted: false,
        sender: { id: USER_OPEN_ID, sender_type: 'user', id_type: 'open_id' },
        body: { content: JSON.stringify({ text: '@_user_1 hello tenant B' }) },
        mentions: [{ key: '@_user_1', id: mtBot.botOpenId, id_type: 'open_id', name: 'Bot' }],
      },
    });
    await mtBot.update({
      header: { event_id: 'evt_mt_upd_b', tenant_key: 'tenant_B' },
      message: { message_id: 'om_mt_upd', chat_id: mtChat },
    });
    await vi.waitFor(() => {
      expect(mtBot.woke.map(w => w.messageId)).toContain('om_mt_upd');
    });

    const closeApp = 'cli_adv_close_reverify';
    const closeChat = 'oc_adv_close_reverify';
    chatModes.set(closeChat, 'group');
    const closeBot = createBot({ appId: closeApp, botOpenId: 'ou_bot_adv_close' });
    let releaseCloseHold!: () => void;
    let hitCloseHold!: () => void;
    const closeHoldHit = new Promise<void>(r => { hitCloseHold = r; });
    const closeHoldRelease = new Promise<void>(r => { releaseCloseHold = r; });
    messageBehaviors.set(behaviorKey(closeApp, 'om_close_rev'), {
      kind: 'sequence',
      items: [
        { message_id: 'om_close_rev', chat_id: closeChat, msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 pending' }) }, mentions: [] },
        { message_id: 'om_close_rev', chat_id: closeChat, msg_type: 'text', deleted: true, body: { content: '{}' } },
      ],
    });
    messageBehaviors.set(behaviorKey(closeApp, 'om_close_inflight'), {
      kind: 'hold',
      release: closeHoldRelease,
      onHit: hitCloseHold,
      thenItem: { message_id: 'om_close_inflight', chat_id: closeChat, msg_type: 'text', body: { content: JSON.stringify({ text: '@_user_1 inflight' }) }, mentions: [] },
    });
    const prevDelays = process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
    process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = '200,400';
    try {
      await closeBot.update({ header: { event_id: 'evt_close_rev' }, message: { message_id: 'om_close_rev', chat_id: closeChat } });
      await vi.waitFor(() => {
        expect(lookupLog.filter(l => l.appId === closeApp && l.messageId === 'om_close_rev')).toHaveLength(1);
      }, 2000);
      const inflightUpdate = closeBot.update({ header: { event_id: 'evt_close_inflight' }, message: { message_id: 'om_close_inflight', chat_id: closeChat } });
      await closeHoldHit;
      await new Promise(r => setTimeout(r, 15));
      closeBot.runtime.close();
      releaseCloseHold();
      await inflightUpdate;
      await new Promise(r => setTimeout(r, 300));
      expect(lookupLog.filter(l => l.appId === closeApp && l.messageId === 'om_close_rev')).toHaveLength(1);
      expect(lookupLog.filter(l => l.appId === closeApp && l.messageId === 'om_close_inflight')).toHaveLength(1);
      expect(hasRecalledMessage(closeApp, 'om_close_rev', { chatId: closeChat, domainScope: `feishu|${baseUrl}` })).toBe(false);
    } finally {
      if (prevDelays === undefined) delete process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS;
      else process.env.BOTMUX_MENTION_REVERIFY_DELAYS_MS = prevDelays;
    }
  });

  it('primary ingress respects a completed schedule-trigger marker across deployment modes', async () => {
    const enqueuePrimary = vi.fn(async () => ({ kind: 'inserted' as const }));
    const bot = createBot({ runtimeOptions: { enqueuePrimary } });
    const chat = 'oc_primary_triggered_marker';
    const messageId = 'om_primary_triggered_marker';
    chatModes.set(chat, 'group');
    markMessageTriggered(bot.appId, messageId);

    bot.receive(groupEvent(messageId, chat, 'schedule trigger consumed standalone', sentAgo(1_000), {
      mentionBotOpenId: bot.botOpenId,
    }));
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(enqueuePrimary).not.toHaveBeenCalled();
    expect(bot.woke).toEqual([]);
  });

  it('primary ingress does not treat a poll-only delivery claim as completed processing', async () => {
    const enqueuePrimary = vi.fn(async () => ({ kind: 'inserted' as const }));
    const bot = createBot({ runtimeOptions: { enqueuePrimary } });
    const chat = 'oc_primary_seen_only';
    const messageId = 'om_primary_seen_only';
    chatModes.set(chat, 'group');
    claimMessageOnce(bot.appId, messageId);

    bot.receive(groupEvent(messageId, chat, 'poll-only claim', sentAgo(1_000), {
      mentionBotOpenId: bot.botOpenId,
    }));
    await vi.waitFor(() => {
      expect(enqueuePrimary).toHaveBeenCalledTimes(1);
    });
  });

  it('does not evict unexpired recall evidence at the delivery-claim bucket cap', () => {
    const appId = `cli_recall_cap_${++appSeq}`;
    const firstId = 'om_recall_cap_first';
    const lastId = 'om_recall_cap_last';
    for (let i = 0; i < 5_001; i += 1) {
      recordRecalledMessage(appId, i === 0 ? firstId : i === 5_000 ? lastId : `om_recall_cap_${i}`);
    }
    resetSeenMessages();
    expect(hasRecalledMessage(appId, firstId)).toBe(true);
    expect(hasRecalledMessage(appId, lastId)).toBe(true);
  });

  it('hydrates durable primary recalls once while preserving original deletedAt', async () => {
    const appId = `cli_primary_hydration_${++appSeq}`;
    const chat = 'oc_primary_hydration';
    const recallId = 'om_primary_hydrated_recall';
    const deletedAt = Date.now() - 60_000;
    const enqueuePrimary = vi.fn(async () => ({ kind: 'inserted' as const }));
    const readPrimaryGroupContextRecalls = vi.fn(async () => [{ messageId: recallId, deletedAt }]);
    const bot = createBot({
      appId,
      runtimeOptions: { enqueuePrimary, readPrimaryGroupContextRecalls },
    });
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    chatModes.set(chat, 'group');

    const makeMessage = (messageId: string) => ({
      eventId: `im.message.receive_v1:${appId}:${messageId}`,
      eventType: 'lark.im.message.receive_v1' as const,
      larkAppId: appId,
      messageId,
      partitionKey: `${appId}:${chat}`,
      data: groupEvent(messageId, chat, 'fresh primary message', sentAgo(1_000), {
        mentionBotOpenId: bot.botOpenId,
      }),
    });
    const context = { signal: new AbortController().signal, claim: { attempts: 1, event: { createdAt: Date.now() } } } as any;

    await bot.runtime.processDurableMessage(makeMessage('om_primary_hydration_1'), context);
    await bot.runtime.processDurableMessage(makeMessage('om_primary_hydration_2'), context);

    const evidencePath = join(config.session.dataDir, 'dedup', `seen-message-evidence-${appId}.ndjson`);
    const records = readFileSync(evidencePath, 'utf8')
      .split('\n')
      .filter(line => line.includes(recallId))
      .map(line => JSON.parse(line));
    expect(records).toHaveLength(1);
    expect(records[0].at).toBe(deletedAt);
  });

  it('writes assistant single-group capture tombstone without a cached context row', async () => {
    const chat = 'oc_assistant_solo_capture';
    const messageId = 'om_assistant_solo_capture';
    chatModes.set(chat, 'group');
    chatUserCounts.set(chat, 1);
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
    const bot = createBot({
      configPatch: { assistantMode: true, assistantGroupChat: false },
      handlersPatch: {
        hasPendingHumanInputCapture: () => true,
        captureHumanInput: () => true,
      },
    });
    const event = groupEvent(messageId, chat, 'deleted capture', sentAgo(1_000), {
      mentionBotOpenId: bot.botOpenId,
    });
    event.message.deleted = true;

    bot.receive(event);

    await vi.waitFor(() => {
      expect(getGroupContextMessage(bot.appId, chat, messageId)).toMatchObject({ deleted: true });
    });
  });

  it('expires in-memory recalls past 24h, ignores expired/invalid primary recall timestamps, and preserves newer or unscoped evidence', async () => {
    const appId = `cli_primary_hydration_ttl_${++appSeq}`;
    const chat = 'oc_primary_hydration_ttl';
    const domainScope = `feishu|${baseUrl}`;
    const liveId = 'om_primary_live_23h';
    const expiredId = 'om_primary_expired_30h';
    const nullTsId = 'om_primary_null_ts';
    const futureTsId = 'om_primary_future_ts';
    const tenantMaskedId = 'om_primary_tenant_masked';
    const newerMaskedId = 'om_primary_newer_masked';

    const baseNow = Date.now();
    let fakeNow = baseNow;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const tLive = baseNow - 23 * 60 * 60_000;
      const tExpired = baseNow - 30 * 60 * 60_000;
      const tOld = baseNow - 20 * 60 * 60_000;
      const tNew = baseNow - 1 * 60 * 60_000;

      // Pre-seed a tenant-scoped recall and an older unscoped recall.
      recordRecalledMessage(appId, tenantMaskedId, { chatId: chat, domainScope, tenantKey: 'tenant_a' }, tOld);
      recordRecalledMessage(appId, newerMaskedId, { chatId: chat, domainScope }, tOld);

      const enqueued: string[] = [];
      const enqueuePrimary = vi.fn(async (row: any) => {
        enqueued.push(row?.data?.message?.message_id ?? '');
        return { kind: 'inserted' as const };
      });
      const readPrimaryGroupContextRecalls = vi.fn(async () => [
        { messageId: liveId, deletedAt: tLive },
        { messageId: expiredId, deletedAt: tExpired },
        { messageId: nullTsId, deletedAt: null as unknown as number },
        { messageId: futureTsId, deletedAt: baseNow + 72 * 60 * 60_000 },
        { messageId: tenantMaskedId, deletedAt: tNew },
        { messageId: newerMaskedId, deletedAt: tNew },
      ]);
      const bot = createBot({
        appId,
        runtimeOptions: { enqueuePrimary, readPrimaryGroupContextRecalls },
      });
      setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));
      chatModes.set(chat, 'group');

      const makeMessage = (messageId: string) => ({
        eventId: `im.message.receive_v1:${appId}:${messageId}`,
        eventType: 'lark.im.message.receive_v1' as const,
        larkAppId: appId,
        messageId,
        partitionKey: `${appId}:${chat}`,
        data: groupEvent(messageId, chat, 'ordinary primary msg', String(fakeNow - 1_000), {
          mentionBotOpenId: bot.botOpenId,
        }),
      });
      const makeCtx = () => ({ signal: new AbortController().signal, claim: { attempts: 1, event: { createdAt: fakeNow } } }) as any;

      await bot.runtime.processDurableMessage(makeMessage('om_ttl_ord_1'), makeCtx());
      // Advance clock before the second ordinary message so a missing/null deletedAt would
      // visibly refresh and append a duplicate NDJSON record if coerced to 0 or re-stamped.
      fakeNow = baseNow + 5_000;
      await bot.runtime.processDurableMessage(makeMessage('om_ttl_ord_2'), makeCtx());

      const evidencePath = join(config.session.dataDir, 'dedup', `seen-message-evidence-${appId}.ndjson`);
      const readRecallLines = (id: string) => (existsSync(evidencePath) ? readFileSync(evidencePath, 'utf8') : '')
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
        .filter(r => r.kind === 'recall' && r.id === id);

      // Expired historical recall (>24h) must never be persisted or loaded into memory.
      expect(readRecallLines(expiredId)).toHaveLength(0);
      // Null deletedAt falls back to wallNow ONCE (not at: 0, and not refreshed on ord_2).
      expect(readRecallLines(nullTsId)).toHaveLength(1);
      expect(readRecallLines(nullTsId)[0].at).toBe(baseNow);
      // Future deletedAt is clamped to wallNow so it cannot extend past 24h.
      expect(readRecallLines(futureTsId)).toHaveLength(1);
      expect(readRecallLines(futureTsId)[0].at).toBe(baseNow);

      // Burst of >2,000 expired historical recalls must not evict live in-memory chatless recall entries.
      const chatlessLiveId = 'om_chatless_live_recall';
      await bot.recall({ message_id: chatlessLiveId });
      const expiredBurst = Array.from({ length: 2_005 }, (_, i) => ({
        messageId: `om_expired_burst_${i}`,
        deletedAt: tExpired,
      }));
      readPrimaryGroupContextRecalls.mockResolvedValueOnce(expiredBurst);
      await bot.runtime.processDurableMessage(makeMessage('om_ttl_ord_burst'), makeCtx());
      const chatlessReceive = groupEvent(chatlessLiveId, '', 'recalled chatless', String(fakeNow - 1_000), { mentionBotOpenId: bot.botOpenId });
      delete chatlessReceive.message.chat_id;
      bot.receive(chatlessReceive);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(enqueued).not.toContain(chatlessLiveId);

      // Live recall blocks before expiry, then expires in-memory WITHOUT restart at +2h (tLive + 25h).
      bot.receive(groupEvent(expiredId, chat, 'already expired', String(fakeNow - 1_000), { mentionBotOpenId: bot.botOpenId }));
      await vi.waitFor(() => {
        expect(enqueued).toContain(expiredId);
      });

      fakeNow = baseNow + 2 * 60 * 60_000;
      bot.receive(groupEvent(liveId, chat, 'aged past 24h', String(fakeNow - 1_000), { mentionBotOpenId: bot.botOpenId }));
      await vi.waitFor(() => {
        expect(enqueued).toContain(liveId);
      });

      // Restart at +2h: nullTsId survives restart; re-hydrating expired liveId/expiredId must NOT append or resurrect them.
      bot.runtime.close();
      __resetEventClaimsForTest({ keepSeenMessages: true });
      resetSeenMessages();
      expect(hasRecalledMessage(appId, nullTsId, { chatId: chat, domainScope }, fakeNow)).toBe(true);
      expect(hasRecalledMessage(appId, tenantMaskedId, { chatId: chat, domainScope, tenantKey: 'tenant_b' }, fakeNow)).toBe(true);
      expect(hasRecalledMessage(appId, newerMaskedId, { chatId: chat, domainScope }, baseNow + 5 * 60 * 60_000)).toBe(true);
      expect(hasRecalledMessage(appId, futureTsId, { chatId: chat, domainScope }, baseNow + 25 * 60 * 60_000)).toBe(false);

      const enqueuedAfterRestart: string[] = [];
      const bot2 = createBot({
        appId,
        runtimeOptions: {
          enqueuePrimary: vi.fn(async (row: any) => {
            enqueuedAfterRestart.push(row?.data?.message?.message_id ?? '');
            return { kind: 'inserted' as const };
          }),
          readPrimaryGroupContextRecalls: vi.fn(async () => [
            { messageId: liveId, deletedAt: tLive },
            { messageId: expiredId, deletedAt: tExpired },
          ]),
        },
      });
      await bot2.runtime.processDurableMessage(makeMessage('om_ttl_ord_3'), makeCtx());
      expect(readRecallLines(liveId)).toHaveLength(0);
      expect(readRecallLines(expiredId)).toHaveLength(0);
      bot2.receive(groupEvent(liveId, chat, 'must not resurrect', String(fakeNow - 1_000), { mentionBotOpenId: bot2.botOpenId }));
      await vi.waitFor(() => {
        expect(enqueuedAfterRestart).toContain(liveId);
      });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('records duplicate_delivery on primary ingress and skips durable schedule-trigger replay for completed triggers', async () => {
    const appId = `cli_primary_sched_dedupe_${++appSeq}`;
    const chat = 'oc_primary_sched_dedupe';
    const doneMsgId = 'om_primary_sched_done';
    const freshMsgId = 'om_primary_sched_fresh';
    chatModes.set(chat, 'group');

    const schedCalls: string[] = [];
    const enqueuePrimary = vi.fn(async () => ({ kind: 'inserted' as const }));
    const bot = createBot({
      appId,
      runtimeOptions: { enqueuePrimary },
      handlersPatch: {
        handleScheduleMessageTrigger: vi.fn(async (input: any) => {
          schedCalls.push(input.messageId);
          return true;
        }),
      },
    });
    markMessageTriggered(appId, doneMsgId);

    const makeBotSchedEvent = (messageId: string) => ({
      schema: '2.0',
      header: { event_id: `evt_${messageId}`, event_type: 'im.message.receive_v1', tenant_key: 'tenant_sched' },
      sender: { sender_id: { open_id: 'ou_peer_sched_bot', app_id: 'cli_peer_sched' }, sender_type: 'app' },
      message: {
        message_id: messageId,
        chat_id: chat,
        chat_type: 'group',
        message_type: 'text',
        create_time: sentAgo(1_000),
        content: JSON.stringify({ text: '@_user_1 trigger job' }),
        mentions: [{ key: '@_user_1', id: { open_id: bot.botOpenId }, name: 'Bot' }],
      },
    });
    const ctx = { signal: new AbortController().signal, claim: { attempts: 1, event: { createdAt: Date.now() } } } as any;

    bot.receive(makeBotSchedEvent(doneMsgId));
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(enqueuePrimary).not.toHaveBeenCalled();
    expect(messageAckRegistry.get(doneMsgId)).toMatchObject({ status: 'ignored', reason: 'duplicate_delivery' });

    // Pre-existing durable row (e.g. shadow-enqueued before mode switch) must not re-fire schedule trigger.
    const replayRes = await bot.runtime.processDurableMessage({
      eventId: `im.message.receive_v1:${appId}:${doneMsgId}`,
      eventType: 'lark.im.message.receive_v1',
      larkAppId: appId,
      messageId: doneMsgId,
      partitionKey: `${appId}:${chat}`,
      data: makeBotSchedEvent(doneMsgId),
    }, ctx);
    expect(replayRes.kind).toBe('ignored');
    expect(schedCalls).toEqual([]);

    // Negative control: an untriggered bot schedule message still fires once.
    await bot.runtime.processDurableMessage({
      eventId: `im.message.receive_v1:${appId}:${freshMsgId}`,
      eventType: 'lark.im.message.receive_v1',
      larkAppId: appId,
      messageId: freshMsgId,
      partitionKey: `${appId}:${chat}`,
      data: makeBotSchedEvent(freshMsgId),
    }, ctx);
    expect(schedCalls).toEqual([freshMsgId]);
  });

  it('blocks stale history backfill after assistant cold solo capture recall while keeping multi-user and error chats fail-closed', async () => {
    const soloChat = 'oc_asst_cold_solo';
    const multiChat = 'oc_asst_cold_multi';
    const errChat = 'oc_asst_cold_err';
    chatModes.set(soloChat, 'group');
    chatModes.set(multiChat, 'group');
    chatModes.set(errChat, 'group');
    chatUserCounts.set(soloChat, 1);
    chatUserCounts.set(multiChat, 4);
    chatModeErrors.add(errChat);
    setGroupContextSettingsResolver(() => ({ enabled: true, mode: 'history' }));

    const bot = createBot({
      configPatch: { assistantMode: true, assistantGroupChat: false },
      handlersPatch: {
        hasPendingHumanInputCapture: () => true,
        captureHumanInput: () => true,
      },
    });

    const soloId = 'om_asst_cold_solo_1';
    const multiId = 'om_asst_cold_multi_1';
    const errId = 'om_asst_cold_err_1';
    const soloEv = groupEvent(soloId, soloChat, 'secret solo', sentAgo(1_000), { mentionBotOpenId: bot.botOpenId });
    soloEv.message.deleted = true;
    const multiEv = groupEvent(multiId, multiChat, 'secret multi', sentAgo(1_000), { mentionBotOpenId: bot.botOpenId });
    multiEv.message.deleted = true;
    const errEv = groupEvent(errId, errChat, 'secret err', sentAgo(1_000), { mentionBotOpenId: bot.botOpenId });
    errEv.message.deleted = true;

    bot.receive(soloEv);
    bot.receive(multiEv);
    bot.receive(errEv);

    await vi.waitFor(() => {
      expect(getGroupContextMessage(bot.appId, soloChat, soloId)).toMatchObject({ deleted: true, text: '' });
    });
    // Wait briefly so async multi/error checks settle, then verify stale backfill is blocked on solo and multi/err stay empty.
    await new Promise(resolve => setTimeout(resolve, 60));
    ingestGroupContextEvent(bot.appId, groupEvent(soloId, soloChat, 'STALE PLAINTEXT BACKFILL', sentAgo(1_000)));
    expect(getGroupContextMessage(bot.appId, soloChat, soloId)).toMatchObject({ deleted: true, text: '' });
    expect(getGroupContextMessage(bot.appId, multiChat, multiId)).toBeUndefined();
    expect(getGroupContextMessage(bot.appId, errChat, errId)).toBeUndefined();
  });
});
