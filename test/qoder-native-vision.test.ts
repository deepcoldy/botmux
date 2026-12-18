import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import {
  QODER_VISION_MAX_IMAGES,
  QODER_VISION_MAX_IMAGE_BYTES,
  QODER_VISION_MAX_TOTAL_BYTES,
  detectQoderImageMimeType,
  loadQoderLocalImages,
  parseQoderLocalImagePaths,
} from '../src/services/qoder-vision.js';
import {
  RUNNER_INPUT_MAX_LOCAL_IMAGES,
  encodeRunnerInput,
  normalizeRunnerLocalImages,
  writeRunnerInput,
} from '../src/adapters/cli/runner-input.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import {
  buildFollowUpCliInput,
  buildNewTopicCliInput,
  extractLocalImagePaths,
} from '../src/core/session-manager.js';
import { mergeQueuedCliInput, type PendingCliInput } from '../src/utils/pending-input-queue.js';

// Real 1x1 red PNG (valid IHDR + IDAT + IEND)
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

// Real minimal JPEG (SOI + APP0 JFIF + EOI)
const VALID_JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
  0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
  0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xd9,
]);

// Real 1x1 GIF89a
const VALID_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64',
);

// Real 1x1 lossless WebP (RIFF....WEBPVP8L...)
const VALID_WEBP = Buffer.from(
  'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
  'base64',
);

const FAKE_VISION_ACP = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const logFile = process.env.QODER_VISION_TEST_LOG;
const log = (entry) => {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...entry }) + '\\n');
};
const send = (obj) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
};

