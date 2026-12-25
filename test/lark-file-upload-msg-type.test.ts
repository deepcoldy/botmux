/**
 * Verifies Feishu/Lark `/im/v1/files` `file_type` matches outbound `msg_type`.
 *
 * Per Feishu Open Platform docs (`im/v1/message/create` & `im/v1/message/reply`,
 * HTTP 400 code=230055: "The type of file upload does not match the type of
 * message being sent"):
 * - `file_type="mp4"` is paired with `msg_type="media"` (native video preview)
 * - `file_type="opus"` is paired with `msg_type="audio"` (native voice bubble)
 * - `msg_type="file"` must upload `.mp4`/`.opus` as `file_type="stream"`,
 *   while preserving document types (`pdf`/`doc`/`xls`/`ppt`).
 *
 * Drives BOTH:
 * 1. Real `uploadFile` through real `@larksuiteoapi/node-sdk` + `form-data`
 *    against a local HTTP server, inspecting raw multipart fields.
 * 2. Real `botmux send` CLI subprocesses across pure `--files`, mixed
 *    `--files` + `--videos`, pure `--videos`, and `--voice`.
 *
 * Run: bun run test -- test/lark-file-upload-msg-type.test.ts
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Lark from '@larksuiteoapi/node-sdk';
import { spawnSyncTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';

const S = vi.hoisted(() => ({ client: undefined as unknown }));

vi.mock('../src/bot-registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return {
    ...actual,
    getBot: () => { throw new Error('not registered'); },
    getBotUploadClient: () => S.client,
  };
});

import { resolveLarkUploadFileType, uploadFile } from '../src/im/lark/client.js';
import { deliverProtectedResult } from '../src/services/protected-result-delivery.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';

type CapturedUpload = {
  fileType?: string;
  fileName?: string;
  duration?: string;
};

type CapturedMessage = {
  messageId: string;
  msgType: string;
  content: Record<string, unknown>;
};

const wireFixture = fileURLToPath(new URL('./fixtures/send-attachment-wire-capture.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function extractField(body: Buffer, name: string): string | undefined {
  const raw = body.toString('latin1');
  const match = raw.match(new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r\\n]*)\\r\\n`));
  return match?.[1];
}

let server: Server;
let uploads: CapturedUpload[] = [];
let workDir: string;
const savedProxyEnv: Record<string, string | undefined> = {};
const PROXY_KEYS = ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];

beforeAll(async () => {
  for (const k of PROXY_KEYS) { savedProxyEnv[k] = process.env[k]; delete process.env[k]; }
  workDir = mkdtempSync(join(tmpdir(), 'lark-upload-msg-type-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.includes('tenant_access_token')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 't-test', expire: 7200 }));
        return;
      }
      if (req.url?.startsWith('/open-apis/im/v1/files')) {
        const body = Buffer.concat(chunks);
        uploads.push({
          fileType: extractField(body, 'file_type'),
          fileName: extractField(body, 'file_name'),
          duration: extractField(body, 'duration'),
        });
        res.end(JSON.stringify({ code: 0, data: { file_key: `file_k_${uploads.length}` } }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const FAKE = 'http://fake-feishu-msg-type.test';
  const http = Lark.defaultHttpInstance;
  http.interceptors.request.use((cfg) => {
    if (cfg.url?.startsWith(FAKE)) cfg.url = `http://127.0.0.1:${port}` + cfg.url.slice(FAKE.length);
    return cfg;
  });
  S.client = new Lark.Client({
    appId: 'cli_test',
    appSecret: 's',
    domain: FAKE,
    httpInstance: http,
    loggerLevel: Lark.LoggerLevel.error,
  });
});

afterAll(async () => {
  await new Promise<void>(r => server.close(() => r()));
  rmSync(workDir, { recursive: true, force: true });
  for (const k of PROXY_KEYS) {
    if (savedProxyEnv[k] !== undefined) process.env[k] = savedProxyEnv[k];
  }
});

beforeEach(() => { uploads = []; });

function runSendCli(
  args: string[],
  opts?: { withVoice?: boolean },
): { uploads: Array<CapturedUpload & { fileKey: string }>; messages: CapturedMessage[] } {
  const root = mkdtempSync(join(tmpdir(), 'cli-send-wire-type-'));
  try {
    const data = join(root, 'data');
    const binDir = join(root, 'bin');
    mkdirSync(join(data, '.botmux-cli-pids'), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    if (opts?.withVoice) {
      writeFileSync(join(binDir, 'opusenc'), [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then exit 0; fi',
        'for last do :; done',
        'printf "OggS-fake-opus" > "$last"',
        '',
      ].join('\n'), { mode: 0o755 });
    }
    writeFileSync(join(data, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
      sessionId: 'sid',
      turnId: 'om_turn',
    }));
    writeFileSync(join(root, 'bots.json'), JSON.stringify([{
      larkAppId: 'cli_test',
      larkAppSecret: 'test',
      cliId: 'codex',
      replyCardMode: 'legacy',
      ...(opts?.withVoice
        ? { voice: { engine: 'openai', openai: { baseUrl: 'https://tts.example.test/v1', model: 'test' } } }
        : {}),
    }]));
    seedPersistedSessionRows(data, 'cli_test', {
      sid: {
        sessionId: 'sid',
        status: 'active',
        cliId: 'codex',
        larkAppId: 'cli_test',
        chatId: 'oc_test',
        rootMessageId: 'om_root',
        scope: 'thread',
        chatType: 'group',
        workingDir: root,
      },
    });
    const resolvedArgs = args.map((arg) => {
      if (!arg.startsWith('@')) return arg;
      const p = join(root, arg.slice(1));
      writeFileSync(p, `synthetic-${arg.slice(1)}`);
      return p;
    });
    const result = spawnSyncTsScript(wireFixture, ['send', '--no-mention', ...resolvedArgs], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 30000,
      env: {
        PATH: opts?.withVoice ? [binDir, process.env.PATH].join(delimiter) : process.env.PATH,
        HOME: root,
        BOTS_CONFIG: join(root, 'bots.json'),
        SESSION_DATA_DIR: data,
        BOTMUX_SESSION_ID: 'sid',
        BOTMUX_TURN_ID: 'om_turn',
        BOTMUX_LARK_APP_ID: 'cli_test',
      },
    });
    expect(result.status, `stderr:\n${String(result.stderr)}\nstdout:\n${String(result.stdout)}`).toBe(0);
    const lines = String(result.stdout).split('\n');
    const capturedUploads = lines
      .filter(l => l.startsWith('CAPTURE_FILE_UPLOAD='))
      .map(l => JSON.parse(l.slice('CAPTURE_FILE_UPLOAD='.length)));
    const capturedMessages = lines
      .filter(l => l.startsWith('CAPTURE_MESSAGE='))
      .map(l => JSON.parse(l.slice('CAPTURE_MESSAGE='.length)));
    return { uploads: capturedUploads, messages: capturedMessages };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe('resolveLarkUploadFileType', () => {
  it('maps extensions according to outbound msg_type without downgrading media or audio', () => {
    expect(resolveLarkUploadFileType('clip.mp4')).toBe('stream');
    expect(resolveLarkUploadFileType('voice.opus')).toBe('stream');
    expect(resolveLarkUploadFileType('clip.mp4', 'file')).toBe('stream');
    expect(resolveLarkUploadFileType('voice.opus', 'file')).toBe('stream');
    expect(resolveLarkUploadFileType('clip.mp4', 'media')).toBe('mp4');
    expect(resolveLarkUploadFileType('voice.opus', 'audio')).toBe('opus');
    expect(resolveLarkUploadFileType('report.pdf', 'file')).toBe('pdf');
    expect(resolveLarkUploadFileType('spec.docx', 'file')).toBe('doc');
    expect(resolveLarkUploadFileType('sheet.xlsx', 'file')).toBe('xls');
    expect(resolveLarkUploadFileType('deck.pptx', 'file')).toBe('ppt');
    expect(resolveLarkUploadFileType('foo.__proto__', 'file')).toBe('stream');
  });
});

describe('uploadFile file_type matches target msg_type', () => {
  it('uploads .mp4 and .opus as stream for default file messages while keeping document types', async () => {
    const cases = [
      { name: 'clip.mp4', expected: 'stream' },
      { name: 'CLIP.MP4', expected: 'stream' },
      { name: 'voice.opus', expected: 'stream' },
      { name: 'VOICE.OPUS', expected: 'stream' },
      { name: 'report.pdf', expected: 'pdf' },
      { name: 'spec.docx', expected: 'doc' },
      { name: 'sheet.xlsx', expected: 'xls' },
      { name: 'deck.pptx', expected: 'ppt' },
      { name: 'notes.md', expected: 'stream' },
      { name: 'archive.__proto__', expected: 'stream' },
    ];
    for (const c of cases) {
      await uploadFile('cli_test', { name: c.name, bytes: Buffer.from('synthetic') });
    }
    expect(uploads.map(u => ({ fileName: u.fileName, fileType: u.fileType, duration: u.duration }))).toEqual(
      cases.map(c => ({ fileName: c.name, fileType: c.expected, duration: undefined })),
    );
  });

  it('keeps sensitive file-message uploads compatible with msg_type=file for .mp4 and .opus', async () => {
    await uploadFile('cli_test', { name: 'recording.mp4', bytes: Buffer.from('video') }, { sensitive: true });
    await uploadFile('cli_test', { name: 'memo.opus', bytes: Buffer.from('audio') }, { sensitive: true });
    await uploadFile('cli_test', { name: 'summary.pdf', bytes: Buffer.from('pdf') }, { sensitive: true });
    expect(uploads.map(u => [u.fileName, u.fileType])).toEqual([
      ['recording.mp4', 'stream'],
      ['memo.opus', 'stream'],
      ['summary.pdf', 'pdf'],
    ]);
  });

  it('uploads media and audio targets with mp4/opus and preserves voice duration clamping', async () => {
    const mp4Path = join(workDir, 'preview.mp4');
    const opusPath = join(workDir, 'bubble.opus');
    writeFileSync(mp4Path, 'mp4-bytes');
    writeFileSync(opusPath, 'opus-bytes');

    await uploadFile('cli_test', mp4Path, { msgType: 'media' });
    await uploadFile('cli_test', opusPath, { msgType: 'audio', duration: 2400 });
    await uploadFile('cli_test', opusPath, { msgType: 'audio', duration: 300 });
    // Even if duration is passed on a file-message .opus upload, stream does not carry voice duration.
    await uploadFile('cli_test', opusPath, { msgType: 'file', duration: 2400 });

    expect(uploads).toEqual([
      { fileType: 'mp4', fileName: 'preview.mp4', duration: undefined },
      { fileType: 'opus', fileName: 'bubble.opus', duration: '2400' },
      { fileType: 'opus', fileName: 'bubble.opus', duration: '1000' },
      { fileType: 'stream', fileName: 'bubble.opus', duration: undefined },
    ]);
  });

  it('delivers protected-result .mp4 and .opus file attachments with stream file_type', async () => {
    const storeDir = mkdtempSync(join(workDir, 'protected-result-'));
    const sent: Array<{ content: string; type: 'interactive' | 'file' }> = [];
    await deliverProtectedResult({
      store: new ProtectedResultStore(storeDir),
      context: {
        appId: 'cli_test',
        pluginId: 'plugin-a',
        sessionId: 'sid',
        turnId: 'om_turn',
        ownerUnionId: 'on_owner',
        chatId: 'oc_test',
        responseKind: 'final',
      },
      deliveryId: 'dlv_mp4_opus',
      markdown: 'Protected attachments',
      files: [
        { name: 'screen.mp4', data: Buffer.from('mp4-bytes') },
        { name: 'note.opus', data: Buffer.from('opus-bytes') },
      ],
      assertAuthority: () => {},
      upload: (name, bytes) => uploadFile('cli_test', { name, bytes }, { sensitive: true }),
      send: async (content, type) => {
        sent.push({ content, type });
        return `om_prd_${sent.length}`;
      },
      render: markdown => JSON.stringify({ body: { elements: [{ tag: 'markdown', content: markdown }] } }),
    });

    expect(uploads).toEqual([
      { fileType: 'stream', fileName: 'screen.mp4', duration: undefined },
      { fileType: 'stream', fileName: 'note.opus', duration: undefined },
    ]);
    expect(sent.map(entry => entry.type)).toEqual(['file', 'file', 'interactive']);
  });
});

describe('botmux send CLI wire upload file_type vs outbound msg_type', () => {
  it('pure --files .mp4 and .opus upload as stream and dispatch as file', () => {
    const mp4Run = runSendCli(['--files', '@clip.mp4']);
    expect(mp4Run.uploads).toHaveLength(1);
    expect(mp4Run.uploads[0]).toMatchObject({ fileName: 'clip.mp4', fileType: 'stream' });
    expect(mp4Run.uploads[0]!.duration).toBeUndefined();
    expect(mp4Run.messages).toHaveLength(1);
    expect(mp4Run.messages[0]).toMatchObject({
      msgType: 'file',
      content: { file_key: mp4Run.uploads[0]!.fileKey },
    });

    const opusRun = runSendCli(['--files', '@voice.opus']);
    expect(opusRun.uploads).toHaveLength(1);
    expect(opusRun.uploads[0]).toMatchObject({ fileName: 'voice.opus', fileType: 'stream' });
    expect(opusRun.uploads[0]!.duration).toBeUndefined();
    expect(opusRun.messages).toHaveLength(1);
    expect(opusRun.messages[0]).toMatchObject({
      msgType: 'file',
      content: { file_key: opusRun.uploads[0]!.fileKey },
    });
  }, 60000);

  it('mixed --files and --videos uses stream for file attachments and mp4 for native video preview', () => {
    const run = runSendCli([
      '附件和视频预览',
      '--files', '@clip.mp4',
      '--files', '@voice.opus',
      '--files', '@report.pdf',
      '--videos', '@replay.mp4',
      '--video-covers', '@cover.png',
    ]);
    const uploadByKey = new Map(run.uploads.map(u => [u.fileKey, u]));
    expect(run.uploads.map(u => [u.fileName, u.fileType])).toEqual([
      ['clip.mp4', 'stream'],
      ['voice.opus', 'stream'],
      ['report.pdf', 'pdf'],
      ['replay.mp4', 'mp4'],
    ]);
    const fileAndMedia = run.messages
      .filter(m => m.msgType === 'file' || m.msgType === 'media')
      .map(m => ({
        msgType: m.msgType,
        upload: uploadByKey.get(String(m.content.file_key)),
      }));
    expect(fileAndMedia.map(x => [x.upload?.fileName, x.upload?.fileType, x.msgType])).toEqual([
      ['clip.mp4', 'stream', 'file'],
      ['voice.opus', 'stream', 'file'],
      ['report.pdf', 'pdf', 'file'],
      ['replay.mp4', 'mp4', 'media'],
    ]);
  }, 60000);

  it('preserves native pure-video media playback (mp4 -> media) and native voice bubble (opus+duration -> audio)', () => {
    const videoRun = runSendCli(['--videos', '@replay.mp4', '--video-covers', '@cover.png']);
    expect(videoRun.uploads).toHaveLength(1);
    expect(videoRun.uploads[0]).toMatchObject({ fileName: 'replay.mp4', fileType: 'mp4' });
    expect(videoRun.messages).toHaveLength(1);
    expect(videoRun.messages[0]).toMatchObject({
      msgType: 'media',
      content: { file_key: videoRun.uploads[0]!.fileKey, image_key: 'img_wire_1' },
    });

    const voiceRun = runSendCli(['--voice', '测试语音播报'], { withVoice: true });
    expect(voiceRun.uploads).toHaveLength(1);
    expect(voiceRun.uploads[0]).toMatchObject({ fileName: 'voice.opus', fileType: 'opus' });
    expect(Number(voiceRun.uploads[0]!.duration)).toBeGreaterThanOrEqual(1000);
    expect(voiceRun.messages).toHaveLength(1);
    expect(voiceRun.messages[0]).toMatchObject({
      msgType: 'audio',
      content: { file_key: voiceRun.uploads[0]!.fileKey },
    });
  }, 60000);
});
