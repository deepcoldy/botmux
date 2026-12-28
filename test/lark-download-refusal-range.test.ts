/**
 * Real-SDK HTTP integration tests for initial `234037` (size limit) followed by
 * App Token Range transfer encountering Feishu policy refusals (`234009` external
 * group / `234038` confidential or restricted mode), plus negative controls.
 *
 * Drives REAL `downloadMessageResource` -> REAL `downloadResourceWithRange` ->
 * REAL `@larksuiteoapi/node-sdk` Client -> local synthetic Feishu HTTP server,
 * plus REAL `downloadResources` and REAL strict `readQuotedMessages`
 * (`BOTMUX_STRICT_ATTACHMENTS_ROOT=1`).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@larksuiteoapi/node-sdk';

const mocks = vi.hoisted(() => ({
  client: null as any,
  userTokenWithScopes: vi.fn(async () => null),
  openApiBaseUrl: '',
}));

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => mocks.client,
  getBotUploadClient: vi.fn(),
  getAllBots: () => [],
  loadBotConfigs: () => [],
  getBot: () => ({
    config: {
      larkAppId: 'cli_range_refusal',
      larkAppSecret: 'test-only',
      apiOnly: false,
      brand: 'feishu',
      openApiBaseUrl: mocks.openApiBaseUrl,
    },
  }),
  formatLarkError: String,
  LarkTransportDisabledError: class extends Error {},
  LARK_REQUEST_TIMEOUT_MS: 10_000,
}));

vi.mock('../src/utils/user-token.js', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    resolveUserToken: vi.fn(async () => null),
    resolveUserTokenWithScopes: (...args: any[]) => mocks.userTokenWithScopes(...args),
  };
});

import { config } from '../src/config.js';
import { downloadMessageResource, getMessageDetail } from '../src/im/lark/client.js';
import { ResourceDownloadRefusedError } from '../src/im/lark/lark-errors.js';
import { ResourceTooLargeError } from '../src/im/lark/resource-range-download.js';
import { downloadResources } from '../src/core/session-manager.js';
import { readQuotedMessages } from '../src/cli/quoted-read.js';

const APP = 'cli_range_refusal';
const CHAT = 'oc_range_refusal_chat';
const PNG_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const VALID_LARGE_BYTES = Buffer.from('synthetic-range-ok-payload-0123456789');

const dirs: string[] = [];
const stopServers: Array<() => Promise<void>> = [];

async function makeTempDir(prefix = 'botmux-range-refusal-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

type RequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  info: { url: URL; range?: string; fileKey?: string; messageId?: string },
) => void;

async function startFixtureServer(onRequest: RequestHandler): Promise<{
  baseUrl: string;
  requests: Array<{ path: string; range?: string }>;
}> {
  const requests: Array<{ path: string; range?: string }> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-range-refusal', expire: 7200 }));
      return;
    }
    const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
    requests.push({ path: url.pathname, ...(range ? { range } : {}) });
    const match = url.pathname.match(/\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/);
    onRequest(req, res, {
      url,
      range,
      messageId: match ? decodeURIComponent(match[1]!) : undefined,
      fileKey: match ? decodeURIComponent(match[2]!) : undefined,
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  mocks.openApiBaseUrl = baseUrl;
  const noop = () => {};
  mocks.client = new Client({
    appId: APP,
    appSecret: 'test-only',
    domain: baseUrl,
    disableTokenCache: true,
    logger: { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop },
  });
  stopServers.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { baseUrl, requests };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.userTokenWithScopes.mockResolvedValue(null);
  delete process.env.BOTMUX_STRICT_ATTACHMENTS_ROOT;
  delete process.env.BOTMUX_ATTACHMENTS_ROOT;
});

afterEach(async () => {
  delete process.env.BOTMUX_STRICT_ATTACHMENTS_ROOT;
  delete process.env.BOTMUX_ATTACHMENTS_ROOT;
  await Promise.all(stopServers.splice(0).map(stop => stop()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('234037 -> App Token Range policy refusals (234009 / 234038)', () => {
  it.each([
    {
      code: 234009,
      status: 400,
      reason: 'external_group' as const,
      secretBody: 'SENSITIVE_EXT_RANGE_BODY_LEAK_TOKEN',
    },
    {
      code: 234038,
      status: 403,
      reason: 'restricted' as const,
      secretBody: 'SENSITIVE_CONF_RANGE_BODY_LEAK_TOKEN',
    },
  ])(
    'classifies Range 1-byte probe HTTP $status code $code after 234037 as ResourceDownloadRefusedError without User Token fallback or temp leakage',
    async ({ code, status, reason, secretBody }) => {
      const dir = await makeTempDir();
      const savePath = join(dir, 'secret_doc_name.pdf');
      const { requests } = await startFixtureServer((_req, res, { range }) => {
        if (!range) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 234037, msg: 'file size exceeds limit' }));
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code, msg: secretBody }));
      });

      const err = await downloadMessageResource(
        APP,
        'om_range_probe',
        'file_secret_key_probe',
        'file',
        savePath,
        'ou_sender',
      ).catch(e => e);

      expect(err).toBeInstanceOf(ResourceDownloadRefusedError);
      expect(err.reason).toBe(reason);
      expect(err.code).toBe(code);
      expect(err.message).not.toContain(secretBody);
      expect(err.message).not.toContain('file_secret_key_probe');
      expect(err.message).not.toContain('secret_doc_name');
      expect(mocks.userTokenWithScopes).not.toHaveBeenCalled();
      expect(requests.map(r => r.range ?? 'plain')).toEqual(['plain', 'bytes=0-0']);
      expect(await readdir(dir)).toEqual([]);
    },
  );

  it('classifies mid-chunk Range 234038 after successful 1-byte probe, does not retry 400, preserves existing file, and leaves no temp file', async () => {
    const dir = await makeTempDir();
    const savePath = join(dir, 'existing.bin');
    await writeFile(savePath, 'keep-existing-file');
    const { requests } = await startFixtureServer((_req, res, { range }) => {
      if (!range) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234037, msg: 'file size exceeds limit' }));
        return;
      }
      if (range === 'bytes=0-0') {
        res.writeHead(206, { 'content-range': 'bytes 0-0/16' });
        res.end(Buffer.from('A'));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 234038, msg: 'MID_CHUNK_SECRET_BODY_DO_NOT_LEAK' }));
    });

    const err = await downloadMessageResource(
      APP,
      'om_range_chunk',
      'file_secret_key_chunk',
      'file',
      savePath,
      'ou_sender',
    ).catch(e => e);

    expect(err).toBeInstanceOf(ResourceDownloadRefusedError);
    expect(err.reason).toBe('restricted');
    expect(err.code).toBe(234038);
    expect(err.message).not.toContain('MID_CHUNK_SECRET_BODY_DO_NOT_LEAK');
    expect(mocks.userTokenWithScopes).not.toHaveBeenCalled();
    expect(requests.map(r => r.range ?? 'plain')).toEqual(['plain', 'bytes=0-0', 'bytes=0-15']);
    expect(await readFile(savePath, 'utf8')).toBe('keep-existing-file');
    expect(await readdir(dir)).toEqual(['existing.bin']);
  });

  it('preserves readable text, valid sibling attachment (ordinal n=2), and sanitized refusal across downloadResources and strict readQuotedMessages', async () => {
    const strictRoot = join(config.session.dataDir, `strict-range-${process.pid}-${Date.now()}`);
    await mkdir(strictRoot, { recursive: true });
    dirs.push(strictRoot);
    process.env.BOTMUX_ATTACHMENTS_ROOT = strictRoot;
    process.env.BOTMUX_STRICT_ATTACHMENTS_ROOT = '1';

    await startFixtureServer((_req, res, { url, range, fileKey }) => {
      if (url.pathname === '/open-apis/im/v1/messages/om_quoted_range_mix') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [{
              message_id: 'om_quoted_range_mix',
              chat_id: CHAT,
              msg_type: 'post',
              create_time: '1700000000000',
              sender: { id: 'ou_sender', sender_type: 'user' },
              body: {
                content: JSON.stringify({
                  zh_cn: {
                    title: '',
                    content: [
                      [{ tag: 'text', text: '严格模式Range拒绝可读正文：先依据文字与公开附件分析' }],
                      [{ tag: 'img', image_key: 'img_range_234038_secret' }],
                      [{ tag: 'img', image_key: 'img_sibling_ok' }],
                    ],
                  },
                }),
              },
            }],
          },
        }));
        return;
      }
      if (fileKey === 'img_range_234038_secret') {
        if (!range) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 234037, msg: 'file size exceeds limit' }));
          return;
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234038, msg: 'STRICT_QUOTED_SECRET_BODY_42' }));
        return;
      }
      if (fileKey === 'img_sibling_ok') {
        res.writeHead(200, { 'content-type': 'image/gif' });
        res.end(PNG_BYTES);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    // 1) downloadResources directly
    const dl = await downloadResources(APP, 'om_quoted_range_mix', [
      { type: 'image', key: 'img_range_234038_secret', name: 'confidential-board-deck.png' },
      { type: 'image', key: 'img_sibling_ok', name: 'public-chart.png' },
    ], 'ou_sender');
    expect(dl.needLogin).toBe(false);
    expect(dl.refusals).toEqual([{ type: 'image', index: 1, reason: 'restricted', code: 234038 }]);
    expect(dl.attachments).toHaveLength(1);
    expect(dl.attachments[0]!.index).toBe(2);

    // 2) strict readQuotedMessages
    const quoted = await readQuotedMessages(
      APP,
      { messageIds: ['om_quoted_range_mix'], download: true, batch: false, raw: false },
      {
        getMessageDetail,
        expandMergeForward: async () => [],
        resolveMergedCard: async () => '',
        downloadResources: (appId, msgId, res) => downloadResources(appId, msgId, res),
        decorate: async m => m,
      },
    );
    expect(quoted.messages).toHaveLength(1);
    const msg = quoted.messages[0] as any;
    expect(msg.content).toContain('严格模式Range拒绝可读正文');
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments![0]!.index).toBe(2);
    expect(msg.attachmentRefusals).toEqual([{ type: 'image', index: 1, reason: 'restricted', code: 234038 }]);
    const serialized = JSON.stringify(quoted);
    expect(serialized).not.toContain('STRICT_QUOTED_SECRET_BODY_42');
    expect(JSON.stringify(msg.attachmentRefusals)).not.toContain('img_range_234038_secret');
  });

  it('negative controls: preserves 503 retries & strict fail-closed, 234003 plain error, ResourceTooLargeError, valid 206 Range download, and symlink guard', async () => {
    const dir = await makeTempDir();
    let range503Count = 0;

    await startFixtureServer((_req, res, { url, range, fileKey }) => {
      if (url.pathname === '/open-apis/im/v1/messages/om_quoted_range_503') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 0,
          data: {
            items: [{
              message_id: 'om_quoted_range_503',
              chat_id: CHAT,
              msg_type: 'image',
              create_time: '1700000000000',
              sender: { id: 'ou_sender', sender_type: 'user' },
              body: { content: JSON.stringify({ image_key: 'img_range_503' }) },
            }],
          },
        }));
        return;
      }
      if (!range) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234037, msg: 'file size exceeds limit' }));
        return;
      }
      if (fileKey === 'img_range_503') {
        if (range === 'bytes=0-0') {
          res.writeHead(206, { 'content-range': 'bytes 0-0/8' });
          res.end(Buffer.from('X'));
          return;
        }
        range503Count += 1;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 99991500, msg: 'service unavailable' }));
        return;
      }
      if (fileKey === 'file_range_234003') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234003, msg: 'File not in msg.' }));
        return;
      }
      if (fileKey === 'file_range_too_large') {
        res.writeHead(206, { 'content-range': 'bytes 0-0/2048' });
        res.end(Buffer.from('L'));
        return;
      }
      if (fileKey === 'file_range_ok') {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        const start = Number(m![1]);
        const end = Number(m![2]);
        res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${VALID_LARGE_BYTES.length}` });
        res.end(VALID_LARGE_BYTES.subarray(start, end + 1));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    // A) 234037 -> Range 503 retries data chunk and rejects as non-refusal error
    const err503 = await downloadMessageResource(
      APP, 'om_neg', 'img_range_503', 'image', join(dir, 'f503.png'), 'ou_sender',
    ).catch(e => e);
    expect(err503).toBeInstanceOf(Error);
    expect(err503).not.toBeInstanceOf(ResourceDownloadRefusedError);
    expect(range503Count).toBe(3);

    // Strict quoted-read still fails closed on 234037 -> Range 503
    const strictRoot = join(config.session.dataDir, `strict-range-neg-${process.pid}-${Date.now()}`);
    await mkdir(strictRoot, { recursive: true });
    dirs.push(strictRoot);
    process.env.BOTMUX_ATTACHMENTS_ROOT = strictRoot;
    process.env.BOTMUX_STRICT_ATTACHMENTS_ROOT = '1';
    await expect(readQuotedMessages(
      APP,
      { messageIds: ['om_quoted_range_503'], download: true, batch: false, raw: false },
      {
        getMessageDetail,
        expandMergeForward: async () => [],
        resolveMergedCard: async () => '',
        downloadResources: (appId, msgId, res) => downloadResources(appId, msgId, res),
        decorate: async m => m,
      },
    )).rejects.toThrow();
    delete process.env.BOTMUX_STRICT_ATTACHMENTS_ROOT;
    delete process.env.BOTMUX_ATTACHMENTS_ROOT;

    // B) 234037 -> Range 234003 is NOT misclassified as policy refusal
    const err234003 = await downloadMessageResource(
      APP, 'om_neg', 'file_range_234003', 'file', join(dir, 'f234003.bin'), 'ou_sender',
    ).catch(e => e);
    expect(err234003).toBeInstanceOf(Error);
    expect(err234003).not.toBeInstanceOf(ResourceDownloadRefusedError);

    // C) 234037 -> Range maxBytes limit still throws ResourceTooLargeError
    const errLarge = await downloadMessageResource(
      APP, 'om_neg', 'file_range_too_large', 'file', join(dir, 'flarge.bin'), 'ou_sender',
      { maxBytes: 100 },
    ).catch(e => e);
    expect(errLarge).toBeInstanceOf(ResourceTooLargeError);
    expect(errLarge).not.toBeInstanceOf(ResourceDownloadRefusedError);

    // D) 234037 -> Range 206 valid download succeeds with exact bytes
    const okPath = join(dir, 'ok.bin');
    await downloadMessageResource(APP, 'om_neg', 'file_range_ok', 'file', okPath, 'ou_sender');
    expect(await readFile(okPath)).toEqual(VALID_LARGE_BYTES);

    // E) Symlink destination directory guard still refuses cleanly (never misclassified)
    const realTarget = join(dir, 'real-dir');
    const symDir = join(dir, 'sym-dir');
    await mkdir(realTarget);
    await symlink(realTarget, symDir);
    const errSymlink = await downloadMessageResource(
      APP, 'om_neg', 'file_range_ok', 'file', join(symDir, 'escaped.bin'), 'ou_sender',
    ).catch(e => e);
    expect(errSymlink).toBeInstanceOf(Error);
    expect(errSymlink).not.toBeInstanceOf(ResourceDownloadRefusedError);
  });
});
