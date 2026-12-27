import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import {
  QODER_VISION_MAX_IMAGE_BYTES,
  QODER_VISION_MAX_IMAGES,
} from '../src/services/qoder-vision.js';

const HEAVY_TEST_TIMEOUT_MS = 30_000;

const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
  0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
  0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xd9,
]);

const FAKE_HARDENING_ACP = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_HARDEN_LOG;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

log({ type: 'spawn', pid: process.pid, args: process.argv.slice(2) });

const MODELS = {
  'qoder-pro': {
    efforts: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
    defaultEffort: 'medium',
  },
  'qoder-lite': {
    efforts: [],
    defaultEffort: undefined,
  },
};

const MODES = [
  { id: 'default', name: 'Default' },
  { id: 'acceptEdits', name: 'Accept Edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'dontAsk', name: 'Dont Ask' },
  { id: 'yolo', name: 'YOLO' },
];

let sessionId = 'qoder-harden-sess-1';
let mode = 'yolo';
let model = 'qoder-pro';
let effort = 'medium';

function buildConfigOptions() {
  const spec = MODELS[model] ?? MODELS['qoder-pro'];
  const opts = [
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: Object.keys(MODELS).map(m => ({ value: m, name: m })),
    },
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: mode,
      options: MODES.map(m => ({ value: m.id, name: m.name })),
    },
  ];
  if (spec.efforts.length > 0) {
    opts.push({
      id: 'reasoning_effort',
      category: 'thought_level',
      type: 'select',
      currentValue: effort ?? spec.defaultEffort,
      options: spec.efforts,
    });
  }
  return opts;
}

function envelope() {
  return {
    sessionId,
    modes: { currentModeId: mode, availableModes: MODES },
    models: {
      currentModelId: model,
      availableModels: Object.keys(MODELS).map(m => ({ modelId: m, name: m })),
    },
    configOptions: buildConfigOptions(),
  };
}

function waitForReleaseFile(filePath, fn) {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    if (existsSync(filePath) || Date.now() - startedAt > 25_000) {
      clearInterval(timer);
      fn();
    }
  }, 15);
  timer.unref?.();
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', msg });
  const { id, method, params } = msg;

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qodercli', version: '1.1.104' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, fork: {}, list: {}, delete: {} },
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    const holdFile = process.env.QODER_HOLD_OPEN_RELEASE_FILE;
    if (holdFile && !existsSync(holdFile)) {
      waitForReleaseFile(holdFile, () => send({ id, result: envelope() }));
      return;
    }
    send({ id, result: envelope() });
    return;
  }

  if (method === 'session/resume') {
    sessionId = params?.sessionId || sessionId;
    send({ id, result: envelope() });
    return;
  }

  if (method === 'session/fork') {
    const respondFork = () => {
      sessionId = 'qoder-forked-sess-2';
      send({ id, result: envelope() });
    };
    const holdFile = process.env.QODER_HOLD_FORK_RELEASE_FILE;
    if (holdFile && !existsSync(holdFile)) {
      waitForReleaseFile(holdFile, respondFork);
      return;
    }
    respondFork();
    return;
  }

  if (method === 'session/set_mode') {
    if (process.env.QODER_HANG_SET_MODE === '1') {
      return;
    }
    mode = params.modeId;
    send({ id, result: envelope() });
    return;
  }

  if (method === 'session/set_model') {
    if (process.env.QODER_HANG_SET_MODEL === '1') {
      return;
    }
    model = params.modelId;
    const spec = MODELS[model] ?? MODELS['qoder-pro'];
    effort = spec.defaultEffort;
    send({ id, result: envelope() });
    return;
  }

  if (method === 'session/set_config_option') {
    if (params.configId === 'reasoning_effort') effort = params.value;
    send({ id, result: { configOptions: buildConfigOptions() } });
    return;
  }

  if (method === 'session/close') {
    log({ type: 'close_received' });
    if (process.env.QODER_HANG_CLOSE === '1') {
      return;
    }
    send({ id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const blocks = params?.prompt ?? [];
    const texts = blocks.filter(b => b.type === 'text').map(b => b.text);
    const images = blocks.filter(b => b.type === 'image');
    const summary = [
      'ok',
      'sess=' + sessionId,
      'mode=' + mode,
      'model=' + model,
      'effort=' + (effort ?? 'none'),
      'text=' + texts.join(','),
      'images=' + images.map(i => i.mimeType + ':' + i.data.length + (i.uri ? ':' + i.uri : '')).join(';'),
    ].join('|');
    send({
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: summary },
        },
      },
    });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
