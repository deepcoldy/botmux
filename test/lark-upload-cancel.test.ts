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
  getBot,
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
