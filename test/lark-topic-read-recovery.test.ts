import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerBot } from '../src/bot-registry.js';
import {
  listAmbientChatMessages,
  listChatMessages,
  listChatMessagesUntil,
  listMessagesByThreadId,
  listThreadMessages,
  listThreadMessagesWithContext,
} from '../src/im/lark/client.js';
import {
  createMessageListPartialRecovery,
  dedupeMessagesById,
  isAbortCancellationError,
  isRecoverableLaterPageError,
  runBoundedOptionalRead,
} from '../src/im/lark/message-list-recovery.js';
import { LarkApiError, LARK_CODE_APP_SCOPE_MISSING, LARK_CODE_BOT_NOT_IN_CHAT, LARK_CODE_CHAT_DISBANDED, LARK_CODE_CHAT_RATE_LIMITED, LARK_CODE_CROSS_APP_OPEN_ID, LARK_CODE_FREQUENCY_LIMITED, LARK_CODE_MESSAGE_INTERNAL_ERROR, LARK_CODE_MONTHLY_QUOTA_EXCEEDED, LARK_CODE_USER_SCOPE_MISSING } from '../src/im/lark/lark-errors.js';
import { LarkCallTimeoutError } from '../src/im/lark/lark-get.js';
import { buildSummaryCommandPrompt } from '../src/im/lark/summary-command.js';
import { buildHistoryPartialReadMetadata, readHistoryMessages } from '../src/cli/history-read.js';
import { expandMergeForward } from '../src/im/lark/merge-forward.js';
import { privateGuidance, type GuidanceIo } from '../src/services/private-guidance.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { config } from '../src/config.js';
import { init as initSessionStore, createSession, updateSession } from '../src/services/session-store.js';
import { setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const APP_ID = 'cli_topic_recovery_test';
const APP_SECRET = 'synthetic-topic-recovery-secret';
const CHAT_ID = 'oc_topic_recovery_group';
const OTHER_CHAT_ID = 'oc_other_group';
const THREAD_ID = 'omt_topic_recovery_long';
const ROOT_ID = 'om_topic_root';

function buildTopic(count: number, chatId = CHAT_ID, threadId = THREAD_ID, rootId = ROOT_ID) {
  const base = 1_700_000_000_000;
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const isRoot = n === 1;
    return {
      message_id: isRoot ? rootId : `om_msg_${String(n).padStart(3, '0')}`,
      chat_id: chatId,
      thread_id: threadId,
      ...(isRoot ? {} : { root_id: rootId }),
      msg_type: 'text',
      create_time: String(base + n * 1_000),
      sender: { id: 'ou_member_a', id_type: 'open_id', sender_type: 'user', sender_name: 'Member A' },
      body: { content: JSON.stringify({ text: isRoot ? 'Topic root post' : `Reply #${n}` }) },
    };
  });
}

function runCliAsync(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawnTsScript(resolve(process.cwd(), 'src/cli.ts'), args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      autoAcknowledgePersistentTarget: false,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', status => resolvePromise({ status, stdout, stderr }));
  });
}

describe('message-list-recovery error classification and optional timeout', () => {
  it('allows only transient upstream/transport/timeout errors on later pages and fails closed on auth/scope/cancel/unknown', () => {
    const transientErrors = [
      new LarkApiError('rate limit', LARK_CODE_FREQUENCY_LIMITED),
      new LarkApiError('chat rate limit', LARK_CODE_CHAT_RATE_LIMITED),
      new LarkApiError('internal', LARK_CODE_MESSAGE_INTERNAL_ERROR),
      new LarkApiError('busy', 99991500),
      Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } } }),
      Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: LARK_CODE_CHAT_RATE_LIMITED, msg: 'chat rate limit' } } }),
      Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: 230049, msg: 'message is being sent' } } }),
      Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 } }),
      Object.assign(new Error('Request failed with status code 502'), { response: { status: 502 } }),
      Object.assign(new Error('Request failed with status code 429'), { response: { status: 429 } }),
      Object.assign(new Error('Request failed with status code 408'), { response: { status: 408 } }),
      new LarkCallTimeoutError('page 2', 3_000),
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }),
    ];
    for (const err of transientErrors) {
      expect(isRecoverableLaterPageError(err), String(err)).toBe(true);
    }

    const nonRecoverableErrors = [
      new LarkApiError('not in chat', LARK_CODE_BOT_NOT_IN_CHAT),
      new LarkApiError('disbanded', LARK_CODE_CHAT_DISBANDED),
      new LarkApiError('no scope', LARK_CODE_APP_SCOPE_MISSING),
      new LarkApiError('no user scope', LARK_CODE_USER_SCOPE_MISSING),
      new LarkApiError('no perm', 230027),
      new LarkApiError('cross app', LARK_CODE_CROSS_APP_OPEN_ID),
      new LarkApiError('monthly quota', LARK_CODE_MONTHLY_QUOTA_EXCEEDED),
      new LarkApiError('unknown code', 123456),
      Object.assign(new Error('Request failed with status code 401'), { response: { status: 401 } }),
      Object.assign(new Error('Request failed with status code 403'), { response: { status: 403 } }),
      Object.assign(new Error('Request failed with status code 404'), { response: { status: 404 } }),
      Object.assign(new Error('Request failed with status code 400'), { response: { status: 400 } }),
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
      Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }),
      Object.assign(new Error('transport disabled'), { name: 'LarkTransportDisabledError' }),
      new Error('Context Sharing: 查阅策略已变更，请重新查询。'),
      new Error('Message om_x belongs to a different chat'),
      new Error('Message om-503 belongs to a different chat'),
      new Error('Message om-502 belongs to a different thread'),
      new Error("This month's API call quota has been exceeded (429)"),
      new Error('HTTP 401 from upstream gateway'),
      new Error('HTTP 403 from upstream gateway'),
      new Error('permission_denied from upstream'),
      new Error('access_denied at gateway'),
      new Error('invalid_token from upstream'),
      new Error('token expired on upstream server'),
      new Error('bot is not a member of chat (upstream error)'),
      new Error('upstream read failed', { cause: new LarkApiError('Access denied', LARK_CODE_APP_SCOPE_MISSING) }),
      new Error('upstream read failed', { cause: Object.assign(new Error('disabled'), { name: 'LarkTransportDisabledError' }) }),
      // HTTP 401/403/404 or denial text combined/layered with transient business codes MUST fail closed.
      Object.assign(new Error('Request failed with status code 403'), { response: { status: 403, data: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } } }),
      Object.assign(new Error('Request failed with status code 401'), { response: { status: 401, data: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } } }),
      Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: { code: 99991500, msg: 'not found' } } }),
      Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'Access denied: missing scope' } } }),
      Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: '{"code":99991400,"msg":"permission_denied"}' } }),
      Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: 99991500, msg: 'internal' } } }),
      new LarkApiError('Access denied (code: 99991400)', LARK_CODE_FREQUENCY_LIMITED),
      Object.assign(new LarkApiError('rate limit', LARK_CODE_FREQUENCY_LIMITED), { cause: Object.assign(new Error('forbidden'), { response: { status: 403 } }) }),
      Object.assign(new Error('Request failed with status code 503'), { response: { status: 503 }, cause: Object.assign(new Error('unauthorized'), { response: { status: 401 } }) }),
      new AggregateError([new LarkApiError('rate limit', LARK_CODE_FREQUENCY_LIMITED), Object.assign(new Error('forbidden'), { response: { status: 403 } })], 'batch failed'),
      new Error('unexpected internal bug'),
    ];
    for (const err of nonRecoverableErrors) {
      expect(isRecoverableLaterPageError(err), String(err)).toBe(false);
    }

    const abortedController = new AbortController();
    abortedController.abort();
    expect(isRecoverableLaterPageError(new LarkCallTimeoutError('page 2', 100), abortedController.signal)).toBe(false);
    expect(isAbortCancellationError(new LarkCallTimeoutError('page 2', 100))).toBe(false);
    expect(isAbortCancellationError(new LarkCallTimeoutError('page 2', 100), abortedController.signal)).toBe(true);
  });

  it('refuses partial recovery when a timeout wraps an HTTP denial beyond the cause walk', () => {
    let cause: Error = Object.assign(new Error('request failed'), { response: { status: 403 } });
    for (let i = 0; i < 17; i++) cause = new Error('wrapped', { cause });

    expect(isRecoverableLaterPageError(new Error('connect ETIMEDOUT', { cause }))).toBe(false);
  });

  it('refuses partial recovery when a wide aggregate hides a Lark scope error', () => {
    const errors = Array.from({ length: 20 }, () => new Error('socket hang up'));
    errors.push(new LarkApiError('request failed', LARK_CODE_APP_SCOPE_MISSING));

    expect(isRecoverableLaterPageError(new AggregateError(errors, 'batch failed'))).toBe(false);
  });

  it('still recovers a fully inspected aggregate with duplicate, null and circular references', () => {
    const errors = Array.from({ length: 15 }, () => new Error('socket hang up'));
    const batch = new AggregateError(errors, 'batch failed');
    batch.errors.push(errors[0], null, undefined, batch);

    expect(isRecoverableLaterPageError(batch)).toBe(true);
  });

  it('deduplicates messages by message_id while preserving order and anonymous items', () => {
    const out = dedupeMessagesById([
      { message_id: 'om_3', text: 'first' },
      { message_id: 'om_2', text: 'second' },
      { message_id: 'om_3', text: 'duplicate' },
      { text: 'anonymous-1' },
      { text: 'anonymous-2' },
    ]);
    expect(out).toEqual([
      { message_id: 'om_3', text: 'first' },
      { message_id: 'om_2', text: 'second' },
      { text: 'anonymous-1' },
      { text: 'anonymous-2' },
    ]);
  });

  it('separates optional timeout from caller cancellation deterministically under fake timers', async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      const timedOut = runBoundedOptionalRead(
        signal => {
          capturedSignal = signal;
          return new Promise(() => {});
        },
        250,
        'optional root lookup',
      );
      const settled = timedOut.then(
        () => ({ ok: true as const }),
        error => ({ ok: false as const, error }),
      );
      await vi.advanceTimersByTimeAsync(250);
      const res = await settled;
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toBeInstanceOf(LarkCallTimeoutError);
        expect(isAbortCancellationError(res.error)).toBe(false);
      }
      expect(capturedSignal?.aborted).toBe(true);

      const caller = new AbortController();
      const canceled = runBoundedOptionalRead(
        () => new Promise(() => {}),
        5_000,
        'optional root lookup',
        caller.signal,
      );
      const cancelSettled = canceled.then(
        () => ({ ok: true as const }),
        error => ({ ok: false as const, error }),
      );
      caller.abort(Object.assign(new Error('user canceled'), { name: 'AbortError' }));
      const cancelRes = await cancelSettled;
      expect(cancelRes.ok).toBe(false);
      if (!cancelRes.ok) {
        expect(isAbortCancellationError(cancelRes.error, caller.signal)).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('formats structured partial-read metadata and retry hints for CLI history output', () => {
    expect(buildHistoryPartialReadMetadata(undefined, false)).toEqual({});
    const meta = buildHistoryPartialReadMetadata({
      partial: true,
      failedPage: 2,
      pagesFetched: 1,
      retainedCount: 50,
      reason: 'Request failed with status code 503',
      errorCode: 99991500,
      httpStatus: 503,
      retryable: true,
    }, true);
    expect(meta.olderMessagesMayBeMissing).toBe(true);
    expect(meta.partialRead).toEqual({
      failedPage: 2,
      pagesFetched: 1,
      retainedCount: 50,
      reason: 'Request failed with status code 503',
      errorCode: 99991500,
      httpStatus: 503,
      retryable: true,
    });
    expect(meta.partialReadHint).toContain('第 2 页');
    expect(meta.partialReadHint).toContain('重试');
    expect(meta.partialReadHint).toContain('ambient');
  });
});