`;

const tempRoots: string[] = [];
const activeChildren: ChildProcessWithoutNullStreams[] = [];
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

function makeTempDir(prefix = 'botmux-qoder-harden-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function terminateChild(child: ChildProcessWithoutNullStreams, graceMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(r => child.once('close', () => r()));
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    killTimer = setTimeout(() => { void killProcessTree(child); }, graceMs);
    killTimer.unref?.();
    await Promise.race([
      closed,
      new Promise<void>(r => {
        hardTimer = setTimeout(r, graceMs + 2_000);
        hardTimer.unref?.();
      }),
    ]);
  } finally {
    if (killTimer) clearTimeout(killTimer);
    if (hardTimer) clearTimeout(hardTimer);
  }
  if (child.exitCode === null && child.signalCode === null) {
    await killProcessTree(child);
  }
}

afterEach(async () => {
  for (const child of activeChildren.splice(0)) {
    await terminateChild(child);
  }
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createFakeAcpFixture() {
  const root = makeTempDir('botmux-qh-acp-');
  const scriptPath = join(root, 'fake-hardening-acp.mjs');
  writeFileSync(scriptPath, FAKE_HARDENING_ACP);
  const executable = join(root, 'qodercli');
  const prefix = tsRunnerPrefix();
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${[prefix.command, scriptPath].map(quote).join(' ')} "$@"\n`,
    { mode: 0o755 },
  );
  chmodSync(executable, 0o755);
  return { root, executable, log: join(root, 'rpc.jsonl') };
}

function parseOsc777Markers(stdout: string) {
  return [...stdout.matchAll(/\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g)]
    .map(m => ({ kind: m[1]!, payload: JSON.parse(Buffer.from(m[2]!, 'base64').toString('utf8')) }));
}

function readJsonl(filePath: string): any[] {
  try {
    return readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, timeoutMs = 15_000, label?: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(label ? `timed out waiting for: ${label}` : 'timed out waiting for condition');
    }
    await new Promise(r => setTimeout(r, 20));
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function spawnRunner(opts: {
  executable: string;
  cwd: string;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
}) {
  const runnerPath = resolve('src/qoder-runner.ts');
  const args = [
    '--qoder-bin', opts.executable,
    '--cwd', opts.cwd,
    '--permission-mode', 'yolo',
    ...(opts.extraArgs ?? []),
  ];
  const child = spawnTsScript(runnerPath, args, {
    env: { ...process.env, ...opts.env },
  });
  activeChildren.push(child);
  let stdout = '';
  let stderr = '';
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveClose => {
    child.once('close', (code, signal) => resolveClose({ code, signal }));
  });
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  return {
    child,
    closed,
    getStdout: () => stdout,
    getStderr: () => stderr,
    sendFrame(payload: Record<string, unknown>) {
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      child.stdin.write(`::botmux-qodercli:${encoded}\n`);
    },
  };
}

