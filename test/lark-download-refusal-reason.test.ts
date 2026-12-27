/**
 * Real-SDK inbound resource download refusal regression tests.
 *
 * Covers Feishu/Lark deterministic download refusals on
 * `GET /open-apis/im/v1/messages/:message_id/resources/:file_key`:
 *   - 234009: external group (official doc: "Lack of necessary permissions." /
 *     not supported in external groups)
 *   - 234038: confidential message or restricted/anti-leakage group
 *     ("Do not allow downloading of message resources in restricted mode.")
 *
 * Exercises the real `@larksuiteoapi/node-sdk` Client + local HTTP fixture
 * (one-shot streamed error body) through `downloadMessageResource`,
 * `downloadResources`, `expandMergeForward`, `resolveInboundAudio`, and
 * `readQuotedMessages`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@larksuiteoapi/node-sdk';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  userToken: vi.fn(),
  storedScopes: vi.fn(),
  deleteMessage: vi.fn(async () => true),
  resolveAsrConfig: vi.fn(),
  transcribeAudioFile: vi.fn(),
  botConfigOverride: {} as Record<string, unknown>,
}));

vi.mock('../src/bot-registry.js', () => ({
  getBotClient: () => ({ request: (...args: unknown[]) => mocks.request(...args) }),
  getAllBots: () => [],
  getBot: () => ({
    config: {
      larkAppId: 'cli_refusal_test',
      larkAppSecret: 'test-only-secret',
      brand: 'feishu',
      lang: 'zh',
      ...mocks.botConfigOverride,
    },
  }),
  formatLarkError: String,
  LarkTransportDisabledError: class extends Error {},
}));

vi.mock('../src/utils/user-token.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/user-token.js')>(),
  resolveUserToken: (...args: unknown[]) => mocks.userToken(...args),
  resolveUserTokenWithScopes: async (...args: unknown[]) => {
    const accessToken = await mocks.userToken(...args);
    if (!accessToken) return null;
    const scopes = mocks.storedScopes(...args);
    return { accessToken, ...(scopes ? { scopes } : {}) };
  },
}));

vi.mock('../src/services/voice/index.js', () => ({
  resolveAsrConfig: (...args: unknown[]) => mocks.resolveAsrConfig(...args),
}));

vi.mock('../src/services/voice/asr.js', () => ({
  transcribeAudioFile: (...args: unknown[]) => mocks.transcribeAudioFile(...args),
}));

import { downloadMessageResource, UserTokenMissingError } from '../src/im/lark/client.js';
import {
  LARK_CODE_RESOURCE_DOWNLOAD_RESTRICTED,
  LARK_CODE_RESOURCE_EXTERNAL_GROUP,
  ResourceDownloadRefusedError,
  classifyLarkResourceRefusalCode,
} from '../src/im/lark/lark-errors.js';
import { getResourceErrorCode } from '../src/im/lark/resource-range-download.js';
import { expandMergeForward } from '../src/im/lark/merge-forward.js';
import {
  buildFollowUpCliInput,
  buildNewTopicCliInput,
  downloadResources,
  formatAttachmentRefusalsHint,
  formatAttachmentRefusalsNotice,
  formatAttachmentsHint,
  formatZeroPromptAttachmentRefusals,
} from '../src/core/session-manager.js';
import { buildCodexAppTurnStartParams, parseCodexVersion } from '../src/adapters/cli/codex-app-turn.js';
import { resolveInboundAudio } from '../src/im/lark/audio-transcribe.js';
import { readQuotedMessages } from '../src/cli/quoted-read.js';
import { ATTACHMENTS_ROOT_ENV, STRICT_ATTACHMENTS_ROOT_ENV } from '../src/core/attachment-path.js';
import type { LarkMessage } from '../src/types.js';

const APP = 'cli_refusal_test';
const PNG_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const TEXT_BYTES = Buffer.from('synthetic-log-line\n');

type ResourceResponder = (
  req: IncomingMessage,
  res: ServerResponse,
  info: { messageId: string; fileKey: string; type: string },
) => void;

const dirs: string[] = [];
const servers: Array<() => Promise<void>> = [];

async function tempFile(name = 'attachment'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'botmux-refusal-'));
  dirs.push(dir);
  return join(dir, name);
}

async function startLarkFixture(onResource: ResourceResponder) {
  const requests: Array<{ messageId: string; fileKey: string; type: string; range?: string }> = [];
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
    const info = {
      messageId: decodeURIComponent(match[1]),
      fileKey: decodeURIComponent(match[2]),
      type: parsedUrl.searchParams.get('type') ?? '',
    };
    requests.push({ ...info, range: req.headers.range });
    onResource(req, res, info);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const noop = () => {};
  const client = new Client({
    appId: APP,
    appSecret: 'test-only-secret',
    domain: `http://127.0.0.1:${address.port}`,
    logger: { fatal: noop, error: noop, warn: noop, info: noop, debug: noop, trace: noop },
  });
  mocks.request.mockImplementation(request => client.request(request));
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  };
  servers.push(close);
  return { requests, close };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.botConfigOverride = {};
  mocks.userToken.mockResolvedValue(null);
  mocks.storedScopes.mockReturnValue(undefined);
  mocks.deleteMessage.mockResolvedValue(true);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await Promise.all(servers.splice(0).map(close => close()));
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('Lark inbound download refusal (real SDK stream error -> production entry points)', () => {
  it.each([
    [234009, 'Lack of necessary permissions.', 'external_group'],
    [234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
  ] as const)(
    'classifies real SDK HTTP 400 code %i without borrowing user token or retrying merge-forward child IDs',
    async (code, msg, expectedReason) => {
      const { requests } = await startLarkFixture((_req, res, { messageId, fileKey }) => {
        if (fileKey === 'img_refused') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code, msg }));
          return;
        }
        if (fileKey === 'img_child_only' && messageId === 'om_forward') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 234003, msg: 'File not in msg.' }));
          return;
        }
        res.writeHead(200, { 'content-type': 'image/gif' });
        res.end(PNG_BYTES);
      });

      // 1) Direct downloadMessageResource rejects with deterministic refusal, not UserTokenMissingError.
      const err = await downloadMessageResource(
        APP, 'om_direct', 'img_refused', 'image', await tempFile('direct.jpg'), 'ou_sender',
        { fallbackMessageIds: ['om_child_unused'] },
      ).catch(e => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(UserTokenMissingError);
      expect(err).toMatchObject({ reason: expectedReason, code });
      expect(mocks.userToken).not.toHaveBeenCalled();
      expect(requests.filter(r => r.fileKey === 'img_refused').map(r => r.messageId)).toEqual(['om_direct']);

      // 2) Merge-forward: refused item stops on outer forward ID; 234003 item still falls back to child ID & succeeds.
      const parsed: LarkMessage = {
        messageId: 'om_forward', rootId: '', senderId: 'ou_sender', senderType: 'user',
        msgType: 'merge_forward', content: '[合并转发消息]', createTime: '0',
      };
      const { extraResources } = await expandMergeForward(APP, 'om_forward', parsed, undefined, {
        items: [
          { message_id: 'om_forward', msg_type: 'merge_forward', body: { content: '{}' } },
          {
            message_id: 'om_child_refused', upper_message_id: 'om_forward', msg_type: 'image',
            sender: { id: 'ou_sender', sender_type: 'user' },
            body: { content: JSON.stringify({ image_key: 'img_refused' }) },
          },
          {
            message_id: 'om_child_ok', upper_message_id: 'om_forward', msg_type: 'image',
            sender: { id: 'ou_sender', sender_type: 'user' },
            body: { content: JSON.stringify({ image_key: 'img_child_only' }) },
          },
        ],
      });

      const result = await downloadResources(APP, 'om_forward', extraResources, 'ou_sender');
      expect(result.needLogin).toBe(false);
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments[0].resourceKey).toBe('img_child_only');
      expect(await readFile(result.attachments[0].path)).toEqual(PNG_BYTES);
      expect((result as any).refusals).toEqual([
        { type: 'image', index: 1, reason: expectedReason, code },
      ]);
      expect(requests.filter(r => r.fileKey === 'img_refused' && r.messageId !== 'om_direct').map(r => r.messageId))
        .toEqual(['om_forward']);
      expect(requests.filter(r => r.fileKey === 'img_child_only').map(r => r.messageId))
        .toEqual(['om_forward', 'om_child_ok']);
      expect(mocks.userToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    [234009, 'Lack of necessary permissions.', 'external_group'],
    [234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
  ] as const)(
    'keeps available sibling attachments in the same message while reporting code %i refusal',
    async (code, msg, expectedReason) => {
      await startLarkFixture((_req, res, { fileKey }) => {
        if (fileKey === 'file_confidential') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code, msg }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(TEXT_BYTES);
      });

      const result = await downloadResources(APP, 'om_mixed', [
        { type: 'file', key: 'file_confidential', name: 'SECRET-BOARD-MEMO-2026.pdf' },
        { type: 'file', key: 'file_public_log', name: 'build.log' },
      ], 'ou_sender');

      expect(result.needLogin).toBe(false);
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments[0].name).toBe('build.log');
      expect(await readFile(result.attachments[0].path)).toEqual(TEXT_BYTES);
      expect((result as any).refusals).toEqual([
        { type: 'file', index: 1, reason: expectedReason, code },
      ]);
      // Refusal metadata must not retain or echo confidential file names.
      expect(JSON.stringify((result as any).refusals)).not.toContain('SECRET-BOARD-MEMO');
    },
  );

  it.each([
    [234009, 'Lack of necessary permissions.', 'external_group'],
    [234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
  ] as const)(
    'resolveInboundAudio explains code %i without requesting OAuth or encouraging resending/bypassing',
    async (code, msg, expectedReason) => {
      await startLarkFixture((_req, res) => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code, msg }));
      });
      mocks.resolveAsrConfig.mockReturnValue({
        baseUrl: 'http://asr.example/v1', model: 'whisper-1', timeoutMs: 30_000,
      });
      const requestAuthorization = vi.fn(async () => 'delivered' as const);
      const replies: string[] = [];
      const reply = vi.fn(async (text: string) => {
        replies.push(text);
        return `om_reply_${replies.length}`;
      });

      const outcome = await resolveInboundAudio(
        APP,
        'om_voice_refused',
        'audio',
        JSON.stringify({ file_key: 'file_voice_1', duration: 3000 }),
        '[语音]',
        reply,
        'ou_sender',
        { requestAuthorization },
      );

      expect(outcome.kind).toBe('failed');
      expect(requestAuthorization).not.toHaveBeenCalled();
      expect(mocks.userToken).not.toHaveBeenCalled();
      expect(mocks.transcribeAudioFile).not.toHaveBeenCalled();
      const notice = replies.find(text => !text.includes('正在转写')) ?? '';
      expect(notice).not.toBe('');
      expect(notice).not.toContain('/login');
      expect(notice).not.toContain('HTTP 400');
      expect(notice).not.toContain('Lack of necessary permissions');
      expect(notice).not.toContain('Do not allow downloading');
      if (expectedReason === 'external_group') {
        expect(notice).toContain('外部群');
      } else {
        expect(notice).toMatch(/保密|防泄密|限制/);
        expect(notice).not.toMatch(/粘贴|复制|截屏|改发文字|重发/);
      }
    },
  );

  it('readQuotedMessages surfaces attachmentRefusals without setting needLogin on 234038', async () => {
    await startLarkFixture((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        code: 234038,
        msg: 'Do not allow downloading of message resources in restricted mode.',
      }));
    });
    const result = await readQuotedMessages(APP, {
      messageIds: ['om_quoted_restricted'], batch: false, raw: false, download: true,
    }, {
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: 'om_quoted_restricted',
          msg_type: 'file',
          create_time: '1700000000000',
          chat_id: 'oc_restricted',
          sender: { id: 'ou_sender', sender_type: 'user' },
          body: { content: JSON.stringify({ file_key: 'file_secret_1', file_name: 'CONFIDENTIAL-PLAN.pdf' }) },
        }],
      })) as any,
      expandMergeForward: vi.fn(async () => ({ extraResources: [] })),
      resolveMergedCard: vi.fn(async () => null),
      downloadResources: (appId, messageId, resources) => downloadResources(appId, messageId, resources),
      decorate: async message => message,
    });

    const msg = result.messages[0] as any;
    expect(msg.needLogin).toBeUndefined();
    expect(msg.attachments).toEqual([]);
    expect(msg.attachmentRefusals).toEqual([
      { type: 'file', index: 1, reason: 'restricted', code: 234038 },
    ]);
    expect(JSON.stringify(msg.attachmentRefusals)).not.toContain('CONFIDENTIAL-PLAN');
  });

  it.each([
    [403, 234009, 'external_group'],
    [403, 234038, 'restricted'],
  ] as const)(
    'also classifies HTTP %i refusal code %i and stops merge-forward fallback after child refusal',
    async (status, code, reason) => {
      const { requests } = await startLarkFixture((_req, res, { messageId }) => {
        if (messageId === 'om_outer') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 234003, msg: 'File not in msg.' }));
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code, msg: 'refused' }));
      });

      const err = await downloadMessageResource(
        APP, 'om_outer', 'img_nested', 'image', await tempFile('nested.jpg'), 'ou_sender',
        { fallbackMessageIds: ['om_leaf', 'om_ancestor_unused'] },
      ).catch(e => e);

      expect(err).toBeInstanceOf(ResourceDownloadRefusedError);
      expect(err).toMatchObject({ reason, code });
      // Retried om_leaf on 234003, then stopped immediately on leaf's 234009/234038 without hitting om_ancestor_unused.
      expect(requests.map(r => r.messageId)).toEqual(['om_outer', 'om_leaf']);
      expect(mocks.userToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    [234009, 'external_group'],
    [234038, 'restricted'],
  ] as const)(
    'classifies code %i even if returned on the user-token fallback path',
    async (code, reason) => {
      mocks.request.mockRejectedValueOnce(Object.assign(new Error('forbidden'), { status: 403 }));
      mocks.userToken.mockResolvedValue('test-user-token');
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ code, msg: 'refused on user token' }), { status: 400 }),
      );

      const err = await downloadMessageResource(
        APP, 'om_ut', 'file_ut', 'file', await tempFile('ut.bin'), 'ou_sender',
      ).catch(e => e);

      expect(err).toBeInstanceOf(ResourceDownloadRefusedError);
      expect(err).not.toBeInstanceOf(UserTokenMissingError);
      expect(err).toMatchObject({ reason, code });
    },
  );

  it('handles Uint8Array, string code, and empty error.code without coercing to 0', async () => {
    expect(await getResourceErrorCode({
      code: '',
      response: { status: 400, data: new TextEncoder().encode('{"code":"234038"}') },
    })).toBe(234038);
    expect(await getResourceErrorCode({
      code: null,
      response: { status: 400, data: '{"code":234009}' },
    })).toBe(234009);
    expect(classifyLarkResourceRefusalCode(LARK_CODE_RESOURCE_EXTERNAL_GROUP)).toBe('external_group');
    expect(classifyLarkResourceRefusalCode(LARK_CODE_RESOURCE_DOWNLOAD_RESTRICTED)).toBe('restricted');
    expect(classifyLarkResourceRefusalCode(234003)).toBeUndefined();
    expect(classifyLarkResourceRefusalCode(234037)).toBeUndefined();
    expect(classifyLarkResourceRefusalCode(99991400)).toBeUndefined();
    expect(classifyLarkResourceRefusalCode(undefined)).toBeUndefined();
  });

  it('negative controls: preserves retryable timeouts, 5xx/429/rate-limit, 234037 Range, and genuine 403 auth fallback', async () => {
    // 1) Transient timeout retries once on same message and succeeds without refusal.
    mocks.request
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
      .mockResolvedValueOnce(PNG_BYTES);
    const timedOut = await downloadResources(APP, 'om_timeout', [
      { type: 'image', key: 'img_retry', name: 'img_retry.jpg' },
    ], 'ou_sender');
    expect(timedOut).toMatchObject({ needLogin: false });
    expect(timedOut.refusals).toBeUndefined();
    expect(timedOut.attachments).toHaveLength(1);
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(mocks.userToken).not.toHaveBeenCalled();

    // 2) HTTP 503 and HTTP 429 / 99991400 remain plain retryable failures (no refusal, no login).
    for (const [status, body] of [
      [503, { code: 99991500, msg: 'service unavailable' }],
      [429, { code: 99991400, msg: 'rate limited' }],
      [400, { code: 230011, msg: 'withdrawn' }],
    ] as const) {
      mocks.request.mockReset();
      mocks.userToken.mockReset();
      mocks.userToken.mockResolvedValue(null);
      await startLarkFixture((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
      const r = await downloadResources(APP, `om_neg_${status}`, [
        { type: 'image', key: `img_${status}`, name: 'a.jpg' },
      ], 'ou_sender');
      expect(r).toEqual({ attachments: [], needLogin: false });
      expect(mocks.userToken).not.toHaveBeenCalled();
    }

    // 3) 234037 still falls back to App Token Range download.
    await startLarkFixture((req, res) => {
      if (!req.headers.range) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234037, msg: 'size limit' }));
        return;
      }
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range)!;
      res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${PNG_BYTES.length}` });
      res.end(PNG_BYTES.subarray(Number(start), Number(end) + 1));
    });
    const ranged = await downloadResources(APP, 'om_large', [
      { type: 'file', key: 'file_big', name: 'big.bin' },
    ], 'ou_sender');
    expect(ranged.needLogin).toBe(false);
    expect(ranged.refusals).toBeUndefined();
    expect(ranged.attachments).toHaveLength(1);
    expect(await readFile(ranged.attachments[0].path)).toEqual(PNG_BYTES);

    // 4) Genuine app auth failure (234002 / HTTP 403 without 234009/234038) still triggers needLogin.
    await startLarkFixture((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 234002, msg: 'unauthorized' }));
    });
    const authNeeded = await downloadResources(APP, 'om_auth', [
      { type: 'image', key: 'img_auth', name: 'auth.jpg' },
    ], 'ou_sender');
    expect(authNeeded).toEqual({ attachments: [], needLogin: true });
    expect(mocks.userToken).toHaveBeenCalled();
  });

  it('formats deduplicated zh/en refusal notices and safe prompt hints without encouraging restricted bypass', () => {
    const dupes = [
      { type: 'image' as const, index: 1, reason: 'external_group' as const, code: 234009 },
      { type: 'image' as const, index: 2, reason: 'external_group' as const, code: 234009 },
    ];
    expect(formatAttachmentRefusalsNotice(dupes, 'zh').split('\n')).toHaveLength(1);
    expect(formatAttachmentRefusalsNotice(dupes, 'en').split('\n')).toHaveLength(1);
    expect(formatAttachmentRefusalsNotice([], 'zh')).toBe('');
    expect(formatAttachmentRefusalsHint([], 'en')).toBe('');
    expect(formatZeroPromptAttachmentRefusals([], 'en')).toBe('');

    const restricted = [{ type: 'file' as const, index: 1, reason: 'restricted' as const, code: 234038 }];
    const zhNotice = formatAttachmentRefusalsNotice(restricted, 'zh');
    const enNotice = formatAttachmentRefusalsNotice(restricted, 'en');
    expect(zhNotice).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
    expect(enNotice.toLowerCase()).not.toMatch(/\/login|paste|copy|screenshot|resend/);

    const mixed = [
      { type: 'image' as const, index: 1, reason: 'external_group' as const, code: 234009 },
      { type: 'file' as const, index: 1, reason: 'restricted' as const, code: 234038 },
    ];
    expect(formatAttachmentRefusalsNotice(mixed, 'en').split('\n')).toHaveLength(2);
    const hint = formatAttachmentRefusalsHint(mixed, 'en');
    expect(hint).toContain('<image n="1" reason="external_group" code="234009">');
    expect(hint).toContain('<file n="1" reason="restricted" code="234038">');
    const zero = formatZeroPromptAttachmentRefusals(mixed, 'en');
    expect(zero).toContain('[image 1:');
    expect(zero).toContain('[file 1:');
    expect(zero).not.toContain('<unavailable_attachments');
  });

  it.each([
    ['image', 234009, 'Lack of necessary permissions.', 'external_group'],
    ['image', 234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
    ['file', 234009, 'Lack of necessary permissions.', 'external_group'],
    ['file', 234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
  ] as const)(
    'preserves original per-type ordinal when first %s is refused (%i) and second succeeds (no n="1" collision)',
    async (resType, code, msg, reason) => {
      await startLarkFixture((_req, res, { fileKey }) => {
        if (fileKey === 'res_first_refused') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code, msg }));
          return;
        }
        res.writeHead(200, { 'content-type': resType === 'image' ? 'image/gif' : 'text/plain' });
        res.end(resType === 'image' ? PNG_BYTES : TEXT_BYTES);
      });

      const result = await downloadResources(APP, `om_ordinal_${resType}_${code}`, [
        { type: resType, key: 'res_first_refused', name: resType === 'image' ? 'first.png' : 'SECRET-FIRST.pdf' },
        { type: resType, key: 'res_second_ok', name: resType === 'image' ? 'second.png' : 'second.log' },
      ], 'ou_sender');

      expect(result.needLogin).toBe(false);
      expect(result.refusals).toEqual([{ type: resType, index: 1, reason, code }]);
      expect(result.attachments).toHaveLength(1);
      expect(result.attachments[0].index).toBe(2);

      const attachHint = formatAttachmentsHint(result.attachments, 'zh');
      const refusalHint = formatAttachmentRefusalsHint(result.refusals, 'zh');
      const combined = `${attachHint}\n\n${refusalHint}`;
      expect(refusalHint).toContain(`<${resType} n="1" reason="${reason}" code="${code}">`);
      expect(attachHint).toContain(`<${resType} n="2" path="`);
      expect(attachHint).not.toContain(`<${resType} n="1" path="`);
      expect(combined).not.toContain('SECRET-FIRST');

      // Backward compatibility: manually constructed unindexed attachments still number sequentially,
      // and trailing unindexed attachments advance past an explicit index without colliding.
      const mixedHint = formatAttachmentsHint([
        { type: 'image', path: '/tmp/ok2.png', name: 'ok2.png', index: 2 },
        { type: 'image', path: '/tmp/extra.png', name: 'extra.png' },
      ], 'en');
      expect(mixedHint).toContain('<image n="2" path="/tmp/ok2.png" />');
      expect(mixedHint).toContain('<image n="3" path="/tmp/extra.png" />');
    },
  );

  it.each([
    [234009, 'external_group'],
    [234038, 'restricted'],
  ] as const)(
    'zero-injection Codex RPC structured input retains sanitized code %i refusal facts without extra instructions (opening and follow-up)',
    (code, reason) => {
      mocks.botConfigOverride = {
        cliId: 'codex',
        codexRpcInput: true,
        promptInjection: 'none',
        backendType: 'tmux',
      };
      const refusals = [{ type: 'image' as const, index: 1, reason, code }];
      const sibling = [{ type: 'image' as const, path: '/tmp/ok-second.png', name: 'ok-second.png', index: 2 }];
      const version = parseCodexVersion('codex-cli 0.135.0');

      const opening = buildNewTopicCliInput(
        '请先基于正文分析问题\n[图片 1]\n[图片 2]',
        'sess-codex-rpc-zero-open',
        'codex',
        undefined,
        sibling,
        undefined,
        undefined,
        undefined,
        undefined,
        'zh',
        { openId: 'ou_sender', type: 'user', name: 'Sender' },
        {
          larkAppId: APP,
          chatId: 'oc_zero_rpc',
          promptInjection: 'none',
          sessionBackendType: 'tmux',
          codexAppText: '请先基于正文分析问题\n[图片 1]\n[图片 2]',
          attachmentRefusals: refusals,
        } as any,
      );
      const openingTurn = buildCodexAppTurnStartParams({
        threadId: 'thr-open',
        cwd: '/tmp',
        legacyContent: opening.content,
        codexAppInput: opening.codexAppInput,
        codexVersion: version,
        pathExists: () => true,
      });
      expect(openingTurn.structured).toBe(true);
      expect(openingTurn.params.input[0]).toMatchObject({ type: 'text', text: '请先基于正文分析问题\n[图片 1]\n[图片 2]' });
      const openRefusalCtx = openingTurn.params.additionalContext?.botmux_unavailable_attachments;
      expect(openRefusalCtx?.kind).toBe('untrusted');
      expect(openRefusalCtx?.value).toContain('[image 1:');
      expect(openRefusalCtx?.value).not.toContain('<unavailable_attachments');
      expect(openRefusalCtx?.value).not.toContain('hint=');
      expect(openRefusalCtx?.value).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
      const openAttachCtx = openingTurn.params.additionalContext?.botmux_attachments;
      expect(openAttachCtx?.kind).toBe('untrusted');
      expect(openAttachCtx?.value).toContain('<image n="2" path="/tmp/ok-second.png" />');
      expect(openAttachCtx?.value).not.toContain('<image n="1" path=');
      const openAppValues = Object.values(openingTurn.params.additionalContext ?? {})
        .filter(entry => entry.kind === 'application')
        .map(entry => entry.value)
        .join('\n');
      expect(openAppValues).not.toContain('[image 1:');

      // Follow-up with ONLY a refused attachment (no valid sibling).
      const followUp = buildFollowUpCliInput(
        '续聊正文请继续\n[图片 1]',
        'sess-codex-rpc-zero-follow',
        {
          cliId: 'codex',
          larkAppId: APP,
          chatId: 'oc_zero_rpc',
          locale: 'zh',
          sessionBackendType: 'tmux',
          promptInjection: 'none',
          codexAppText: '续聊正文请继续\n[图片 1]',
          attachmentRefusals: refusals,
        } as any,
      );
      const followTurn = buildCodexAppTurnStartParams({
        threadId: 'thr-follow',
        cwd: '/tmp',
        legacyContent: followUp.content,
        codexAppInput: followUp.codexAppInput,
        codexVersion: version,
        pathExists: () => true,
      });
      expect(followTurn.structured).toBe(true);
      expect(followTurn.params.input[0]).toMatchObject({ type: 'text', text: '续聊正文请继续\n[图片 1]' });
      const followRefusalCtx = followTurn.params.additionalContext?.botmux_unavailable_attachments;
      expect(followRefusalCtx?.kind).toBe('untrusted');
      expect(followRefusalCtx?.value).toContain('[image 1:');
      expect(followRefusalCtx?.value).not.toContain('<unavailable_attachments');
      expect(followRefusalCtx?.value).not.toContain('hint=');
      expect(followRefusalCtx?.value).not.toMatch(/\/login|粘贴|复制|截屏|重发/);
      expect(followTurn.params.additionalContext?.botmux_attachments).toBeUndefined();
      expect(Object.keys(followTurn.params.additionalContext ?? {})).toEqual(['botmux_unavailable_attachments']);
    },
  );
});

describe('strict attachment root mode (BOTMUX_STRICT_ATTACHMENTS_ROOT=1) in quoted read', () => {
  async function readMixedPostQuoted(messageId: string, text: string, keys: string[]) {
    const contentRows: unknown[][] = [
      [{ tag: 'text', text }],
      ...keys.map(image_key => [{ tag: 'img', image_key }]),
    ];
    return readQuotedMessages(APP, {
      messageIds: [messageId], batch: false, raw: false, download: true, currentChatId: 'oc_strict_chat',
    }, {
      getMessageDetail: vi.fn(async () => ({
        items: [{
          message_id: messageId,
          msg_type: 'post',
          create_time: '1700000000000',
          chat_id: 'oc_strict_chat',
          sender: { id: 'ou_sender', sender_type: 'user' },
          body: { content: JSON.stringify({ zh_cn: { title: '', content: contentRows } }) },
        }],
      })) as any,
      expandMergeForward: vi.fn(async () => ({ extraResources: [] })),
      resolveMergedCard: vi.fn(async () => null),
      downloadResources: (appId, id, resources) => downloadResources(appId, id, resources, undefined, undefined, 'shared'),
      decorate: async message => message,
    });
  }

  it.each([
    [234009, 'Lack of necessary permissions.', 'external_group'],
    [234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
  ] as const)(
    'strict mode preserves readable text, valid sibling attachment, and sanitized attachmentRefusals for code %i',
    async (code, rawMsg, expectedReason) => {
      const base = await mkdtemp(join(tmpdir(), 'botmux-strict-quoted-'));
      dirs.push(base);
      const dataDir = join(base, 'data');
      mkdirSync(dataDir, { recursive: true });
      const strictRoot = join(dataDir, 'substitute-read-only', 'session-hash', 'attachments');
      vi.stubEnv('SESSION_DATA_DIR', dataDir);
      vi.stubEnv(ATTACHMENTS_ROOT_ENV, strictRoot);
      vi.stubEnv(STRICT_ATTACHMENTS_ROOT_ENV, '1');

      await startLarkFixture((_req, res, { fileKey }) => {
        if (fileKey === 'img_refused_secret') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code, msg: rawMsg }));
          return;
        }
        res.writeHead(200, { 'content-type': 'image/gif' });
        res.end(PNG_BYTES);
      });

      const result = await readMixedPostQuoted(
        `om_strict_${code}`,
        `严格模式可读正文-${code}`,
        ['img_refused_secret', 'img_sibling_ok'],
      );

      expect(result.errors).toEqual([]);
      const msg = result.messages[0] as any;
      expect(msg.content).toContain(`严格模式可读正文-${code}`);
      expect(msg.needLogin).toBeUndefined();
      expect(msg.attachments).toHaveLength(1);
      expect(msg.attachments[0].resourceKey).toBe('img_sibling_ok');
      const realRoot = realpathSync(strictRoot);
      const realFile = realpathSync(msg.attachments[0].path);
      expect(realFile.startsWith(`${realRoot}${sep}`)).toBe(true);
      expect(await readFile(realFile)).toEqual(PNG_BYTES);
      expect(msg.attachmentRefusals).toEqual([
        { type: 'image', index: 1, reason: expectedReason, code },
      ]);
      expect(JSON.stringify(msg.attachmentRefusals)).not.toContain('img_refused_secret');
      expect(JSON.stringify(msg.attachmentRefusals)).not.toContain(rawMsg);
      expect(mocks.userToken).not.toHaveBeenCalled();
    },
  );

  it.each([
    [234009, 'Lack of necessary permissions.', 'external_group'],
    [234038, 'Do not allow downloading of message resources in restricted mode.', 'restricted'],
  ] as const)(
    'normal (non-strict) quoted read keeps readable text, valid sibling attachment, and attachmentRefusals for code %i',
    async (code, rawMsg, expectedReason) => {
      const base = await mkdtemp(join(tmpdir(), 'botmux-normal-quoted-'));
      dirs.push(base);
      const dataDir = join(base, 'data');
      const normalRoot = join(dataDir, 'normal-attachments');
      mkdirSync(normalRoot, { recursive: true });
      vi.stubEnv('SESSION_DATA_DIR', dataDir);
      vi.stubEnv(ATTACHMENTS_ROOT_ENV, normalRoot);
      vi.stubEnv(STRICT_ATTACHMENTS_ROOT_ENV, '');

      await startLarkFixture((_req, res, { fileKey }) => {
        if (fileKey === 'img_refused') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code, msg: rawMsg }));
          return;
        }
        res.writeHead(200, { 'content-type': 'image/gif' });
        res.end(PNG_BYTES);
      });

      const result = await readMixedPostQuoted(
        `om_normal_${code}`,
        `普通模式可读正文-${code}`,
        ['img_refused', 'img_sibling_ok'],
      );

      const msg = result.messages[0] as any;
      expect(msg.content).toContain(`普通模式可读正文-${code}`);
      expect(msg.needLogin).toBeUndefined();
      expect(msg.attachments).toHaveLength(1);
      expect(msg.attachments[0].resourceKey).toBe('img_sibling_ok');
      expect(await readFile(msg.attachments[0].path)).toEqual(PNG_BYTES);
      expect(msg.attachmentRefusals).toEqual([
        { type: 'image', index: 1, reason: expectedReason, code },
      ]);
      expect(mocks.userToken).not.toHaveBeenCalled();
    },
  );

  it.each(['ancestor_symlink', 'root_symlink', 'outside_anchor'] as const)(
    'strict mode rejects %s before any Feishu HTTP request even when the server would return 234038',
    async kind => {
      const base = await mkdtemp(join(tmpdir(), 'botmux-strict-escape-'));
      dirs.push(base);
      const dataDir = join(base, 'data');
      const external = join(base, 'external');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(external, { recursive: true });

      let strictRoot = join(dataDir, 'substitute-read-only', 'session-hash', 'attachments');
      if (kind === 'ancestor_symlink') {
        symlinkSync(external, join(dataDir, 'substitute-read-only'), 'dir');
      } else if (kind === 'root_symlink') {
        mkdirSync(join(dataDir, 'substitute-read-only', 'session-hash'), { recursive: true });
        symlinkSync(external, strictRoot, 'dir');
      } else {
        strictRoot = join(external, 'escaped-attachments');
      }

      vi.stubEnv('SESSION_DATA_DIR', dataDir);
      vi.stubEnv(ATTACHMENTS_ROOT_ENV, strictRoot);
      vi.stubEnv(STRICT_ATTACHMENTS_ROOT_ENV, '1');

      const { requests } = await startLarkFixture((_req, res) => {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 234038,
          msg: 'Do not allow downloading of message resources in restricted mode.',
        }));
      });

      await expect(readMixedPostQuoted(
        `om_escape_${kind}`,
        '越界路径不应落盘也不应发出资源请求',
        ['img_refused'],
      )).rejects.toThrow(/symlink|outside/);
      expect(requests).toEqual([]);
      expect(readdirSync(external)).toEqual([]);
    },
  );

  it.each([
    [503, 99991500, 'service unavailable'],
    [400, 234003, 'File not in msg.'],
  ] as const)(
    'strict mode fails closed on non-policy HTTP %i code %i alone and beside a 234038 refusal',
    async (status, errCode, errMsg) => {
      const base = await mkdtemp(join(tmpdir(), 'botmux-strict-neg-'));
      dirs.push(base);
      const dataDir = join(base, 'data');
      mkdirSync(dataDir, { recursive: true });
      const strictRoot = join(dataDir, 'substitute-read-only', 'session-hash', 'attachments');
      vi.stubEnv('SESSION_DATA_DIR', dataDir);
      vi.stubEnv(ATTACHMENTS_ROOT_ENV, strictRoot);
      vi.stubEnv(STRICT_ATTACHMENTS_ROOT_ENV, '1');

      const { requests } = await startLarkFixture((_req, res, { fileKey }) => {
        if (fileKey === 'img_234038') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ code: 234038, msg: 'restricted' }));
          return;
        }
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: errCode, msg: errMsg }));
      });

      const soloErr = await readMixedPostQuoted(
        `om_neg_only_${errCode}`,
        '非策略拒绝错误必须中止',
        ['img_non_policy'],
      ).catch(e => e);
      expect(soloErr).toBeInstanceOf(Error);
      expect(soloErr).not.toBeInstanceOf(ResourceDownloadRefusedError);

      const hitsBeforeMixed = requests.length;
      const mixedErr = await readMixedPostQuoted(
        `om_neg_mixed_${errCode}`,
        '混合策略拒绝与非策略错误仍必须中止',
        ['img_234038', 'img_non_policy'],
      ).catch(e => e);
      expect(mixedErr).toBeInstanceOf(Error);
      expect(mixedErr).not.toBeInstanceOf(ResourceDownloadRefusedError);
      expect(requests.slice(hitsBeforeMixed).map(r => r.fileKey)).toEqual(['img_234038', 'img_non_policy']);
    },
  );

  it('strict mode retains UserTokenMissingError exemption (234002) while preserving text and valid sibling', async () => {
    const base = await mkdtemp(join(tmpdir(), 'botmux-strict-auth-'));
    dirs.push(base);
    const dataDir = join(base, 'data');
    mkdirSync(dataDir, { recursive: true });
    const strictRoot = join(dataDir, 'substitute-read-only', 'session-hash', 'attachments');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv(ATTACHMENTS_ROOT_ENV, strictRoot);
    vi.stubEnv(STRICT_ATTACHMENTS_ROOT_ENV, '1');

    await startLarkFixture((_req, res, { fileKey }) => {
      if (fileKey === 'img_auth_403') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234002, msg: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'image/gif' });
      res.end(PNG_BYTES);
    });

    const result = await readMixedPostQuoted(
      'om_strict_234002',
      '缺权可读正文：保留正文并提示授权',
      ['img_auth_403', 'img_sibling_ok'],
    );
    const msg = result.messages[0] as any;
    expect(msg.content).toContain('缺权可读正文：保留正文并提示授权');
    expect(msg.needLogin).toBe(true);
    expect(msg.attachmentRefusals).toBeUndefined();
    expect(msg.attachments).toHaveLength(1);
    expect(msg.attachments[0].resourceKey).toBe('img_sibling_ok');
    expect(mocks.userToken).toHaveBeenCalled();
  });
});
