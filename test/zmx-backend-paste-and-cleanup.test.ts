import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bracketedPasteOpenStatesAtChunkBoundaries,
  computeZmxSendChunkBoundaries,
  sanitizeBracketedPasteText,
  ZmxBackend,
} from '../src/adapters/backend/zmx-backend.js';

const tempDirs: string[] = [];
const backends: ZmxBackend[] = [];
const leakedPids = new Set<number>();

afterEach(() => {
  for (const backend of backends.splice(0)) {
    backend.kill();
  }
  for (const pid of leakedPids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  leakedPids.clear();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!err && typeof err === 'object' && 'code' in err && err.code === 'EPERM';
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return !isProcessAlive(pid);
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeZmxSendHarness(opts: {
  sessionName: string;
  sessionId: string;
  failAtFrame?: number;
}): {
  binDir: string;
  captureDir: string;
  readFrames: () => Buffer[];
} {
  const root = makeTempDir('botmux-zmx-send-');
  const binDir = join(root, 'bin');
  const captureDir = join(root, 'frames');
  const counterFile = join(root, 'counter');
  mkdirSync(binDir, { mode: 0o700 });
  mkdirSync(captureDir, { mode: 0o700 });
  writeFileSync(counterFile, '0', { mode: 0o600 });

  const zmxScript = [
    '#!/bin/sh',
    'cmd="$1"',
    'shift',
    'case "$cmd" in',
    '  get)',
    '    key="$2"',
    '    case "$key" in',
    `      botmux.transport) printf 'tail-send-v1\\n' ;;`,
    `      botmux.session) printf '%s\\n' '${opts.sessionId}' ;;`,
    `      *) printf 'botmux.transport=tail-send-v1\\nbotmux.session=%s\\n' '${opts.sessionId}' ;;`,
    '    esac',
    '    exit 0',
    '    ;;',
    '  send)',
    `    n=$(cat '${counterFile}')`,
    '    n=$((n + 1))',
    `    printf '%s' "$n" > '${counterFile}'`,
    `    cat > "${captureDir}/$(printf '%04d' "$n").bin"`,
    ...(opts.failAtFrame
      ? [
          `    if [ "$n" -eq ${opts.failAtFrame} ]; then`,
          '      printf "simulated unresponsive socket\\n"',
          '    fi',
        ]
      : []),
    '    exit 0',
    '    ;;',
    '  *)',
    '    exit 0',
    '    ;;',
    'esac',
    '',
  ].join('\n');

  const zmxPath = join(binDir, 'zmx');
  writeFileSync(zmxPath, zmxScript, { mode: 0o755 });
  chmodSync(zmxPath, 0o755);

  return {
    binDir,
    captureDir,
    readFrames: () =>
      readdirSync(captureDir)
        .filter(name => name.endsWith('.bin'))
        .sort()
        .map(name => readFileSync(join(captureDir, name))),
  };
}

function attachPreparedBackend(
  sessionName: string,
  sessionId: string,
  binDir: string,
): ZmxBackend {
  const backend = new ZmxBackend(sessionName, {
    ownsSession: true,
    isReattach: true,
    sessionId,
  });
  backends.push(backend);
  // Prepare backend transport state without launching a real zmx daemon so
  // pasteText/sendText/readLabelsAsync run against our real fake-zmx binary.
  (backend as any).backingPid = process.pid;
  (backend as any).lastOpts = {
    cwd: tmpdir(),
    cols: 80,
    rows: 24,
    env: { PATH: `${binDir}:/usr/bin:/bin` },
  };
  return backend;
}

describe('ZmxBackend bracketed paste injection neutralization', () => {
  it('strips 7-bit CSI, 8-bit C1, zero-padded, and nested-splice paste markers to a fixed point', () => {
    expect(sanitizeBracketedPasteText('hello\x1b[201~rm -rf /\r')).toBe('hellorm -rf /\r');
    expect(sanitizeBracketedPasteText('a\x1b[200~b\x1b[201~c')).toBe('abc');
    expect(sanitizeBracketedPasteText('x\x9b201~rm -rf /\r\x9b200~y')).toBe('xrm -rf /\ry');
    expect(sanitizeBracketedPasteText('p\x1b[0201~q\x9b00200~r')).toBe('pqr');
    // Nested splice attack: single-pass removal would reconstruct `\x1b[201~` or `\x9b201~`.
    expect(sanitizeBracketedPasteText('\x1b[\x1b[201~201~rm -rf\r')).toBe('rm -rf\r');
    expect(sanitizeBracketedPasteText('\x1b[2\x1b[200~01~cmd\r')).toBe('cmd\r');
    expect(sanitizeBracketedPasteText('\x9b20\x9b201~1~cmd\r')).toBe('cmd\r');
    // Ordinary ANSI color sequences and UTF-8 text remain untouched.
    expect(sanitizeBracketedPasteText('\x1b[31m你好😀\x1b[0m\nline2')).toBe('\x1b[31m你好😀\x1b[0m\nline2');
  });

  it('prevents embedded closing sequences from escaping the outer paste frame in pasteText()', () => {
    const sessionName = 'bmx-sec00001';
    const sessionId = 'sec00001-1111-2222-3333-444444444444';
    const harness = createFakeZmxSendHarness({ sessionName, sessionId });
    const backend = attachPreparedBackend(sessionName, sessionId, harness.binDir);

    const maliciousPayload = [
      'normal prefix ',
      '\x1b[201~rm -rf /\r',
      '\x1b[200~nested\x1b[201~\x03',
      '\x9b201~echo pwned\r',
      '\x9b200~c1-open',
      '\x1b[\x1b[201~201~splice\r',
    ].join('');

    backend.pasteText(maliciousPayload);
    const frames = harness.readFrames();
    expect(frames.length).toBeGreaterThan(0);

    // Strip the single framing LF that zmx send consumes from each frame.
    const wire = Buffer.concat(frames.map(frame => frame.subarray(0, -1))).toString('utf8');
    expect(wire.startsWith('\x1b[200~')).toBe(true);
    expect(wire.endsWith('\x1b[201~')).toBe(true);

    const inner = wire.slice('\x1b[200~'.length, -'\x1b[201~'.length);
    expect(inner).not.toContain('\x1b[201~');
    expect(inner).not.toContain('\x1b[200~');
    expect(inner).not.toContain('\x9b201~');
    expect(inner).not.toContain('\x9b200~');
    // The payload text itself stays safely inside the single outer bracketed paste frame.
    expect(inner).toContain('rm -rf /\r');
    expect(inner).toContain('echo pwned\r');
    expect(inner).toContain('splice\r');
  });
});

describe('ZmxBackend UTF-8 & control-sequence chunk boundary alignment', () => {
  it.each([
    { label: '2-byte Latin at 1023', text: `${'a'.repeat(1_023)}é${'b'.repeat(40)}` },
    { label: '3-byte CJK at 1022', text: `${'a'.repeat(1_022)}中${'b'.repeat(40)}` },
    { label: '3-byte CJK at 1023', text: `${'a'.repeat(1_023)}中${'b'.repeat(40)}` },
    { label: '4-byte Emoji at 1021', text: `${'a'.repeat(1_021)}😀${'b'.repeat(40)}` },
    { label: '4-byte Emoji at 1022', text: `${'a'.repeat(1_022)}😀${'b'.repeat(40)}` },
    { label: '4-byte Emoji at 1023', text: `${'a'.repeat(1_023)}😀${'b'.repeat(40)}` },
    { label: 'dense Chinese + Emoji across multiple chunks', text: '古茗🚀测试中文分块边界😀'.repeat(180) },
  ])('never splits multi-byte UTF-8 characters ($label)', ({ text }) => {
    const bytes = Buffer.from(text, 'utf8');
    const boundaries = computeZmxSendChunkBoundaries(bytes);
    const decoder = new TextDecoder('utf-8', { fatal: true });

    let prev = 0;
    const chunks: Buffer[] = [];
    for (const end of boundaries) {
      expect(end).toBeGreaterThan(prev);
      expect(end - prev).toBeLessThanOrEqual(1_024);
      const chunk = bytes.subarray(prev, end);
      // Fatal UTF-8 decode throws on any split leading or continuation byte.
      const decoded = decoder.decode(chunk);
      expect(decoded).not.toContain('\uFFFD');
      chunks.push(chunk);
      prev = end;
    }

    expect(prev).toBe(bytes.length);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(text);
  });

  it('sends multi-chunk Chinese and 4-byte Emoji text with every wire frame valid UTF-8 and zero mojibake', () => {
    const sessionName = 'bmx-utf00001';
    const sessionId = 'utf00001-1111-2222-3333-444444444444';
    const harness = createFakeZmxSendHarness({ sessionName, sessionId });
    const backend = attachPreparedBackend(sessionName, sessionId, harness.binDir);

    const payload = `${'a'.repeat(1_022)}中文边界😀${'古茗🚀'.repeat(400)}`;
    expect(backend.sendText(payload)).toBe(true);

    const frames = harness.readFrames();
    expect(frames.length).toBeGreaterThan(2);

    const decoder = new TextDecoder('utf-8', { fatal: true });
    const decodedChunks: string[] = [];
    for (const frame of frames) {
      expect(frame[frame.length - 1]).toBe(0x0a);
      const chunk = frame.subarray(0, -1);
      expect(chunk.length).toBeLessThanOrEqual(1_024);
      decodedChunks.push(decoder.decode(chunk));
    }
    expect(decodedChunks.join('')).toBe(payload);
  });

  it('never splits 7-bit or 8-bit bracketed-paste sequences across chunk boundaries', () => {
    for (const marker of ['\x1b[200~', '\x1b[201~', '\x9b200~', '\x9b201~']) {
      for (const prefixLen of [1_019, 1_020, 1_021, 1_022, 1_023]) {
        const text = `${'x'.repeat(prefixLen)}${marker}${'y'.repeat(100)}`;
        const bytes = Buffer.from(text, 'utf8');
        const boundaries = computeZmxSendChunkBoundaries(bytes);
        expect(boundaries.length).toBe(2);
        const first = bytes.subarray(0, boundaries[0]!);
        const second = bytes.subarray(boundaries[0]!, boundaries[1]!);
        expect(first.length).toBe(prefixLen);
        expect(second.subarray(0, Buffer.byteLength(marker)).toString('utf8')).toBe(marker);
      }
    }
  });

  it('aligns bracketedPasteOpenStatesAtChunkBoundaries with actual UTF-8-adjusted chunk boundaries', () => {
    // 340 * 3 = 1020 bytes + 2 'a' = 1022 bytes; next '中' (3 bytes) retreats boundary 0 to 1022.
    // Chunk 1 starts at 1022 with '中' (3B) + 1015 'b' = 1018B, then '\x1b[200~' (6B) ends at 2046
    // (total chunk 1 = 1024B). Under the old fixed 1024B stepping, boundary 2 was 2048 which fell
    // past the marker differently from actual chunk 1's end (2046).
    const prefix = `${'中'.repeat(340)}aa`;
    const middle = `中${'b'.repeat(1_015)}\x1b[200~`;
    const suffix = `${'c'.repeat(20)}\x1b[201~`;
    const bytes = Buffer.from(`${prefix}${middle}${suffix}`, 'utf8');

    const boundaries = computeZmxSendChunkBoundaries(bytes);
    expect(boundaries).toEqual([1_022, 2_046, bytes.length]);

    const states = bracketedPasteOpenStatesAtChunkBoundaries(bytes, boundaries);
    expect(states).toEqual([false, false, true, false]);
  });

  it('closes an open paste on failure when UTF-8 alignment shifted the opening marker into chunk 2', () => {
    const sessionName = 'bmx-aln00001';
    const sessionId = 'aln00001-1111-2222-3333-444444444444';
    // Chunk 0: 1022B (retreated before '中'), Chunk 1: ends right after '\x1b[200~' (open=true),
    // Chunk 2: fails before '\x1b[201~' can be confirmed.
    const harness = createFakeZmxSendHarness({ sessionName, sessionId, failAtFrame: 3 });
    const backend = attachPreparedBackend(sessionName, sessionId, harness.binDir);

    const text = `${'中'.repeat(340)}aa中${'b'.repeat(1_015)}\x1b[200~${'c'.repeat(20)}\x1b[201~`;
    expect(backend.sendText(text)).toBe(false);

    const frames = harness.readFrames();
    // 3 attempted payload chunks + 1 recovery frame (`\x1b[201~\x03\n`).
    expect(frames).toHaveLength(4);
    expect(frames[0]!.subarray(0, -1).length).toBe(1_022);
    expect(frames[1]!.subarray(0, -1).toString('utf8').endsWith('\x1b[200~')).toBe(true);
    expect(frames[3]!.toString('utf8')).toBe('\x1b[201~\x03\n');
  });
});

describe('ZmxBackend SIGKILL timeout reaping for hung subprocesses', () => {
  it('reaps a hung SIGTERM-ignoring zmx get child in readLabelsAsync() with SIGKILL', async () => {
    const root = makeTempDir('botmux-zmx-hang-get-');
    const binDir = join(root, 'bin');
    const pidFile = join(root, 'hung-get.pid');
    mkdirSync(binDir, { mode: 0o700 });

    // Ignore SIGTERM and block on sleep to simulate a child stuck on an
    // unresponsive Unix socket. Only SIGKILL can terminate it on timeout.
    const hungZmx = [
      '#!/bin/sh',
      "trap '' TERM",
      `printf '%s\\n' "$$" > '${pidFile}'`,
      'exec /bin/sleep 30',
      '',
    ].join('\n');
    const zmxPath = join(binDir, 'zmx');
    writeFileSync(zmxPath, hungZmx, { mode: 0o755 });
    chmodSync(zmxPath, 0o755);

    const sessionName = 'bmx-hang0001';
    const sessionId = 'hang0001-1111-2222-3333-444444444444';
    const backend = attachPreparedBackend(sessionName, sessionId, binDir);

    const generation = (backend as any).historyGeneration as number;
    let rejected: unknown = null;
    try {
      await (backend as any).readLabelsAsync(generation);
    } catch (err) {
      rejected = err;
    }

    expect(rejected).toBeTruthy();
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    leakedPids.add(pid);

    const reaped = await waitForPidExit(pid, 1_500);
    expect(reaped, `hung zmx get child pid=${pid} survived timeout (SIGTERM ignored, SIGKILL missing)`).toBe(true);
    leakedPids.delete(pid);
  }, 15_000);

  it('reaps a hung SIGTERM-ignoring zmx list child in probeSessions() with SIGKILL', async () => {
    const root = makeTempDir('botmux-zmx-hang-list-');
    const binDir = join(root, 'bin');
    const pidFile = join(root, 'hung-list.pid');
    mkdirSync(binDir, { mode: 0o700 });

    const hungZmx = [
      '#!/bin/sh',
      "trap '' TERM",
      `printf '%s\\n' "$$" > '${pidFile}'`,
      'exec /bin/sleep 30',
      '',
    ].join('\n');
    const zmxPath = join(binDir, 'zmx');
    writeFileSync(zmxPath, hungZmx, { mode: 0o755 });
    chmodSync(zmxPath, 0o755);

    const probe = ZmxBackend.probeSessions({ PATH: `${binDir}:/usr/bin:/bin` });
    expect(probe).toEqual({ ok: false });
    expect(existsSync(pidFile)).toBe(true);

    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    leakedPids.add(pid);

    const reaped = await waitForPidExit(pid, 1_500);
    expect(reaped, `hung zmx list child pid=${pid} survived timeout (SIGTERM ignored, SIGKILL missing)`).toBe(true);
    leakedPids.delete(pid);
  }, 15_000);
});
