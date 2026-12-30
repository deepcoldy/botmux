/**
 * Behavioral regression tests: abort in-flight Lark outbound attachment delivery
 * when the user explicitly cancels, closes the session, disables the bot, or
 * replaces the bot client/credentials during upload, rate-limit backoff, or
 * reply fallback — without false positives on normal uploads, brief WS
 * disconnects, image/attachment fallbacks, or multi-file partial success.
 */
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Lark from '@larksuiteoapi/node-sdk';

const FAKE_ORIGIN = 'https://fake-feishu-upload-cancel.test';

// Install loopback URL rewriter BEFORE importing bot-registry / lark client so
// both defaultHttpInstance and larkUploadHttpInstance inherit the interceptor.
let mockServerPort = 0;
Lark.defaultHttpInstance.interceptors.request.use((cfg: any) => {
  if (mockServerPort && typeof cfg.url === 'string' && cfg.url.startsWith(FAKE_ORIGIN)) {
    cfg.url = `http://127.0.0.1:${mockServerPort}${cfg.url.slice(FAKE_ORIGIN.length)}`;
  }
  if (mockServerPort && typeof cfg.baseURL === 'string' && cfg.baseURL.startsWith(FAKE_ORIGIN)) {
    cfg.baseURL = `http://127.0.0.1:${mockServerPort}${cfg.baseURL.slice(FAKE_ORIGIN.length)}`;
  }
  return cfg;
});

import {
  __testOnly_resetBotRegistry,
  canRegisterBotConfig,
  getBot,
  loadBotConfigs,
  registerBot,
  reloadBotOpenApiBaseUrl,
} from '../src/bot-registry.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import {
  LarkOutboundCancelledError,
  LarkTransportDisabledError,
  replyMessage,
  sendMessage,
  uploadFile,
  uploadImage,
} from '../src/im/lark/client.js';
import {
  captureCliSendBotSnapshot,
  createCliSendLivenessGuard,
} from '../src/cli/send-liveness.js';
import { sendFileAttachments, sendVideoAttachments } from '../src/cli/send-dispatch.js';
import { ReplyDeliveryStore, attachmentDispatchUuid } from '../src/services/reply-delivery-store.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { rememberVisibleThreadMessage } from '../src/im/lark/visible-thread-fallback.js';
import { createLarkAskCardDispatcher } from '../src/im/lark/ask-card.js';
import {
  _pendingCount,
  _resetForTest as resetAskBroker,
  getAskSnapshot,
  invalidateAll,
  invalidateExplicitAsk,
  registerAsk,
  registerHostAsk,
  setAskPersistStore,
  setCanTalkChecker,
  setCardDispatcher,
} from '../src/core/ask-broker.js';
import { createAskPersistStore } from '../src/core/ask-persist-store.js';
import { publishReplyCardAsk } from '../src/core/turn-reply-ask.js';
import { config } from '../src/config.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { createLarkInternalTaskProvider } from '../src/services/internal-task-transport.js';
import { registerAskForResponse } from '../src/core/ask-api.js';
import type { AskResult, CreateAskInput, PendingAsk } from '../src/core/ask-types.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { mutatePersistedSessionRow, seedPersistedSessionRows } from './helpers/session-store-disk.js';

const loopbackCliFixture = fileURLToPath(new URL('./fixtures/send-loopback-cli.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

type RequestRecord = {
  method: string;
  path: string;
  bodyText: string;
  bodyJson?: Record<string, unknown>;
};

type RouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  record: RequestRecord,
) => void | Promise<void>;

const PROXY_KEYS = ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];
const savedProxyEnv: Record<string, string | undefined> = {};
const savedGateEnv: Record<string, string | undefined> = {};

let server: Server;
let requests: RequestRecord[] = [];
let customHandler: RouteHandler | null = null;
let workDir: string;
let msgSeq = 0;

function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify(payload));
}

function defaultRouteHandler(_req: IncomingMessage, res: ServerResponse, record: RequestRecord): void {
  if (record.path.includes('/auth/')) {
    sendJson(res, 200, { code: 0, tenant_access_token: 'tok_test', expire: 7200 });
    return;
  }
  if (record.path === '/open-apis/im/v1/files') {
    sendJson(res, 200, { code: 0, data: { file_key: `file_k_${requests.length}` } });
    return;
  }
  if (record.path === '/open-apis/im/v1/images') {
    sendJson(res, 200, { code: 0, data: { image_key: `img_k_${requests.length}` } });
    return;
  }
  if (record.path.startsWith('/open-apis/im/v1/messages') && record.method === 'POST') {
    sendJson(res, 200, { code: 0, data: { message_id: `om_msg_${++msgSeq}` } });
    return;
  }
  if (record.path.startsWith('/open-apis/im/v1/messages/') && record.method === 'PATCH') {
    sendJson(res, 200, { code: 0, data: {} });
    return;
  }
  if (record.path.startsWith('/open-apis/im/v1/messages/') && record.method === 'GET') {
    const id = record.path.split('/').at(-1)!;
    sendJson(res, 200, {
      code: 0,
      data: { items: [{ message_id: id, chat_id: 'oc_chat', root_id: 'om_root', deleted: false }] },
    });
    return;
  }
  sendJson(res, 404, { code: 404, msg: `unexpected ${record.method} ${record.path}` });
}