describe('qoder-runner hardening — local image containment and frame.images bounds', () => {
  it('enforces explicit BOTMUX_QODER_ALLOWED_IMAGE_ROOTS and blocks out-of-root, prefix-confusion, parent-symlink escape, and leaf symlinks', async () => {
    const fixture = createFakeAcpFixture();
    const base = makeTempDir('botmux-qh-roots-');
    const allowedDir = join(base, 'allowed');
    const prefixSiblingDir = join(base, 'allowed-sibling');
    const outsideDir = join(base, 'outside');
    const cwdDir = join(base, 'workspace');
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(prefixSiblingDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(cwdDir, { recursive: true });

    const validInAllowed = join(allowedDir, 'ok.png');
    const inSibling = join(prefixSiblingDir, 'sibling.png');
    const inOutside = join(outsideDir, 'secret.png');
    const inCwd = join(cwdDir, 'cwd-img.png');
    writeFileSync(validInAllowed, VALID_PNG);
    writeFileSync(inSibling, VALID_PNG);
    writeFileSync(inOutside, VALID_PNG);
    writeFileSync(inCwd, VALID_PNG);

    // Parent symlink inside allowedDir pointing outside allowedDir
    const escapeParentLink = join(allowedDir, 'escape-dir');
    symlinkSync(outsideDir, escapeParentLink);
    const parentEscapedImg = join(escapeParentLink, 'secret.png');

    // Traversal with .. out of allowedDir
    const subDir = join(allowedDir, 'sub');
    mkdirSync(subDir, { recursive: true });
    const traversalImg = `${subDir}/../../outside/secret.png`;

    // Leaf symlink inside allowedDir pointing to valid file inside allowedDir
    const leafSymlinkImg = join(allowedDir, 'leaf-link.png');
    symlinkSync(validInAllowed, leafSymlinkImg);

    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: cwdDir,
      env: {
        QODER_HARDEN_LOG: fixture.log,
        BOTMUX_QODER_ALLOWED_IMAGE_ROOTS: allowedDir,
      },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready prompt');

    runner.sendFrame({
      type: 'message',
      content: 'check containment',
      localImages: [
        inOutside,
        inSibling,
        inCwd,
        parentEscapedImg,
        traversalImg,
        leafSymlinkImg,
        validInAllowed,
      ],
      replyTurnId: 'turn-containment-explicit',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-containment-explicit'),
      15_000,
      'containment final',
    );

    const prompts = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].msg.params.prompt).toEqual([
      { type: 'text', text: 'check containment' },
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
    ]);

    const stderr = runner.getStderr();
    expect(stderr).toContain('[qoder-vision] WARN');
    expect(stderr).toContain('path outside allowed image roots');
    expect(stderr).toContain('symlink refused');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('includes the injected SESSION_DATA_DIR attachment root and excludes global tmpdir under BOTMUX_READ_ISOLATION=1', async () => {
    const fixture = createFakeAcpFixture();
    const cwdDir = makeTempDir('botmux-qh-iso-cwd-');
    const addDir = makeTempDir('botmux-qh-iso-add-');
    const sessionDir = makeTempDir('botmux-qh-iso-sess-');
    const globalTmpImgDir = makeTempDir('botmux-qh-iso-tmp-');

    const imgCwd = join(cwdDir, 'a.png');
    const imgAdd = join(addDir, 'b.jpg');
    const imgSess = join(sessionDir, 'c.png');
    const imgTmp = join(globalTmpImgDir, 'leak.png');
    writeFileSync(imgCwd, VALID_PNG);
    writeFileSync(imgAdd, VALID_JPEG);
    writeFileSync(imgSess, VALID_PNG);
    writeFileSync(imgTmp, VALID_PNG);

    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: cwdDir,
      extraArgs: ['--add-dir', addDir],
      env: {
        QODER_HARDEN_LOG: fixture.log,
        BOTMUX_READ_ISOLATION: '1',
        SESSION_DATA_DIR: sessionDir,
        BOTMUX_SESSION_DIR: '',
        BOTMUX_QODER_ALLOWED_IMAGE_ROOTS: '',
      },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready prompt');

    runner.sendFrame({
      type: 'message',
      content: 'read isolated turn',
      localImages: [imgTmp, imgCwd, imgAdd, imgSess],
      replyTurnId: 'turn-read-iso',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-read-iso'),
      15_000,
      'read isolated final',
    );

    const prompts = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(prompts).toHaveLength(1);
    const sentImages = prompts[0].msg.params.prompt.filter((b: any) => b.type === 'image');
    expect(sentImages).toEqual([
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
      { type: 'image', mimeType: 'image/jpeg', data: VALID_JPEG.toString('base64') },
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
    ]);
    expect(runner.getStderr()).toContain('[qoder-vision] WARN skipping leak.png: path outside allowed image roots');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('accepts Lark attachment images under the injected SESSION_DATA_DIR without any BOTMUX_* root override', async () => {
    const fixture = createFakeAcpFixture();
    // Give the runner a private TMPDIR distinct from the data root so the
    // attachment path is genuinely outside tmpdir() (as in production, where
    // SESSION_DATA_DIR is ~/.botmux/data rather than the OS temp directory).
    const runnerTmp = makeTempDir('botmux-qh-data-tmp-');
    const cwdDir = makeTempDir('botmux-qh-data-cwd-');
    const dataDir = makeTempDir('botmux-qh-data-root-');
    const attachmentDir = join(dataDir, 'host-attachments', 'cli_app', 'om_message');
    mkdirSync(attachmentDir, { recursive: true });
    const attachmentImage = join(attachmentDir, 'photo.png');
    writeFileSync(attachmentImage, VALID_PNG);

    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: cwdDir,
      env: {
        QODER_HARDEN_LOG: fixture.log,
        TMPDIR: runnerTmp,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_DIR: '',
        BOTMUX_QODER_ALLOWED_IMAGE_ROOTS: '',
      },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready prompt');

    runner.sendFrame({
      type: 'message',
      content: 'attachment turn',
      localImages: [attachmentImage],
      replyTurnId: 'turn-data-dir',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-data-dir'),
      15_000,
      'data dir final',
    );

    const prompts = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].msg.params.prompt).toEqual([
      { type: 'text', text: 'attachment turn' },
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
    ]);
  }, HEAVY_TEST_TIMEOUT_MS);

  it('rejects malformed, oversized, excess-count, disallowed-MIME, and unsafe-URI frame.images while accepting safe bounded images', async () => {
    const fixture = createFakeAcpFixture();
    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: { QODER_HARDEN_LOG: fixture.log },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready prompt');

    const validB64 = VALID_PNG.toString('base64');
    const tooManyImages = Array.from({ length: QODER_VISION_MAX_IMAGES + 1 }, () => ({
      mimeType: 'image/png',
      data: validB64,
    }));
    const oversizedB64 = Buffer.alloc(QODER_VISION_MAX_IMAGE_BYTES + 3, 0x41).toString('base64');

    const rejectedFrames: Array<Record<string, unknown>> = [
      { type: 'prompt', text: 'too-many', images: tooManyImages, turnId: 'bad-count', dispatchAttempt: 7 },
      { type: 'prompt', text: 'bad-mime-svg', images: [{ mimeType: 'image/svg+xml', data: validB64 }], turnId: 'bad-mime-svg' },
      { type: 'prompt', text: 'bad-mime-ctl', images: [{ mimeType: 'image/png\n', data: validB64 }], turnId: 'bad-mime-ctl' },
      { type: 'prompt', text: 'empty-b64', images: [{ mimeType: 'image/png', data: '' }], turnId: 'bad-empty' },
      { type: 'prompt', text: 'bad-b64', images: [{ mimeType: 'image/png', data: 'not!valid!base64' }], turnId: 'bad-b64' },
      { type: 'prompt', text: 'oversized-b64', images: [{ mimeType: 'image/png', data: oversizedB64 }], turnId: 'bad-size' },
      { type: 'prompt', text: 'uri-file', images: [{ mimeType: 'image/png', data: validB64, uri: 'file:///etc/passwd' }], turnId: 'bad-uri-file' },
      { type: 'prompt', text: 'uri-loopback', images: [{ mimeType: 'image/png', data: validB64, uri: 'http://127.0.0.1:8080/a.png' }], turnId: 'bad-uri-127' },
      { type: 'prompt', text: 'uri-imds', images: [{ mimeType: 'image/png', data: validB64, uri: 'http://169.254.169.254/latest/meta-data/' }], turnId: 'bad-uri-imds' },
      { type: 'prompt', text: 'uri-rfc1918', images: [{ mimeType: 'image/png', data: validB64, uri: 'http://10.0.0.5/internal.png' }], turnId: 'bad-uri-10' },
      { type: 'prompt', text: 'uri-ipv6-mapped', images: [{ mimeType: 'image/png', data: validB64, uri: 'http://[::ffff:127.0.0.1]/a.png' }], turnId: 'bad-uri-v6' },
      { type: 'prompt', text: 'uri-localhost', images: [{ mimeType: 'image/png', data: validB64, uri: 'http://localhost/a.png' }], turnId: 'bad-uri-local' },
      { type: 'prompt', text: 'uri-ctl', images: [{ mimeType: 'image/png', data: validB64, uri: 'https://cdn.example.com/a.png\r\nX-Injected: 1' }], turnId: 'bad-uri-ctl' },
    ];

    for (const frame of rejectedFrames) {
      runner.sendFrame(frame);
    }

    // Valid follow-up with safe public https uri + normalized MIME
    runner.sendFrame({
      type: 'prompt',
      text: 'good-after-bad',
      images: [
        { mimeType: 'IMAGE/PNG', data: validB64, uri: 'https://cdn.example.com/safe.png' },
      ],
      turnId: 'good-frame-1',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'good-frame-1'),
      15_000,
      'good frame final',
    );

    const invalidLineCount = (runner.getStdout().match(/\[Qoder CLI\] invalid input frame/g) ?? []).length;
    expect(invalidLineCount).toBe(rejectedFrames.length);

    // Every image-validation rejection must settle its own turn so the caller
    // does not wait for a final that can no longer be produced.
    const finalsByTurn = new Map(
      parseOsc777Markers(runner.getStdout())
        .filter(m => m.kind === 'final')
        .map(m => [m.payload.turnId as string, m.payload]),
    );
    for (const frame of rejectedFrames) {
      const rejectedFinal = finalsByTurn.get(frame.turnId as string);
      expect(rejectedFinal, `missing terminal final for ${String(frame.turnId)}`).toBeDefined();
      expect(rejectedFinal?.errorCode).toBe('execution_failed');
    }
    expect(finalsByTurn.get('bad-count')?.dispatchAttempt).toBe(7);

    const prompts = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0].msg.params.prompt).toEqual([
      { type: 'text', text: 'good-after-bad' },
      { type: 'image', mimeType: 'image/png', data: validB64, uri: 'https://cdn.example.com/safe.png' },
    ]);
  }, HEAVY_TEST_TIMEOUT_MS);
});

describe('qoder-runner hardening — cancellation race and --fork-session startup concurrency', () => {
  it('does not send session/prompt when a localImages turn is interrupted while awaiting cold session.open()', async () => {
    const fixture = createFakeAcpFixture();
    const imgDir = makeTempDir('botmux-qh-cancel-');
    const pngPath = join(imgDir, 'pic.png');
    writeFileSync(pngPath, VALID_PNG);
    const releaseOpenFile = join(imgDir, 'release-open');

    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: imgDir,
      env: {
        QODER_HARDEN_LOG: fixture.log,
        QODER_HOLD_OPEN_RELEASE_FILE: releaseOpenFile,
      },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready prompt');

    // Cold turn with localImages enters await session.open(controller.signal)
    runner.sendFrame({
      type: 'message',
      content: 'must-never-reach-prompt-wire',
      localImages: [pngPath],
      replyTurnId: 'turn-cancel-during-open',
    });

    // Wait until session/new is actually in flight on the ACP wire
    await waitFor(
      () => readJsonl(fixture.log).some(e => e.type === 'rpc' && e.msg.method === 'session/new'),
      15_000,
      'session/new in flight',
    );

    // Interrupt before session/new completes, then release session/new
    runner.sendFrame({ type: 'interrupt' });
    writeFileSync(releaseOpenFile, 'go');

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-cancel-during-open'),
      15_000,
      'cancelled turn final',
    );

    const cancelledFinal = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'turn-cancel-during-open',
    );
    expect(cancelledFinal?.payload.errorCode).toBe('cancelled');

    // Wait briefly and confirm ZERO session/prompt RPC was ever dispatched for the cancelled turn
    await new Promise(r => setTimeout(r, 150));
    const promptsBeforeFollowup = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(promptsBeforeFollowup).toHaveLength(0);

    // Runner remains healthy for a subsequent turn
    runner.sendFrame({
      type: 'message',
      content: 'after-cancel-ok',
      replyTurnId: 'turn-after-cancel',
    });
    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-after-cancel'),
      15_000,
      'followup turn final',
    );
    const followupFinal = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'turn-after-cancel',
    );
    expect(followupFinal?.payload.errorCode).toBeUndefined();
    expect(followupFinal?.payload.content).toContain('text=after-cancel-ok');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('defers awaitApply mode and effort commands during --fork-session handshake instead of colliding on session.open()', async () => {
    const fixture = createFakeAcpFixture();
    const releaseForkFile = join(fixture.root, 'release-fork');

    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      extraArgs: ['--fork-session', '--native-session-id', 'source-sess-0'],
      env: {
        QODER_HARDEN_LOG: fixture.log,
        QODER_HOLD_FORK_RELEASE_FILE: releaseForkFile,
      },
    });

    // Wait until session/fork is actively in flight (startupForkPending === true)
    await waitFor(
      () => readJsonl(fixture.log).some(e => e.type === 'rpc' && e.msg.method === 'session/fork'),
      15_000,
      'session/fork in flight',
    );

    // Send awaitApply mode + effort commands while startup fork is still pending
    runner.sendFrame({ type: 'mode', requestId: 'fork-mode-req', mode: 'acceptEdits', awaitApply: true });
    runner.sendFrame({ type: 'effort', requestId: 'fork-effort-req', effort: 'high', awaitApply: true });

    await waitFor(() => {
      const markers = parseOsc777Markers(runner.getStdout());
      return markers.some(m => m.kind === 'mode_result' && m.payload.requestId === 'fork-mode-req')
        && markers.some(m => m.kind === 'effort_result' && m.payload.requestId === 'fork-effort-req');
    }, 15_000, 'deferred mode and effort results during fork');

    const initialMarkers = parseOsc777Markers(runner.getStdout());
    expect(initialMarkers.find(m => m.kind === 'mode_result' && m.payload.requestId === 'fork-mode-req')?.payload)
      .toMatchObject({ status: 'future_only', mode: 'acceptEdits' });
    expect(initialMarkers.find(m => m.kind === 'effort_result' && m.payload.requestId === 'fork-effort-req')?.payload)
      .toMatchObject({ status: 'future_only' });

    // Release startup fork and wait for runner ready
    writeFileSync(releaseForkFile, 'go');
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready after fork');

    // First turn drains both deferred patches onto the forked session cleanly
    runner.sendFrame({ type: 'prompt', text: 'verify-fork-deferred', turnId: 'turn-fork-verify' });
    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-fork-verify'),
      15_000,
      'fork verify turn final',
    );

    const allMarkers = parseOsc777Markers(runner.getStdout());
    expect(allMarkers.find(m => m.kind === 'mode_result' && m.payload.requestId === 'fork-mode-req' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'applied', mode: 'acceptEdits' });
    expect(allMarkers.find(m => m.kind === 'config_result' && m.payload.requestId === 'fork-effort-req' && m.payload.deferredFinal === true)?.payload)
      .toMatchObject({ status: 'applied', reasoningEffort: 'high' });
    const finalPayload = allMarkers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-fork-verify')?.payload;
    expect(finalPayload?.content).toContain('sess=qoder-forked-sess-2');
    expect(finalPayload?.content).toContain('mode=acceptEdits');
    expect(finalPayload?.content).toContain('effort=high');
    expect(runner.getStderr()).not.toContain('qoder_acp_busy');
  }, HEAVY_TEST_TIMEOUT_MS);
});

