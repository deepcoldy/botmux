/**
 * Behavioral hardening tests for src/dsh-runner.ts:
 * - Path & identifier boundary isolation (sessionId / dshProfile / symlinks)
 * - Promise.race cancellation/timeout unhandled-rejection elimination
 * - DshJsonRpcClient stdin EPIPE guard, EBADF resilience, and SIGKILL backstop
 * - RunnerLifecycleController fatal shutdown fence & stopRunner timer cleanup
 * - Input stream multi-byte UTF-8 decoding and bounded buffer protection
 * - End-to-end subprocess checks against real src/dsh-runner.ts
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DshJsonRpcClient,
  RunnerLifecycleController,
  createInputStreamParser,
  ensureProfileDir,
  isFatalRunnerError,
  raceSettledSafely,
  resolveContainedPath,
  validateSafeIdentifier,
} from '../src/dsh-runner.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { resolveNodeExecutable, spawnTsScript } from './helpers/ts-runner.js';

const RUNNER_PATH = resolve('src/dsh-runner.ts');
const FAKE_SERVER = resolve('test/fixtures/fake-dsh-server.mjs');
const CONTROL_PREFIX = '::botmux-dsh:';

function makeFrame(content: string): string {
  return `${CONTROL_PREFIX}${Buffer.from(JSON.stringify({ type: 'message', content }), 'utf8').toString('base64')}\n`;
}

function parseMarkers(stdout: string): Array<{ kind: string; payload: any }> {
  const markers: Array<{ kind: string; payload: any }> = [];
  const re = /\x1b\]777;botmux:([a-z][a-z0-9_-]*):([A-Za-z0-9+/=]+)\x07/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(stdout))) {
    markers.push({ kind: match[1]!, payload: JSON.parse(Buffer.from(match[2]!, 'base64').toString('utf8')) });
  }
  return markers;
}

async function waitFor(
  predicate: () => boolean,
  { timeout = 15_000, interval = 30, label = 'condition' }: { timeout?: number; interval?: number; label?: string } = {},
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, interval));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const tempDirs: string[] = [];
const liveChildren = new Set<ChildProcessWithoutNullStreams>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutableScript(dir: string, filename: string, body: string): string {
  const nodeBin = resolveNodeExecutable();
  if (!nodeBin) throw new Error('node executable not found on PATH');
  const scriptPath = join(dir, filename);
  writeFileSync(scriptPath, `#!${nodeBin}\n${body}\n`, { encoding: 'utf8', mode: 0o755 });
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

afterEach(() => {
  for (const child of liveChildren) {
    try { child.kill('SIGKILL'); } catch { /* already exited */ }
  }
  liveChildren.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('dsh-runner path and identifier isolation', () => {
  it.each([
    '550e8400-e29b-41d4-a716-446655440000',
    'test-session',
    'topic_a.1',
    'botmux',
    'custom-profile',
    's1',
  ])('accepts valid safe identifier: %s', value => {
    expect(validateSafeIdentifier(value, 'test')).toBe(value);
  });

  it.each([
    '',
    '.',
    '..',
    '../escape',
    '..\\escape',
    'a/b',
    'a\\b',
    '--flag',
    '-p',
    'foo\n- id: evil',
    'foo\rbar',
    'foo\0bar',
    'has space',
    'a'.repeat(153),
  ])('rejects unsafe identifier: %j', value => {
    expect(() => validateSafeIdentifier(value, 'test')).toThrow(/Invalid test/);
  });

  it('contains resolved paths strictly inside the base directory', () => {
    const base = makeTempDir('dsh-contain-');
    const resolved = resolveContainedPath(base, 'profile-01', 'profile');
    expect(resolved).toBe(join(resolve(base), 'profile-01'));
    expect(() => resolveContainedPath(base, '../outside', 'profile')).toThrow(/Invalid profile/);
    expect(() => resolveContainedPath(base, 'nested/path', 'profile')).toThrow(/Invalid profile/);
  });

  it('rejects unsafe profile names and symlinks in ensureProfileDir without touching outside files', () => {
    const root = makeTempDir('dsh-profile-sec-');
    const dshHome = join(root, 'dsh-home');
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    const sentinel = join(outside, 'sentinel.txt');
    writeFileSync(sentinel, 'untouched', 'utf8');

    const noopBin = writeExecutableScript(root, 'noop-dsh.mjs', 'process.exit(0);');

    // Traversal, flag injection, and YAML injection must all fail before touching disk.
    for (const badName of ['../outside', '--inject', 'evil\n- id: pwned', 'a/b']) {
      expect(() => ensureProfileDir(badName, noopBin, { dshHome })).toThrow(/Invalid DSH profile name/);
    }
    expect(existsSync(join(outside, 'package.json'))).toBe(false);

    // A symlinked profile directory pointing outside must be rejected.
    const profilesBase = join(dshHome, 'profiles');
    mkdirSync(profilesBase, { recursive: true });
    symlinkSync(outside, join(profilesBase, 'symdir'));
    expect(() => ensureProfileDir('symdir', noopBin, { dshHome })).toThrow(/symlink/i);
    expect(existsSync(join(outside, 'package.json'))).toBe(false);

    // A symlinked config leaf inside a profile directory must be rejected without clobbering target.
    const leafDir = join(profilesBase, 'symleaf');
    mkdirSync(leafDir, { recursive: true });
    symlinkSync(sentinel, join(leafDir, 'cordis.patch.yml'));
    expect(() => ensureProfileDir('symleaf', noopBin, { dshHome })).toThrow(/symlink/i);
    expect(readFileSync(sentinel, 'utf8')).toBe('untouched');

    // A legitimate profile succeeds and writes valid skeleton files cleanly.
    const okDir = ensureProfileDir('clean-profile', noopBin, { dshHome });
    expect(okDir).toBe(join(resolve(dshHome), 'profiles', 'clean-profile'));
    expect(JSON.parse(readFileSync(join(okDir, 'package.json'), 'utf8')).name).toBe('dsh-profile-clean-profile');
    expect(readFileSync(join(okDir, 'cordis.patch.yml'), 'utf8')).toContain('DSH profile: clean-profile');
  });

  it('refuses symlinked cordis.patch.yml during botmux profile migration', () => {
    const root = makeTempDir('dsh-migrate-sec-');
    const dshHome = join(root, 'dsh-home');
    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    const target = join(outside, 'victim.yml');
    writeFileSync(target, [
      '# DSH profile: botmux (headless JSON-RPC server)',
      '# Auto-generated by botmux.',
      '- insert:',
      '    - id: sdk-jsonrpc-server',
      "      name: '@deepseek-ai/dsh-sdk-jsonrpc-server'",
      '',
    ].join('\n'), 'utf8');

    const botmuxDir = join(dshHome, 'profiles', 'botmux');
    mkdirSync(botmuxDir, { recursive: true });
    writeFileSync(join(botmuxDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-botmux',
      dependencies: { '@deepseek-ai/dsh-sdk-jsonrpc-server': '^0.1.1-rc.1' },
    }) + '\n', 'utf8');
    writeFileSync(join(botmuxDir, 'cordis.yml'), '[]\n', 'utf8');
    symlinkSync(target, join(botmuxDir, 'cordis.patch.yml'));

    const noopBin = writeExecutableScript(root, 'noop-dsh.mjs', 'process.exit(0);');
    expect(() => ensureProfileDir('botmux', noopBin, { dshHome })).toThrow(/symlink/i);
    expect(readFileSync(target, 'utf8')).not.toContain('tool-ask-user');
  });
});