beforeAll(async () => {
  for (const k of PROXY_KEYS) {
    savedProxyEnv[k] = process.env[k];
    delete process.env[k];
  }
  savedGateEnv.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS = process.env.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS;
  workDir = mkdtempSync(join(tmpdir(), 'lark-upload-cancel-'));
  server = createServer(async (req, res) => {
    const raw = await readRequestBody(req);
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const bodyText = raw.toString('utf8');
    let bodyJson: Record<string, unknown> | undefined;
    if (req.headers['content-type']?.includes('application/json') && bodyText.trim().startsWith('{')) {
      try { bodyJson = JSON.parse(bodyText); } catch { /* non-json */ }
    }
    const record: RequestRecord = {
      method: (req.method ?? 'GET').toUpperCase(),
      path: parsedUrl.pathname,
      bodyText,
      bodyJson,
    };
    requests.push(record);
    if (customHandler) {
      await customHandler(req, res, record);
      return;
    }
    defaultRouteHandler(req, res, record);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  mockServerPort = (server.address() as { port: number }).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(workDir, { recursive: true, force: true });
  for (const k of PROXY_KEYS) {
    if (savedProxyEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedProxyEnv[k];
  }
  if (savedGateEnv.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS === undefined) {
    delete process.env.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS;
  } else {
    process.env.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS = savedGateEnv.BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS;
  }
});

beforeEach(() => {
  requests = [];
  customHandler = null;
  msgSeq = 0;
  __testOnly_resetBotRegistry();
  __testOnly_resetLarkGate();
  resetAskBroker();
});

afterEach(() => {
  customHandler = null;
  resetAskBroker();
  __testOnly_resetBotRegistry();
  __testOnly_resetLarkGate();
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function registerTestBot(appId: string, secret = 'sec_1') {
  return registerBot({
    larkAppId: appId,
    larkAppSecret: secret,
    cliId: 'codex',
    openApiBaseUrl: FAKE_ORIGIN,
    allowedUsers: [],
    replyCardMode: 'legacy',
  } as any);
}

function messagePosts() {
  return requests
    .filter(r => r.method === 'POST' && r.path.startsWith('/open-apis/im/v1/messages'))
    .map(r => ({
      path: r.path,
      msgType: r.bodyJson?.msg_type,
      uuid: r.bodyJson?.uuid,
      content: typeof r.bodyJson?.content === 'string' ? JSON.parse(r.bodyJson.content) : r.bodyJson?.content,
    }));
}

function uploadCalls(kind: 'files' | 'images' = 'files') {
  return requests.filter(r => r.method === 'POST' && r.path === `/open-apis/im/v1/${kind}`);
}

type CliSendFixture = {
  root: string;
  dataDir: string;
  botsFile: string;
  sessionId: string;
  turnId: string;
  appId: string;
  runAsync: (args: string[], extraEnv?: Record<string, string>) => {
    done: Promise<{ code: number | null; stdout: string; stderr: string }>;
    kill: (signal?: NodeJS.Signals) => void;
  };
};

function createCliSendFixture(appId = 'cli_send_cancel'): CliSendFixture {
  const root = mkdtempSync(join(workDir, 'cli-send-'));
  const dataDir = join(root, 'data');
  const botsFile = join(root, 'bots.json');
  const sessionId = 'sid_upload_cancel';
  const turnId = 'om_turn_upload_cancel';
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId, turnId }));
  writeFileSync(botsFile, JSON.stringify([{
    larkAppId: appId,
    larkAppSecret: 'sec_initial',
    cliId: 'codex',
    openApiBaseUrl: FAKE_ORIGIN,
    replyCardMode: 'legacy',
  }]));
  seedPersistedSessionRows(dataDir, appId, {
    [sessionId]: {
      sessionId,
      status: 'active',
      cliId: 'codex',
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      scope: 'thread',
      chatType: 'group',
      workingDir: root,
    },
  });

  const runAsync = (args: string[], extraEnv: Record<string, string> = {}) => {
    const child = spawnTsScript(loopbackCliFixture, ['send', ...args], {
      cwd: repoRoot,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: botsFile,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TURN_ID: turnId,
        BOTMUX_LARK_APP_ID: appId,
        BOTMUX_TEST_LARK_FAKE_ORIGIN: FAKE_ORIGIN,
        BOTMUX_TEST_LARK_PORT: String(mockServerPort),
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
    return { done, kill: (sig: NodeJS.Signals = 'SIGTERM') => { child.kill(sig); } };
  };

  return { root, dataDir, botsFile, sessionId, turnId, appId, runAsync };
}

describe('botmux send CLI: stop posting attachments after cancel, bot disable, or client swap', () => {
  it('blocks file message post when bot is disabled in bots.json while secondary attachment uploads', async () => {
    const f = createCliSendFixture('cli_disable_mid_upload');
    const reportPath = join(f.root, 'report.pdf');
    writeFileSync(reportPath, '%PDF-1.4\n%%EOF\n');

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_after_disable' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--files', reportPath, '--no-mention', '正文先到']);
    await uploadArrived.promise;

    // Operator disables the bot in bots.json while the attachment is uploading.
    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      disabled: true,
    }]));
    releaseUpload.resolve();

    const result = await run.done;
    // Primary message was already delivered, so command exits 0 and reports the
    // unsent attachment in failedAttachments rather than triggering a full resend.
    expect(result.code, result.stderr).toBe(0);
    const posts = messagePosts();
    expect(posts.map(p => p.msgType)).toEqual(['interactive']);
    const receipt = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    expect(receipt).toMatchObject({
      success: true,
      failedAttachments: [reportPath],
    });
  }, 30_000);

  it('blocks remaining files when session is closed mid-upload in a multi-file send, keeping already-sent file intact', async () => {
    const f = createCliSendFixture('cli_close_multi_file');
    const fileA = join(f.root, 'a.pdf');
    const fileB = join(f.root, 'b.pdf');
    const fileC = join(f.root, 'c.pdf');
    writeFileSync(fileA, 'file-a');
    writeFileSync(fileB, 'file-b');
    writeFileSync(fileC, 'file-c');

    let uploadCount = 0;
    const secondUploadArrived = createDeferred<void>();
    const releaseSecondUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadCount += 1;
        if (uploadCount === 2) {
          secondUploadArrived.resolve();
          await releaseSecondUpload.promise;
        }
        sendJson(res, 200, { code: 0, data: { file_key: `file_k_${uploadCount}` } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--files', fileA, '--files', fileB, '--files', fileC, '--no-mention', '三份文件']);
    await secondUploadArrived.promise;

    // User runs /close while file B is uploading.
    mutatePersistedSessionRow(f.dataDir, f.appId, f.sessionId, row => {
      row.status = 'closed';
    });
    releaseSecondUpload.resolve();

    const result = await run.done;
    expect(result.code, result.stderr).toBe(0);
    // Primary card + file A were sent before /close; file B must NOT be posted
    // and file C must NOT even start uploading.
    expect(uploadCalls('files')).toHaveLength(2);
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive', 'file']);
    const receipt = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    expect(receipt).toMatchObject({
      success: true,
      failedAttachments: [fileB, fileC],
    });
    expect(receipt.attachmentMessageIds).toHaveLength(1);
  }, 30_000);

  it('blocks pure-file final send on credential swap mid-upload without leaving a delivered or stuck ledger record', async () => {
    const f = createCliSendFixture('cli_pure_file_swap');
    const reportPath = join(f.root, 'pure.pdf');
    writeFileSync(reportPath, 'pure-file-content');

    // Enable handoff fence so TurnSendLedger creates a publication checkpoint.
    const ledger = new TurnSendLedger(f.dataDir);
    ledger.enableHandoffFence({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId }, false);

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_before_swap' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--response-kind', 'final', '--files', reportPath, '--no-mention']);
    const race = await Promise.race([
      uploadArrived.promise.then(() => 'upload' as const),
      run.done.then(r => ({ earlyExit: r })),
    ]);
    if (race !== 'upload') {
      throw new Error(`CLI exited before upload (code=${race.earlyExit.code}): ${race.earlyExit.stderr}`);
    }

    // Operator rotates/replaces bot credentials in bots.json while uploading.
    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_rotated_new',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      replyCardMode: 'legacy',
    }]));
    releaseUpload.resolve();

    const result = await run.done;
    expect(result.code).not.toBe(0);
    expect(messagePosts()).toHaveLength(0);
    // Cleanly stopped before any message POST left the wire → not delivered,
    // no false final and no stuck unknown publication lock.
    expect(ledger.read({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId })).toBeUndefined();
  }, 30_000);

  it('does not retry a rate-limited (429) file upload after the bot is disabled during backoff', async () => {
    const f = createCliSendFixture('cli_429_upload_disable');
    const reportPath = join(f.root, 'rate-limited.pdf');
    writeFileSync(reportPath, 'rate-limited-body');

    const first429Served = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        sendJson(res, 429, { code: 99991400, msg: 'rate limited' }, { 'retry-after': '1' });
        first429Served.resolve();
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--files', reportPath, '--no-mention']);
    await first429Served.promise;

    // Disable bot while executeWithLarkGate sleeps in the 1s 429 backoff.
    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      disabled: true,
    }]));

    const result = await run.done;
    expect(result.code).not.toBe(0);
    expect(uploadCalls('files')).toHaveLength(1);
    expect(messagePosts()).toHaveLength(0);
  }, 30_000);

  it('preserves TurnSendLedger publication and reuses provider UUID when pure-file message POST fails with unknown outcome', async () => {
    const f = createCliSendFixture('cli_pure_file_unknown');
    const reportPath = join(f.root, 'unknown.pdf');
    writeFileSync(reportPath, 'unknown-outcome-content');

    const ledger = new TurnSendLedger(f.dataDir);
    ledger.enableHandoffFence({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId }, false);

    let failMessagePosts = true;
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path.startsWith('/open-apis/im/v1/messages')) {
        if (failMessagePosts) {
          sendJson(res, 500, { code: 2200, msg: 'internal server error' });
          return;
        }
      }
      defaultRouteHandler(req, res, record);
    };

    // First attempt: upload succeeds, message POST hits HTTP 500 (unknown outcome).
    const first = await f.runAsync(
      ['--response-kind', 'final', '--files', reportPath, '--no-mention'],
      { BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS: '0' },
    ).done;
    expect(first.code).not.toBe(0);
    const firstPosts = messagePosts();
    expect(firstPosts).toHaveLength(1);
    const firstUuid = firstPosts[0]!.uuid;
    expect(typeof firstUuid).toBe('string');

    // Ledger must retain the uncertain publication record with the same UUID.
    const saved = ledger.read({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId });
    expect(saved?.publication?.providerUuid).toBe(firstUuid);

    // Second attempt: Feishu recovers and receives the EXACT same UUID for dedupe.
    failMessagePosts = false;
    const second = await f.runAsync(
      ['--response-kind', 'final', '--files', reportPath, '--no-mention'],
      { BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS: '0' },
    ).done;
    expect(second.code, second.stderr).toBe(0);
    const allPosts = messagePosts();
    expect(allPosts).toHaveLength(2);
    expect(allPosts[1]!.uuid).toBe(firstUuid);
    const settled = ledger.read({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId });
    expect(settled?.final?.messageId).toBe('om_msg_1');
    expect(settled?.publication).toBeUndefined();
  }, 30_000);

  it('retains unknown publication when attempt 0 already posted onto the wire and bot is disabled during retry backoff', async () => {
    const f = createCliSendFixture('cli_wire_500_then_disable');
    const reportPath = join(f.root, 'wire-500.pdf');
    writeFileSync(reportPath, 'wire-dispatched-content');

    const ledger = new TurnSendLedger(f.dataDir);
    ledger.enableHandoffFence({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId }, false);

    const firstPost500 = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path.startsWith('/open-apis/im/v1/messages')) {
        sendJson(res, 500, { code: 2200, msg: 'server error after commit' }, { 'retry-after': '1' });
        firstPost500.resolve();
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--response-kind', 'final', '--files', reportPath, '--no-mention']);
    const race = await Promise.race([
      firstPost500.promise.then(() => 'posted' as const),
      run.done.then(r => ({ earlyExit: r })),
    ]);
    if (race !== 'posted') {
      throw new Error(`CLI exited before message POST (code=${race.earlyExit.code}): ${race.earlyExit.stderr}`);
    }

    // Disable bot while replyMessage sleeps in its retry backoff.
    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      disabled: true,
    }]));

    const result = await run.done;
    expect(result.code).not.toBe(0);
    // Attempt 1 must NOT post a second message onto the wire.
    expect(messagePosts()).toHaveLength(1);
    // Because Attempt 0 ALREADY hit the wire with unknown outcome, TurnSendLedger
    // MUST preserve publication instead of falsely clearing it as unsent.
    const saved = ledger.read({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId });
    expect(saved?.publication?.providerUuid).toBe(messagePosts()[0]!.uuid);
  }, 30_000);

  it('blocks --images send when bot flips to apiOnly mid-upload', async () => {
    const f = createCliSendFixture('cli_images_apionly');
    const imgPath = join(f.root, 'shot.png');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/images') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { image_key: 'img_after_apionly' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--images', imgPath, '--no-mention', '附图说明']);
    await uploadArrived.promise;

    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      apiOnly: true,
    }]));
    releaseUpload.resolve();

    const result = await run.done;
    expect(result.code).not.toBe(0);
    expect(uploadCalls('images')).toHaveLength(1);
    expect(messagePosts()).toHaveLength(0);
  }, 30_000);

  it('blocks pure-video send when session is closed while uploading video cover', async () => {
    const f = createCliSendFixture('cli_video_close');
    const videoPath = join(f.root, 'clip.mp4');
    const coverPath = join(f.root, 'cover.png');
    writeFileSync(videoPath, Buffer.from('fake-mp4-data'));
    writeFileSync(coverPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const coverArrived = createDeferred<void>();
    const releaseCover = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/images') {
        coverArrived.resolve();
        await releaseCover.promise;
        sendJson(res, 200, { code: 0, data: { image_key: 'img_cover_after_close' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--videos', videoPath, '--video-covers', coverPath, '--no-mention']);
    await coverArrived.promise;

    mutatePersistedSessionRow(f.dataDir, f.appId, f.sessionId, row => {
      row.status = 'closed';
    });
    releaseCover.resolve();

    const result = await run.done;
    expect(result.code).not.toBe(0);
    expect(uploadCalls('files')).toHaveLength(1);
    expect(uploadCalls('images')).toHaveLength(1);
    expect(messagePosts()).toHaveLength(0);
  }, 30_000);

  it('preserves multi-file partial success when an ordinary per-file upload error occurs (negative case)', async () => {
    const f = createCliSendFixture('cli_partial_success');
    const fileA = join(f.root, 'a.pdf');
    const fileB = join(f.root, 'b.pdf');
    const fileC = join(f.root, 'c.pdf');
    writeFileSync(fileA, 'content-a');
    writeFileSync(fileB, 'content-b');
    writeFileSync(fileC, 'content-c');

    let uploadIndex = 0;
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadIndex += 1;
        if (uploadIndex === 2) {
          sendJson(res, 400, { code: 234006, msg: 'invalid file payload' });
          return;
        }
        sendJson(res, 200, { code: 0, data: { file_key: `file_ok_${uploadIndex}` } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const result = await f.runAsync(['--files', fileA, '--files', fileB, '--files', fileC, '--no-mention', '部分成功测试']).done;
    expect(result.code, result.stderr).toBe(0);
    expect(uploadCalls('files')).toHaveLength(3);
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive', 'file', 'file']);
    const receipt = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    expect(receipt).toMatchObject({
      success: true,
      failedAttachments: [fileB],
    });
    expect(receipt.attachmentMessageIds).toHaveLength(2);
  }, 30_000);

  it('does not falsely abort upload on benign metadata edits, unrelated bot disable, or duplicate disabled row', async () => {
    const f = createCliSendFixture('cli_benign_edit');
    const reportPath = join(f.root, 'benign.pdf');
    writeFileSync(reportPath, 'benign-content');

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_benign_ok' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--files', reportPath, '--no-mention', '正常发送']);
    await uploadArrived.promise;

    // Unrelated bot disabled + duplicate disabled slot + benign metadata change on our bot.
    writeFileSync(f.botsFile, JSON.stringify([
      {
        larkAppId: 'cli_unrelated_other',
        larkAppSecret: 'sec_other',
        cliId: 'codex',
        openApiBaseUrl: FAKE_ORIGIN,
        disabled: true,
      },
      {
        larkAppId: f.appId,
        larkAppSecret: 'sec_disabled_slot',
        cliId: 'codex',
        openApiBaseUrl: FAKE_ORIGIN,
        disabled: true,
      },
      {
        larkAppId: f.appId,
        larkAppSecret: 'sec_initial',
        cliId: 'codex',
        botName: 'Updated Display Name',
        allowedUsers: ['ou_someone'],
        openApiBaseUrl: FAKE_ORIGIN,
        replyCardMode: 'legacy',
      },
    ]));
    releaseUpload.resolve();

    const result = await run.done;
    expect(result.code, result.stderr).toBe(0);
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive', 'file']);
    const receipt = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    expect(receipt.failedAttachments).toBeUndefined();
    expect(receipt.attachmentMessageIds).toHaveLength(1);
  }, 30_000);

  it('aborts attachment post when a trailing rotated-secret or apiOnly row for the same app is appended to bots.json', async () => {
    for (const trailing of [
      { larkAppSecret: 'sec_rotated_trailing' },
      { larkAppSecret: 'sec_initial', apiOnly: true },
    ]) {
      requests = [];
      const f = createCliSendFixture(trailing.apiOnly ? 'cli_append_apionly' : 'cli_append_secret');
      const reportPath = join(f.root, 'dup-row.pdf');
      writeFileSync(reportPath, 'dup-row-payload');

      const uploadArrived = createDeferred<void>();
      const releaseUpload = createDeferred<void>();
      customHandler = async (req, res, record) => {
        if (record.path === '/open-apis/im/v1/files') {
          uploadArrived.resolve();
          await releaseUpload.promise;
          sendJson(res, 200, { code: 0, data: { file_key: 'file_after_trailing_override' } });
          return;
        }
        defaultRouteHandler(req, res, record);
      };

      const run = f.runAsync(['--files', reportPath, '--no-mention', '正文先到']);
      await uploadArrived.promise;

      writeFileSync(f.botsFile, JSON.stringify([
        {
          larkAppId: f.appId,
          larkAppSecret: 'sec_initial',
          cliId: 'codex',
          openApiBaseUrl: FAKE_ORIGIN,
          replyCardMode: 'legacy',
        },
        {
          larkAppId: f.appId,
          cliId: 'codex',
          openApiBaseUrl: FAKE_ORIGIN,
          replyCardMode: 'legacy',
          ...trailing,
        },
      ]));
      releaseUpload.resolve();

      const result = await run.done;
      expect(result.code, result.stderr).toBe(0);
      expect(messagePosts().map(p => p.msgType)).toEqual(['interactive']);
      const receipt = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
      expect(receipt.failedAttachments).toEqual([reportPath]);
    }
  }, 30_000);

  it('clears TurnSendLedger publication when a deterministic 230050 invisible-root rejection is followed by bot disable before fallback', async () => {
    const f = createCliSendFixture('cli_230050_cancel_clear');
    const reportPath = join(f.root, 'inv.pdf');
    writeFileSync(reportPath, 'inv-root-body');
    // Seed visible thread child so CLI attempts the 230050 invisible-root fallback.
    mutatePersistedSessionRow(f.dataDir, f.appId, f.sessionId, row => {
      row.quoteTargetId = 'om_visible_child';
    });

    const ledger = new TurnSendLedger(f.dataDir);
    ledger.enableHandoffFence({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId }, false);

    const lookupArrived = createDeferred<void>();
    const releaseLookup = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root/reply') {
        sendJson(res, 400, { code: 230050, msg: 'message invisible to bot' });
        return;
      }
      if (record.method === 'GET' && record.path === '/open-apis/im/v1/messages/om_visible_child') {
        lookupArrived.resolve();
        await releaseLookup.promise;
        sendJson(res, 200, {
          code: 0,
          data: { items: [{ message_id: 'om_visible_child', chat_id: 'oc_chat', root_id: 'om_root', deleted: false }] },
        });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--response-kind', 'final', '--files', reportPath, '--no-mention']);
    await lookupArrived.promise;

    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      disabled: true,
    }]));
    releaseLookup.resolve();

    const result = await run.done;
    expect(result.code).not.toBe(0);
    // Only the deterministically rejected om_root POST happened; fallback never fired
    // and TurnSendLedger must NOT be left with a stuck unknown publication.
    expect(messagePosts().map(p => p.path)).toEqual(['/open-apis/im/v1/messages/om_root/reply']);
    expect(ledger.read({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId })).toBeUndefined();
  }, 30_000);

  it('rolls back both TurnSendLedger and TurnReplyCardStore when unified reply-card overflow upload is cancelled', async () => {
    const f = createCliSendFixture('cli_unified_overflow_cancel');
    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      replyCardMode: 'unified',
    }]));
    const replyStore = new TurnReplyCardStore(f.dataDir);
    const key = { larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId };
    await replyStore.prepare(key, { chatId: 'oc_chat', rootId: 'om_root', mode: 'unified' });
    const rcPath = join(replyStore.directory, `${replyStore.id(key)}.json`);
    const seeded = JSON.parse(readFileSync(rcPath, 'utf8'));
    seeded.messageId = 'om_existing_unified_card';
    writeFileSync(rcPath, JSON.stringify(seeded));

    const ledger = new TurnSendLedger(f.dataDir);
    ledger.enableHandoffFence(key, false);

    const hugeFile = join(f.root, 'huge-final.md');
    writeFileSync(hugeFile, '统一回复卡超限正文内容。'.repeat(2600));

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_unified_cancelled' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--response-kind', 'final', '--content-file', hugeFile, '--no-mention']);
    await uploadArrived.promise;

    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      replyCardMode: 'unified',
      disabled: true,
    }]));
    releaseUpload.resolve();

    const result = await run.done;
    expect(result.code).not.toBe(0);
    expect(messagePosts()).toHaveLength(0);
    expect(ledger.read(key)).toBeUndefined();
    const afterCard = replyStore.read(key);
    expect(afterCard?.finalCard).toBeUndefined();
    expect(afterCard?.finalText).toBeUndefined();
    expect(afterCard?.publishPending).toBeUndefined();
  }, 30_000);
});

