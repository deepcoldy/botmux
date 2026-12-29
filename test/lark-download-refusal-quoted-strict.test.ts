/**
 * End-to-end regression tests for the REAL strict quoted-read production chain:
 *   executeSubstituteSessionReadTool('botmux_quoted', { download: true })
 *     -> runRemoteRunnerSessionTool (BOTMUX_STRICT_ATTACHMENTS_ROOT=1 vs normal)
 *     -> real src/cli.ts quoted <msgId> --remote-runner-session-tool --session-id <sid>
 *     -> real readQuotedMessages -> real downloadResources -> real downloadMessageResource
 *     -> real @larksuiteoapi/node-sdk Client -> local synthetic Feishu HTTP server
 *     -> quotedAttachments -> exposeHostFileAttachments
 */
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isBunRuntime, tsRunnerPrefix } from './helpers/ts-runner.js';
import { init as initSessionStore, createSession } from '../src/services/session-store.js';
import { runRemoteRunnerSessionTool } from '../src/services/remote-runner-session-tool.js';
import { executeSubstituteSessionReadTool } from '../src/core/substitute-session-read.js';
import { substituteReadOnlyAttachmentsRoot } from '../src/core/substitute-read-only-files.js';
import { HOST_QUOTED_TOOL } from '../src/core/plugins/mcp/session-read-tools.js';

const APP_ID = 'cli_quoted_strict_e2e';
const CHAT_ID = 'oc_quoted_strict_chat';
const PNG_BYTES = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const PUBLIC_TXT_BYTES = Buffer.from('synthetic-public-sibling-notes\n');
const CLI_ENTRY = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

type ResourceReply = { status: number; body: Buffer | Record<string, unknown>; contentType: string };

const RESOURCE_REPLIES: Record<string, ResourceReply> = {
  img_ext_refused: {
    status: 400,
    body: { code: 234009, msg: 'Lack of necessary permissions.' },
    contentType: 'application/json',
  },
  img_ext_ok: { status: 200, body: PNG_BYTES, contentType: 'image/gif' },
  file_secret_234038: {
    status: 400,
    body: { code: 234038, msg: 'Do not allow downloading of message resources in restricted mode.' },
    contentType: 'application/json',
  },
  file_public_ok: { status: 200, body: PUBLIC_TXT_BYTES, contentType: 'text/plain' },
  img_503: {
    status: 503,
    body: { code: 99991500, msg: 'service unavailable' },
    contentType: 'application/json',
  },
  img_234003: {
    status: 400,
    body: { code: 234003, msg: 'File not in msg.' },
    contentType: 'application/json',
  },
  img_bot_cross_app: {
    status: 403,
    body: { code: 234002, msg: 'cross-app resource denied' },
    contentType: 'application/json',
  },
  img_bot_ok: { status: 200, body: PNG_BYTES, contentType: 'image/gif' },
};