describe('raceSettledSafely unhandled rejection prevention', () => {
  it('absorbs delayed loser rejection (watchdog rejects before web prompt aborts)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectWebPrompt!: (err: Error) => void;
      const webPrompt = new Promise<void>((_res, rej) => { rejectWebPrompt = rej; });
      const watchdog = Promise.reject(new Error('dsh turn timed out after 50ms'));

      await expect(raceSettledSafely([webPrompt, watchdog])).rejects.toThrow('timed out after 50ms');

      // Now the losing web prompt rejects asynchronously with AbortError.
      rejectWebPrompt(new Error('AbortError: request aborted'));
      await new Promise(r => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('absorbs same-tick dual rejection (child exit triggers rpc.failAll + turn.reject)', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectRpc!: (err: Error) => void;
      let rejectTurn!: (err: Error) => void;
      const rpcReq = new Promise<unknown>((_res, rej) => { rejectRpc = rej; });
      const turnDone = new Promise<unknown>((_res, rej) => { rejectTurn = rej; });

      const raced = raceSettledSafely([rpcReq, turnDone]);
      // Simulate synchronous child exit callback firing failAll and onExit in the same tick.
      rejectRpc(new Error('dsh process exited (code=1, signal=null)'));
      rejectTurn(new Error('dsh process exited unexpectedly (code=1, signal=null)'));

      await expect(raced).rejects.toThrow('dsh process exited');
      await new Promise(r => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('absorbs loser rejection after winner resolves', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLoser!: (err: Error) => void;
      const loser = new Promise<string>((_res, rej) => { rejectLoser = rej; });
      const winner = Promise.resolve('ok');

      await expect(raceSettledSafely([winner, loser])).resolves.toBe('ok');
      rejectLoser(new Error('late loser failure'));
      await new Promise(r => setTimeout(r, 30));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('DshJsonRpcClient hardening', () => {
  it('handles stdin EPIPE without crashing the process and rejects pending requests', async () => {
    const dir = makeTempDir('dsh-epipe-');
    // Child exits immediately so writing a large payload triggers async EPIPE/broken pipe.
    const dyingChild = writeExecutableScript(dir, 'epipe-child.mjs', `
      process.stdin.destroy();
      setTimeout(() => process.exit(0), 15);
    `);

    const uncaught: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUncaught = (err: unknown) => { uncaught.push(err); };
    const onUnhandled = (err: unknown) => { unhandled.push(err); };
    process.on('uncaughtException', onUncaught);
    process.on('unhandledRejection', onUnhandled);

    try {
      const client = new DshJsonRpcClient(dyingChild, [], process.env, dir, {
        createAttestationFd: () => undefined,
        onErrorOutput: () => {},
      });
      client.start();

      // Pump several large requests while the child closes stdin and exits.
      const largeBlob = 'x'.repeat(256 * 1024);
      const requests: Array<Promise<unknown>> = [];
      for (let i = 0; i < 6; i++) {
        requests.push(client.request('session/prompt', { blob: largeBlob }, 2_000));
      }
      const results = await Promise.allSettled(requests);
      expect(results.every(r => r.status === 'rejected')).toBe(true);
      await new Promise(r => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('turns async child.stdin EPIPE error events into rejected RPC promises instead of uncaught exceptions', async () => {
    const dir = makeTempDir('dsh-epipe-event-');
    const idleChild = writeExecutableScript(dir, 'idle-child.mjs', `
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: {} }) + '\\n');
      setInterval(() => {}, 1000);
    `);

    let ready = false;
    const client = new DshJsonRpcClient(idleChild, [], process.env, dir, {
      createAttestationFd: () => undefined,
      onErrorOutput: () => {},
    });
    client.onNotification = method => { if (method === 'ready') ready = true; };
    client.start();
    try {
      await waitFor(() => ready, { timeout: 5_000, label: 'idle child ready' });
      const inflight = client.request('session/prompt', { text: 'hello' }, 5_000);
      const child = (client as unknown as { child: ChildProcessWithoutNullStreams }).child;
      const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
      // Without a listener on child.stdin, emitting 'error' throws synchronously as an unhandled error event.
      expect(() => child.stdin.emit('error', epipe)).not.toThrow();
      await expect(inflight).rejects.toThrow(/EPIPE/);
    } finally {
      client.kill(50);
    }
  });

  it('survives EBADF from closeAttestationFd and still completes exit cleanup and onExit', async () => {
    const dir = makeTempDir('dsh-ebadf-');
    const shortChild = writeExecutableScript(dir, 'short-child.mjs', 'setTimeout(() => process.exit(7), 40);');

    let closeAttempts = 0;
    let observedExit: { code: number | null; signal: string | null } | undefined;
    const client = new DshJsonRpcClient(shortChild, [], process.env, dir, {
      createAttestationFd: () => undefined,
      closeFd: () => {
        closeAttempts += 1;
        const err = new Error('EBADF: bad file descriptor, close') as NodeJS.ErrnoException;
        err.code = 'EBADF';
        throw err;
      },
      onErrorOutput: () => {},
    });
    // Force an invalid attestation fd after start to simulate an external EBADF during exit.
    client.onExit = (code, signal) => { observedExit = { code, signal }; };
    client.start();
    (client as unknown as { attestationFd?: number }).attestationFd = 999_999;

    const pending = client.request('initialize', {}, 2_000);
    await expect(pending).rejects.toThrow(/exited/);
    await waitFor(() => observedExit !== undefined, { timeout: 5_000, label: 'onExit callback' });
    expect(closeAttempts).toBe(1);
    expect(observedExit).toEqual({ code: 7, signal: null });
  });

  it('escalates to SIGKILL when a child ignores SIGTERM during shutdown', async () => {
    const dir = makeTempDir('dsh-sigkill-');
    const stubbornChild = writeExecutableScript(dir, 'stubborn-child.mjs', `
      process.on('SIGTERM', () => { /* deliberately ignore SIGTERM */ });
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'ready', params: {} }) + '\\n');
      setInterval(() => {}, 1000);
    `);

    let ready = false;
    let exitSignal: string | null | undefined;
    const client = new DshJsonRpcClient(stubbornChild, [], process.env, dir, {
      shutdownGraceMs: 80,
      forceKillGraceMs: 120,
      createAttestationFd: () => undefined,
      onErrorOutput: () => {},
    });
    client.onNotification = method => { if (method === 'ready') ready = true; };
    client.onExit = (_code, signal) => { exitSignal = signal; };
    client.start();
    await waitFor(() => ready, { timeout: 5_000, label: 'stubborn child ready' });

    const start = Date.now();
    await client.shutdown();
    const elapsed = Date.now() - start;

    expect(exitSignal).toBe('SIGKILL');
    expect(elapsed).toBeLessThan(3_000);
  });
});

describe('RunnerLifecycleController shutdown fence and cancellation', () => {
  it('seals queue and blocks re-scheduling during fatal error async cleanup window', async () => {
    const executed: string[] = [];
    const finals: Array<Record<string, unknown>> = [];
    const exits: number[] = [];
    let paused = 0;
    let closedWeb = 0;
    let cancelStarted!: () => void;
    const cancelStartedPromise = new Promise<void>(r => { cancelStarted = r; });

    const ctrl = new RunnerLifecycleController({
      runTurn: async item => {
        executed.push(item.content);
        throw new Error('dsh turn timed out after 50ms');
      },
      isWebGateway: () => true,
      writeLine: () => {},
      emitFinal: payload => { finals.push(payload); },
      prompt: () => {},
      pauseInput: () => { paused += 1; },
      cancelQueuedWeb: async () => {
        cancelStarted();
        await new Promise(r => setTimeout(r, 80));
        return true;
      },
      closeWebSession: () => { closedWeb += 1; },
      exit: code => { exits.push(code); },
      fatalExitDelayMs: 25,
    });

    // Queue two turns up front.
    expect(ctrl.enqueue({ content: 'turn-1', requestId: 'req-1' })).toBe(true);
    expect(ctrl.enqueue({ content: 'turn-2-must-not-run', requestId: 'req-2' })).toBe(true);

    // While cancelQueuedWeb is awaiting, attempt to enqueue a third turn.
    await cancelStartedPromise;
    expect(ctrl.shuttingDown).toBe(true);
    expect(ctrl.acceptingInput).toBe(false);
    expect(ctrl.queue).toHaveLength(0);
    expect(ctrl.enqueue({ content: 'turn-3-must-not-run', requestId: 'req-3' })).toBe(false);

    await waitFor(() => exits.length === 1, { timeout: 3_000, label: 'fatal exit' });
    await new Promise(r => setTimeout(r, 40));

    expect(executed).toEqual(['turn-1']);
    expect(finals).toHaveLength(1);
    expect(String(finals[0]!.content)).toContain('timed out');
    expect(closedWeb).toBe(1);
    expect(paused).toBeGreaterThanOrEqual(1);
    expect(exits).toEqual([1]);
  });

  it('seals input on unexpected child exit while still emitting diagnostic final once', async () => {
    const executed: string[] = [];
    const finals: Array<Record<string, unknown>> = [];
    const exits: number[] = [];

    let ctrl!: RunnerLifecycleController;
    ctrl = new RunnerLifecycleController({
      runTurn: async item => {
        executed.push(item.content);
        await new Promise<void>((res, rej) => {
          ctrl.activeTurn = {
            resolve: res,
            reject: rej,
            startedAtMs: Date.now(),
            textBuffer: '',
            toolNames: new Map(),
            pending: [],
            receiptReceived: false,
          };
        });
      },
      isWebGateway: () => false,
      writeLine: () => {},
      emitFinal: payload => { finals.push(payload); },
      prompt: () => {},
      pauseInput: () => {},
      killClient: () => {},
      exit: code => { exits.push(code); },
      fatalExitDelayMs: 30,
    });

    ctrl.enqueue({ content: 'active-turn' });
    ctrl.enqueue({ content: 'queued-turn-dropped' });
    await waitFor(() => ctrl.activeTurn !== undefined, { timeout: 2_000, label: 'active turn' });

    ctrl.handleChildExit(137, 'SIGKILL');
    expect(ctrl.acceptingInput).toBe(false);
    expect(ctrl.queue).toHaveLength(0);
    expect(ctrl.enqueue({ content: 'late-turn-rejected' })).toBe(false);

    await waitFor(() => exits.length === 1, { timeout: 3_000, label: 'child exit scheduled exit' });
    await new Promise(r => setTimeout(r, 50));

    expect(executed).toEqual(['active-turn']);
    expect(finals).toHaveLength(1);
    expect(String(finals[0]!.content)).toContain('exited unexpectedly');
    expect(exits).toEqual([1]);
  });

  it('clears active watchdog timers and aborts webLifetime in stopRunner without double exit', async () => {
    const exits: number[] = [];
    let watchdogFired = false;
    let hardWatchdogFired = false;
    const abortController = new AbortController();

    const ctrl = new RunnerLifecycleController({
      runTurn: async () => {},
      isWebGateway: () => true,
      writeLine: () => {},
      emitFinal: () => {},
      prompt: () => {},
      pauseInput: () => {},
      shutdownClient: async () => {
        await new Promise(r => setTimeout(r, 90));
      },
      exit: code => { exits.push(code); },
      fatalExitDelayMs: 50,
    });

    const activePromise = new Promise<void>((res, rej) => {
      ctrl.activeTurn = {
        resolve: res,
        reject: rej,
        startedAtMs: Date.now(),
        textBuffer: '',
        toolNames: new Map(),
        pending: [],
        receiptReceived: false,
        webRequestId: 'req-stop',
        webLifetime: abortController,
        timer: setTimeout(() => { watchdogFired = true; }, 35),
        hardTimer: setTimeout(() => { hardWatchdogFired = true; }, 45),
      };
    });
    void activePromise.catch(() => undefined);

    // Concurrent stopRunner calls must coalesce and never double-exit.
    const p1 = ctrl.stopRunner(0);
    const p2 = ctrl.stopRunner(130);
    expect(ctrl.activeTurn).toBeUndefined();
    expect(abortController.signal.aborted).toBe(true);

    await Promise.all([p1, p2]);
    await new Promise(r => setTimeout(r, 60));

    expect(watchdogFired).toBe(false);
    expect(hardWatchdogFired).toBe(false);
    expect(exits).toEqual([0]);
  });

  it('classifies EPIPE and stream-destroyed errors as fatal', () => {
    expect(isFatalRunnerError(new Error('write EPIPE'))).toBe(true);
    expect(isFatalRunnerError(new Error('ERR_STREAM_DESTROYED'))).toBe(true);
    expect(isFatalRunnerError(new Error('dsh turn timed out after 500ms'))).toBe(true);
    expect(isFatalRunnerError(new Error('dsh error: boom'))).toBe(false);
  });
});

describe('createInputStreamParser UTF-8 and bounded buffer protection', () => {
  it('reassembles multi-byte UTF-8 characters split across arbitrary chunk boundaries', () => {
    const lines: string[] = [];
    const parser = createInputStreamParser({
      onLine: line => lines.push(line),
      onInterrupt: () => {},
    });

    const payload = '你好世界🚀测试🎉\n';
    const buf = Buffer.from(payload, 'utf8');
    // Feed 1 byte at a time so every multi-byte rune crosses chunk boundaries.
    for (let i = 0; i < buf.length; i++) {
      parser.push(buf.subarray(i, i + 1));
    }

    expect(lines).toEqual(['你好世界🚀测试🎉']);
    expect(lines[0]).not.toContain('\uFFFD');
  });

  it('drops overlong newline-free frames once at cap and recovers cleanly on the next newline', () => {
    const lines: string[] = [];
    const overflows: number[] = [];
    const parser = createInputStreamParser({
      maxBufferLength: 32,
      onLine: line => lines.push(line),
      onInterrupt: () => {},
      onOverflow: limit => overflows.push(limit),
    });

    parser.push(Buffer.from('A'.repeat(200), 'utf8'));
    expect(parser.bufferedLength).toBe(0);
    expect(overflows).toEqual([32]);

    // End the oversized line, then send a valid frame.
    parser.push(Buffer.from('trailing-garbage\nvalid-frame\n', 'utf8'));
    expect(overflows).toEqual([32]);
    expect(lines).toEqual(['valid-frame']);
  });

  it('clears buffered input before invoking interrupt on Ctrl+C', () => {
    let interrupted = 0;
    let lengthDuringInterrupt = -1;
    const parser = createInputStreamParser({
      onLine: () => {},
      onInterrupt: () => {
        interrupted += 1;
        lengthDuringInterrupt = parser.bufferedLength;
      },
    });

    parser.push(Buffer.from('partial-frame-data\u0003more-data', 'utf8'));
    expect(interrupted).toBe(1);
    expect(lengthDuringInterrupt).toBe(0);
    expect(parser.bufferedLength).toBe(0);
  });
});

describe('dsh-runner subprocess hardening integration', () => {
  function spawnRunnerRaw(extraArgs: string[], envOverrides: NodeJS.ProcessEnv = {}, homeOverride?: string) {
    const home = homeOverride ?? makeTempDir('dsh-hardening-e2e-');
    const logPath = join(home, 'prompts.jsonl');
    const child = spawnTsScript(RUNNER_PATH, [
      '--dsh-bin', FAKE_SERVER,
      '--cwd', home,
      '--bot-name', 'HardeningBot',
      ...extraArgs,
    ], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: home,
        DSH_HOME: join(home, '.dsh'),
        FAKE_DSH_LOG: logPath,
        DSH_CORDIS_CONFIG: '',
        ...envOverrides,
      },
    }) as ChildProcessWithoutNullStreams;
    liveChildren.add(child);
    const state = { child, home, logPath, stdout: '', stderr: '' };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { state.stdout += d; });
    child.stderr.on('data', (d: string) => { state.stderr += d; });
    child.on('exit', () => liveChildren.delete(child));
    return state;
  }

  it.each([
    ['traversal sessionId', ['--session-id', '../escaped-session']],
    ['traversal profile', ['--session-id', 'ok-session', '--dsh-profile', '../escaped-profile']],
    ['flag injection profile', ['--session-id', 'ok-session', '--dsh-profile', '--evil-flag']],
    ['yaml injection profile', ['--session-id', 'ok-session', '--dsh-profile', 'good\n- id: evil']],
  ])('fails closed before spawning dsh on %s', async (_label, cliArgs) => {
    const home = makeTempDir('dsh-reject-e2e-');
    const h = spawnRunnerRaw(cliArgs, { FAKE_DSH_SCENARIO: 'happy' }, home);
    const code = await new Promise<number | null>(res => h.child.on('exit', res));

    expect(code).not.toBe(0);
    expect(h.stdout).not.toContain('dsh connected');
    expect(existsSync(join(home, '.dsh', 'escaped-profile'))).toBe(false);
    expect(existsSync(join(home, '.dsh', 'sessions', 'escaped-session'))).toBe(false);
    expect(readJsonLines(h.logPath)).toEqual([]);
  }, 20_000);

  it('does not execute a second queued frame after a fatal watchdog timeout', async () => {
    const h = spawnRunnerRaw(
      ['--session-id', 'fatal-fence-session', '--turn-timeout-ms', '300'],
      { FAKE_DSH_SCENARIO: 'hang' },
    );
    await waitFor(() => h.stdout.includes('›'), { timeout: 15_000, label: 'runner ready' });

    const closed = new Promise<number | null>(res => h.child.on('close', res));
    // Send two frames back-to-back; the first will time out fatally.
    h.child.stdin.write(makeFrame('first-hang-turn') + makeFrame('second-must-not-run'));
    const code = await closed;

    expect(code).toBe(1);
    const finals = parseMarkers(h.stdout).filter(m => m.kind === 'final');
    expect(finals).toHaveLength(1);
    expect(finals[0]!.payload.content).toContain('timed out');
    expect(h.stderr).not.toMatch(/UnhandledPromiseRejection|unhandledRejection/i);

    const prompts = readJsonLines(h.logPath).filter((row: any) => row.prompt);
    expect(prompts).toHaveLength(1);
  }, 30_000);

  it('exits cleanly with code 130 on SIGINT', async () => {
    const h = spawnRunnerRaw(
      ['--session-id', 'sigint-session'],
      { FAKE_DSH_SCENARIO: 'happy' },
    );
    await waitFor(() => h.stdout.includes('›'), { timeout: 15_000, label: 'runner ready for SIGINT' });

    const closed = new Promise<number | null>(res => h.child.on('close', res));
    h.child.kill('SIGINT');
    const code = await closed;
    expect(code).toBe(130);
  }, 20_000);
});