describe('Lark topic history partial-read recovery against real HTTP client and production entries', () => {
  type PageHandler = (ctx: {
    containerType: string;
    containerId: string;
    pageToken: string | null;
    pageSize: number;
    callIndex: number;
  }) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
  type RootHandler = (messageId: string) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };

  let server: Server;
  let baseUrl: string;
  let botsConfigPath: string;
  let dataDir: string;
  let listCallCount = 0;
  let onListPage: PageHandler;
  let onGetRoot: RootHandler;
  let topic80 = buildTopic(80);
  const openTimers = new Set<ReturnType<typeof setTimeout>>();

  beforeAll(async () => {
    dataDir = config.session.dataDir;
    const botHome = join(process.env.HOME!, '.botmux');
    botsConfigPath = join(botHome, 'bots.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(botHome, { recursive: true });

    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const reply = (status: number, body: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
        return reply(200, { code: 0, msg: 'ok', tenant_access_token: 't-synthetic', expire: 7200 });
      }
      const msgMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
      if (msgMatch) {
        const result = await onGetRoot(decodeURIComponent(msgMatch[1]!));
        return reply(result.status, result.body);
      }
      if (url.pathname === '/open-apis/im/v1/messages') {
        listCallCount += 1;
        const result = await onListPage({
          containerType: url.searchParams.get('container_id_type') ?? '',
          containerId: url.searchParams.get('container_id') ?? '',
          pageToken: url.searchParams.get('page_token'),
          pageSize: Math.min(Number(url.searchParams.get('page_size') ?? '50'), 50),
          callIndex: listCallCount,
        });
        return reply(result.status, result.body);
      }
      return reply(404, { code: 404, msg: `unhandled ${url.pathname}` });
    });

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('failed to bind loopback server');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    writeFileSync(botsConfigPath, JSON.stringify([
      {
        larkAppId: APP_ID,
        larkAppSecret: APP_SECRET,
        brand: 'feishu',
        openApiBaseUrl: baseUrl,
        cliId: 'claude-code',
        workingDir: process.cwd(),
      },
    ], null, 2));

    initSessionStore(APP_ID);
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: APP_SECRET,
      brand: 'feishu',
      openApiBaseUrl: baseUrl,
      cliId: 'claude-code',
      workingDir: process.cwd(),
    });
  });

  beforeEach(() => {
    listCallCount = 0;
    topic80 = buildTopic(80);
    const newestFirst = [...topic80].reverse();
    onGetRoot = () => ({ status: 200, body: { code: 0, msg: 'ok', data: { items: [topic80[0]] } } });
    onListPage = ({ pageToken, pageSize }) => {
      const offset = pageToken ? Number(pageToken) : 0;
      const items = newestFirst.slice(offset, offset + pageSize);
      const next = offset + items.length;
      return {
        status: 200,
        body: {
          code: 0,
          msg: 'ok',
          data: {
            items,
            has_more: next < newestFirst.length,
            ...(next < newestFirst.length ? { page_token: String(next) } : {}),
          },
        },
      };
    };
  });

  afterEach(() => {
    for (const timer of openTimers) clearTimeout(timer);
    openTimers.clear();
  });

  afterAll(async () => {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  });

  it('retains page-1 recent replies on page-2 transient 503, marks the gap, and recovers completely on retry', async () => {
    const newestFirst = [...topic80].reverse();
    let failPage2 = true;
    onListPage = ({ pageToken, pageSize }) => {
      if (pageToken === '50' && failPage2) {
        return { status: 503, body: { code: 99991500, msg: 'temporary upstream 503' } };
      }
      const offset = pageToken ? Number(pageToken) : 0;
      const items = newestFirst.slice(offset, offset + pageSize);
      const next = offset + items.length;
      return {
        status: 200,
        body: {
          code: 0,
          msg: 'ok',
          data: { items, has_more: next < newestFirst.length, ...(next < newestFirst.length ? { page_token: String(next) } : {}) },
        },
      };
    };

    // Strict callers without partialRecovery remain fail-closed.
    await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80)).rejects.toThrow(/503/);
    await expect(listMessagesByThreadId(APP_ID, THREAD_ID, 80)).rejects.toThrow(/503/);

    // Recoverable caller keeps page-1 newest 50 replies in chronological order + records gap.
    const recovery = createMessageListPartialRecovery();
    const partial = await listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: recovery });
    expect(partial).toHaveLength(50);
    expect(partial[0].message_id).toBe('om_msg_031');
    expect(partial[partial.length - 1].message_id).toBe('om_msg_080');
    expect(recovery.gap).toMatchObject({
      partial: true,
      failedPage: 2,
      pagesFetched: 1,
      retainedCount: 50,
      errorCode: 99991500,
      httpStatus: 503,
      retryable: true,
    });

    // After upstream recovers, retry returns the full 80-message chronological window with no gap.
    failPage2 = false;
    const recovered = await listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: recovery });
    expect(recovered).toHaveLength(80);
    expect(recovered[0].message_id).toBe(ROOT_ID);
    expect(recovered[recovered.length - 1].message_id).toBe('om_msg_080');
    expect(recovery.gap).toBeUndefined();
  });

  it('deduplicates overlapping message_ids across concurrent-shifted pages and terminates repeated page_token loops', async () => {
    const newestFirst = [...topic80].reverse();
    // Simulate a live post shifting page 2 by 2 entries so om_msg_032 and om_msg_031 repeat on page 2.
    onListPage = ({ pageToken }) => {
      if (!pageToken) {
        return { status: 200, body: { code: 0, data: { items: newestFirst.slice(0, 50), has_more: true, page_token: 'p2' } } };
      }
      if (pageToken === 'p2') {
        return { status: 200, body: { code: 0, data: { items: newestFirst.slice(48, 80), has_more: false } } };
      }
      return { status: 200, body: { code: 0, data: { items: [], has_more: false } } };
    };

    const recovery = createMessageListPartialRecovery();
    const messages = await listMessagesByThreadId(APP_ID, THREAD_ID, 80, { partialRecovery: recovery });
    expect(messages).toHaveLength(80);
    expect(new Set(messages.map(m => m.message_id)).size).toBe(80);
    expect(messages[0].message_id).toBe(ROOT_ID);
    expect(messages[messages.length - 1].message_id).toBe('om_msg_080');
    expect(recovery.gap).toBeUndefined();

    // Repeated page_token stops cleanly with an explicit partial gap instead of looping forever.
    let loopCalls = 0;
    onListPage = () => {
      loopCalls += 1;
      return { status: 200, body: { code: 0, data: { items: newestFirst.slice(0, 10), has_more: true, page_token: 'stuck_cursor' } } };
    };
    const loopRecovery = createMessageListPartialRecovery();
    const bounded = await listMessagesByThreadId(APP_ID, THREAD_ID, 80, { partialRecovery: loopRecovery });
    expect(loopCalls).toBe(2);
    expect(bounded).toHaveLength(10);
    expect(loopRecovery.gap).toMatchObject({ partial: true, failedPage: 3, pagesFetched: 2, retainedCount: 10, retryable: true });
    expect(loopRecovery.gap?.reason).toContain('Repeated message page token');
  });

  it('handles legitimate empty topics, fails on page-1 errors, and fails chat-filter fallback when 0 topic matches exist before page-2 fails', async () => {
    // 1. Legitimate empty topic -> empty array, no gap.
    onListPage = () => ({ status: 200, body: { code: 0, data: { items: [], has_more: false } } });
    const emptyRecovery = createMessageListPartialRecovery();
    const empty = await listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: emptyRecovery });
    expect(empty).toEqual([]);
    expect(emptyRecovery.gap).toBeUndefined();

    // 2. Page 1 failure -> must throw, never return empty partial result.
    onListPage = () => ({ status: 503, body: { code: 99991500, msg: 'page 1 down' } });
    const p1Recovery = createMessageListPartialRecovery();
    await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: p1Recovery })).rejects.toThrow(/503/);
    expect(p1Recovery.gap).toBeUndefined();

    // 3. Chat-filter fallback: root lookup fails; page 1 has ONLY unrelated topics, page 2 fails -> must throw.
    onGetRoot = () => ({ status: 200, body: { code: 230011, msg: 'root withdrawn' } });
    const unrelated = buildTopic(50, CHAT_ID, 'omt_unrelated', 'om_unrelated_root');
    onListPage = ({ pageToken }) => {
      if (!pageToken) return { status: 200, body: { code: 0, data: { items: unrelated, has_more: true, page_token: 'c2' } } };
      return { status: 503, body: { code: 99991500, msg: 'chat page 2 down' } };
    };
    const zeroMatchRecovery = createMessageListPartialRecovery();
    await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 50, { partialRecovery: zeroMatchRecovery })).rejects.toThrow(/503/);

    // 4. Chat-filter fallback: page 1 has 5 matching replies + page 2 fails -> retains those 5 chronologically + gap.
    const mixedPage1 = [...topic80.slice(-5).reverse(), ...unrelated.slice(0, 45)];
    onListPage = ({ pageToken }) => {
      if (!pageToken) return { status: 200, body: { code: 0, data: { items: mixedPage1, has_more: true, page_token: 'c2' } } };
      return { status: 503, body: { code: 99991500, msg: 'chat page 2 down' } };
    };
    const fallbackRecovery = createMessageListPartialRecovery();
    const fallback = await listThreadMessagesWithContext(APP_ID, CHAT_ID, ROOT_ID, 50, { partialRecovery: fallbackRecovery });
    expect(fallback.verifiedThread).toBe(false);
    expect(fallback.messages.map(m => m.message_id)).toEqual(['om_msg_076', 'om_msg_077', 'om_msg_078', 'om_msg_079', 'om_msg_080']);
    expect(fallbackRecovery.gap).toMatchObject({ partial: true, failedPage: 2, pagesFetched: 1, retainedCount: 5, retryable: true });
  });

  it('handles ambient chat reads: keeps partial ambient rows, clears gap when limit is already satisfied, and throws if 0 ambient rows survive', async () => {
    const base = 1_700_000_000_000;
    const mk = (id: string, timeOffset: number, rootId?: string) => ({
      message_id: id,
      chat_id: CHAT_ID,
      ...(rootId ? { root_id: rootId } : {}),
      msg_type: 'text',
      create_time: String(base + timeOffset * 1_000),
      sender: { id: 'ou_member_a', sender_type: 'user' },
      body: { content: JSON.stringify({ text: id }) },
    });

    // Case A: Page 1 has 3 ambient msgs before root (limit 10), Page 2 fails -> retain 3 + gap.
    onListPage = ({ pageToken }) => {
      if (!pageToken) {
        return {
          status: 200,
          body: {
            code: 0,
            data: {
              items: [mk('om_after', 200), mk(ROOT_ID, 100), mk('om_amb_3', 90), mk('om_amb_2', 80), mk('om_amb_1', 70)],
              has_more: true,
              page_token: 'a2',
            },
          },
        };
      }
      return { status: 503, body: { code: 99991500, msg: 'ambient page 2 down' } };
    };
    const ambRecovery = createMessageListPartialRecovery();
    const ambPartial = await listAmbientChatMessages(APP_ID, CHAT_ID, 10, {
      beforeCreateTime: String(base + 100 * 1_000),
      excludeRootMessageId: ROOT_ID,
      partialRecovery: ambRecovery,
    });
    expect(ambPartial.map(m => m.message_id)).toEqual(['om_amb_1', 'om_amb_2', 'om_amb_3']);
    expect(ambRecovery.gap).toMatchObject({ partial: true, failedPage: 2, retainedCount: 3, retryable: true });

    // Case B: Limit 2 already satisfied by Page 1's 3 ambient msgs -> returns newest 2 with NO gap.
    const ambSatisfied = createMessageListPartialRecovery();
    const fullEnough = await listAmbientChatMessages(APP_ID, CHAT_ID, 2, {
      beforeCreateTime: String(base + 100 * 1_000),
      excludeRootMessageId: ROOT_ID,
      partialRecovery: ambSatisfied,
    });
    expect(fullEnough.map(m => m.message_id)).toEqual(['om_amb_2', 'om_amb_3']);
    expect(ambSatisfied.gap).toBeUndefined();

    // Case C: Page 1 only has current-thread messages -> 0 ambient rows survive -> must throw on page-2 error.
    onListPage = ({ pageToken }) => {
      if (!pageToken) {
        return { status: 200, body: { code: 0, data: { items: [mk('om_in_thread', 110, ROOT_ID), mk(ROOT_ID, 100)], has_more: true, page_token: 'a2' } } };
      }
      return { status: 503, body: { code: 99991500, msg: 'ambient page 2 down' } };
    };
    const ambEmpty = createMessageListPartialRecovery();
    await expect(listAmbientChatMessages(APP_ID, CHAT_ID, 10, {
      beforeCreateTime: String(base + 100 * 1_000),
      excludeRootMessageId: ROOT_ID,
      partialRecovery: ambEmpty,
    })).rejects.toThrow(/503/);
  });

  it('refuses partial release on auth/permission/scope errors, cross-chat rows, requireCompletePages, and caller cancellation', async () => {
    const newestFirst = [...topic80].reverse();

    // 1. Permission / membership / scope failures on page 2 MUST throw (never release page 1).
    for (const denied of [
      { status: 400, body: { code: LARK_CODE_BOT_NOT_IN_CHAT, msg: 'Bot can NOT be out of the chat' } },
      { status: 403, body: { code: LARK_CODE_APP_SCOPE_MISSING, msg: 'Access denied' } },
      { status: 403, body: { code: 230027, msg: 'Lack of necessary permissions' } },
    ]) {
      onListPage = ({ pageToken }) => {
        if (!pageToken) return { status: 200, body: { code: 0, data: { items: newestFirst.slice(0, 50), has_more: true, page_token: '50' } } };
        return denied;
      };
      const recovery = createMessageListPartialRecovery();
      await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: recovery })).rejects.toThrow();
      expect(recovery.gap).toBeUndefined();
    }

    // 2. Cross-chat root message MUST fail closed before listing any thread.
    onGetRoot = () => ({ status: 200, body: { code: 0, data: { items: [{ ...topic80[0], chat_id: OTHER_CHAT_ID }] } } });
    const callsBeforeCrossRoot = listCallCount;
    const crossRootRecovery = createMessageListPartialRecovery();
    await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: crossRootRecovery }))
      .rejects.toThrow(/belongs to a different chat/);
    expect(listCallCount).toBe(callsBeforeCrossRoot);

    // 3. Cross-chat row inside page 2 MUST fail closed (never degrade to partial).
    onGetRoot = () => ({ status: 200, body: { code: 0, data: { items: [topic80[0]] } } });
    onListPage = ({ pageToken }) => {
      if (!pageToken) return { status: 200, body: { code: 0, data: { items: newestFirst.slice(0, 50), has_more: true, page_token: '50' } } };
      return { status: 200, body: { code: 0, data: { items: [{ ...newestFirst[50], chat_id: OTHER_CHAT_ID }], has_more: false } } };
    };
    const crossRowRecovery = createMessageListPartialRecovery();
    await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: crossRowRecovery }))
      .rejects.toThrow(/belongs to a different chat/);
    expect(crossRowRecovery.gap).toBeUndefined();

    // 3b. Cross-thread row inside a thread container page MUST fail closed.
    onListPage = ({ pageToken }) => {
      if (!pageToken) return { status: 200, body: { code: 0, data: { items: newestFirst.slice(0, 50), has_more: true, page_token: '50' } } };
      return { status: 200, body: { code: 0, data: { items: [{ ...newestFirst[50], thread_id: 'omt_other_topic' }], has_more: false } } };
    };
    const crossThreadRecovery = createMessageListPartialRecovery();
    await expect(listMessagesByThreadId(APP_ID, THREAD_ID, 80, { partialRecovery: crossThreadRecovery, expectedChatId: CHAT_ID }))
      .rejects.toThrow(/belongs to a different thread/);
    expect(crossThreadRecovery.gap).toBeUndefined();

    // 4. requireCompletePages ignores partialRecovery and still fails closed.
    onListPage = ({ pageToken }) => {
      if (!pageToken) return { status: 200, body: { code: 0, data: { items: newestFirst.slice(0, 50), has_more: true, page_token: '50' } } };
      return { status: 503, body: { code: 99991500, msg: '503' } };
    };
    const strictRecovery = createMessageListPartialRecovery();
    await expect(listChatMessagesUntil(APP_ID, CHAT_ID, {
      requireCompletePages: true,
      partialRecovery: strictRecovery,
    })).rejects.toThrow(/503/);
    expect(strictRecovery.gap).toBeUndefined();

    // 5. Caller cancellation via AbortSignal propagates immediately without returning page 1 or fetching page 3.
    const abortCtrl = new AbortController();
    let seenPages = 0;
    onListPage = ({ pageToken }) => {
      seenPages += 1;
      if (!pageToken) {
        abortCtrl.abort(Object.assign(new Error('canceled by caller'), { name: 'AbortError' }));
        return { status: 200, body: { code: 0, data: { items: newestFirst.slice(0, 50), has_more: true, page_token: '50' } } };
      }
      return { status: 200, body: { code: 0, data: { items: newestFirst.slice(50, 80), has_more: false } } };
    };
    const cancelRecovery = createMessageListPartialRecovery();
    await expect(listChatMessages(APP_ID, CHAT_ID, 80, {
      signal: abortCtrl.signal,
      partialRecovery: cancelRecovery,
    })).rejects.toThrow();
    expect(seenPages).toBe(1);
    expect(cancelRecovery.gap).toBeUndefined();
  });

  it('bounds stalled root->thread_id resolution via rootResolveTimeoutMs and falls back cleanly', async () => {
    const newestFirst = [...topic80].reverse();
    onGetRoot = () => new Promise(resolveResp => {
      const t = setTimeout(() => resolveResp({ status: 200, body: { code: 0, data: { items: [topic80[0]] } } }), 5_000);
      openTimers.add(t);
    });
    onListPage = ({ containerType, pageToken, pageSize }) => {
      expect(containerType).toBe('chat');
      const offset = pageToken ? Number(pageToken) : 0;
      const items = newestFirst.slice(offset, offset + pageSize);
      const next = offset + items.length;
      return {
        status: 200,
        body: { code: 0, data: { items, has_more: next < newestFirst.length, ...(next < newestFirst.length ? { page_token: String(next) } : {}) } },
      };
    };

    const recovery = createMessageListPartialRecovery();
    const res = await listThreadMessagesWithContext(APP_ID, CHAT_ID, ROOT_ID, 10, {
      partialRecovery: recovery,
      rootResolveTimeoutMs: 60,
    });
    expect(res.verifiedThread).toBe(false);
    expect(res.messages).toHaveLength(10);
    expect(res.messages[0].message_id).toBe('om_msg_071');
    expect(res.messages[9].message_id).toBe('om_msg_080');
  });

  it('preserves fetched recent replies in /summary (topic & group), enforces explicit boundaries, refuses auth errors, and recovers on retry', async () => {
    const newestFirst = [...topic80].reverse();
    const triggerMsg = {
      message_id: 'om_summary_trigger',
      chat_id: CHAT_ID,
      thread_id: THREAD_ID,
      root_id: ROOT_ID,
      msg_type: 'text',
      create_time: String(1_700_000_090_000),
      sender: { id: 'ou_member_a', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '/summary' }) },
    };
    let page2Mode: '503' | 'ok' | '230002' = '503';
    onListPage = ({ pageToken, pageSize }) => {
      if (pageToken === '50') {
        if (page2Mode === '503') return { status: 503, body: { code: 99991500, msg: 'summary page 2 down' } };
        if (page2Mode === '230002') return { status: 400, body: { code: LARK_CODE_BOT_NOT_IN_CHAT, msg: 'Bot not in chat' } };
      }
      const offset = pageToken ? Number(pageToken) : 0;
      const items = newestFirst.slice(offset, offset + pageSize);
      const next = offset + items.length;
      return {
        status: 200,
        body: { code: 0, data: { items, has_more: next < newestFirst.length, ...(next < newestFirst.length ? { page_token: String(next) } : {}) } },
      };
    };

    const topicMatch = {
      chatKind: 'topic' as const,
      triggerText: '/summary',
      range: { limit: 0, sinceHours: 0 },
      prompt: 'summarize',
      summaryMemory: false,
      summaryMemoryPath: 'summary.md',
    };

    // 1. Page 2 503 -> keeps newest 50 replies in chronological order + marks partial="true" + retryable history_error.
    const partialPrompt = await buildSummaryCommandPrompt({ larkAppId: APP_ID, chatId: CHAT_ID, message: triggerMsg, match: topicMatch });
    expect(partialPrompt).toContain('<history count="50"');
    expect(partialPrompt).toContain('partial="true"');
    expect(partialPrompt).toContain('<history_error>');
    expect(partialPrompt).toContain('Reply #31');
    expect(partialPrompt).toContain('Reply #80');
    expect(partialPrompt.indexOf('Reply #31')).toBeLessThan(partialPrompt.indexOf('Reply #80'));
    expect(partialPrompt).not.toContain('(history unavailable)');

    // 2. Retry after Page 2 recovers -> full 80 messages, no partial="true", no <history_error>.
    page2Mode = 'ok';
    const fullPrompt = await buildSummaryCommandPrompt({ larkAppId: APP_ID, chatId: CHAT_ID, message: triggerMsg, match: topicMatch });
    expect(fullPrompt).toContain('<history count="80"');
    expect(fullPrompt).toContain('Topic root post');
    expect(fullPrompt).toContain('Reply #80');
    expect(fullPrompt).not.toContain('partial="true"');
    expect(fullPrompt).not.toContain('<history_error>');

    // 3. Explicit boundary in summaryMemory mode when boundary is on failed page 2 -> MUST NOT leak partial messages.
    page2Mode = '503';
    const missingBoundaryPrompt = await buildSummaryCommandPrompt({
      larkAppId: APP_ID,
      chatId: CHAT_ID,
      message: triggerMsg,
      match: { ...topicMatch, triggerText: '/summary Reply #10', summaryMemory: true },
    });
    expect(missingBoundaryPrompt).toContain('(history unavailable)');
    expect(missingBoundaryPrompt).toContain('before reaching explicit boundary');
    expect(missingBoundaryPrompt).not.toContain('Reply #80');

    // 4. Explicit boundary already present on page 1 -> exact slice is complete even if page 2 fails.
    const foundBoundaryPrompt = await buildSummaryCommandPrompt({
      larkAppId: APP_ID,
      chatId: CHAT_ID,
      message: triggerMsg,
      match: { ...topicMatch, triggerText: '/summary Reply #78', summaryMemory: true },
    });
    expect(foundBoundaryPrompt).toContain('<history count="3"');
    expect(foundBoundaryPrompt).toContain('Reply #78');
    expect(foundBoundaryPrompt).toContain('Reply #80');
    expect(foundBoundaryPrompt).not.toContain('partial="true"');
    expect(foundBoundaryPrompt).not.toContain('<history_error>');

    // 5. Auth/membership error (230002) on page 2 -> fails closed as (history unavailable).
    page2Mode = '230002';
    const deniedPrompt = await buildSummaryCommandPrompt({ larkAppId: APP_ID, chatId: CHAT_ID, message: triggerMsg, match: topicMatch });
    expect(deniedPrompt).toContain('(history unavailable)');
    expect(deniedPrompt).not.toContain('Reply #80');

    // 6. Regular-group /summary also retains page-1 recent replies on page-2 503 and marks partial="true".
    page2Mode = '503';
    const groupPrompt = await buildSummaryCommandPrompt({
      larkAppId: APP_ID,
      chatId: CHAT_ID,
      message: triggerMsg,
      match: { ...topicMatch, chatKind: 'regularGroup' },
    });
    expect(groupPrompt).toContain('<history count="50"');
    expect(groupPrompt).toContain('partial="true"');
    expect(groupPrompt).toContain('Reply #80');

    // 6b. Trigger-only page 1 + page-2 503 -> zero usable source messages -> unavailable (never pretends empty topic).
    onListPage = ({ pageToken }) => {
      if (!pageToken) return { status: 200, body: { code: 0, data: { items: [triggerMsg], has_more: true, page_token: 'p2' } } };
      return { status: 503, body: { code: 99991500, msg: 'older replies unavailable' } };
    };
    const triggerOnlyPrompt = await buildSummaryCommandPrompt({
      larkAppId: APP_ID,
      chatId: CHAT_ID,
      message: triggerMsg,
      match: topicMatch,
    });
    expect(triggerOnlyPrompt).toContain('(history unavailable)');
    expect(triggerOnlyPrompt).toContain('<history count="0"');
    expect(triggerOnlyPrompt).not.toContain('(no messages found)');

    // 7. Explicit cancellation propagates out of buildSummaryCommandPrompt.
    const abortCtrl = new AbortController();
    abortCtrl.abort(Object.assign(new Error('canceled'), { name: 'AbortError' }));
    await expect(buildSummaryCommandPrompt({
      larkAppId: APP_ID,
      chatId: CHAT_ID,
      message: triggerMsg,
      match: topicMatch,
      signal: abortCtrl.signal,
    })).rejects.toThrow();
  });

  it('real CLI `botmux history` preserves recent replies with structured gap, recovers on retry, and enforces auth & Context Sharing strict policy', async () => {
    const newestFirst = [...topic80].reverse();
    const session = createSession(CHAT_ID, ROOT_ID, 'CLI Recovery Session', 'group', 'thread', { larkAppId: APP_ID });
    let page2Mode: '503' | 'ok' | '99991672' = '503';
    onListPage = ({ pageToken, pageSize }) => {
      if (pageToken === '50') {
        if (page2Mode === '503') return { status: 503, body: { code: 99991500, msg: 'cli page 2 down' } };
        if (page2Mode === '99991672') return { status: 403, body: { code: LARK_CODE_APP_SCOPE_MISSING, msg: 'Access denied' } };
      }
      const offset = pageToken ? Number(pageToken) : 0;
      const items = newestFirst.slice(offset, offset + pageSize);
      const next = offset + items.length;
      return {
        status: 200,
        body: { code: 0, data: { items, has_more: next < newestFirst.length, ...(next < newestFirst.length ? { page_token: String(next) } : {}) } },
      };
    };

    const childEnv = {
      ...process.env,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_CONFIG_PATH: botsConfigPath,
    };

    // 1. Page 2 503 -> exit 0 with 50 recent replies, incomplete: true, explicit partialRead gap & retry hint.
    const partialRun = await runCliAsync(['history', '--limit', '80', '--session-id', session.sessionId], childEnv);
    expect(partialRun.status, partialRun.stderr).toBe(0);
    const partialJson = JSON.parse(partialRun.stdout);
    expect(partialJson.total).toBe(50);
    expect(partialJson.incomplete).toBe(true);
    expect(partialJson.messages[0].messageId).toBe('om_msg_031');
    expect(partialJson.messages[49].messageId).toBe('om_msg_080');
    expect(partialJson.retrieval.countLimitReached).toBe(false);
    expect(partialJson.retrieval.olderMessagesMayBeMissing).toBe(true);
    expect(partialJson.retrieval.partialRead).toMatchObject({
      failedPage: 2,
      pagesFetched: 1,
      retainedCount: 50,
      errorCode: 99991500,
      httpStatus: 503,
      retryable: true,
    });
    expect(partialJson.partialReadHint).toContain('重试');

    // 2. Retry after Page 2 recovers -> exit 0 with all 80 messages, incomplete: false, no partialRead.
    page2Mode = 'ok';
    const recoveredRun = await runCliAsync(['history', '--limit', '80', '--session-id', session.sessionId], childEnv);
    expect(recoveredRun.status, recoveredRun.stderr).toBe(0);
    const recoveredJson = JSON.parse(recoveredRun.stdout);
    expect(recoveredJson.total).toBe(80);
    expect(recoveredJson.incomplete).toBe(false);
    expect(recoveredJson.messages[0].messageId).toBe(ROOT_ID);
    expect(recoveredJson.messages[79].messageId).toBe('om_msg_080');
    expect(recoveredJson.retrieval.countLimitReached).toBe(true);
    expect(recoveredJson.retrieval.partialRead).toBeUndefined();
    expect(recoveredJson.partialReadHint).toBeUndefined();

    // 3. Permission/scope denial on Page 2 -> exit 1, stdout empty (no partial leak!).
    page2Mode = '99991672';
    const deniedRun = await runCliAsync(['history', '--limit', '80', '--session-id', session.sessionId], childEnv);
    expect(deniedRun.status).toBe(1);
    expect(deniedRun.stdout.trim()).toBe('');

    // 4. Context Sharing strict policy -> refused before any Lark API call.
    await setGroupContextSettings(APP_ID, CHAT_ID, { enabled: true, mode: 'progress', allowHistoryLookup: false }, dataDir);
    const callsBeforeStrict = listCallCount;
    try {
      const strictRun = await runCliAsync(['history', '--limit', '80', '--session-id', session.sessionId], childEnv);
      expect(strictRun.status).toBe(1);
      expect(strictRun.stdout.trim()).toBe('');
      expect(strictRun.stderr).toContain('Context Sharing');
      expect(listCallCount).toBe(callsBeforeStrict);
    } finally {
      await setGroupContextSettings(APP_ID, CHAT_ID, { enabled: false }, dataDir);
    }

    // 5. Ambient scope with unavailable root timestamp + page-2 503 -> retains ambient rows and flags both gaps.
    onGetRoot = () => ({ status: 503, body: { code: 99991500, msg: 'root unavailable' } });
    onListPage = ({ pageToken }) => {
      if (!pageToken) {
        return {
          status: 200,
          body: {
            code: 0,
            data: {
              items: [
                {
                  message_id: 'om_amb_recent',
                  chat_id: CHAT_ID,
                  msg_type: 'text',
                  create_time: '1699999999000',
                  sender: { id: 'ou_member_a', sender_type: 'user' },
                  body: { content: JSON.stringify({ text: 'ambient context line' }) },
                },
              ],
              has_more: true,
              page_token: 'amb_p2',
            },
          },
        };
      }
      return { status: 503, body: { code: 99991500, msg: 'ambient page 2 down' } };
    };
    const ambRun = await runCliAsync(['history', '--scope', 'ambient', '--limit', '10', '--session-id', session.sessionId], childEnv);
    expect(ambRun.status, ambRun.stderr).toBe(0);
    const ambJson = JSON.parse(ambRun.stdout);
    expect(ambJson.total).toBe(1);
    expect(ambJson.incomplete).toBe(true);
    expect(ambJson.ambient.rootTimestampUnavailable).toBe(true);
    expect(ambJson.retrieval.partialRead).toMatchObject({ failedPage: 2, pagesFetched: 1, retainedCount: 1, retryable: true });
    expect(ambJson.partialReadHint).toContain('ambient');
  });

  it('rejects foreign chat_id rows on all chat-container scans (chat, ambient, chat-filter fallback, chat-until)', async () => {
    const foreignItem = {
      message_id: 'om_foreign_chat',
      chat_id: OTHER_CHAT_ID,
      root_id: ROOT_ID,
      msg_type: 'text',
      create_time: '1699999999000',
      sender: { id: 'ou_x', sender_type: 'user' },
      body: { content: JSON.stringify({ text: 'leaked foreign chat message' }) },
    };
    onGetRoot = () => ({ status: 200, body: { code: 0, data: { items: [{ ...topic80[0], thread_id: undefined }] } } });
    onListPage = () => ({ status: 200, body: { code: 0, data: { items: [foreignItem], has_more: false } } });

    await expect(listChatMessages(APP_ID, CHAT_ID, 20, { partialRecovery: createMessageListPartialRecovery() }))
      .rejects.toThrow(/different chat/);
    await expect(listAmbientChatMessages(APP_ID, CHAT_ID, 20, { partialRecovery: createMessageListPartialRecovery() }))
      .rejects.toThrow(/different chat/);
    await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 20, { partialRecovery: createMessageListPartialRecovery() }))
      .rejects.toThrow(/different chat/);
    await expect(listChatMessagesUntil(APP_ID, CHAT_ID, { partialRecovery: createMessageListPartialRecovery() }))
      .rejects.toThrow(/different chat/);
  });

  it('keeps legacy non-recovery scans tolerant of foreign rows so downstream filters preserve old behavior', async () => {
    const foreignItem = {
      message_id: 'om_foreign_chat_legacy',
      chat_id: OTHER_CHAT_ID,
      thread_id: THREAD_ID,
      msg_type: 'text',
      create_time: '1699999999000',
      sender: { id: 'ou_x', sender_type: 'user' },
      body: { content: JSON.stringify({ text: 'foreign row kept for downstream filtering' }) },
    };
    onListPage = () => ({ status: 200, body: { code: 0, data: { items: [foreignItem], has_more: false } } });

    // No partialRecovery: the shared primitive must not abort existing callers
    // (oncall-trace followup filters by chat_id itself) with a boundary error.
    const chat = await listChatMessagesUntil(APP_ID, CHAT_ID, { pageSize: 20 });
    expect(chat.map((m: any) => m.message_id)).toEqual(['om_foreign_chat_legacy']);
    const thread = await listMessagesByThreadId(APP_ID, THREAD_ID, 20);
    expect(thread.map((m: any) => m.message_id)).toEqual(['om_foreign_chat_legacy']);
  });

  it('handles malformed pagination (has_more without token, stale token when has_more=false, consecutive empty pages) and resets ambient recovery on 0 surviving rows', async () => {
    // 1. has_more=true without page_token -> records explicit partial gap instead of claiming completeness.
    onListPage = () => ({
      status: 200,
      body: { code: 0, data: { items: topic80.slice(70).reverse(), has_more: true } },
    });
    const missingTokRec = createMessageListPartialRecovery();
    const missingTokMsgs = await listChatMessages(APP_ID, CHAT_ID, 80, { partialRecovery: missingTokRec });
    expect(missingTokMsgs).toHaveLength(10);
    expect(missingTokRec.gap).toMatchObject({ partial: true, failedPage: 2, pagesFetched: 1, retainedCount: 10, retryable: true });

    // 1b. has_more=true without page_token and 0 retained -> fails closed.
    onListPage = () => ({
      status: 200,
      body: { code: 0, data: { items: [], has_more: true } },
    });
    await expect(listChatMessages(APP_ID, CHAT_ID, 80, { partialRecovery: createMessageListPartialRecovery() }))
      .rejects.toThrow(/missing page_token/);

    // 2. has_more=false with stale page_token -> stops at Page 1 without spurious Page 2.
    let staleCalls = 0;
    onListPage = () => {
      staleCalls += 1;
      if (staleCalls > 1) return { status: 503, body: { code: 99991500, msg: 'should not be called' } };
      return {
        status: 200,
        body: { code: 0, data: { items: topic80.slice(78).reverse(), has_more: false, page_token: 'stale_tok' } },
      };
    };
    const staleRec = createMessageListPartialRecovery();
    const staleMsgs = await listChatMessages(APP_ID, CHAT_ID, 80, { partialRecovery: staleRec });
    expect(staleCalls).toBe(1);
    expect(staleMsgs).toHaveLength(2);
    expect(staleRec.gap).toBeUndefined();

    // 3. Consecutive empty pages with changing page_tokens -> bounded and marks partial gap.
    let emptyLoopCalls = 0;
    onListPage = ({ pageToken }) => {
      emptyLoopCalls += 1;
      if (!pageToken) {
        return { status: 200, body: { code: 0, data: { items: [topic80[79]], has_more: true, page_token: 'e1' } } };
      }
      return { status: 200, body: { code: 0, data: { items: [], has_more: true, page_token: `e${emptyLoopCalls}` } } };
    };
    const emptyLoopRec = createMessageListPartialRecovery();
    const emptyLoopMsgs = await listChatMessages(APP_ID, CHAT_ID, 80, { partialRecovery: emptyLoopRec });
    expect(emptyLoopMsgs).toHaveLength(1);
    expect(emptyLoopCalls).toBeLessThanOrEqual(10);
    expect(emptyLoopRec.gap).toMatchObject({ partial: true, retainedCount: 1, retryable: true });

    // 4. listAmbientChatMessages throwing on 0 surviving ambient rows clears stale recovery state.
    onListPage = ({ pageToken }) => {
      if (!pageToken) {
        return {
          status: 200,
          body: { code: 0, data: { items: topic80.slice(78).reverse(), has_more: true, page_token: 'amb_p2' } },
        };
      }
      return { status: 503, body: { code: 99991500, msg: 'ambient page 2 down' } };
    };
    const zeroAmbRec = createMessageListPartialRecovery();
    await expect(listAmbientChatMessages(APP_ID, CHAT_ID, 10, {
      excludeRootMessageId: ROOT_ID,
      partialRecovery: zeroAmbRec,
    })).rejects.toThrow(/503/);
    expect(zeroAmbRec.gap).toBeUndefined();
    expect(zeroAmbRec.error).toBeUndefined();
  });

  it('aborts stalled inner merge_forward card/card_link reads within detailTimeoutMs without leaking background requests', async () => {
    const parentId = 'om_mf_inner_stall';
    const subCardId = 'om_mf_sub_card';
    const initialDetail = {
      items: [
        { message_id: parentId, chat_id: CHAT_ID, msg_type: 'merge_forward', body: { content: '{}' } },
        {
          message_id: subCardId,
          upper_message_id: parentId,
          chat_id: CHAT_ID,
          msg_type: 'interactive',
          create_time: '1700000010000',
          sender: { id: 'ou_a', sender_type: 'user' },
          body: { content: JSON.stringify({ title: 'Card', elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]] }) },
        },
      ],
    };

    const seenInnerGets: string[] = [];
    onGetRoot = (msgId) => {
      seenInnerGets.push(msgId);
      return new Promise(resolveResp => {
        const t = setTimeout(() => resolveResp({ status: 200, body: { code: 0, data: { items: [] } } }), 5_000);
        openTimers.add(t);
      });
    };

    const started = Date.now();
    const res = await readHistoryMessages(
      APP_ID,
      [{
        message_id: parentId,
        chat_id: CHAT_ID,
        msg_type: 'merge_forward',
        create_time: '1700000010000',
        sender: { id: 'ou_a', sender_type: 'user' },
        body: { content: '{}' },
      }],
      { view: 'full', types: [] },
      false,
      {
        expandMergeForward: (botId, messageId, parsed, numberer, _d, _f, requestOptions) =>
          expandMergeForward(botId, messageId, parsed, numberer, initialDetail, 'B', requestOptions),
        resolveMergedCard: async () => null,
      },
      { detailTimeoutMs: 80 },
    );
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(1_500);
    expect(res.retrieval.detailFailures).toEqual([parentId]);
    // After timeout aborted Format-A card_link read, the subsequent per-sub card read must never even start.
    await new Promise(r => setTimeout(r, 100));
    expect(seenInnerGets).toEqual([parentId]);
  });

  it('reconciles mixed Feishu+Dashboard CLI history window when newer Dashboard rows already satisfy --limit', async () => {
    const newestFirst = [...topic80].reverse();
    const session = createSession(CHAT_ID, ROOT_ID, 'Mixed Window Session', 'group', 'thread', { larkAppId: APP_ID });
    session.larkAppId = APP_ID;
    session.dutyPrivateTranscript = true;
    updateSession(session);
    const io: GuidanceIo = {
      context: async () => ({ question: 'topic question' }),
      conversation: async () => [],
      generate: async () => ({ answer: 'dashboard answer', draft: '' }),
      publish: async () => { throw new Error('history must not publish'); },
    };
    const nowSpy = vi.spyOn(Date, 'now');
    try {
      // Seed 20 guided Dashboard turns (40 user+assistant rows) newer than all Feishu messages.
      let revision: number | undefined;
      for (let i = 0; i < 20; i++) {
        nowSpy.mockReturnValue(1_700_000_200_000 + i * 1_000);
        const state = await privateGuidance(dataDir, session, { op: 'open' }, io);
        revision = state.revision;
        await privateGuidance(dataDir, session, { op: 'append', text: `dash q ${i}`, revision }, io);
        await vi.waitFor(async () => {
          expect((await privateGuidance(dataDir, session, { op: 'open' }, io)).busy).toBe(false);
        });
      }
    } finally {
      nowSpy.mockRestore();
    }

    onListPage = ({ pageToken, pageSize }) => {
      if (pageToken === '50') {
        return { status: 503, body: { code: 99991500, msg: 'older page 2 down' } };
      }
      const items = newestFirst.slice(0, pageSize);
      return {
        status: 200,
        body: { code: 0, data: { items, has_more: true, page_token: '50' } },
      };
    };

    const markerDir = join(dataDir, '.botmux-cli-pids');
    const markerPath = join(markerDir, String(process.pid));
    mkdirSync(markerDir, { recursive: true });
    const procStart = readProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    writeFileSync(markerPath, JSON.stringify({ sessionId: session.sessionId, turnId: 'om_mixed_turn', procStart }));

    const childEnv = {
      ...process.env,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_CONFIG_PATH: botsConfigPath,
      BOTMUX_SESSION_ID: session.sessionId,
      BOTMUX_LARK_APP_ID: APP_ID,
    };
    try {
      // Limit=60: Page 1 has 50 Feishu rows + 40 newer Dashboard rows -> window keeps 40 Dashboard + 20 newest Feishu,
      // evicting 30 older already-fetched Feishu rows. Failed Page 2 lies strictly before the window.
      const mixedRun = await runCliAsync(['history', '--limit', '60', '--session-id', session.sessionId], childEnv);
      expect(mixedRun.status, mixedRun.stderr).toBe(0);
      const mixedJson = JSON.parse(mixedRun.stdout);
      expect(mixedJson.total).toBe(60);
      expect(mixedJson.incomplete).toBe(false);
      expect(mixedJson.retrieval.countLimitReached).toBe(true);
      expect(mixedJson.retrieval.partialRead).toBeUndefined();
      expect(mixedJson.partialReadHint).toBeUndefined();
    } finally {
      rmSync(markerPath, { force: true });
    }
  });

  it('fails closed over real HTTP when HTTP 401/403/404 or denial response text co-occurs with transient Lark codes, while keeping legacy HTTP 400 freq-limit recoverable', async () => {
    const newestFirst = [...topic80].reverse();
    for (const denied of [
      { status: 403, body: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } },
      { status: 401, body: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } },
      { status: 404, body: { code: 99991500, msg: 'not found' } },
      { status: 400, body: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'Access denied: missing scope' } },
      { status: 400, body: { code: 99991500, msg: 'internal' } },
    ]) {
      onListPage = ({ pageToken, pageSize }) => {
        if (pageToken === '50') return denied;
        const items = newestFirst.slice(0, pageSize);
        return { status: 200, body: { code: 0, data: { items, has_more: true, page_token: '50' } } };
      };
      const rec = createMessageListPartialRecovery();
      await expect(listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: rec })).rejects.toThrow();
      expect(rec.gap).toBeUndefined();
    }

    // Legitimate legacy gateway HTTP 400 wrapping known frequency limit (99991400) remains recoverable.
    onListPage = ({ pageToken, pageSize }) => {
      if (pageToken === '50') return { status: 400, body: { code: LARK_CODE_FREQUENCY_LIMITED, msg: 'frequency limit' } };
      const items = newestFirst.slice(0, pageSize);
      return { status: 200, body: { code: 0, data: { items, has_more: true, page_token: '50' } } };
    };
    const legacyRec = createMessageListPartialRecovery();
    const partial = await listThreadMessages(APP_ID, CHAT_ID, ROOT_ID, 80, { partialRecovery: legacyRec });
    expect(partial).toHaveLength(50);
    expect(legacyRec.gap).toMatchObject({ partial: true, failedPage: 2, errorCode: LARK_CODE_FREQUENCY_LIMITED, httpStatus: 400, retryable: true });
  });

  it('keeps strict requireCompletePages pagination identical to baseline even when partialRecovery is also passed (no dedup, same stop count and request count)', async () => {
    const mk = (id: string, ts: number) => ({
      message_id: id,
      chat_id: CHAT_ID,
      msg_type: 'text',
      create_time: String(ts),
      sender: { id: 'ou_member_a', sender_type: 'user' },
      body: { content: JSON.stringify({ text: id }) },
    });
    const wirePages = () => {
      let calls = 0;
      onListPage = ({ pageToken }) => {
        calls += 1;
        if (!pageToken) return { status: 200, body: { code: 0, data: { items: [mk('om_dup', 3000)], has_more: true, page_token: 'p2' } } };
        if (pageToken === 'p2') return { status: 200, body: { code: 0, data: { items: [mk('om_dup', 2000)], has_more: true, page_token: 'p3' } } };
        // Page 3 fails 503 — strict stop at count===2 must never even request page 3.
        return { status: 503, body: { code: 99991500, msg: 'should never fetch page 3' } };
      };
      return () => calls;
    };

    const getStrictCalls = wirePages();
    const strictBaseline = await listChatMessagesUntil(APP_ID, CHAT_ID, {
      pageSize: 1,
      requireCompletePages: true,
      stopAfter: (_m, count) => count >= 2,
    });
    expect(getStrictCalls()).toBe(2);
    expect(strictBaseline.map(m => m.message_id)).toEqual(['om_dup', 'om_dup']);

    const getCombinedCalls = wirePages();
    const rec = createMessageListPartialRecovery();
    const combined = await listChatMessagesUntil(APP_ID, CHAT_ID, {
      pageSize: 1,
      requireCompletePages: true,
      partialRecovery: rec,
      stopAfter: (_m, count) => count >= 2,
    });
    expect(getCombinedCalls()).toBe(2);
    expect(combined.map(m => m.message_id)).toEqual(['om_dup', 'om_dup']);
    expect(rec.gap).toBeUndefined();
  });

  it('marks real CLI `botmux history --scope ambient` incomplete=true when root timestamp is unavailable even if chat pagination succeeded completely', async () => {
    const session = createSession(CHAT_ID, ROOT_ID, 'Ambient Root Unavailable Session', 'group', 'thread', { larkAppId: APP_ID });
    onGetRoot = () => ({ status: 503, body: { code: 99991500, msg: 'root detail 503' } });
    onListPage = () => ({
      status: 200,
      body: {
        code: 0,
        data: {
          items: [{
            message_id: 'om_amb_only',
            chat_id: CHAT_ID,
            msg_type: 'text',
            create_time: '1699999999000',
            sender: { id: 'ou_member_a', sender_type: 'user' },
            body: { content: JSON.stringify({ text: 'authorized ambient message' }) },
          }],
          has_more: false,
        },
      },
    });
    const childEnv = {
      ...process.env,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_CONFIG_PATH: botsConfigPath,
    };
    const ambRun = await runCliAsync(['history', '--scope', 'ambient', '--limit', '1', '--session-id', session.sessionId], childEnv);
    expect(ambRun.status, ambRun.stderr).toBe(0);
    const ambJson = JSON.parse(ambRun.stdout);
    expect(ambJson.total).toBe(1);
    expect(ambJson.messages[0].messageId).toBe('om_amb_only');
    expect(ambJson.incomplete).toBe(true);
    expect(ambJson.ambient.rootTimestampUnavailable).toBe(true);
    expect(ambJson.retrieval.countLimitReached).toBe(false);
    expect(ambJson.retrieval.partialRead).toBeUndefined();
    expect(ambJson.partialReadHint).toContain('ambient');
  });
});