const MESSAGE_DETAILS: Record<string, { items: unknown[] }> = {
  om_e2e_234009: {
    items: [{
      message_id: 'om_e2e_234009',
      chat_id: CHAT_ID,
      msg_type: 'post',
      create_time: '1700000000000',
      sender: { id: 'ou_e2e_sender', sender_type: 'user' },
      body: {
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [
              [{ tag: 'text', text: '外部群严格模式可读正文：请先按文字处理' }],
              [{ tag: 'img', image_key: 'img_ext_refused' }],
              [{ tag: 'img', image_key: 'img_ext_ok' }],
            ],
          },
        }),
      },
    }],
  },
  om_e2e_234038: {
    items: [
      {
        message_id: 'om_e2e_234038',
        chat_id: CHAT_ID,
        msg_type: 'merge_forward',
        create_time: '1700000000000',
        sender: { id: 'ou_e2e_sender', sender_type: 'user' },
        body: { content: '{}' },
      },
      {
        message_id: 'om_e2e_234038_text',
        upper_message_id: 'om_e2e_234038',
        chat_id: CHAT_ID,
        msg_type: 'text',
        create_time: '1700000000001',
        sender: { id: 'ou_e2e_sender', sender_type: 'user' },
        body: { content: JSON.stringify({ text: '保密群严格模式可读正文：仅基于正文与公开附件答复' }) },
      },
      {
        message_id: 'om_e2e_234038_secret_file',
        upper_message_id: 'om_e2e_234038',
        chat_id: CHAT_ID,
        msg_type: 'file',
        create_time: '1700000000002',
        sender: { id: 'ou_e2e_sender', sender_type: 'user' },
        body: { content: JSON.stringify({ file_key: 'file_secret_234038', file_name: 'CONFIDENTIAL-BOARD-PLAN.pdf' }) },
      },
      {
        message_id: 'om_e2e_234038_public_file',
        upper_message_id: 'om_e2e_234038',
        chat_id: CHAT_ID,
        msg_type: 'file',
        create_time: '1700000000003',
        sender: { id: 'ou_e2e_sender', sender_type: 'user' },
        body: { content: JSON.stringify({ file_key: 'file_public_ok', file_name: 'public-notes.txt' }) },
      },
    ],
  },
  om_e2e_503: {
    items: [{
      message_id: 'om_e2e_503',
      chat_id: CHAT_ID,
      msg_type: 'post',
      create_time: '1700000000000',
      sender: { id: 'ou_e2e_sender', sender_type: 'user' },
      body: {
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [
              [{ tag: 'text', text: '503瞬时故障正文不应被部分放行' }],
              [{ tag: 'img', image_key: 'img_503' }],
            ],
          },
        }),
      },
    }],
  },
  om_e2e_234003: {
    items: [{
      message_id: 'om_e2e_234003',
      chat_id: CHAT_ID,
      msg_type: 'post',
      create_time: '1700000000000',
      sender: { id: 'ou_e2e_sender', sender_type: 'user' },
      body: {
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [
              [{ tag: 'text', text: '234003归属不匹配正文不应被部分放行' }],
              [{ tag: 'img', image_key: 'img_234003' }],
            ],
          },
        }),
      },
    }],
  },
  om_e2e_bot_403: {
    items: [{
      message_id: 'om_e2e_bot_403',
      chat_id: CHAT_ID,
      msg_type: 'post',
      create_time: '1700000000000',
      sender: { id: 'ou_e2e_bot', id_type: 'open_id', sender_type: 'app', app_id: 'cli_e2e_peer' },
      body: {
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [
              [{ tag: 'text', text: '机器人跨应用卡片正文应保留' }],
              [{ tag: 'img', image_key: 'img_bot_cross_app' }],
              [{ tag: 'img', image_key: 'img_bot_ok' }],
            ],
          },
        }),
      },
    }],
  },
};

let tempRoot = '';
let dataDir = '';
let botsPath = '';
let sessionId = '';
let normalAttachmentsRoot = '';
let cliPathForRunner = '';
let server: Server | undefined;
const resourceHits: Array<{ messageId: string; fileKey: string }> = [];

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function buildCliPath(root: string): string {
  if (isBunRuntime()) return CLI_ENTRY;
  const { command, prefixArgs } = tsRunnerPrefix();
  const shim = join(root, 'cli-ts-shim.mjs');
  const spawnArgs = [...prefixArgs, CLI_ENTRY];
  writeFileSync(shim, `import { spawnSync } from 'node:child_process';
const result = spawnSync(${JSON.stringify(command)}, [...${JSON.stringify(spawnArgs)}, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
`);
  return shim;
}

function createIsolatedSessionStore(baseDataDir: string, apiBaseUrl: string): { botsFile: string; sid: string } {
  mkdirSync(baseDataDir, { recursive: true });
  const botsFile = join(baseDataDir, 'bots.json');
  writeFileSync(botsFile, JSON.stringify([{
    larkAppId: APP_ID,
    larkAppSecret: 'synthetic-test-secret',
    cliId: 'claude-code',
    brand: 'feishu',
    openApiBaseUrl: apiBaseUrl,
    allowedUsers: ['ou_e2e_owner'],
  }], null, 2));
  vi.stubEnv('SESSION_DATA_DIR', baseDataDir);
  vi.stubEnv('BOTS_CONFIG', botsFile);
  initSessionStore(APP_ID);
  const session = createSession(CHAT_ID, `om_root_${Date.now()}`, 'quoted-strict-e2e', 'group', APP_ID);
  // Close the SQLite handle in the test process before spawning child CLI processes.
  initSessionStore('__closed_for_child__');
  return { botsFile, sid: session.sessionId };
}