const sessionId = 'qoder-vision-sess-1';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', msg });
  const { id, method, params } = msg;

  if (method === 'initialize') {
    // Optional fault injection: the first spawned process exits before
    // answering initialize; the counter file lets the second spawn succeed.
    const countFile = process.env.QODER_VISION_INIT_COUNT_FILE;
    if (process.env.QODER_VISION_FAIL_FIRST_INIT === '1' && countFile) {
      let count = 0;
      try { count = Number(readFileSync(countFile, 'utf8')) || 0; } catch { count = 0; }
      count += 1;
      try { writeFileSync(countFile, String(count)); } catch { /* best effort */ }
      if (count === 1) process.exit(1);
    }
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'qodercli', version: '1.1.104' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: process.env.QODER_FAKE_IMAGE_CAP !== 'false', embeddedContext: true },
          ...(process.env.QODER_VISION_FAKE_QUEUEING === '1'
            ? { _meta: { qoder: { promptQueueing: true } } }
            : {}),
          sessionCapabilities: { resume: {}, close: {}, fork: {}, list: {}, delete: {} },
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId,
        modes: { currentModeId: 'yolo', availableModes: [{ id: 'yolo', name: 'YOLO' }] },
        models: { currentModelId: 'efficient', availableModels: [{ modelId: 'efficient', name: 'Efficient' }] },
        configOptions: [],
      },
    });
    return;
  }

  if (method === 'session/set_mode' || method === 'session/set_model' || method === 'session/close') {
    send({ id, result: {} });
    return;
  }

  if (method === 'session/prompt') {
    const blocks = params?.prompt ?? [];
    const texts = blocks.filter(b => b.type === 'text').map(b => b.text);
    const images = blocks.filter(b => b.type === 'image');
    const summary = 'vision_ok|text=' + texts.join(',') + '|images=' + images.map(i => i.mimeType + ':' + i.data.length).join(',');
    const respond = () => {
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
    };
    // Async head hold: keep this prompt unanswered until the release file
    // appears, without blocking the readline loop so a pipelined successor
    // prompt is still parsed and logged while the head is in flight.
    const holdText = process.env.QODER_VISION_HOLD_TEXT;
    const releaseFile = process.env.QODER_VISION_HOLD_RELEASE_FILE;
    if (holdText && releaseFile && texts.includes(holdText)) {
      const startedAt = Date.now();
      const timer = setInterval(() => {
        let released = false;
        try { released = Boolean(readFileSync(releaseFile, 'utf8')); } catch { released = false; }
        if (released || Date.now() - startedAt > 30_000) {
          clearInterval(timer);
          respond();
        }
      }, 20);
      timer.unref?.();
      return;
    }
    respond();
  }
});
`;

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

function makeTempDir(prefix = 'botmux-qoder-vision-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function terminateChild(child: ChildProcessWithoutNullStreams, graceMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(r => child.once('close', () => r()));
  child.kill('SIGTERM');
  let escalated = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    killTimer = setTimeout(() => {
      escalated = true;
      void killProcessTree(child);
    }, graceMs);
    killTimer.unref?.();
    await Promise.race([
      closed,
      new Promise<void>(r => {
        hardTimer = setTimeout(r, graceMs + 3_000);
        hardTimer.unref?.();
      }),
    ]);
  } finally {
    if (killTimer) clearTimeout(killTimer);
    if (hardTimer) clearTimeout(hardTimer);
  }
  if (!escalated && child.exitCode === null && child.signalCode === null) {
    await killProcessTree(child);
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    await terminateChild(child);
  }
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createFakeAcpFixture() {
  const root = makeTempDir();
  const scriptPath = join(root, 'fake-vision-acp.mjs');
  writeFileSync(scriptPath, FAKE_VISION_ACP);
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

function readJsonl(path: string): any[] {
  try {
    return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, timeoutMs = 20_000, label?: string) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(label ? `timed out waiting for: ${label}` : 'timed out waiting for condition');
    }
    await new Promise(r => setTimeout(r, 20));
  }
}

function spawnQoderRunner(opts: {
  executable: string;
  cwd: string;
  configDir?: string;
  model?: string;
  permissionMode?: string;
  env?: NodeJS.ProcessEnv;
}) {
  const runnerPath = resolve('src/qoder-runner.ts');
  const args = [
    '--qoder-bin', opts.executable,
    '--cwd', opts.cwd,
    '--permission-mode', opts.permissionMode ?? 'yolo',
    ...(opts.configDir ? ['--config-dir', opts.configDir] : []),
    ...(opts.model ? ['--model', opts.model] : []),
  ];
  const child = spawnTsScript(runnerPath, args, {
    env: { ...process.env, ...opts.env },
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  return {
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
    sendFrame(payload: Record<string, unknown>) {
      const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
      child.stdin.write(`::botmux-qodercli:${encoded}\n`);
    },
  };
}

describe('Qoder native vision passthrough — runner-side loading & magic-byte validation', () => {
  it('detects PNG, JPEG, GIF, and WebP strictly from magic bytes and rejects non-images', () => {
    expect(detectQoderImageMimeType(VALID_PNG)).toBe('image/png');
    expect(detectQoderImageMimeType(VALID_JPEG)).toBe('image/jpeg');
    expect(detectQoderImageMimeType(VALID_GIF)).toBe('image/gif');
    expect(detectQoderImageMimeType(VALID_WEBP)).toBe('image/webp');
    expect(detectQoderImageMimeType(Buffer.from('not an image'))).toBeUndefined();
    expect(detectQoderImageMimeType(Buffer.from('<svg></svg>'))).toBeUndefined();
    expect(detectQoderImageMimeType(Buffer.alloc(0))).toBeUndefined();
  });

  it('loads real PNG, JPEG, GIF, and WebP files from disk inside qoder-runner and emits exact ACP image blocks', async () => {
    const fixture = createFakeAcpFixture();
    const imgDir = makeTempDir('botmux-qoder-imgs-');

    const pngPath = join(imgDir, 'photo.bin'); // intentionally non-.png extension to prove magic-byte detection
    const jpegPath = join(imgDir, 'pic.jpg');
    const gifPath = join(imgDir, 'anim.gif');
    const webpPath = join(imgDir, 'sticker.webp');
    writeFileSync(pngPath, VALID_PNG);
    writeFileSync(jpegPath, VALID_JPEG);
    writeFileSync(gifPath, VALID_GIF);
    writeFileSync(webpPath, VALID_WEBP);

    const runner = spawnQoderRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: { QODER_VISION_TEST_LOG: fixture.log },
    });

    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'initial prompt');

    runner.sendFrame({
      type: 'message',
      content: 'Describe these four images.',
      localImages: [pngPath, jpegPath, gifPath, webpPath],
      replyTurnId: 'turn-vision-all-4',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-vision-all-4'),
      15_000,
      'vision turn final',
    );

    const finalMarker = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'turn-vision-all-4',
    );
    expect(finalMarker?.payload.errorCode).toBeUndefined();
    expect(runner.getStderr()).not.toContain('[qoder-vision] WARN');

    const rpcCalls = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].msg.params.prompt).toEqual([
      { type: 'text', text: 'Describe these four images.' },
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
      { type: 'image', mimeType: 'image/jpeg', data: VALID_JPEG.toString('base64') },
      { type: 'image', mimeType: 'image/gif', data: VALID_GIF.toString('base64') },
      { type: 'image', mimeType: 'image/webp', data: VALID_WEBP.toString('base64') },
    ]);

    // Queued follow-up / type-ahead turns with distinct localImages keep exact per-turn attachment binding
    runner.sendFrame({
      type: 'message',
      content: 'Queued turn A',
      localImages: [pngPath],
      replyTurnId: 'turn-vision-queued-a',
    });
    runner.sendFrame({
      type: 'message',
      content: 'Queued turn B',
      localImages: [webpPath],
      replyTurnId: 'turn-vision-queued-b',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-vision-queued-b'),
      15_000,
      'queued vision turns final',
    );

    const allPromptCalls = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(allPromptCalls).toHaveLength(3);
    expect(allPromptCalls[1].msg.params.prompt).toEqual([
      { type: 'text', text: 'Queued turn A' },
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
    ]);
    expect(allPromptCalls[2].msg.params.prompt).toEqual([
      { type: 'text', text: 'Queued turn B' },
      { type: 'image', mimeType: 'image/webp', data: VALID_WEBP.toString('base64') },
    ]);
  });

  it('rejects symlinks, OS FIFOs (non-blocking), oversized images, and spoofed .png text files while still completing the text turn', async () => {
    const fixture = createFakeAcpFixture();
    const imgDir = makeTempDir('botmux-qoder-sec-');

    const validTarget = join(imgDir, 'real-target.png');
    writeFileSync(validTarget, VALID_PNG);

    const symlinkPath = join(imgDir, 'linked.png');
    symlinkSync(validTarget, symlinkPath);

    const fifoPath = join(imgDir, 'pipe.png');
    execFileSync('mkfifo', [fifoPath]);

    const oversizedPath = join(imgDir, 'huge.png');
    const oversizedBuf = Buffer.alloc(QODER_VISION_MAX_IMAGE_BYTES + 64, 0x41);
    VALID_PNG.copy(oversizedBuf, 0);
    writeFileSync(oversizedPath, oversizedBuf);

    const spoofedPngPath = join(imgDir, 'spoofed.png');
    writeFileSync(spoofedPngPath, 'definitely plain text pretending to be a png', 'utf8');

    const missingPath = join(imgDir, 'does-not-exist.png');

    const runner = spawnQoderRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: { QODER_VISION_TEST_LOG: fixture.log },
    });

    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'initial prompt');

    const startedAt = Date.now();
    // Turn 1: ALL images invalid -> fails closed for images, text turn still succeeds!
    runner.sendFrame({
      type: 'message',
      content: 'Text must still succeed despite unsafe images.',
      localImages: [symlinkPath, fifoPath, oversizedPath, spoofedPngPath, missingPath, 'relative/not-abs.png'],
      replyTurnId: 'turn-sec-all-rejected',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-sec-all-rejected'),
      15_000,
      'security rejected turn final',
    );
    const elapsedMs = Date.now() - startedAt;
    // Proves mkfifo did not block waiting for a writer
    expect(elapsedMs).toBeLessThan(10_000);

    const final1 = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'turn-sec-all-rejected',
    );
    expect(final1?.payload.errorCode).toBeUndefined();
    expect(final1?.payload.content).toContain('vision_ok|text=Text must still succeed despite unsafe images.|images=');

    const stderr = runner.getStderr();
    expect(stderr).toContain('[qoder-vision] WARN');
    expect(stderr).toContain('symlink refused');
    expect(stderr).toContain('not a regular file');
    expect(stderr).toContain('exceeds per-image limit');
    expect(stderr).toContain('magic bytes');

    const rpcCalls1 = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(rpcCalls1).toHaveLength(1);
    expect(rpcCalls1[0].msg.params.prompt).toEqual([
      { type: 'text', text: 'Text must still succeed despite unsafe images.' },
    ]);

    // Turn 2: Mix of bad + valid -> only valid image passes through
    runner.sendFrame({
      type: 'message',
      content: 'Mixed turn',
      localImages: [spoofedPngPath, validTarget],
      replyTurnId: 'turn-sec-mixed',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-sec-mixed'),
      15_000,
      'mixed turn final',
    );

    const rpcCalls2 = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(rpcCalls2).toHaveLength(2);
    expect(rpcCalls2[1].msg.params.prompt).toEqual([
      { type: 'text', text: 'Mixed turn' },
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
    ]);
  });

  it('degrades to text-only with a capability warning when initialize omits promptCapabilities.image', async () => {
    const fixture = createFakeAcpFixture();
    const imgDir = makeTempDir('botmux-qoder-nocap-');
    const pngPath = join(imgDir, 'photo.png');
    writeFileSync(pngPath, VALID_PNG);

    const runner = spawnQoderRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: { QODER_VISION_TEST_LOG: fixture.log, QODER_FAKE_IMAGE_CAP: 'false' },
    });

    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'initial prompt');

    runner.sendFrame({
      type: 'message',
      content: 'Image should stay on the text path for old qodercli.',
      localImages: [pngPath],
      replyTurnId: 'turn-no-image-cap',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-no-image-cap'),
      15_000,
      'no-capability turn final',
    );

    const finalMarker = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'turn-no-image-cap',
    );
    expect(finalMarker?.payload.errorCode).toBeUndefined();

    const stderr = runner.getStderr();
    expect(stderr).toContain('[qoder-vision] WARN');
    expect(stderr).toContain('promptCapabilities.image');

    const rpcCalls = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(rpcCalls).toHaveLength(1);
    // No image block may reach an agent that did not advertise image support.
    expect(rpcCalls[0]!.msg.params.prompt).toEqual([
      { type: 'text', text: 'Image should stay on the text path for old qodercli.' },
    ]);
  });

  it('keeps and delivers images when the first open() fails and a reconnect advertises image support', async () => {
    const fixture = createFakeAcpFixture();
    const imgDir = makeTempDir('botmux-qoder-reopen-');
    const pngPath = join(imgDir, 'photo.png');
    writeFileSync(pngPath, VALID_PNG);
    const countFile = join(imgDir, 'init-count');

    const runner = spawnQoderRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: {
        QODER_VISION_TEST_LOG: fixture.log,
        QODER_VISION_FAIL_FIRST_INIT: '1',
        QODER_VISION_INIT_COUNT_FILE: countFile,
      },
    });

    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'initial prompt');

    runner.sendFrame({
      type: 'message',
      content: 'retry-open-image',
      localImages: [pngPath],
      replyTurnId: 'turn-reopen-image',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-reopen-image'),
      20_000,
      'reconnect vision turn final',
    );

    const finalMarker = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'turn-reopen-image',
    );
    expect(finalMarker?.payload.errorCode).toBeUndefined();

    // A failed open must not be misreported as "unsupported capability".
    expect(runner.getStderr()).not.toContain('did not advertise promptCapabilities.image');

    const rpcCalls = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(rpcCalls).toHaveLength(1);
    // The successful second connection advertised image:true, so the image
    // loaded despite the first open failure must be delivered exactly once.
    expect(rpcCalls[0]!.msg.params.prompt).toEqual([
      { type: 'text', text: 'retry-open-image' },
      { type: 'image', mimeType: 'image/png', data: VALID_PNG.toString('base64') },
    ]);
  });

  it('authoritative connection gate drops images when the reconnect advertises no image capability', async () => {
    const fixture = createFakeAcpFixture();
    const imgDir = makeTempDir('botmux-qoder-reopen-nocap-');
    const pngPath = join(imgDir, 'photo.png');
    writeFileSync(pngPath, VALID_PNG);
    const countFile = join(imgDir, 'init-count');

    const runner = spawnQoderRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: {
        QODER_VISION_TEST_LOG: fixture.log,
        QODER_VISION_FAIL_FIRST_INIT: '1',
        QODER_VISION_INIT_COUNT_FILE: countFile,
        QODER_FAKE_IMAGE_CAP: 'false',
      },
    });

    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'initial prompt');

    runner.sendFrame({
      type: 'message',
      content: 'reconnect but no vision cap',
      localImages: [pngPath],
      replyTurnId: 'turn-reopen-nocap',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-reopen-nocap'),
      20_000,
      'reconnect no-cap turn final',
    );

    const finalMarker = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'turn-reopen-nocap',
    );
    expect(finalMarker?.payload.errorCode).toBeUndefined();

    const rpcCalls = readJsonl(fixture.log).filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt');
    expect(rpcCalls).toHaveLength(1);
    // The second (live) connection declared no image support: the authoritative
    // send-time filter must remove the image even though the failed probe kept it.
    expect(rpcCalls[0]!.msg.params.prompt).toEqual([
      { type: 'text', text: 'reconnect but no vision cap' },
    ]);
    expect(runner.getStderr()).toContain('promptCapabilities.image');
  });

  it('pipelines a text successor behind a warm image head without a redundant open() busy collision', async () => {
    const fixture = createFakeAcpFixture();
    const imgDir = makeTempDir('botmux-qoder-pipeline-');
    const pngPath = join(imgDir, 'shot.png');
    writeFileSync(pngPath, VALID_PNG);
    const releaseFile = join(imgDir, 'release');
    const holdText = 'held-image-head';

    const runner = spawnQoderRunner({
      executable: fixture.executable,
      cwd: fixture.root,
      env: {
        QODER_VISION_TEST_LOG: fixture.log,
        QODER_VISION_FAKE_QUEUEING: '1',
        QODER_VISION_HOLD_TEXT: holdText,
        QODER_VISION_HOLD_RELEASE_FILE: releaseFile,
      },
    });
    await waitFor(() => runner.getStdout().includes('›'), 15_000, 'initial prompt');

    // Warm the connection so the image turn takes the warm-capability path.
    runner.sendFrame({ type: 'message', content: 'warmup turn', replyTurnId: 'turn-warm' });
    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'turn-warm'),
      15_000,
      'warmup final',
    );

    // One stdin chunk carrying an image head (held) + a plain text successor.
    const frame = (payload: Record<string, unknown>) =>
      `::botmux-qodercli:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`;
    runner.child.stdin.write(
      frame({ type: 'message', content: holdText, localImages: [pngPath], replyTurnId: 'turn-head' })
      + frame({ type: 'message', content: 'pipelined-text-successor', replyTurnId: 'turn-successor' }),
    );

    const promptTexts = () => readJsonl(fixture.log)
      .filter(e => e.type === 'rpc' && e.msg.method === 'session/prompt')
      .map(e => (e.msg.params?.prompt ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join(','));

    // The successor must reach the wire WHILE the image head is still held.
    // A redundant warm session.open() holds the exclusive op and makes the
    // successor fail qoder_acp_busy and defer until the head settles.
    await waitFor(() => promptTexts().includes('pipelined-text-successor'), 10_000, 'pipelined successor prompt');
    expect(promptTexts()).toContain(holdText);

    writeFileSync(releaseFile, 'go');
    await waitFor(
      () => ['turn-head', 'turn-successor'].every(id =>
        parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === id)),
      15_000,
      'both pipeline turns final',
    );
    for (const id of ['turn-head', 'turn-successor']) {
      const marker = parseOsc777Markers(runner.getStdout()).find(m => m.kind === 'final' && m.payload.turnId === id);
      expect(marker?.payload.errorCode).toBeUndefined();
    }
    expect(runner.getStderr()).not.toContain('qoder_acp_busy');
  });

  it('enforces max image count and total byte budget caps deterministically', () => {
    const dir = makeTempDir('botmux-qoder-caps-');
    const paths: string[] = [];
    for (let i = 0; i < QODER_VISION_MAX_IMAGES + 3; i++) {
      const p = join(dir, `img-${i}.png`);
      writeFileSync(p, VALID_PNG);
      paths.push(p);
    }
    const warnings: string[] = [];
    const blocks = loadQoderLocalImages(paths, { onWarning: w => warnings.push(w) });
    expect(blocks).toHaveLength(QODER_VISION_MAX_IMAGES);
    expect(warnings.some(w => w.includes(`max ${QODER_VISION_MAX_IMAGES}`))).toBe(true);

    // Total byte budget test: 4 images x 3.5 MiB = 14 MiB > 12 MiB cap -> first 3 accepted, 4th skipped
    const chunkSize = Math.floor(3.5 * 1024 * 1024);
    expect(chunkSize).toBeLessThan(QODER_VISION_MAX_IMAGE_BYTES);
    expect(chunkSize * 4).toBeGreaterThan(QODER_VISION_MAX_TOTAL_BYTES);
    const bigBuf = Buffer.alloc(chunkSize, 0x00);
    VALID_PNG.copy(bigBuf, 0);
    const bigPaths: string[] = [];
    for (let i = 0; i < 4; i++) {
      const p = join(dir, `big-${i}.png`);
      writeFileSync(p, bigBuf);
      bigPaths.push(p);
    }
    const budgetWarnings: string[] = [];
    const budgetBlocks = loadQoderLocalImages(bigPaths, { onWarning: w => budgetWarnings.push(w) });
    expect(budgetBlocks).toHaveLength(3);
    expect(budgetWarnings.some(w => w.includes('total byte budget'))).toBe(true);

    // Non-array frame.localImages degrades gracefully
    const parseWarnings: string[] = [];
    expect(parseQoderLocalImagePaths('not-an-array', w => parseWarnings.push(w))).toBeUndefined();
    expect(parseWarnings).toHaveLength(1);
  });
});

describe('Qoder native vision passthrough — upstream wiring (runner-input, qodercli adapter, session-manager, queue)', () => {
  it('encodes only compact localImages file paths in runner-input frames (never multi-MB base64 over tmux)', async () => {
    const dir = makeTempDir('botmux-qoder-wire-');
    const bigPngPath = join(dir, 'big-attachment.png');
    const twoMbPng = Buffer.alloc(2 * 1024 * 1024, 0x22);
    VALID_PNG.copy(twoMbPng, 0);
    writeFileSync(bigPngPath, twoMbPng);

    const textChunks: string[] = [];
    const specialKeys: string[] = [];
    const pty = {
      write() { return true; },
      sendText(text: string) { textChunks.push(text); return true; },
      sendSpecialKeys(...keys: string[]) { specialKeys.push(...keys); return true; },
    };

    const adapter = createQodercliAdapter('/bin/true');
    expect(adapter.writeStructuredInput).toBeTypeOf('function');

    const res = await adapter.writeStructuredInput!(
      pty,
      'Check this screenshot\n<attachments>\n- image: ' + bigPngPath + '\n</attachments>',
      {
        text: 'Check this screenshot',
        localImages: [{ path: bigPngPath, detail: 'original' }],
      },
      { turnId: 'om_turn_vision_1', dispatchAttempt: 1, localImages: [bigPngPath] },
    );

    expect(res).toEqual({ submitted: true, submissionDisposition: 'submitted' });
    const fullLine = textChunks.join('');
    // Proves ONLY tiny path strings traverse tmux send-keys (NOT the 2 MiB base64 payload!)
    expect(Buffer.byteLength(fullLine, 'utf8')).toBeLessThan(2048);
    expect(fullLine.startsWith('::botmux-qodercli:')).toBe(true);

    const decoded = JSON.parse(
      Buffer.from(fullLine.slice('::botmux-qodercli:'.length), 'base64').toString('utf8'),
    );
    expect(decoded).toEqual({
      type: 'message',
      content: 'Check this screenshot\n<attachments>\n- image: ' + bigPngPath + '\n</attachments>',
      replyTurnId: 'om_turn_vision_1',
      replyDispatchAttempt: 1,
      localImages: [bigPngPath],
    });
    expect(specialKeys).toEqual(['Enter', 'Enter']);

    // Bounds & dedup in normalizeRunnerLocalImages / encodeRunnerInput
    const manyPaths = Array.from({ length: RUNNER_INPUT_MAX_LOCAL_IMAGES + 4 }, (_, i) => `/tmp/img-${i}.png`);
    const normalized = normalizeRunnerLocalImages([
      manyPaths[0]!,
      manyPaths[0]!, // duplicate
      'bad\x00path.png',
      '   ',
      ...manyPaths.slice(1),
    ]);
    expect(normalized).toHaveLength(RUNNER_INPUT_MAX_LOCAL_IMAGES);
    expect(normalized).toEqual(manyPaths.slice(0, RUNNER_INPUT_MAX_LOCAL_IMAGES));

    const encodedWithoutImages = JSON.parse(
      Buffer.from(encodeRunnerInput('plain text'), 'base64').toString('utf8'),
    );
    expect(encodedWithoutImages).toEqual({ type: 'message', content: 'plain text' });
    expect('localImages' in encodedWithoutImages).toBe(false);

    // Direct writeInput also forwards context.localImages cleanly
    const rawWrites: string[] = [];
    await adapter.writeInput(
      { write(data) { rawWrites.push(data); return true; } },
      'follow-up with image',
      { turnId: 'om_turn_vision_2', dispatchAttempt: 0, localImages: [bigPngPath] },
    );
    const decodedDirect = JSON.parse(
      Buffer.from(rawWrites[0]!.slice('::botmux-qodercli:'.length, -1), 'base64').toString('utf8'),
    );
    expect(decodedDirect.localImages).toEqual([bigPngPath]);
  });

  it('extracts image attachment paths for qodercli in session-manager while keeping <attachments> text intact', () => {
    const attachments = [
      { type: 'image' as const, path: '/tmp/botmux-attach/img-1.png', fileName: 'img-1.png' },
      { type: 'file' as const, path: '/tmp/botmux-attach/spec.pdf', fileName: 'spec.pdf' },
      { type: 'image' as const, path: '/tmp/botmux-attach/img-1.png', fileName: 'img-1-dup.png' },
      { type: 'image' as const, path: 'relative/img.png', fileName: 'rel.png' },
      { type: 'image' as const, path: '/tmp/botmux-attach/img-2.webp', fileName: 'img-2.webp' },
    ];

    expect(extractLocalImagePaths(attachments)).toEqual([
      '/tmp/botmux-attach/img-1.png',
      '/tmp/botmux-attach/img-2.webp',
    ]);

    const opening = buildNewTopicCliInput(
      'Please inspect these files',
      'sess-qoder-vision-1',
      'qodercli',
      undefined,
      attachments,
    );
    expect(opening.localImages).toEqual([
      '/tmp/botmux-attach/img-1.png',
      '/tmp/botmux-attach/img-2.webp',
    ]);
    expect(opening.content).toContain('<attachments');
    expect(opening.content).toContain('/tmp/botmux-attach/img-1.png');
    expect(opening.content).toContain('/tmp/botmux-attach/spec.pdf');

    const followUp = buildFollowUpCliInput('And look at this too', 'sess-qoder-vision-1', {
      cliId: 'qodercli',
      attachments,
    });
    expect(followUp.localImages).toEqual([
      '/tmp/botmux-attach/img-1.png',
      '/tmp/botmux-attach/img-2.webp',
    ]);
    expect(followUp.content).toContain('<attachments');

    // Non-qodercli CLIs do not receive qodercli's top-level localImages field
    const claudeOpening = buildNewTopicCliInput(
      'Inspect',
      'sess-claude-1',
      'claude-code',
      undefined,
      attachments,
    );
    expect(claudeOpening.localImages).toBeUndefined();
  });

  it('keeps queued turns with localImages unmerged in PendingCliInput queue', () => {
    // Use the same authenticated principal so the trusted-caller gate does not
    // decide the merge; the localImages barrier itself must be the blocker.
    const caller = { senderType: 'user' as const, requestUserOpenId: 'ou_vision_merge_test' };

    const pending: PendingCliInput[] = [
      { content: 'turn 1', turnId: 'om_1', trustedCaller: caller, localImages: ['/tmp/a.png'] },
    ];
    expect(mergeQueuedCliInput(pending, { content: 'turn 2', turnId: 'om_2', trustedCaller: caller })).toBe(false);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.content).toBe('turn 1');

    // Images on the NEXT item must also block: merging would retain only the
    // tail and silently drop the next turn's paths.
    const pendingNext: PendingCliInput[] = [
      { content: 'turn 3', turnId: 'om_3', trustedCaller: caller },
    ];
    expect(
      mergeQueuedCliInput(pendingNext, {
        content: 'turn 4',
        turnId: 'om_4',
        trustedCaller: caller,
        localImages: ['/tmp/b.png'],
      }),
    ).toBe(false);
    expect(pendingNext).toHaveLength(1);
    expect(pendingNext[0]!.content).toBe('turn 3');
  });
});

const e2eAuthSource = process.env.QODER_E2E_AUTH_DIR?.trim();
const hasRealQoderBinary = (() => {
  try {
    execFileSync('qodercli', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const runRealVisionE2E = Boolean(
  e2eAuthSource && existsSync(join(e2eAuthSource, '.auth')) && hasRealQoderBinary,
);

describe.skipIf(!runRealVisionE2E)('REAL qodercli --acp Vision E2E (isolated QODER_CONFIG_DIR)', () => {
  it('delivers a real 1x1 PNG via localImages to real qodercli --acp with model=efficient and completes cleanly', async () => {
    const workRoot = makeTempDir('botmux-qoder-real-vision-');
    const isolatedConfigDir = join(workRoot, 'qoder-config');
    const workspaceDir = join(workRoot, 'workspace');
    // Copy ONLY .auth read-only from QODER_E2E_AUTH_DIR into isolated temp QODER_CONFIG_DIR;
    // never touch or mutate ~/.qoder!
    cpSync(join(e2eAuthSource!, '.auth'), join(isolatedConfigDir, '.auth'), { recursive: true });
    execFileSync('mkdir', ['-p', workspaceDir]);

    const pngPath = join(workRoot, 'pixel.png');
    writeFileSync(pngPath, VALID_PNG);

    const runner = spawnQoderRunner({
      executable: 'qodercli',
      cwd: workspaceDir,
      configDir: isolatedConfigDir,
      model: 'efficient',
      permissionMode: 'default',
      env: { QODER_CONFIG_DIR: isolatedConfigDir },
    });

    await waitFor(() => runner.getStdout().includes('›'), 20_000, 'real qodercli runner ready');

    runner.sendFrame({
      type: 'message',
      content: 'Confirm you received this image in one short sentence.',
      localImages: [pngPath],
      replyTurnId: 'real-vision-e2e-1',
    });

    await waitFor(
      () => parseOsc777Markers(runner.getStdout()).some(m => m.kind === 'final' && m.payload.turnId === 'real-vision-e2e-1'),
      60_000,
      'real qodercli vision final',
    );

    const finalMarker = parseOsc777Markers(runner.getStdout()).find(
      m => m.kind === 'final' && m.payload.turnId === 'real-vision-e2e-1',
    );
    expect(finalMarker).toBeDefined();
    expect(finalMarker?.payload.errorCode).toBeUndefined();
    expect(typeof finalMarker?.payload.content).toBe('string');
    expect(finalMarker?.payload.content.trim().length).toBeGreaterThan(0);
    expect(runner.getStderr()).not.toContain('[qoder-vision] WARN');
  }, 90_000);
});