describe('qoder-runner hardening — shutdown rollback race, repeated signals, stdin EIO, and raw mode restore', () => {
  it('suppresses rollback reconnect/respawn and post-close control markers when SIGTERM arrives mid-control RPC', async () => {
    const fixture = createFakeAcpFixture();
    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: {
        QODER_HARDEN_LOG: fixture.log,
        QODER_HANG_SET_MODEL: '1',
      },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready prompt');

    // Queue a cold config patch, then trigger pre-turn drain via a prompt so
    // `preTurnDrainPending === true` (`isRunnerBusy() === true`) while
    // `applyDeferredConfigIfNeeded` is awaiting `session/set_model`.
    // When SIGTERM arrives here, `finalizeShutdown` has not disposed the
    // session yet — without the closing/shutdownController guards, the aborted
    // set_model would call rollbackQoderRuntime(), respawn a 2nd qodercli,
    // and emit a post-close config_result marker.
    runner.sendFrame({ type: 'config', requestId: 'cfg-mid-close', model: 'qoder-lite' });
    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'config_result' && m.payload.requestId === 'cfg-mid-close' && m.payload.status === 'future_only'),
      15_000,
      'cold config queued',
    );

    runner.sendFrame({ type: 'prompt', text: 'drain-trigger', turnId: 'turn-drain-rb' });
    await waitFor(
      () => readJsonl(fixture.log).some(e => e.type === 'rpc' && e.msg.method === 'session/set_model'),
      15_000,
      'session/set_model in flight during pre-turn drain',
    );

    const spawnsBefore = readJsonl(fixture.log).filter(e => e.type === 'spawn');
    expect(spawnsBefore).toHaveLength(1);
    const acpPid = spawnsBefore[0].pid as number;

    // Send SIGTERM while set_model is in flight inside pre-turn drain
    runner.child.kill('SIGTERM');
    const exit = await runner.closed;
    expect(exit.code).toBe(0);

    const spawnsAfter = readJsonl(fixture.log).filter(e => e.type === 'spawn');
    expect(spawnsAfter).toHaveLength(1);
    const postCloseFinals = parseOsc777Markers(runner.getStdout()).filter(
      m => m.kind === 'config_result' && m.payload.requestId === 'cfg-mid-close' && m.payload.deferredFinal === true,
    );
    expect(postCloseFinals).toHaveLength(0);
    await waitFor(() => !isPidAlive(acpPid), 5_000, 'qodercli subprocess reaped');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('escalates immediately to forceful close on repeated SIGTERM when session/close hangs', async () => {
    const fixture = createFakeAcpFixture();
    const runner = spawnRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: {
        QODER_HARDEN_LOG: fixture.log,
        QODER_HANG_CLOSE: '1',
      },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'ready prompt');

    runner.sendFrame({ type: 'prompt', text: 'warm-close', turnId: 'turn-warm-close' });
    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-warm-close'),
      15_000,
      'warm turn final',
    );
    const acpPid = readJsonl(fixture.log).find(e => e.type === 'spawn')?.pid as number;
    expect(acpPid).toBeGreaterThan(0);

    // First SIGTERM initiates graceful close, which hangs inside session/close
    runner.child.kill('SIGTERM');
    await waitFor(
      () => readJsonl(fixture.log).some(e => e.type === 'close_received'),
      10_000,
      'session/close received',
    );

    // Second SIGTERM immediately escalates to finalizeShutdown(true) -> session.close(false)
    const forceStartedAt = Date.now();
    runner.child.kill('SIGTERM');
    const exit = await runner.closed;
    const forceElapsedMs = Date.now() - forceStartedAt;

    expect(exit.code).toBe(0);
    expect(forceElapsedMs).toBeLessThan(3_500);
    await waitFor(() => !isPidAlive(acpPid), 5_000, 'qodercli subprocess killed');
  }, HEAVY_TEST_TIMEOUT_MS);

  it('handles process.stdin EIO cleanly without leaking qodercli and restores stdin raw mode before exit', async () => {
    const fixture = createFakeAcpFixture();
    const bootDir = makeTempDir('botmux-qh-tty-');
    const rawModeLog = join(bootDir, 'raw-mode.jsonl');
    const bootScript = join(bootDir, 'tty-bootstrap.mts');
    const runnerUrl = pathToFileURL(resolve('src/qoder-runner.ts')).href;

    writeFileSync(bootScript, `
import { appendFileSync } from 'node:fs';

const rawLog = process.env.QODER_RAW_MODE_LOG!;
Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
(process.stdin as any).setRawMode = (flag: boolean) => {
  appendFileSync(rawLog, JSON.stringify({ flag, at: Date.now() }) + '\\n');
  return process.stdin;
};
process.on('SIGUSR2', () => {
  const err = Object.assign(new Error('read EIO'), { code: 'EIO' });
  process.stdin.emit('error', err);
});

await import(${JSON.stringify(runnerUrl)});
`);

    const child = spawnTsScript(
      bootScript,
      ['--qoder-bin', fixture.executable, '--cwd', fixture.root, '--permission-mode', 'yolo'],
      {
        env: {
          ...process.env,
          QODER_HARDEN_LOG: fixture.log,
          QODER_RAW_MODE_LOG: rawModeLog,
        },
      },
    );
    activeChildren.push(child);

    let stdout = '';
    let stderr = '';
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolveClose => {
      child.once('close', (code, signal) => resolveClose({ code, signal }));
    });
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

    await waitFor(() => stdout.includes('›'), 15_000, 'tty runner ready');

    // Warm up ACP subprocess so we can verify it is reaped cleanly on stdin EIO
    const frame = Buffer.from(JSON.stringify({ type: 'prompt', text: 'warm-tty', turnId: 'turn-tty-1' }), 'utf8').toString('base64');
    child.stdin.write(`::botmux-qodercli:${frame}\n`);
    await waitFor(
      () => parseOsc777Markers(stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-tty-1'),
      15_000,
      'tty warm turn final',
    );

    const acpPid = readJsonl(fixture.log).find(e => e.type === 'spawn')?.pid as number;
    expect(acpPid).toBeGreaterThan(0);

    // Inject stdin EIO (simulating sudden controlling PTY teardown)
    child.kill('SIGUSR2');
    const exit = await closed;

    expect(exit.code).toBe(0);
    expect(stderr).not.toContain('read EIO');
    expect(readJsonl(fixture.log).some(e => e.type === 'close_received')).toBe(true);
    await waitFor(() => !isPidAlive(acpPid), 5_000, 'qodercli subprocess reaped after stdin EIO');

    const rawEvents = readJsonl(rawModeLog).map(e => e.flag);
    expect(rawEvents[0]).toBe(true);
    expect(rawEvents[rawEvents.length - 1]).toBe(false);
  }, HEAVY_TEST_TIMEOUT_MS);
});