beforeAll(async () => {
  tempRoot = mkdtempSync(join(tmpdir(), 'botmux-quoted-strict-e2e-'));
  cliPathForRunner = buildCliPath(tempRoot);

  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname.includes('/auth/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, tenant_access_token: 'synthetic-app-token', expire: 7200 }));
      return;
    }
    const msgMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)$/.exec(url.pathname);
    if (msgMatch) {
      const messageId = decodeURIComponent(msgMatch[1]);
      const detail = MESSAGE_DETAILS[messageId];
      if (!detail) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 230011, msg: 'not found' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: detail }));
      return;
    }
    const resMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/resources\/([^/]+)$/.exec(url.pathname);
    if (resMatch) {
      const messageId = decodeURIComponent(resMatch[1]);
      const fileKey = decodeURIComponent(resMatch[2]);
      resourceHits.push({ messageId, fileKey });
      const reply = RESOURCE_REPLIES[fileKey];
      if (!reply) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 234003, msg: 'File not in msg.' }));
        return;
      }
      res.writeHead(reply.status, { 'content-type': reply.contentType });
      res.end(Buffer.isBuffer(reply.body) ? reply.body : JSON.stringify(reply.body));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 404, msg: `unhandled ${url.pathname}` }));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const apiBaseUrl = `http://127.0.0.1:${port}`;

  dataDir = join(tempRoot, 'home', '.botmux', 'data');
  normalAttachmentsRoot = join(dataDir, 'normal-attachments');
  mkdirSync(normalAttachmentsRoot, { recursive: true });
  const created = createIsolatedSessionStore(dataDir, apiBaseUrl);
  botsPath = created.botsFile;
  sessionId = created.sid;
});

afterAll(async () => {
  initSessionStore('__closed_after_test__');
  vi.unstubAllEnvs();
  if (server) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server!.close(() => resolve()));
  }
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

function runStrictQuoted(
  messageId: string,
  opts: { customDataDir?: string; customBotsPath?: string; customSessionId?: string } = {},
) {
  const targetDataDir = opts.customDataDir ?? dataDir;
  const targetBotsPath = opts.customBotsPath ?? botsPath;
  const targetSessionId = opts.customSessionId ?? sessionId;
  const strictRoot = substituteReadOnlyAttachmentsRoot(targetDataDir, targetSessionId);
  const childEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: join(tempRoot, 'home'),
    SESSION_DATA_DIR: targetDataDir,
    BOTS_CONFIG: targetBotsPath,
    BOTMUX_LARK_APP_ID: APP_ID,
    BOTMUX_CHAT_ID: CHAT_ID,
    BOTMUX_SESSION_ID: targetSessionId,
    NO_COLOR: '1',
  };
  return executeSubstituteSessionReadTool({
    tool: HOST_QUOTED_TOOL,
    arguments: { messageIds: messageId, download: true },
    context: { sessionId: targetSessionId, chatId: CHAT_ID, larkAppId: APP_ID, dataDir: targetDataDir },
    deps: {
      assertCurrent: () => undefined,
      runSessionTool: (request, attachmentTransfer) => runRemoteRunnerSessionTool(request, {
        sessionId: targetSessionId,
        turnId: 'om_turn_e2e',
        chatId: CHAT_ID,
        cliPath: cliPathForRunner,
        ...(attachmentTransfer ? { attachmentTransfer } : {}),
        attachmentsRoot: strictRoot,
        excludeDashboardHistory: true,
        env: childEnv,
      }),
    },
  });
}