describe('ask-broker + createLarkAskCardDispatcher: stop posting attachment and card after cancel', () => {
  it('blocks truncated explicit ask attachment and card when HTTP /api/asks caller disconnects during upload', async () => {
    const appId = 'cli_ask_http_cancel';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_ask_cancelled' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const input: CreateAskInput = {
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_ask_cancel',
      originKind: 'explicit',
      requestId: 'req-http-cancel-1',
      timeoutMs: 60_000,
      questions: [{
        prompt: `${'详细上下文说明'.repeat(4000)}【尾部关键条件】`,
        multiSelect: false,
        options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
      }],
    };

    let finished!: Promise<AskResult>;
    const askServer = createServer(async (req, res) => {
      for await (const _chunk of req) { /* drain POST body */ }
      finished = registerAskForResponse(input, res);
      const result = await finished;
      if (!res.destroyed) res.end(JSON.stringify(result));
    });
    askServer.listen(0, '127.0.0.1');
    await once(askServer, 'listening');
    const askPort = (askServer.address() as { port: number }).port;

    const client = httpRequest({ host: '127.0.0.1', port: askPort, method: 'POST' });
    client.on('error', () => {});
    try {
      client.end('{}');
      await uploadArrived.promise;

      // Real caller cancellation: Ctrl+C / CLI exits → HTTP socket closes.
      client.destroy();
      await vi.waitFor(() => expect(_pendingCount()).toBe(0));
      expect(await finished).toMatchObject({ kind: 'invalidated' });

      // Now let the stalled upload complete.
      releaseUpload.resolve();
      await new Promise(resolve => setTimeout(resolve, 100));

      expect(uploadCalls('files')).toHaveLength(1);
      expect(messagePosts()).toHaveLength(0);
    } finally {
      client.destroy();
      askServer.closeAllConnections();
      await new Promise<void>(resolve => askServer.close(() => resolve()));
    }
  });

  it('blocks truncated permission approval ask attachment and card when invalidated during upload', async () => {
    const appId = 'cli_ask_perm_cancel';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_perm_cancelled' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const controller = new AbortController();
    const askPromise = registerAsk({
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_perm_cancel',
      originKind: 'hook',
      requestId: 'req-perm-cancel',
      timeoutMs: 60_000,
      questions: [{
        prompt: `命令：${'echo safe; '.repeat(4000)}rm -rf /srv/data`,
        multiSelect: false,
        allowCustom: false,
        options: [{ key: 'allow', label: '允许执行' }, { key: 'deny', label: '拒绝' }],
      }],
    }, controller.signal);

    await uploadArrived.promise;
    controller.abort();
    expect(await askPromise).toMatchObject({ kind: 'invalidated' });

    releaseUpload.resolve();
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(uploadCalls('files')).toHaveLength(1);
    expect(messagePosts()).toHaveLength(0);
  });

  it('stops retrying ask attachment on 429 backoff and 230050 invisible-root fallback after cancel', async () => {
    const appId = 'cli_ask_fallback_cancel';
    registerTestBot(appId);
    rememberVisibleThreadMessage(appId, 'om_root', 'om_visible_child');
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const fallbackLookupArrived = createDeferred<void>();
    const releaseFallbackLookup = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root/reply') {
        sendJson(res, 400, { code: 230050, msg: 'message invisible to bot' });
        return;
      }
      if (record.method === 'GET' && record.path === '/open-apis/im/v1/messages/om_visible_child') {
        fallbackLookupArrived.resolve();
        await releaseFallbackLookup.promise;
        sendJson(res, 200, {
          code: 0,
          data: { items: [{ message_id: 'om_visible_child', chat_id: 'oc_chat', root_id: 'om_root', deleted: false }] },
        });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const input: CreateAskInput = {
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_fallback_cancel',
      originKind: 'host_explicit',
      requestId: 'req-fallback-cancel',
      timeoutMs: 60_000,
      questions: [{
        prompt: `${'详细方案说明'.repeat(4000)}`,
        multiSelect: false,
        options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
      }],
    };
    const waiting = registerHostAsk(input);
    await fallbackLookupArrived.promise;

    // Cancel while replyMessage is verifying the invisible-root fallback target.
    invalidateExplicitAsk(input, 'cancelled_during_fallback');
    expect(await waiting).toMatchObject({ kind: 'invalidated' });

    releaseFallbackLookup.resolve();
    await new Promise(resolve => setTimeout(resolve, 100));

    // Only the initial rejected reply to om_root happened; fallback reply to
    // om_visible_child must NOT fire and the card must NOT be posted.
    expect(messagePosts().map(p => p.path)).toEqual(['/open-apis/im/v1/messages/om_root/reply']);
  });

  it('aborts truncated ask upload immediately during 429 retry backoff when cancelled', async () => {
    const appId = 'cli_ask_429_cancel';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const first429 = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        sendJson(res, 429, { code: 99991400, msg: 'rate limited' }, { 'retry-after': '10' });
        first429.resolve();
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const controller = new AbortController();
    const start = Date.now();
    const waiting = registerAsk({
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_ask_429',
      originKind: 'explicit',
      requestId: 'req-ask-429-cancel',
      timeoutMs: 60_000,
      questions: [{
        prompt: `${'超长提问内容'.repeat(4000)}`,
        multiSelect: false,
        options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }],
      }],
    }, controller.signal);

    await first429.promise;
    controller.abort();
    expect(await waiting).toMatchObject({ kind: 'invalidated' });
    await new Promise(resolve => setTimeout(resolve, 100));

    expect(Date.now() - start).toBeLessThan(3_000);
    expect(uploadCalls('files')).toHaveLength(1);
    expect(messagePosts()).toHaveLength(0);
  });

  it('invalidates ask immediately without posting when bot client is replaced during attachment upload', async () => {
    const appId = 'cli_ask_client_swap';
    registerTestBot(appId, 'sec_v1');
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_after_swap' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const waiting = registerAsk({
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_ask_swap',
      originKind: 'explicit',
      requestId: 'req-ask-swap',
      timeoutMs: 60_000,
      questions: [{
        prompt: `${'需要完整附件的确认问题'.repeat(3000)}`,
        multiSelect: false,
        options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
      }],
    });

    await uploadArrived.promise;
    // Bot client replaced mid-upload (e.g. credential rotation / transport reload).
    registerTestBot(appId, 'sec_v2');
    releaseUpload.resolve();

    const settled = await waiting;
    expect(settled).toMatchObject({ kind: 'invalidated', failureCode: 'card_delivery_failed' });
    expect(messagePosts()).toHaveLength(0);
  });

  it('preserves ordinary truncated ask card fallback on permanent Feishu attachment error (negative case)', async () => {
    const appId = 'cli_ask_perm_400_fallback';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        sendJson(res, 400, { code: 99991672, msg: 'no file upload scope' });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const controller = new AbortController();
    const waiting = registerAsk({
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_ask_fallback_ok',
      originKind: 'explicit',
      requestId: 'req-ask-fallback-ok',
      timeoutMs: 60_000,
      questions: [{
        prompt: `${'超长普通提问'.repeat(4000)}`,
        multiSelect: false,
        options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
      }],
    }, controller.signal);

    await vi.waitFor(() => expect(messagePosts().map(p => p.msgType)).toEqual(['interactive']));
    controller.abort();
    expect(await waiting).toMatchObject({ kind: 'invalidated' });
  });

  it('patches already-delivered ask card if caller disconnects while card POST is in flight on the wire', async () => {
    const appId = 'cli_ask_already_sent';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const cardPostArrived = createDeferred<void>();
    const releaseCardPost = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root/reply') {
        cardPostArrived.resolve();
        await releaseCardPost.promise;
        sendJson(res, 200, { code: 0, data: { message_id: 'om_already_sent_card' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const controller = new AbortController();
    const waiting = registerAsk({
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_ask_already_sent',
      originKind: 'explicit',
      requestId: 'req-ask-already-sent',
      timeoutMs: 60_000,
      questions: [{
        prompt: '简短确认问题',
        multiSelect: false,
        options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
      }],
    }, controller.signal);

    await cardPostArrived.promise;
    // Disconnect AFTER the card POST is already on the wire.
    controller.abort();
    expect(await waiting).toMatchObject({ kind: 'invalidated' });

    releaseCardPost.resolve();
    // Already-sent card must NOT be forgotten: onSettle must PATCH it to terminal state.
    await vi.waitFor(() => {
      const patches = requests.filter(
        r => r.method === 'PATCH' && r.path === '/open-apis/im/v1/messages/om_already_sent_card',
      );
      expect(patches).toHaveLength(1);
    });
  });

  it('skips post-card attachment on truncated-oversized ask after cancel while still patching delivered card', async () => {
    const appId = 'cli_ask_post_card_cancel';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const postCardUploadArrived = createDeferred<void>();
    const releasePostCardUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        postCardUploadArrived.resolve();
        await releasePostCardUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_post_card_cancelled' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    // 40 multi-select questions force truncated && !fits so card posts first, then attachment.
    const controller = new AbortController();
    const waiting = registerAsk({
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_post_card_cancel',
      originKind: 'explicit',
      requestId: 'req-post-card-cancel',
      timeoutMs: 60_000,
      bodyMarkdown: '超长固定前置正文内容。'.repeat(2800),
      questions: [{
        prompt: `${'详细说明'.repeat(1200)}`,
        multiSelect: false,
        options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
      }],
    }, controller.signal);

    await postCardUploadArrived.promise;
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive']);

    controller.abort();
    expect(await waiting).toMatchObject({ kind: 'invalidated' });
    releasePostCardUpload.resolve();

    // Card was already sent so onSettle must PATCH it, while the post-card file
    // message must NOT be posted after cancel.
    await vi.waitFor(() => {
      const patches = requests.filter(r => r.method === 'PATCH' && r.path === '/open-apis/im/v1/messages/om_msg_1');
      expect(patches).toHaveLength(1);
    });
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive']);
  });

  it('lets an already-on-the-wire DM / document-origin ask card POST finish and PATCHes it on settle', async () => {
    const appId = 'cli_ask_dm_wire';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());

    const dmPostArrived = createDeferred<void>();
    const releaseDmPost = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages') {
        dmPostArrived.resolve();
        await releaseDmPost.promise;
        sendJson(res, 200, { code: 0, data: { message_id: 'om_dm_already_sent' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const controller = new AbortController();
    const waiting = registerAsk({
      larkAppId: appId,
      chatId: 'doc:file_tok:cmt_1',
      rootMessageId: null,
      sessionId: 'sess_dm_wire',
      originKind: 'explicit',
      requestId: 'req-dm-wire',
      timeoutMs: 60_000,
      answererOpenId: 'ou_doc_author',
      deliveryTarget: {
        kind: 'user_dm',
        openId: 'ou_doc_author',
        fileToken: 'file_tok',
        commentId: 'cmt_1',
      },
      questions: [{
        prompt: '文档评论确认',
        multiSelect: false,
        options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
      }],
    }, controller.signal);

    await dmPostArrived.promise;
    // Caller disconnects while the DM POST is already on the wire.
    controller.abort();
    expect(await waiting).toMatchObject({ kind: 'invalidated' });
    releaseDmPost.resolve();

    // Must NOT cancel the Axios wire socket or orphan the clickable DM card.
    await vi.waitFor(() => {
      const patches = requests.filter(
        r => r.method === 'PATCH' && r.path === '/open-apis/im/v1/messages/om_dm_already_sent',
      );
      expect(patches).toHaveLength(1);
    });
  });

  it('aborts replyCardTarget ask during 429 create/patch backoff and never leaks dispatchAbort or posts uncreated cards on settle', async () => {
    const savedDataDir = config.session.dataDir;
    const rcDataDir = mkdtempSync(join(workDir, 'rc-ask-'));
    config.session.dataDir = rcDataDir;
    try {
      const appId = 'cli_rc_ask_cancel';
      registerTestBot(appId);
      setCanTalkChecker(() => true);
      setCardDispatcher(createLarkAskCardDispatcher());

      const store = new TurnReplyCardStore(rcDataDir);
      const key = { larkAppId: appId, sessionId: 'sess_rc_ask', turnId: 'om_turn_rc_ask' };
      await store.prepare(key, { chatId: 'oc_chat', rootId: 'om_root', mode: 'unified' });

      const first429 = createDeferred<void>();
      customHandler = async (req, res, record) => {
        if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root/reply') {
          sendJson(res, 429, { code: 99991400, msg: 'rate limited' }, { 'retry-after': '10' });
          first429.resolve();
          return;
        }
        defaultRouteHandler(req, res, record);
      };

      const controller = new AbortController();
      const start = Date.now();
      const waiting = registerAsk({
        larkAppId: appId,
        chatId: 'oc_chat',
        rootMessageId: 'om_root',
        sessionId: 'sess_rc_ask',
        originKind: 'explicit',
        requestId: 'req-rc-ask-429',
        timeoutMs: 60_000,
        replyCardTarget: { turnId: 'om_turn_rc_ask' },
        questions: [{
          prompt: '确认继续？',
          multiSelect: false,
          options: [{ key: 'y', label: '确认' }, { key: 'n', label: '取消' }],
        }],
      }, controller.signal);

      await first429.promise;
      controller.abort();
      expect(await waiting).toMatchObject({ kind: 'invalidated' });
      await new Promise(resolve => setTimeout(resolve, 100));

      // Fast abort (no 10s wait, no 800ms sleep), onSettle must NOT mint/replay card,
      // and pendingCreate / asks are rolled back cleanly.
      expect(Date.now() - start).toBeLessThan(3_000);
      expect(messagePosts()).toHaveLength(1);
      const afterRec = store.read(key);
      expect(afterRec?.messageId).toBeUndefined();
      expect(afterRec?.pendingCreate).toBeUndefined();
      expect(afterRec?.asks ?? []).toHaveLength(0);

      // Direct publishReplyCardAsk with an already-existing card + 429 PATCH backoff aborts fast.
      const rcPath = join(store.directory, `${store.id(key)}.json`);
      const seeded = JSON.parse(readFileSync(rcPath, 'utf8'));
      seeded.messageId = 'om_rc_existing_1';
      writeFileSync(rcPath, JSON.stringify(seeded));

      const patch429 = createDeferred<void>();
      customHandler = async (req, res, record) => {
        if (record.method === 'PATCH' && record.path === '/open-apis/im/v1/messages/om_rc_existing_1') {
          sendJson(res, 429, { code: 99991400, msg: 'patch rate limited' }, { 'retry-after': '10' });
          patch429.resolve();
          return;
        }
        defaultRouteHandler(req, res, record);
      };

      const patchAbort = new AbortController();
      let live = true;
      const patchStart = Date.now();
      const patchPromise = publishReplyCardAsk({
        askId: 'ask-rc-patch-429',
        nonce: 'nonce-1',
        larkAppId: appId,
        chatId: 'oc_chat',
        rootMessageId: 'om_root',
        sessionId: 'sess_rc_ask',
        originKind: 'explicit',
        requestId: 'req-rc-patch-429',
        createdAt: Date.now(),
        deadlineAt: Date.now() + 60_000,
        settled: false,
        selections: [[]],
        replyCardTarget: { turnId: 'om_turn_rc_ask' },
        questions: [{
          prompt: '确认 PATCH？',
          multiSelect: false,
          options: [{ key: 'y', label: '确认' }],
        }],
      }, undefined, false, false, () => live, patchAbort.signal);

      await patch429.promise;
      live = false;
      patchAbort.abort();
      await expect(patchPromise).rejects.toMatchObject({ name: 'AskDispatchError', releasedBySettle: true });
      expect(Date.now() - patchStart).toBeLessThan(3_000);
    } finally {
      config.session.dataDir = savedDataDir;
    }
  });

  it('excludes dispatchAbort from ask snapshots and aborts prior dispatch on resumable hook reattach', async () => {
    const appId = 'cli_ask_reattach';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    const persistDir = mkdtempSync(join(workDir, 'ask-persist-'));
    setAskPersistStore(createAskPersistStore(persistDir));

    const signals: AbortSignal[] = [];
    const dispatchedSnapshots: PendingAsk[] = [];
    const blockers = [createDeferred<void>(), createDeferred<void>()];
    setCardDispatcher({
      async send(ask, _isLive, signal) {
        dispatchedSnapshots.push(ask);
        if (signal) signals.push(signal);
        const idx = dispatchedSnapshots.length - 1;
        await blockers[idx]!.promise;
        throw new Error('stalled');
      },
    });

    const input: CreateAskInput = {
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_reattach',
      originKind: 'hook',
      backendSurvivesRestart: true,
      requestId: 'req-reattach-1',
      timeoutMs: 60_000,
      questions: [{
        prompt: '可恢复 hook 确认',
        multiSelect: false,
        options: [{ key: 'allow', label: '允许' }],
      }],
    };

    const c1 = new AbortController();
    const p1 = registerAsk(input, c1.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    const askId = dispatchedSnapshots[0]!.askId;
    expect('dispatchAbort' in dispatchedSnapshots[0]!).toBe(false);
    expect('dispatchAbort' in (getAskSnapshot(askId) ?? {})).toBe(false);

    // Waiter #1 disconnects (ask becomes dormant), then waiter #2 re-attaches.
    c1.abort();
    await p1;
    const p2 = registerAsk(input);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    // Prior dispatch loop's signal must already be aborted on re-dispatch.
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);

    invalidateAll('session closed');
    expect(await p2).toMatchObject({ kind: 'invalidated' });
    expect(signals[1]!.aborted).toBe(true);
    blockers[0]!.resolve();
    blockers[1]!.resolve();
  });

  it('keeps the ask alive and lets the replacement dispatch deliver when a hook reconnects during 429 backoff', async () => {
    const appId = 'cli_ask_reconnect_429';
    registerTestBot(appId);
    setCanTalkChecker(() => true);
    setCardDispatcher(createLarkAskCardDispatcher());
    const persistDir = mkdtempSync(join(workDir, 'ask-reconnect-'));
    setAskPersistStore(createAskPersistStore(persistDir));

    let uploadAttempts = 0;
    const first429 = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadAttempts += 1;
        if (uploadAttempts === 1) {
          sendJson(res, 429, { code: 99991400, msg: 'rate limited' }, { 'retry-after': '10' });
          first429.resolve();
          return;
        }
        sendJson(res, 200, { code: 0, data: { file_key: `file_reconnect_${uploadAttempts}` } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const input: CreateAskInput = {
      larkAppId: appId,
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      sessionId: 'sess_reconnect_429',
      originKind: 'hook',
      backendSurvivesRestart: true,
      requestId: 'req-reconnect-429',
      timeoutMs: 60_000,
      questions: [{
        prompt: `${'超长提问内容'.repeat(4000)}`,
        multiSelect: false,
        options: [{ key: 'y', label: '是' }, { key: 'n', label: '否' }],
      }],
    };

    const c1 = new AbortController();
    const p1 = registerAsk(input, c1.signal);
    await first429.promise;

    // Waiter disconnects (ask becomes dormant), then the same hook re-attaches.
    c1.abort();
    const c2 = new AbortController();
    const p2 = registerAsk(input, c2.signal);

    // The superseded dispatch's abort must not settle the ask or abort the
    // replacement controller: the ask stays pending and no invalidation races.
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(_pendingCount()).toBe(1);
    await expect(Promise.race([
      p2.then(() => 'settled'),
      new Promise(resolve => setTimeout(() => resolve('pending'), 100)),
    ])).resolves.toBe('pending');

    // Replacement dispatch retries the upload and posts the attachment + card.
    await vi.waitFor(() => expect(messagePosts().some(p => p.msgType === 'interactive')).toBe(true), { timeout: 5000 });
    expect(messagePosts().map(p => p.msgType)).toEqual(['file', 'interactive']);
    expect(uploadCalls('files')).toHaveLength(2);

    invalidateAll('test done');
    expect(await p2).toMatchObject({ kind: 'invalidated' });
    await p1.catch(() => undefined);
  });
});

describe('shared uploadFile / uploadImage: abort on client replacement, apiOnly, or signal/beforeWrite', () => {
  it('rejects uploadFile if the bot client is replaced via registerBot while upload is in flight', async () => {
    const appId = 'cli_client_swap_upload';
    registerTestBot(appId, 'sec_old');

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_stale_client' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const uploading = uploadFile(appId, { name: 'doc.txt', bytes: Buffer.from('hello') });
    await uploadArrived.promise;

    // Replace registered bot client while upload is in flight.
    registerTestBot(appId, 'sec_new');
    releaseUpload.resolve();

    await expect(uploading).rejects.toBeInstanceOf(LarkOutboundCancelledError);
  });

  it('aborts uploadFile immediately during 429 retry backoff when signal aborts', async () => {
    const appId = 'cli_upload_429_signal';
    registerTestBot(appId);

    const first429 = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        sendJson(res, 429, { code: 99991400, msg: 'rate limited' }, { 'retry-after': '10' });
        first429.resolve();
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const controller = new AbortController();
    const start = Date.now();
    const uploading = uploadFile(appId, { name: 'doc.txt', bytes: Buffer.from('hello') }, {
      signal: controller.signal,
    });
    await first429.promise;
    controller.abort();

    await expect(uploading).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - start).toBeLessThan(3_000);
    expect(uploadCalls('files')).toHaveLength(1);
  });

  it('rejects uploadImage if reloadBotOpenApiBaseUrl replaces the upload client mid-upload', async () => {
    const appId = 'cli_img_domain_swap';
    registerTestBot(appId);

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/images') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { image_key: 'img_stale_domain' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const uploading = uploadImage(appId, Buffer.from('fake-png-bytes'));
    await uploadArrived.promise;

    // Hot-switching OpenAPI base URL replaces bot.client & bot.uploadClient.
    const switched = reloadBotOpenApiBaseUrl(appId, 'https://other-feishu-domain.test');
    expect(switched).toBe(true);
    releaseUpload.resolve();

    await expect(uploading).rejects.toBeInstanceOf(LarkOutboundCancelledError);
  });

  it('rejects uploadImage with LarkTransportDisabledError if bot switches to apiOnly mid-upload', async () => {
    const appId = 'cli_img_apionly_toggle';
    registerTestBot(appId);

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/images') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { image_key: 'img_apionly' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const uploading = uploadImage(appId, Buffer.from('fake-png-bytes'));
    await uploadArrived.promise;
    getBot(appId).config.apiOnly = true;
    releaseUpload.resolve();

    await expect(uploading).rejects.toBeInstanceOf(LarkTransportDisabledError);
  });

  it('does NOT abort in-flight uploadFile or uploadImage on a transient WebSocket disconnect (negative case)', async () => {
    const appId = 'cli_ws_transient_disconnect';
    const bot = registerTestBot(appId);
    const clientBefore = bot.client;
    const uploadClientBefore = bot.uploadClient;

    const uploadArrived = createDeferred<void>();
    const releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_survived_ws_blip' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const uploading = uploadFile(appId, { name: 'report.txt', bytes: Buffer.from('ws-blip-ok') });
    await uploadArrived.promise;

    // A transient WS disconnect/reconnect refreshes the event socket only —
    // bot.client and bot.uploadClient stay identical and the bot stays enabled.
    expect(getBot(appId).client).toBe(clientBefore);
    expect(getBot(appId).uploadClient).toBe(uploadClientBefore);
    releaseUpload.resolve();

    const fileKey = await uploading;
    expect(fileKey).toBe('file_survived_ws_blip');
    const msgId = await sendMessage(appId, 'oc_chat', JSON.stringify({ file_key: fileKey }), 'file');
    expect(msgId).toBe('om_msg_1');
  });
});

describe('send-liveness guard unit behavior', () => {
  it('classifies bot_disabled, bot_removed, bot_api_only, bot_identity_changed, and session_closed cleanly', async () => {
    const baseBot = {
      larkAppId: 'cli_unit',
      larkAppSecret: 'sec_a',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
    } as any;

    const snapshot = captureCliSendBotSnapshot('cli_unit', {
      loadConfigs: () => [baseBot],
      getConfigPath: () => '/virtual/bots.json',
    });
    expect(snapshot).toBeDefined();

    // 1. Disabled in bots.json
    const disabledGuard = createCliSendLivenessGuard({
      botSnapshot: snapshot,
      deps: {
        loadConfigs: () => [],
        readRawBotEntries: () => [{ larkAppId: 'cli_unit', disabled: true }],
      },
    });
    await expect(disabledGuard()).rejects.toMatchObject({ name: 'LarkOutboundCancelledError', code: 'bot_disabled' });

    // 2. Removed from bots.json
    const removedGuard = createCliSendLivenessGuard({
      botSnapshot: snapshot,
      deps: {
        loadConfigs: () => [],
        readRawBotEntries: () => [{ larkAppId: 'cli_other' }],
      },
    });
    await expect(removedGuard()).rejects.toMatchObject({ name: 'LarkOutboundCancelledError', code: 'bot_removed' });

    // 3. Switched to apiOnly
    const apiOnlyGuard = createCliSendLivenessGuard({
      botSnapshot: snapshot,
      deps: {
        loadConfigs: () => [{ ...baseBot, apiOnly: true }],
      },
    });
    await expect(apiOnlyGuard()).rejects.toMatchObject({ name: 'LarkOutboundCancelledError', code: 'bot_api_only' });

    // 4. Secret / OpenAPI URL changed
    const swappedGuard = createCliSendLivenessGuard({
      botSnapshot: snapshot,
      deps: {
        loadConfigs: () => [{ ...baseBot, larkAppSecret: 'sec_b' }],
      },
    });
    await expect(swappedGuard()).rejects.toMatchObject({ name: 'LarkOutboundCancelledError', code: 'bot_identity_changed' });

    // 5. Session closed
    const closedSessionGuard = createCliSendLivenessGuard({
      botSnapshot: snapshot,
      activeSessions: [{ sessionId: 'sid_1', larkAppId: 'cli_unit' }],
      dataDir: '/virtual/data',
      deps: {
        loadConfigs: () => [baseBot],
        resolveSession: async () => ({
          ok: true,
          source: 'store',
          session: { sessionId: 'sid_1', status: 'closed' } as any,
        }),
      },
    });
    await expect(closedSessionGuard()).rejects.toMatchObject({ name: 'LarkOutboundCancelledError', code: 'session_closed' });

    // 6. Pinned BOTS_CONFIG ENOENT classifies as bot_removed (not bot_identity_changed)
    const enoentGuard = createCliSendLivenessGuard({
      botSnapshot: snapshot,
      deps: {
        loadConfigs: () => { throw Object.assign(new Error('BOTS_CONFIG file not found'), { code: 'ENOENT' }); },
      },
    });
    await expect(enoentGuard()).rejects.toMatchObject({ name: 'LarkOutboundCancelledError', code: 'bot_removed' });

    // 7. Env-pinned / skipped snapshot returns undefined and no-ops
    expect(captureCliSendBotSnapshot('cli_unit', { skip: true, loadConfigs: () => [baseBot] })).toBeUndefined();
  });

  it('aborts internal-task-transport write if bot flips to apiOnly during root verification GET', async () => {
    const appId = 'cli_internal_verify_apionly';
    registerTestBot(appId);
    const provider = createLarkInternalTaskProvider('text');

    const verifyArrived = createDeferred<void>();
    const releaseVerify = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'GET' && record.path === '/open-apis/im/v1/messages/om_root') {
        verifyArrived.resolve();
        await releaseVerify.promise;
        sendJson(res, 200, {
          code: 0,
          data: { items: [{ message_id: 'om_root', chat_id: 'oc_chat', root_id: 'om_root', deleted: false }] },
        });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const writing = provider.write({
      appId,
      chatId: 'oc_chat',
      rootId: 'om_root',
      uuid: 'itw_verify_apionly',
      messageType: 'text',
      content: 'hello',
    });
    await verifyArrived.promise;
    getBot(appId).config.apiOnly = true;
    releaseVerify.resolve();

    await expect(writing).rejects.toBeInstanceOf(LarkTransportDisabledError);
    expect(messagePosts()).toHaveLength(0);
  });
});

describe('PR #6990 follow-up review regressions (all six leads)', () => {
  it('Lead 1: duplicate App-ID rows with trailing unregistrable hosted row binds liveness to the actually registered direct row', async () => {
    const f = createCliSendFixture('cli_lead1_dup_rows');
    const docPath = join(f.root, 'doc.pdf');
    writeFileSync(docPath, 'lead1-payload');

    const unregistrableTrailingHostedRow = {
      larkAppId: f.appId,
      larkAppSecret: '',
      cliId: 'codex',
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test' },
    };
    writeFileSync(f.botsFile, JSON.stringify([
      {
        larkAppId: f.appId,
        larkAppSecret: 'sec_effective_direct',
        cliId: 'codex',
        openApiBaseUrl: FAKE_ORIGIN,
      },
      unregistrableTrailingHostedRow,
    ]));

    // Positive: rotating the effective direct row mid-upload while the
    // unregistrable trailing hosted row stays MUST block the file POST.
    let uploadArrived = createDeferred<void>();
    let releaseUpload = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        uploadArrived.resolve();
        await releaseUpload.promise;
        sendJson(res, 200, { code: 0, data: { file_key: 'file_dup_rot' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const rotatedRun = f.runAsync(['--files', docPath, '--no-mention', '正文先到']);
    await uploadArrived.promise;
    writeFileSync(f.botsFile, JSON.stringify([
      {
        larkAppId: f.appId,
        larkAppSecret: 'sec_rotated_direct',
        cliId: 'codex',
        openApiBaseUrl: FAKE_ORIGIN,
      },
      unregistrableTrailingHostedRow,
    ]));
    releaseUpload.resolve();

    const rotatedResult = await rotatedRun.done;
    expect(rotatedResult.code, rotatedResult.stderr).toBe(0);
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive']);
    const rotatedReceipt = JSON.parse(rotatedResult.stdout.trim().split('\n').at(-1)!);
    expect(rotatedReceipt.failedAttachments).toEqual([docPath]);

    // Positive: removing the effective direct row mid-upload while only the
    // unregistrable trailing row remains MUST also block the file POST.
    requests.length = 0;
    uploadArrived = createDeferred<void>();
    releaseUpload = createDeferred<void>();
    writeFileSync(f.botsFile, JSON.stringify([
      {
        larkAppId: f.appId,
        larkAppSecret: 'sec_effective_direct',
        cliId: 'codex',
        openApiBaseUrl: FAKE_ORIGIN,
      },
      unregistrableTrailingHostedRow,
    ]));

    const removedRun = f.runAsync(['--files', docPath, '--no-mention', '移除有效行']);
    await uploadArrived.promise;
    writeFileSync(f.botsFile, JSON.stringify([unregistrableTrailingHostedRow]));
    releaseUpload.resolve();

    const removedResult = await removedRun.done;
    expect(removedResult.code, removedResult.stderr).toBe(0);
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive']);
    const removedReceipt = JSON.parse(removedResult.stdout.trim().split('\n').at(-1)!);
    expect(removedReceipt.failedAttachments).toEqual([docPath]);

    // Negative: when the effective direct row is unchanged and the trailing
    // unregistrable row stays, the attachment MUST send without false positive.
    requests.length = 0;
    uploadArrived = createDeferred<void>();
    releaseUpload = createDeferred<void>();
    writeFileSync(f.botsFile, JSON.stringify([
      {
        larkAppId: f.appId,
        larkAppSecret: 'sec_effective_direct',
        cliId: 'codex',
        openApiBaseUrl: FAKE_ORIGIN,
      },
      unregistrableTrailingHostedRow,
    ]));

    const okRun = f.runAsync(['--files', docPath, '--no-mention', '未改动有效行']);
    await uploadArrived.promise;
    releaseUpload.resolve();

    const okResult = await okRun.done;
    expect(okResult.code, okResult.stderr).toBe(0);
    expect(messagePosts().map(p => p.msgType)).toEqual(['interactive', 'file']);
    const okReceipt = JSON.parse(okResult.stdout.trim().split('\n').at(-1)!);
    expect(okReceipt.failedAttachments).toBeUndefined();
    expect(okReceipt.attachmentMessageIds).toHaveLength(1);
  }, 30_000);

  it('Lead 2 (CLI files): commit-unknown 500 + bot disable records uncertain with UUID, keeps it out of failedAttachments, and skips unattempted items', async () => {
    const f = createCliSendFixture('cli_lead2_files_uncertain');
    const fileA = join(f.root, 'a.txt');
    const fileB = join(f.root, 'b.txt');
    const fileC = join(f.root, 'c.txt');
    writeFileSync(fileA, 'file-a');
    writeFileSync(fileB, 'file-b');
    writeFileSync(fileC, 'file-c');

    let filePostCalls = 0;
    const secondFilePostFailed = createDeferred<void>();
    const capturedFileUuids: string[] = [];
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        sendJson(res, 200, { code: 0, data: { file_key: `file_k_${uploadCalls('files').length}` } });
        return;
      }
      if (record.method === 'POST' && record.path.startsWith('/open-apis/im/v1/messages') && record.bodyJson?.msg_type === 'file') {
        filePostCalls += 1;
        if (typeof record.bodyJson.uuid === 'string') capturedFileUuids.push(record.bodyJson.uuid);
        if (filePostCalls === 2) {
          // Commit-unknown HTTP 500 code=2200 on file B Attempt #0.
          secondFilePostFailed.resolve();
          sendJson(res, 500, { code: 2200, msg: 'internal server error' });
          return;
        }
      }
      defaultRouteHandler(req, res, record);
    };

    const run = f.runAsync(['--files', fileA, '--files', fileB, '--files', fileC, '--no-mention', '三份文件']);
    await secondFilePostFailed.promise;

    // Disable bot while file B is in gate retry backoff after commit-unknown 500.
    writeFileSync(f.botsFile, JSON.stringify([{
      larkAppId: f.appId,
      larkAppSecret: 'sec_initial',
      cliId: 'codex',
      openApiBaseUrl: FAKE_ORIGIN,
      disabled: true,
    }]));

    const result = await run.done;
    expect(result.code, result.stderr).toBe(0);
    // File C must NEVER upload or post after cancellation.
    expect(uploadCalls('files')).toHaveLength(2);
    expect(filePostCalls).toBe(2);

    const receipt = JSON.parse(result.stdout.trim().split('\n').at(-1)!);
    expect(receipt.success).toBe(true);
    expect(receipt.attachmentMessageIds).toHaveLength(1);
    // File B is UNCERTAIN (with its exact wire UUID) and MUST NOT be in failedAttachments.
    expect(receipt.uncertainAttachments).toEqual([{ path: fileB, uuid: capturedFileUuids[1] }]);
    expect(receipt.failedAttachments).toEqual([fileC]);
    expect(receipt.notAttemptedAttachments).toEqual([fileC]);
    expect(receipt.replyDeliveryId).toBeDefined();

    // Persistent ReplyDeliveryStore preserves unknown + UUID on B and failed on C,
    // and never lets a late { failed: true } downgrade B from unknown to failed.
    const deliveryStore = new ReplyDeliveryStore(f.dataDir);
    const deliveryChatId = receipt.targetChatId ?? 'oc_test';
    const delivery = deliveryStore.read(f.appId, receipt.messageId, deliveryChatId);
    expect(delivery?.attachments).toMatchObject([
      { name: 'a.txt', status: 'sent', messageId: receipt.attachmentMessageIds[0] },
      { name: 'b.txt', status: 'unknown', errorCode: 'attachment_delivery_unknown', uuid: capturedFileUuids[1] },
      { name: 'c.txt', status: 'failed', errorCode: 'attachment_delivery_failed' },
    ]);
    expect(capturedFileUuids[1]).toBe(attachmentDispatchUuid(receipt.replyDeliveryId, 1));
    deliveryStore.record(f.appId, receipt.messageId, deliveryChatId, receipt.replyDeliveryId, 1, { failed: true });
    expect(deliveryStore.read(f.appId, receipt.messageId, deliveryChatId)?.attachments[1]).toMatchObject({
      status: 'unknown',
      errorCode: 'attachment_delivery_unknown',
      uuid: capturedFileUuids[1],
    });
  }, 30_000);

  it('Lead 2 (videos + 429 negative): video commit-unknown 500 + cancel marks uncertain with UUID, while deterministic 429 + cancel stays definitely failed', async () => {
    const appId = 'cli_lead2_videos_and_429';
    registerTestBot(appId);
    const dir = mkdtempSync(join(tmpdir(), 'lead2-video-'));
    const store = new ReplyDeliveryStore(dir);
    try {
      const videoA = join(dir, 'v1.mp4');
      const coverA = join(dir, 'v1.png');
      const videoB = join(dir, 'v2.mp4');
      const coverB = join(dir, 'v2.png');
      writeFileSync(videoA, 'mp4-a');
      writeFileSync(coverA, 'png-a');
      writeFileSync(videoB, 'mp4-b');
      writeFileSync(coverB, 'png-b');

      // Case A: video 1 wire POST returns 500 code=2200, then bot is disabled
      // before Attempt #1 → video 1 is uncertain (with UUID), video 2 is unattempted.
      const deliveryId = store.begin(appId, 'om_main_v', 'oc_chat_v', [
        { path: videoA, type: 'media' },
        { path: videoB, type: 'media' },
      ]);
      let mediaPostCalls = 0;
      const media500 = createDeferred<void>();
      let capturedVideoUuid: string | undefined;
      customHandler = async (req, res, record) => {
        if (record.path === '/open-apis/im/v1/files') {
          sendJson(res, 200, { code: 0, data: { file_key: 'fk_v1' } });
          return;
        }
        if (record.path === '/open-apis/im/v1/images') {
          sendJson(res, 200, { code: 0, data: { image_key: 'ik_v1' } });
          return;
        }
        if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages' && record.bodyJson?.msg_type === 'media') {
          mediaPostCalls += 1;
          capturedVideoUuid = record.bodyJson.uuid as string | undefined;
          media500.resolve();
          sendJson(res, 500, { code: 2200, msg: 'internal error' });
          return;
        }
        defaultRouteHandler(req, res, record);
      };

      let disabled = false;
      const videoPromise = sendVideoAttachments(
        {
          uploadFile,
          uploadImage,
          beforeEffect: () => {
            if (disabled) throw new LarkOutboundCancelledError('bot_disabled', 'bot disabled');
          },
          uuidForIndex: index => attachmentDispatchUuid(deliveryId, index),
          dispatch: (content, msgType, meta) => sendMessage(
            appId,
            'oc_chat_v',
            content,
            msgType,
            meta?.uuid,
            undefined,
            {
              beforeWrite: () => {
                if (disabled) throw new LarkOutboundCancelledError('bot_disabled', 'bot disabled');
              },
              onPossibleCommit: meta?.onPossibleCommit,
            },
          ),
          onResult: (index, outcome) => store.record(appId, 'om_main_v', 'oc_chat_v', deliveryId, index, outcome),
        },
        appId,
        [
          { videoPath: videoA, coverPath: coverA, durationMs: 0 },
          { videoPath: videoB, coverPath: coverB, durationMs: 0 },
        ],
      );
      await media500.promise;
      disabled = true;
      const videoResult = await videoPromise;

      expect(mediaPostCalls).toBe(1);
      expect(uploadCalls('files')).toHaveLength(1);
      expect(uploadCalls('images')).toHaveLength(1);
      expect(videoResult.sent).toEqual([]);
      expect(videoResult.uncertain).toEqual([
        expect.objectContaining({ path: videoA, coverPath: coverA, uuid: capturedVideoUuid }),
      ]);
      expect(videoResult.failed).toEqual([
        expect.objectContaining({ path: videoB, coverPath: coverB, notAttempted: true }),
      ]);
      expect(store.read(appId, 'om_main_v', 'oc_chat_v')?.attachments).toMatchObject([
        { name: 'v1.mp4', status: 'unknown', errorCode: 'attachment_delivery_unknown', uuid: capturedVideoUuid },
        { name: 'v2.mp4', status: 'failed', errorCode: 'attachment_delivery_failed' },
      ]);

      // Case B (Negative): deterministic HTTP 429 on Attempt #0 followed by
      // cancel during backoff MUST classify file A as definitely failed (NOT uncertain).
      requests.length = 0;
      __testOnly_resetLarkGate();
      const fileA = join(dir, 'f1.txt');
      const fileB = join(dir, 'f2.txt');
      writeFileSync(fileA, 'f1');
      writeFileSync(fileB, 'f2');
      const delivery429 = store.begin(appId, 'om_main_429', 'oc_chat_v', [
        { path: fileA, type: 'file' },
        { path: fileB, type: 'file' },
      ]);
      const hit429 = createDeferred<void>();
      customHandler = async (req, res, record) => {
        if (record.path === '/open-apis/im/v1/files') {
          sendJson(res, 200, { code: 0, data: { file_key: 'fk_429' } });
          return;
        }
        if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages') {
          hit429.resolve();
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
          res.end(JSON.stringify({ code: 99991400, msg: 'rate limited' }));
          return;
        }
        defaultRouteHandler(req, res, record);
      };
      let cancelled429 = false;
      const file429Promise = sendFileAttachments(
        {
          uploadFile,
          beforeEffect: () => {
            if (cancelled429) throw new LarkOutboundCancelledError('bot_disabled', 'bot disabled');
          },
          uuidForIndex: index => attachmentDispatchUuid(delivery429, index),
          dispatch: (content, msgType, meta) => sendMessage(
            appId,
            'oc_chat_v',
            content,
            msgType,
            meta?.uuid,
            undefined,
            {
              beforeWrite: () => {
                if (cancelled429) throw new LarkOutboundCancelledError('bot_disabled', 'bot disabled');
              },
              onPossibleCommit: meta?.onPossibleCommit,
            },
          ),
          onResult: (index, outcome) => store.record(appId, 'om_main_429', 'oc_chat_v', delivery429, index, outcome),
        },
        appId,
        [fileA, fileB],
      );
      await hit429.promise;
      cancelled429 = true;
      const file429Result = await file429Promise;

      expect(uploadCalls('files')).toHaveLength(1);
      expect(file429Result.uncertain).toBeUndefined();
      expect(file429Result.failed).toEqual([
        expect.objectContaining({ path: fileA }),
        expect.objectContaining({ path: fileB, notAttempted: true }),
      ]);
      expect(store.read(appId, 'om_main_429', 'oc_chat_v')?.attachments).toMatchObject([
        { name: 'f1.txt', status: 'failed', errorCode: 'attachment_delivery_failed' },
        { name: 'f2.txt', status: 'failed', errorCode: 'attachment_delivery_failed' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('Lead 3: standalone ask card reconciles with the SAME dispatchUuid and PATCHes terminal state after commit-unknown 500 + cancel, without resending on 429 or replaced bot', async () => {
    const appId = 'cli_lead3_standalone';
    registerTestBot(appId);
    setCardDispatcher(createLarkAskCardDispatcher());

    // Positive: Attempt #0 hits 500 code=2200 after server-side commit, then
    // caller cancels during gate backoff → onSettle reconciles with EXACT SAME
    // dispatchUuid (returns deduped om_committed_3) and PATCHes terminal card.
    const postUuids: string[] = [];
    const patchIds: string[] = [];
    const firstPost500 = createDeferred<void>();
    const settledPatchDone = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root_3/reply') {
        const uuid = String(record.bodyJson?.uuid ?? '');
        postUuids.push(uuid);
        if (postUuids.length === 1) {
          firstPost500.resolve();
          sendJson(res, 500, { code: 2200, msg: 'internal error after commit' });
          return;
        }
        // Feishu UUID dedupe returns the originally committed message_id.
        sendJson(res, 200, { code: 0, data: { message_id: 'om_committed_3', chat_id: 'oc_chat_3' } });
        return;
      }
      if (record.method === 'PATCH' && record.path.startsWith('/open-apis/im/v1/messages/')) {
        patchIds.push(record.path.split('/').pop()!);
        settledPatchDone.resolve();
        sendJson(res, 200, { code: 0, data: {} });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const askPromise = registerAsk({
      larkAppId: appId,
      sessionId: 'sess_lead3_pos',
      chatId: 'oc_chat_3',
      rootMessageId: 'om_root_3',
      originKind: 'explicit',
      requestId: 'req-lead3-pos',
      questions: [{ prompt: 'Confirm?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
      timeoutMs: 60_000,
    });
    await firstPost500.promise;
    invalidateAll('caller cancelled during backoff');
    const result = await askPromise;
    expect(result.kind).toBe('invalidated');
    await settledPatchDone.promise;

    expect(postUuids).toHaveLength(2);
    expect(postUuids[1]).toBe(postUuids[0]);
    expect(postUuids[0]).toMatch(/^ask-/);
    expect(patchIds).toEqual(['om_committed_3']);

    // Negative A: deterministic HTTP 429 + cancel MUST NOT reconcile or PATCH.
    resetAskBroker();
    __testOnly_resetLarkGate();
    setCardDispatcher(createLarkAskCardDispatcher());
    const posts429: string[] = [];
    const patches429: string[] = [];
    const first429 = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root_3b/reply') {
        posts429.push(String(record.bodyJson?.uuid ?? ''));
        first429.resolve();
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end(JSON.stringify({ code: 99991400, msg: 'rate limited' }));
        return;
      }
      if (record.method === 'PATCH') {
        patches429.push(record.path);
        sendJson(res, 200, { code: 0, data: {} });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const ask429 = registerAsk({
      larkAppId: appId,
      sessionId: 'sess_lead3_429',
      chatId: 'oc_chat_3',
      rootMessageId: 'om_root_3b',
      originKind: 'explicit',
      requestId: 'req-lead3-429',
      questions: [{ prompt: 'Rate limited?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
      timeoutMs: 60_000,
    });
    await first429.promise;
    invalidateAll('cancelled during 429');
    expect((await ask429).kind).toBe('invalidated');
    await new Promise(r => setTimeout(r, 80));
    expect(posts429).toHaveLength(1);
    expect(patches429).toEqual([]);

    // Negative B: commit-unknown 500 followed by bot client replacement + cancel
    // MUST NOT reconcile through the replaced bot client.
    resetAskBroker();
    __testOnly_resetLarkGate();
    setCardDispatcher(createLarkAskCardDispatcher());
    let postsReplaced = 0;
    const hit500Replaced = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root_3c/reply') {
        postsReplaced += 1;
        hit500Replaced.resolve();
        sendJson(res, 500, { code: 2200, msg: 'internal error' });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const askReplaced = registerAsk({
      larkAppId: appId,
      sessionId: 'sess_lead3_replaced',
      chatId: 'oc_chat_3',
      rootMessageId: 'om_root_3c',
      originKind: 'explicit',
      requestId: 'req-lead3-replaced',
      questions: [{ prompt: 'Replaced bot?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
      timeoutMs: 60_000,
    });
    await hit500Replaced.promise;
    registerTestBot(appId, { larkAppSecret: 'sec_rotated_lead3' });
    invalidateAll('cancelled after bot client replaced');
    expect((await askReplaced).kind).toBe('invalidated');
    await new Promise(r => setTimeout(r, 80));
    expect(postsReplaced).toBe(1);
  }, 30_000);

  it('Lead 4: unified reply-card ask reconciles pendingCreate under the same brc_ UUID and PATCHes terminal state after 500 + cancel, while 429 + cancel stays uncreated', async () => {
    const appId = 'cli_lead4_unified';
    registerTestBot(appId);
    setCardDispatcher(createLarkAskCardDispatcher());
    const dataDir = mkdtempSync(join(tmpdir(), 'lead4-unified-'));
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      const store = new TurnReplyCardStore(dataDir);
      // Positive: initial create returns 500 code=2200 → pendingCreate stays on
      // disk → caller cancels during backoff → onSettle replays pendingCreate
      // with the EXACT SAME brc_ UUID and PATCHes the settled ask result.
      const key500 = { larkAppId: appId, sessionId: 'sess_lead4_500', turnId: 'om_turn_lead4_500' };
      await store.prepare(key500, { chatId: 'oc_chat_4', rootId: 'om_root_4', mode: 'unified' });

      const postUuids500: string[] = [];
      const patchIds500: string[] = [];
      const hit500 = createDeferred<void>();
      const patchDone500 = createDeferred<void>();
      customHandler = async (req, res, record) => {
        if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root_4/reply') {
          postUuids500.push(String(record.bodyJson?.uuid ?? ''));
          if (postUuids500.length === 1) {
            hit500.resolve();
            sendJson(res, 500, { code: 2200, msg: 'internal error after commit' });
            return;
          }
          sendJson(res, 200, { code: 0, data: { message_id: 'om_rc_committed_4', chat_id: 'oc_chat_4' } });
          return;
        }
        if (record.method === 'PATCH' && record.path.startsWith('/open-apis/im/v1/messages/')) {
          patchIds500.push(record.path.split('/').pop()!);
          patchDone500.resolve();
          sendJson(res, 200, { code: 0, data: {} });
          return;
        }
        defaultRouteHandler(req, res, record);
      };

      const ask500 = registerAsk({
        larkAppId: appId,
        sessionId: 'sess_lead4_500',
        chatId: 'oc_chat_4',
        rootMessageId: 'om_root_4',
        originKind: 'explicit',
        requestId: 'req-lead4-500',
        replyCardTarget: { turnId: 'om_turn_lead4_500' },
        questions: [{ prompt: 'Approve unified?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
        timeoutMs: 60_000,
      });
      await hit500.promise;
      invalidateAll('caller cancelled after commit-unknown 500');
      expect((await ask500).kind).toBe('invalidated');
      await patchDone500.promise;

      expect(postUuids500).toHaveLength(2);
      expect(postUuids500[1]).toBe(postUuids500[0]);
      expect(postUuids500[0]).toMatch(/^brc_/);
      expect(patchIds500).toEqual(['om_rc_committed_4']);
      const settledRec = store.read(key500);
      expect(settledRec?.messageId).toBe('om_rc_committed_4');
      expect(settledRec?.pendingCreate).toBeUndefined();
      expect(settledRec?.asks?.map(a => a.result?.kind)).toEqual(['invalidated']);

      // Negative: deterministic HTTP 429 on initial create + synchronous cancel
      // during backoff MUST roll back pendingCreate and send 0 reconcile POSTs / 0 PATCHes.
      resetAskBroker();
      __testOnly_resetLarkGate();
      setCardDispatcher(createLarkAskCardDispatcher());
      const key429 = { larkAppId: appId, sessionId: 'sess_lead4_429', turnId: 'om_turn_lead4_429' };
      await store.prepare(key429, { chatId: 'oc_chat_4', rootId: 'om_root_4b', mode: 'unified' });
      let posts429 = 0;
      let patches429 = 0;
      const hit429 = createDeferred<void>();
      customHandler = async (req, res, record) => {
        if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root_4b/reply') {
          posts429 += 1;
          hit429.resolve();
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
          res.end(JSON.stringify({ code: 99991400, msg: 'rate limited' }));
          return;
        }
        if (record.method === 'PATCH') {
          patches429 += 1;
          sendJson(res, 200, { code: 0, data: {} });
          return;
        }
        defaultRouteHandler(req, res, record);
      };

      const ask429 = registerAsk({
        larkAppId: appId,
        sessionId: 'sess_lead4_429',
        chatId: 'oc_chat_4',
        rootMessageId: 'om_root_4b',
        originKind: 'explicit',
        requestId: 'req-lead4-429',
        replyCardTarget: { turnId: 'om_turn_lead4_429' },
        questions: [{ prompt: 'Rate limited unified?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
        timeoutMs: 60_000,
      });
      await hit429.promise;
      invalidateAll('caller cancelled during 429 backoff');
      expect((await ask429).kind).toBe('invalidated');
      await new Promise(r => setTimeout(r, 120));
      expect(posts429).toBe(1);
      expect(patches429).toBe(0);
      const rec429 = store.read(key429);
      expect(rec429?.messageId).toBeUndefined();
      expect(rec429?.pendingCreate).toBeUndefined();
    } finally {
      config.session.dataDir = prevDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('Lead 5: protectedFinalReceipt returns completed local receipts after abort/client swap/apiOnly and never masks uncertain state behind abort or client_replaced', async () => {
    const appId = 'cli_lead5_protected';
    registerTestBot(appId);
    const dataDir = mkdtempSync(join(tmpdir(), 'lead5-protected-'));
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      const store = new ProtectedResultStore(dataDir);
      const completedCtx = {
        appId,
        pluginId: 'ref-plugin',
        sessionId: 'sess_lead5',
        turnId: 'om_turn_completed',
        ownerUnionId: 'on_owner',
        chatId: 'oc_chat_5',
      };
      store.begin(completedCtx, 'del_completed', 'a'.repeat(64));
      store.update(completedCtx, 'del_completed', {
        status: 'delivered',
        message: { messageId: 'om_completed_local', kind: 'primary' },
      });
      const completedHookCtx = { sessionId: 'sess_lead5', turnId: 'om_turn_completed', protectedFinal: true };

      const abortedCtrl = new AbortController();
      abortedCtrl.abort(new Error('caller cancelled'));

      // 1. Pre-aborted signal on sendMessage & replyMessage returns local receipt with 0 wire calls.
      expect(await sendMessage(appId, 'oc_chat_5', 'body', 'text', 'u1', completedHookCtx, { signal: abortedCtrl.signal }))
        .toBe('om_completed_local');
      expect(await replyMessage(appId, 'om_root_5', 'body', 'text', true, 'u2', completedHookCtx, { signal: abortedCtrl.signal }))
        .toBe('om_completed_local');

      // 2. Client replaced during beforeWrite (when completed in beforeWrite or already completed) still returns receipt.
      const swapCtx = { ...completedCtx, turnId: 'om_turn_swap_before_write' };
      store.begin(swapCtx, 'del_swap', 'b'.repeat(64));
      const swapHookCtx = { sessionId: 'sess_lead5', turnId: 'om_turn_swap_before_write', protectedFinal: true };
      const sendAfterSwap = await sendMessage(appId, 'oc_chat_5', 'body', 'text', 'u3', swapHookCtx, {
        beforeWrite: () => {
          store.update(swapCtx, 'del_swap', {
            status: 'delivered',
            message: { messageId: 'om_completed_in_before_write', kind: 'primary' },
          });
          registerTestBot(appId, { larkAppSecret: 'sec_swapped_5' });
        },
      });
      expect(sendAfterSwap).toBe('om_completed_in_before_write');

      const replyAfterSwap = await replyMessage(appId, 'om_root_5', 'body', 'text', true, 'u4', completedHookCtx, {
        beforeWrite: () => {
          registerTestBot(appId, { larkAppSecret: 'sec_swapped_5b' });
        },
      });
      expect(replyAfterSwap).toBe('om_completed_local');

      // 3. Already-completed receipt returns even if bot flipped apiOnly.
      getBot(appId).config.apiOnly = true;
      expect(await sendMessage(appId, 'oc_chat_5', 'body', 'text', 'u5', completedHookCtx)).toBe('om_completed_local');
      getBot(appId).config.apiOnly = false;

      // 4. Negative: UNCERTAIN protected final MUST surface 'protected_final_delivery_uncertain'
      //    instead of being masked by AbortError or client_replaced.
      const uncertainCtx = { ...completedCtx, turnId: 'om_turn_uncertain' };
      store.begin(uncertainCtx, 'del_uncertain', 'c'.repeat(64));
      store.update(uncertainCtx, 'del_uncertain', { status: 'unknown' });
      const uncertainHookCtx = { sessionId: 'sess_lead5', turnId: 'om_turn_uncertain', protectedFinal: true };

      await expect(sendMessage(appId, 'oc_chat_5', 'body', 'text', 'u6', uncertainHookCtx, { signal: abortedCtrl.signal }))
        .rejects.toThrow('protected_final_delivery_uncertain');
      await expect(replyMessage(appId, 'om_root_5', 'body', 'text', true, 'u7', uncertainHookCtx, { signal: abortedCtrl.signal }))
        .rejects.toThrow('protected_final_delivery_uncertain');
      await expect(sendMessage(appId, 'oc_chat_5', 'body', 'text', 'u8', uncertainHookCtx, {
        beforeWrite: () => { registerTestBot(appId, { larkAppSecret: 'sec_swapped_uncertain' }); },
      })).rejects.toThrow('protected_final_delivery_uncertain');
      await expect(replyMessage(appId, 'om_root_5', 'body', 'text', true, 'u9', uncertainHookCtx, {
        beforeWrite: () => { registerTestBot(appId, { larkAppSecret: 'sec_swapped_uncertain_reply' }); },
      })).rejects.toThrow('protected_final_delivery_uncertain');

      // 5. Negative: fresh non-completed protected final STILL cancels on aborted signal / client swap.
      const freshHookCtx = { sessionId: 'sess_lead5', turnId: 'om_turn_fresh', protectedFinal: true };
      await expect(sendMessage(appId, 'oc_chat_5', 'body', 'text', 'u10', freshHookCtx, { signal: abortedCtrl.signal }))
        .rejects.toThrow('caller cancelled');
      await expect(sendMessage(appId, 'oc_chat_5', 'body', 'text', 'u11', freshHookCtx, {
        beforeWrite: () => { registerTestBot(appId, { larkAppSecret: 'sec_swapped_fresh' }); },
      })).rejects.toMatchObject({ name: 'LarkOutboundCancelledError', code: 'client_replaced' });

      expect(requests).toHaveLength(0);
    } finally {
      config.session.dataDir = prevDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('Lead 6: real loadBotConfigs() transient JSON parse failure retries briefly and recovers, while persistent JSON corruption or invalid schema fails closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lead6-json-retry-'));
    const botsFile = join(dir, 'bots.json');
    const prevBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = botsFile;
    try {
      const validPayload = JSON.stringify([{
        larkAppId: 'cli_lead6_real_loader',
        larkAppSecret: 'sec_lead6',
        cliId: 'codex',
        openApiBaseUrl: FAKE_ORIGIN,
      }]);
      writeFileSync(botsFile, validPayload);

      const snapshot = captureCliSendBotSnapshot('cli_lead6_real_loader', { loadConfigs: loadBotConfigs });
      expect(snapshot).toBeDefined();

      // Positive: transient truncated JSON on read #1, valid JSON restored before retry #2.
      writeFileSync(botsFile, '[{"larkAppId": "cli_lead6_real_loader",');
      let transientCalls = 0;
      const transientGuard = createCliSendLivenessGuard({
        botSnapshot: snapshot,
        deps: {
          loadConfigs: () => {
            transientCalls += 1;
            try {
              return loadBotConfigs();
            } catch (err) {
              if (transientCalls === 1) writeFileSync(botsFile, validPayload);
              throw err;
            }
          },
        },
      });
      await expect(transientGuard()).resolves.toBeUndefined();
      expect(transientCalls).toBe(2);

      // Negative A: persistent invalid JSON across all bounded retries fails closed.
      writeFileSync(botsFile, '{"broken":');
      let persistentCalls = 0;
      const persistentGuard = createCliSendLivenessGuard({
        botSnapshot: snapshot,
        deps: {
          loadConfigs: () => {
            persistentCalls += 1;
            return loadBotConfigs();
          },
        },
      });
      await expect(persistentGuard()).rejects.toMatchObject({
        name: 'LarkOutboundCancelledError',
        code: 'bot_identity_changed',
      });
      expect(persistentCalls).toBe(3);

      // Negative B: valid JSON with invalid schema fails closed immediately (0 retries).
      writeFileSync(botsFile, JSON.stringify([{ badField: true }]));
      let schemaCalls = 0;
      const schemaGuard = createCliSendLivenessGuard({
        botSnapshot: snapshot,
        deps: {
          loadConfigs: () => {
            schemaCalls += 1;
            return loadBotConfigs();
          },
        },
      });
      await expect(schemaGuard()).rejects.toMatchObject({
        name: 'LarkOutboundCancelledError',
        code: 'bot_identity_changed',
      });
      expect(schemaCalls).toBe(1);
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Adversarial hardening: pure-video primary preserves TurnSendLedger bts_ UUID across retries and stops multi-video send on commit-unknown primary', async () => {
    const f = createCliSendFixture('cli_adv_pure_video');
    const v0 = join(f.root, 'v0.mp4');
    const c0 = join(f.root, 'c0.png');
    const v1 = join(f.root, 'v1.mp4');
    const c1 = join(f.root, 'c1.png');
    writeFileSync(v0, 'mp4-0');
    writeFileSync(c0, 'png-0');
    writeFileSync(v1, 'mp4-1');
    writeFileSync(c1, 'png-1');

    const ledger = new TurnSendLedger(f.dataDir);
    ledger.enableHandoffFence({ larkAppId: f.appId, sessionId: f.sessionId, turnId: f.turnId }, false);

    const mediaUuids: string[] = [];
    let mediaPosts = 0;
    customHandler = async (req, res, record) => {
      if (record.path === '/open-apis/im/v1/files') {
        sendJson(res, 200, { code: 0, data: { file_key: `fk_${uploadCalls('files').length}` } });
        return;
      }
      if (record.path === '/open-apis/im/v1/images') {
        sendJson(res, 200, { code: 0, data: { image_key: `ik_${uploadCalls('images').length}` } });
        return;
      }
      if (record.method === 'POST' && record.path.startsWith('/open-apis/im/v1/messages') && record.bodyJson?.msg_type === 'media') {
        mediaPosts += 1;
        mediaUuids.push(String(record.bodyJson.uuid ?? ''));
        if (mediaPosts === 1) {
          sendJson(res, 500, { code: 2200, msg: 'internal server error' });
          return;
        }
        sendJson(res, 200, { code: 0, data: { message_id: `om_vid_${mediaPosts}`, chat_id: 'oc_test' } });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    // Run 1: multi-video pure-video final where v0 hits commit-unknown 500 with
    // gate retries disabled → must exit non-zero, NEVER dispatch v1 or promote v1.
    const run1 = await f.runAsync(
      ['--response-kind', 'final', '--videos', v0, '--video-covers', c0, '--videos', v1, '--video-covers', c1, '--no-mention'],
      { BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS: '0' },
    ).done;
    expect(run1.code).not.toBe(0);
    expect(mediaPosts).toBe(1);
    expect(uploadCalls('files')).toHaveLength(1);
    expect(mediaUuids[0]).toMatch(/^bts_/);

    // Run 2: retrying the exact same pure-video final command MUST reuse the exact same TurnSendLedger bts_ UUID!
    const run2 = await f.runAsync(
      ['--response-kind', 'final', '--videos', v0, '--video-covers', c0, '--videos', v1, '--video-covers', c1, '--no-mention'],
      { BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS: '0' },
    ).done;
    expect(run2.code, run2.stderr).toBe(0);
    expect(mediaPosts).toBe(3);
    expect(mediaUuids[1]).toBe(mediaUuids[0]);
    expect(mediaUuids[2]).toMatch(/^bra_/);
  }, 30_000);

  it('Adversarial hardening: standalone ask does not duplicate reconcile POST/PATCH when a slow in-flight Attempt #2 returns 500 after onSettle #1', async () => {
    const appId = 'cli_adv_dup_reconcile';
    registerTestBot(appId);
    setCardDispatcher(createLarkAskCardDispatcher());

    let replyCount = 0;
    let patchCount = 0;
    const secondAttemptInFlight = createDeferred<void>();
    const releaseSecondAttempt = createDeferred<void>();
    const firstPatchDone = createDeferred<void>();

    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root_adv3/reply') {
        replyCount += 1;
        if (replyCount === 1) {
          sendJson(res, 500, { code: 2200, msg: 'attempt 1 unknown' });
          return;
        }
        if (replyCount === 2) {
          secondAttemptInFlight.resolve();
          await releaseSecondAttempt.promise;
          sendJson(res, 500, { code: 2200, msg: 'late attempt 2 500' });
          return;
        }
        sendJson(res, 200, { code: 0, data: { message_id: 'om_adv3_committed', chat_id: 'oc_adv3' } });
        return;
      }
      if (record.method === 'PATCH' && record.path === '/open-apis/im/v1/messages/om_adv3_committed') {
        patchCount += 1;
        firstPatchDone.resolve();
        sendJson(res, 200, { code: 0, data: {} });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    const askPromise = registerAsk({
      larkAppId: appId,
      sessionId: 'sess_adv3',
      chatId: 'oc_adv3',
      rootMessageId: 'om_root_adv3',
      originKind: 'explicit',
      requestId: 'req-adv3-dup',
      questions: [{ prompt: 'Confirm?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
      timeoutMs: 60_000,
    });

    await secondAttemptInFlight.promise;
    invalidateAll('cancelled while attempt 2 in flight');
    expect((await askPromise).kind).toBe('invalidated');
    await firstPatchDone.promise;
    expect(replyCount).toBe(3);
    expect(patchCount).toBe(1);

    // Now release the slow Attempt #2 HTTP 500: must NOT trigger a duplicate reconcile POST or PATCH!
    releaseSecondAttempt.resolve();
    await new Promise(r => setTimeout(r, 100));
    expect(replyCount).toBe(3);
    expect(patchCount).toBe(1);
  }, 30_000);

  it('Adversarial hardening: GET 500 during invisible-root fallback never counts as a committed POST, apiOnly surfaces uncertain protected final, unified ask rolls back on apiOnly, and canRegisterBotConfig matches registerBot', async () => {
    const appId = 'cli_adv_misc';
    registerTestBot(appId);
    rememberVisibleThreadMessage(appId, 'om_invis_root', 'om_visible_child');

    // 1. 230050 invisible-root POST + GET 500 fallback + cancel: NOT uncertain, NO spurious reconcile POST.
    let postHits = 0;
    let getHits = 0;
    const get500Arrived = createDeferred<void>();
    customHandler = async (req, res, record) => {
      if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_invis_root/reply') {
        postHits += 1;
        sendJson(res, 400, { code: 230050, msg: 'invisible root' });
        return;
      }
      if (record.method === 'GET' && record.path === '/open-apis/im/v1/messages/om_visible_child') {
        getHits += 1;
        get500Arrived.resolve();
        sendJson(res, 500, { code: 2200, msg: 'get lookup 500' });
        return;
      }
      defaultRouteHandler(req, res, record);
    };

    setCardDispatcher(createLarkAskCardDispatcher());
    const invisAsk = registerAsk({
      larkAppId: appId,
      sessionId: 'sess_invis',
      chatId: 'oc_invis',
      rootMessageId: 'om_invis_root',
      originKind: 'explicit',
      requestId: 'req-invis-get500',
      questions: [{ prompt: 'Invisible root?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
      timeoutMs: 60_000,
    });
    await get500Arrived.promise;
    invalidateAll('cancelled during fallback GET backoff');
    expect((await invisAsk).kind).toBe('invalidated');
    await new Promise(r => setTimeout(r, 80));
    expect(postHits).toBe(1);
    expect(getHits).toBe(1);

    // 2. apiOnly: true + uncertain ProtectedResultStore surfaces protected_final_delivery_uncertain (not LarkTransportDisabledError).
    const dataDir = mkdtempSync(join(tmpdir(), 'adv-misc-'));
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      const store = new ProtectedResultStore(dataDir);
      const ctx = {
        appId,
        pluginId: 'ref-plugin',
        sessionId: 'sess_adv_api_only',
        turnId: 'om_turn_adv_uncertain',
        ownerUnionId: 'on_owner',
        chatId: 'oc_adv',
      };
      store.begin(ctx, 'del_adv_u', 'd'.repeat(64));
      store.update(ctx, 'del_adv_u', { status: 'unknown' });
      const hookCtx = { sessionId: 'sess_adv_api_only', turnId: 'om_turn_adv_uncertain', protectedFinal: true };
      getBot(appId).config.apiOnly = true;
      await expect(sendMessage(appId, 'oc_adv', 'body', 'text', 'u_adv1', hookCtx))
        .rejects.toThrow('protected_final_delivery_uncertain');
      await expect(replyMessage(appId, 'om_root_adv', 'body', 'text', true, 'u_adv2', hookCtx))
        .rejects.toThrow('protected_final_delivery_uncertain');
      getBot(appId).config.apiOnly = false;

      // 3. Unified reply-card Ask flips apiOnly=true during 429 backoff → rolls back pendingCreate quickly with 0 retry waste.
      __testOnly_resetLarkGate();
      const rcStore = new TurnReplyCardStore(dataDir);
      const rcKey = { larkAppId: appId, sessionId: 'sess_adv_rc', turnId: 'om_turn_adv_rc' };
      await rcStore.prepare(rcKey, { chatId: 'oc_adv', rootId: 'om_root_adv_rc', mode: 'unified' });
      const rc429 = createDeferred<void>();
      customHandler = async (req, res, record) => {
        if (record.method === 'POST' && record.path === '/open-apis/im/v1/messages/om_root_adv_rc/reply') {
          rc429.resolve();
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
          res.end(JSON.stringify({ code: 99991400, msg: 'rate limited' }));
          return;
        }
        defaultRouteHandler(req, res, record);
      };
      const startMs = Date.now();
      const pubPromise = publishReplyCardAsk({
        askId: 'ask-adv-apionly',
        nonce: 'nonce-adv',
        larkAppId: appId,
        chatId: 'oc_adv',
        rootMessageId: 'om_root_adv_rc',
        sessionId: 'sess_adv_rc',
        originKind: 'explicit',
        requestId: 'req-adv-apionly',
        createdAt: Date.now(),
        deadlineAt: Date.now() + 60_000,
        settled: false,
        selections: [[]],
        replyCardTarget: { turnId: 'om_turn_adv_rc' },
        questions: [{ prompt: 'apiOnly test?', options: [{ key: 'y', label: 'Yes' }], multiSelect: false }],
      });
      await rc429.promise;
      getBot(appId).config.apiOnly = true;
      await expect(pubPromise).rejects.toMatchObject({ name: 'AskDispatchError', retryable: false });
      expect(Date.now() - startMs).toBeLessThan(2_500);
      expect(rcStore.read(rcKey)?.pendingCreate).toBeUndefined();
      getBot(appId).config.apiOnly = false;
    } finally {
      config.session.dataDir = prevDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }

    // 4. canRegisterBotConfig rejects empty direct secret and relative hosted credentialRef just like registerBot.
    expect(canRegisterBotConfig({
      larkAppId: 'cli_empty_sec',
      larkAppSecret: '',
      cliId: 'codex',
    })).toBe(false);
    expect(canRegisterBotConfig({
      larkAppId: 'cli_rel_hosted',
      larkAppSecret: '',
      cliId: 'codex',
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef: 'relative/cred.json' },
    })).toBe(false);
    expect(canRegisterBotConfig({
      larkAppId: 'cli_valid_direct',
      larkAppSecret: 'sec_ok',
      cliId: 'codex',
    })).toBe(true);
  }, 30_000);
});