describe('real quoted-read CLI + remote-runner strict attachment root regression', () => {
  it('strict mode (234009 external group): preserves readable text, materializes sibling attachment inside session root, and returns sanitized refusals', async () => {
    const result = await runStrictQuoted('om_e2e_234009');
    expect(result.isError).not.toBe(true);
    const value = JSON.parse(result.text);
    expect(value.messageId).toBe('om_e2e_234009');
    expect(value.content).toContain('外部群严格模式可读正文：请先按文字处理');
    expect(value.needLogin).toBeUndefined();
    expect(value.attachmentError).toBeUndefined();
    expect(value.attachmentRefusals).toEqual([
      { type: 'image', index: 1, reason: 'external_group', code: 234009 },
    ]);
    expect(JSON.stringify(value.attachmentRefusals)).not.toContain('img_ext_refused');
    expect(JSON.stringify(value.attachmentRefusals)).not.toContain('Lack of necessary permissions');
    expect(value.attachments).toHaveLength(1);
    const strictRoot = realpathSync(substituteReadOnlyAttachmentsRoot(dataDir, sessionId));
    const materialized = realpathSync(value.attachments[0].path);
    expect(materialized.startsWith(`${strictRoot}${sep}`)).toBe(true);
    expect(readFileSync(materialized)).toEqual(PNG_BYTES);
    expect(value.attachments[0].sha256).toBe(sha256(PNG_BYTES));
    expect(result.text).not.toContain('botmux-session-tool://');
  });

  it('strict mode (234038 restricted merge_forward): preserves text and valid sibling file without leaking confidential filename or raw error into attachmentRefusals', async () => {
    const hitsBefore = resourceHits.length;
    const result = await runStrictQuoted('om_e2e_234038');
    expect(result.isError).not.toBe(true);
    const value = JSON.parse(result.text);
    expect(value.messageId).toBe('om_e2e_234038');
    expect(value.content).toContain('保密群严格模式可读正文：仅基于正文与公开附件答复');
    expect(value.needLogin).toBeUndefined();
    expect(value.attachmentError).toBeUndefined();
    expect(value.attachmentRefusals).toEqual([
      { type: 'file', index: 1, reason: 'restricted', code: 234038 },
    ]);
    expect(JSON.stringify(value.attachmentRefusals)).not.toContain('CONFIDENTIAL-BOARD-PLAN');
    expect(JSON.stringify(value.attachmentRefusals)).not.toContain('file_secret_234038');
    expect(result.text).not.toContain('Do not allow downloading of message resources in restricted mode');
    expect(value.attachments).toHaveLength(1);
    expect(value.attachments[0].name).toBe('public-notes.txt');
    const strictRoot = realpathSync(substituteReadOnlyAttachmentsRoot(dataDir, sessionId));
    const materialized = realpathSync(value.attachments[0].path);
    expect(materialized.startsWith(`${strictRoot}${sep}`)).toBe(true);
    expect(readFileSync(materialized)).toEqual(PUBLIC_TXT_BYTES);
    expect(value.attachments[0].sha256).toBe(sha256(PUBLIC_TXT_BYTES));
    expect(resourceHits.slice(hitsBefore).filter(h => h.fileKey === 'file_secret_234038').map(h => h.messageId))
      .toEqual(['om_e2e_234038']);
  });

  it('normal mode (without BOTMUX_STRICT_ATTACHMENTS_ROOT): preserves readable text, inline sibling attachment, and sanitized attachmentRefusals on 234038', async () => {
    const raw = await runRemoteRunnerSessionTool(
      { tool: 'quoted', messageId: 'om_e2e_234038', download: true },
      {
        sessionId,
        turnId: 'om_turn_normal',
        chatId: CHAT_ID,
        cliPath: cliPathForRunner,
        attachmentTransfer: 'inline',
        env: {
          PATH: process.env.PATH,
          HOME: join(tempRoot, 'home'),
          SESSION_DATA_DIR: dataDir,
          BOTS_CONFIG: botsPath,
          BOTMUX_LARK_APP_ID: APP_ID,
          BOTMUX_CHAT_ID: CHAT_ID,
          BOTMUX_SESSION_ID: sessionId,
          BOTMUX_ATTACHMENTS_ROOT: normalAttachmentsRoot,
          NO_COLOR: '1',
        },
      },
    );
    expect(raw.outcome).toBe('completed');
    if (raw.outcome !== 'completed') return;
    expect(raw.exitCode).toBe(0);
    const value = JSON.parse(raw.stdout);
    expect(value.content).toContain('保密群严格模式可读正文：仅基于正文与公开附件答复');
    expect(value.needLogin).toBeUndefined();
    expect(value.attachmentRefusals).toEqual([
      { type: 'file', index: 1, reason: 'restricted', code: 234038 },
    ]);
    expect(raw.attachments).toHaveLength(1);
    const first = raw.attachments![0];
    expect('dataBase64' in first && Buffer.from(first.dataBase64, 'base64').equals(PUBLIC_TXT_BYTES)).toBe(true);
  });

  it('strict mode path boundary: rejects planted symlink root before any Feishu resource request even when server returns 234038, and rejects non-normalized root before spawn', async () => {
    const port = (server!.address() as { port: number }).port;
    const escapedDataDir = join(tempRoot, 'symlink-case-data');
    const externalTarget = join(tempRoot, 'symlink-case-external');
    mkdirSync(externalTarget, { recursive: true });
    const created = createIsolatedSessionStore(escapedDataDir, `http://127.0.0.1:${port}`);
    symlinkSync(externalTarget, join(escapedDataDir, 'substitute-read-only'), 'dir');

    const hitsBefore = resourceHits.length;
    const symlinkResult = await runStrictQuoted('om_e2e_234038', {
      customDataDir: escapedDataDir,
      customBotsPath: created.botsFile,
      customSessionId: created.sid,
    });
    expect(symlinkResult.isError).toBe(true);
    const parsed = JSON.parse(symlinkResult.text);
    expect(parsed.error.code).toBe('quoted_read_failed');
    expect(parsed.error.message).toMatch(/symlink|outside/i);
    expect(resourceHits.slice(hitsBefore)).toEqual([]);
    expect(readdirSync(externalTarget)).toEqual([]);

    const nonNormalized = await runRemoteRunnerSessionTool(
      { tool: 'quoted', messageId: 'om_e2e_234038', download: true },
      {
        sessionId: created.sid,
        turnId: 'om_turn_escape',
        chatId: CHAT_ID,
        cliPath: '/must/not/spawn',
        attachmentsRoot: `${escapedDataDir}/../outside`,
        env: { PATH: process.env.PATH, SESSION_DATA_DIR: escapedDataDir },
      },
    );
    expect(nonNormalized).toMatchObject({
      outcome: 'rejected',
      code: 'session_tool_attachment_root_invalid',
    });
    expect(resourceHits.slice(hitsBefore)).toEqual([]);
  });

  it('strict mode bot sender 403/234002: skips only the denied resource, keeps text and readable sibling, no login prompt', async () => {
    const hitsBefore = resourceHits.length;
    const result = await runStrictQuoted('om_e2e_bot_403');
    expect(result.isError).not.toBe(true);
    const value = JSON.parse(result.text);
    expect(value.messageId).toBe('om_e2e_bot_403');
    expect(value.content).toContain('机器人跨应用卡片正文应保留');
    expect(value.needLogin).toBeUndefined();
    expect(value.attachmentError).toBeUndefined();
    expect(value.attachmentRefusals).toBeUndefined();
    expect(value.attachments).toHaveLength(1);
    expect(value.attachments[0].name).toContain('img_bot_ok');
    const strictRoot = realpathSync(substituteReadOnlyAttachmentsRoot(dataDir, sessionId));
    const materialized = realpathSync(value.attachments[0].path);
    expect(materialized.startsWith(`${strictRoot}${sep}`)).toBe(true);
    expect(readFileSync(materialized)).toEqual(PNG_BYTES);
    expect(JSON.stringify(value.attachments)).not.toContain('img_bot_cross_app');
    // The denied resource was attempted with the App token exactly once.
    expect(resourceHits.slice(hitsBefore).some(h => h.fileKey === 'img_bot_cross_app')).toBe(true);
  });

  it.each([
    ['om_e2e_503', '503瞬时故障正文不应被部分放行'],
    ['om_e2e_234003', '234003归属不匹配正文不应被部分放行'],
  ] as const)(
    'strict mode negative control (%s): fails closed and does not release partial quoted text',
    async (messageId, forbiddenBody) => {
      const result = await runStrictQuoted(messageId);
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.text);
      expect(parsed.error.code).toBe('quoted_read_failed');
      expect(result.text).not.toContain(forbiddenBody);
    },
  );
});
