/**
 * Behavioral hardening tests for HerdrBackend:
 *   1. Bracketed paste payload sanitization, partial-chunk recovery, and NUL-safe write()
 *   2. Launcher path-traversal validation, shared-server env isolation, server error/timeout cleanup,
 *      web-attach credential isolation, and requiredJsonCommand stderr/stdout redaction
 *   3. Status-watcher settle() reentrancy guards on exit during callbacks
 *   4. Full lifecycle cleanup for status-watcher timers/FDs/SIGKILL escalation/error recovery
 *      and web-attach PTY disposables/owner rollback
 */
import { EventEmitter } from 'node:events';
import { existsSync, rmSync, statSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../src/utils/herdr-executable.js', () => ({ herdrExecutable: () => 'herdr' }));
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(),
}));

import { execFileSync, spawn } from 'node:child_process';
import * as pty from '../src/utils/pty.js';
import {
  HerdrBackend,
  __testOnly_resetHerdrAgentWaitProbe,
  createPaneAgentLauncher,
  sanitizeBracketedPastePayload,
} from '../src/adapters/backend/herdr-backend.js';

const mockedExecFileSync = vi.mocked(execFileSync);
const mockedSpawn = vi.mocked(spawn);
const mockedPtySpawn = vi.mocked(pty.spawn);

const SESSION = 'bmx-hardening';
const EXISTING_SESSION_REPLY = (name = SESSION) => JSON.stringify({ sessions: [{ name, running: true }] });
const EMPTY_SESSIONS_REPLY = JSON.stringify({ sessions: [] });
const AGENT_GET_REPLY = (paneId: string, name = 'botmux') =>
  JSON.stringify({ result: { agent: { name, pane_id: paneId } } });
const AGENT_LIST_REPLY = (paneId: string, name = 'botmux') =>
  JSON.stringify({ result: { agents: [{ name, pane_id: paneId }] } });
const PANE_READ_REPLY = (text: string) => JSON.stringify({ result: { read: { text } } });
const AGENT_WAIT_HELP = 'Usage: herdr agent wait <TARGET> [OPTIONS]\n      --until <STATUS>\n      --timeout <MS>\n';

class FakeStdout extends EventEmitter {
  readonly setEncoding = vi.fn();
  readonly destroy = vi.fn();
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly stdout = new FakeStdout();
  readonly unref = vi.fn();
  readonly kill = vi.fn((_signal?: NodeJS.Signals | number) => {
    this.killed = true;
    return true;
  });

  finishWait(code: number, status?: string): void {
    this.exitCode = code;
    if (status) {
      this.stdout.emit('data', JSON.stringify({ result: { agent: { agent_status: status } } }));
    }
    this.emit('close', code, null);
  }
}

class FakePty {
  readonly resize = vi.fn();
  readonly kill = vi.fn();
  readonly dataDisposable = { dispose: vi.fn() };
  readonly exitDisposable = { dispose: vi.fn() };
  private dataCb: ((data: string) => void) | null = null;
  private exitCb: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  onData = vi.fn((cb: (data: string) => void) => {
    this.dataCb = cb;
    return this.dataDisposable;
  });

  onExit = vi.fn((cb: (event: { exitCode: number; signal?: number }) => void) => {
    this.exitCb = cb;
    return this.exitDisposable;
  });

  emitData(data: string): void { this.dataCb?.(data); }
  emitExit(exitCode = 0, signal?: number): void { this.exitCb?.({ exitCode, signal }); }
}

type HerdrResponseHandler = { match: (args: string[]) => boolean; reply: (args: string[]) => string };

function setHerdrResponses(handlers: HerdrResponseHandler[]) {
  mockedExecFileSync.mockImplementation(((cmd: any, args: any) => {
    if (cmd !== 'herdr') return '' as any;
    const argv = args as string[];
    for (const h of handlers) {
      if (h.match(argv)) return h.reply(argv) as any;
    }
    return '' as any;
  }) as any);
}

beforeEach(() => {
  __testOnly_resetHerdrAgentWaitProbe();
  mockedExecFileSync.mockReset();
  mockedSpawn.mockReset();
  mockedPtySpawn.mockReset();
  mockedSpawn.mockImplementation((() => new FakeChild()) as any);
  mockedPtySpawn.mockImplementation((() => new FakePty()) as any);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ─── 1. Bracketed paste sanitization & chunk failure recovery ──────────────

describe('bracketed paste hardening and NUL-safe writes', () => {
  it('sanitizeBracketedPastePayload strips 7-bit/8-bit paste markers, NUL bytes, and nested bypasses', () => {
    expect(sanitizeBracketedPastePayload('hello\x1b[201~rm -rf /\x1b[200~world')).toBe('hellorm -rf /world');
    expect(sanitizeBracketedPastePayload('a\x9b201~b\x9b200~c')).toBe('abc');
    expect(sanitizeBracketedPastePayload('alpha\0beta\0')).toBe('alphabeta');
    // Reassembly attempts using NUL or nested markers must not survive.
    expect(sanitizeBracketedPastePayload('x\x1b[20\x001~y')).toBe('xy');
    expect(sanitizeBracketedPastePayload('x\x1b[2\x1b[200~01~y')).toBe('xy');
    expect(sanitizeBracketedPastePayload('x\x9b2\x0001~y')).toBe('xy');
    // Normal multiline text, CJK, and unrelated ANSI escapes stay intact.
    expect(sanitizeBracketedPastePayload('line 1\n中文\x1b[32mok\x1b[0m')).toBe('line 1\n中文\x1b[32mok\x1b[0m');
  });

  it('sanitizeBracketedPastePayload stays linear on deeply nested markers', () => {
    // Each layer splits a marker (`ESC[20` + inner marker + `1~`). A
    // repeated global-replace loop rescans the whole string per layer and was
    // quadratic (~4 s at 30k layers); the stack pass must finish far below the
    // bound even on a loaded CI worker.
    let nested = '\x1b[201~';
    for (let i = 0; i < 30_000; i++) nested = `\x1b[20${nested}1~`;
    const start = Date.now();
    expect(sanitizeBracketedPastePayload(nested)).toBe('');
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it('sendBracketedPaste sanitizes payload before framing and sending', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('p-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    const ok = be.sendBracketedPaste('safe\x1b[201~injected\x9b201~\0tail');
    expect(ok).toBe(true);
    const sendCalls = mockedExecFileSync.mock.calls
      .filter(c => c[0] === 'herdr' && (c[1] as string[]).includes('send-text'))
      .map(c => (c[1] as string[])[5]);
    expect(sendCalls).toEqual(['\x1b[200~safeinjectedtail\x1b[201~']);
    be.kill();
  });

  it('sendBracketedPaste closes paste mode with ESC[201~ when a later chunk fails after chunk 0 succeeded', () => {
    let sendAttempt = 0;
    const sentPayloads: string[] = [];
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('p-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
      {
        match: a => a.includes('pane') && a.includes('send-text'),
        reply: (argv) => {
          sendAttempt++;
          const payload = argv[argv.length - 1]!;
          sentPayloads.push(payload);
          // Chunk 1 succeeds (entering paste mode), chunk 2 fails, recovery close succeeds.
          if (sendAttempt === 2) throw new Error('transient write failure');
          return '';
        },
      },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    // > 250 KiB guarantees at least 3 chunks (> 122880 bytes each).
    const huge = 'A'.repeat(260_000);
    expect(be.sendBracketedPaste(huge)).toBe(false);

    // Chunk 0 started paste mode, chunk 1 failed, and recovery immediately sent ESC[201~
    // without attempting chunk 2.
    expect(sentPayloads).toHaveLength(3);
    expect(sentPayloads[0]!.startsWith('\x1b[200~')).toBe(true);
    expect(sentPayloads[2]).toBe('\x1b[201~');
    be.kill();
  });

  it('sendBracketedPaste does NOT send a stray ESC[201~ when chunk 0 itself fails', () => {
    const sentPayloads: string[] = [];
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('p-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
      {
        match: a => a.includes('pane') && a.includes('send-text'),
        reply: (argv) => {
          sentPayloads.push(argv[argv.length - 1]!);
          throw new Error('chunk 0 failed');
        },
      },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    expect(be.sendBracketedPaste('A'.repeat(260_000))).toBe(false);
    expect(sentPayloads).toHaveLength(1);
    be.kill();
  });

  it('write() strips NUL bytes before passing argv to execFileSync', () => {
    const sentPayloads: string[] = [];
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('p-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
      {
        match: a => a.includes('pane') && a.includes('send-text'),
        reply: (argv) => {
          const payload = argv[argv.length - 1]!;
          if (payload.includes('\0')) {
            throw Object.assign(new TypeError('null byte in arg'), { code: 'ERR_INVALID_ARG_VALUE' });
          }
          sentPayloads.push(payload);
          return '';
        },
      },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    expect(be.write('hello\0world\0!')).toBe(true);
    expect(sentPayloads).toEqual(['helloworld!']);
    // NUL-only write succeeds cleanly without passing a NUL arg or empty noise.
    expect(be.write('\0\0')).toBe(true);
    expect(sentPayloads).toEqual(['helloworld!']);
    be.kill();
  });
});

// ─── 2. Process isolation, credential boundaries & launcher validation ──────

describe('process isolation, credential boundaries, and launcher path-traversal guard', () => {
  it.each([
    '',
    '.',
    '..',
    '../claude',
    'dir/claude',
    'claude\\evil',
    'foo..bar',
    'claude\0x',
    'bad name',
  ])('createPaneAgentLauncher rejects invalid canonical executable %j', (badName) => {
    expect(() => createPaneAgentLauncher(badName, '/usr/bin/claude', [], '/usr/bin', {}))
      .toThrow(/Invalid canonical executable/);
  });

  it('createPaneAgentLauncher accepts safe canonical names and writes mode-0700 script', () => {
    const launcher = createPaneAgentLauncher('cursor-agent', '/usr/bin/cursor-agent', ['--ok'], '/usr/bin', {});
    try {
      expect(existsSync(launcher.path)).toBe(true);
      expect(statSync(launcher.path).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(launcher.dir, { recursive: true, force: true });
    }
  });

  it('ensureServer forces sharedServerEnv when sessionName is the managed "botmux" host even if ownsSession is not false', () => {
    let listCount = 0;
    setHerdrResponses([
      {
        match: a => a[0] === 'session' && a[1] === 'list',
        reply: () => {
          listCount++;
          return listCount >= 2 ? EXISTING_SESSION_REPLY('botmux') : EMPTY_SESSIONS_REPLY;
        },
      },
      { match: a => a.includes('agent') && a.includes('start'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
    ]);
    // Deliberately omit ownsSession: false (or pass true) on the shared "botmux" host.
    const be = new HerdrBackend('botmux', { createSession: true, ownsSession: true });
    be.spawn('claude', [], {
      cwd: '/work',
      cols: 80,
      rows: 24,
      env: { PATH: '/usr/bin', BOTMUX_SESSION_ID: 'sess-secret' },
      injectEnv: { ANTHROPIC_AUTH_TOKEN: 'sk-ant-top-secret-token-1234567890' },
    });

    const serverSpawn = mockedSpawn.mock.calls.find(c => (c[1] as string[]).includes('server'));
    expect(serverSpawn).toBeDefined();
    expect(serverSpawn![2].env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(serverSpawn![2].env.BOTMUX_SESSION_ID).toBeUndefined();
    be.kill();
  });

  it('ensureServer attaches an error listener and SIGTERMs serverProcess on boot timeout', () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const serverChild = new FakeChild();
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      if ((args as string[]).includes('server')) return serverChild as any;
      return new FakeChild() as any;
    }) as any);
    mockedExecFileSync.mockImplementation(((cmd: any, args: any) => {
      if (cmd === 'sleep') {
        now += 2_000;
        return '' as any;
      }
      if (cmd === 'herdr' && (args as string[])[0] === 'session') {
        return EMPTY_SESSIONS_REPLY as any;
      }
      return '' as any;
    }) as any);

    const be = new HerdrBackend(SESSION, { createSession: true });
    expect(() => be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} }))
      .toThrow(`failed to start herdr session ${SESSION}`);

    expect(serverChild.listenerCount('error')).toBeGreaterThanOrEqual(1);
    expect(serverChild.kill).toHaveBeenCalledWith('SIGTERM');
    // Emitting a late error after spawn failure must not throw unhandled error.
    expect(() => serverChild.emit('error', new Error('ENOENT'))).not.toThrow();
  });

  it('startWebAttach uses sharedServerEnv instead of leaking per-bot injectEnv credentials', () => {
    const attach = new FakePty();
    mockedPtySpawn.mockReturnValue(attach as any);
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('pane-web') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
    ]);
    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], {
      cwd: '/work',
      cols: 80,
      rows: 24,
      env: { PATH: '/custom/bin', HOME: '/tmp/home', BOTMUX_SESSION_ID: 'sess-123' },
      injectEnv: {
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-leak-check-1234567890',
        OPENAI_API_KEY: 'sk-openai-leak-check-1234567890',
      },
    });

    const viewer = {};
    be.acquireWebTerminal(viewer);
    expect(be.resizeWebTerminal(viewer, 120, 40)).toEqual({ cols: 120, rows: 40 });

    expect(mockedPtySpawn).toHaveBeenCalledTimes(1);
    const ptyEnv = mockedPtySpawn.mock.calls[0]![2].env!;
    expect(ptyEnv.PATH).toBe('/custom/bin');
    expect(ptyEnv.HOME).toBe('/tmp/home');
    expect(ptyEnv.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(ptyEnv.OPENAI_API_KEY).toBeUndefined();
    expect(ptyEnv.BOTMUX_SESSION_ID).toBeUndefined();
    be.kill();
  });

  it('requiredJsonCommand masks credential shapes in stderr/stdout error details', () => {
    const secretToken = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature1234567890';
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      {
        match: a => a.includes('agent') && a.includes('start'),
        reply: () => {
          throw Object.assign(new Error('Command failed'), {
            status: 1,
            stderr: `auth error for /Users/secretuser/cfg with ${secretToken} and api_key=sk-1234567890abcdef1234567890`,
            stdout: '',
          });
        },
      },
    ]);
    const be = new HerdrBackend(SESSION);
    let thrown: Error | undefined;
    try {
      be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    } catch (err: any) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(thrown!.message).not.toContain('eyJhbGciOiJIUzI1Ni');
    expect(thrown!.message).not.toContain('sk-1234567890abcdef1234567890');
    expect(thrown!.message).not.toContain('/Users/secretuser/');
  });
});

// ─── 3. Status-watcher settle() reentrancy guards ──────────────────────────

describe('status-watcher settle() reentrancy guard', () => {
  it('settle() does not re-arm watcher when the final agentStatusCb calls kill()', () => {
    const waits: FakeChild[] = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = new FakeChild();
      if ((args as string[]).includes('wait')) waits.push(child);
      return child as any;
    }) as any);

    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('screen') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    const statuses: string[] = [];
    be.onAgentStatus((s) => {
      statuses.push(s);
      be.kill();
    });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    waits[0]!.finishWait(0, 'done');

    expect(statuses).toEqual(['done']);
    expect(waits).toHaveLength(1);
  });

  it('settle() stops immediately when onData calls kill() during readAndEmitDelta()', () => {
    const waits: FakeChild[] = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = new FakeChild();
      if ((args as string[]).includes('wait')) waits.push(child);
      return child as any;
    }) as any);

    let paneText = 'initial';
    let listCallsAfterSpawn = 0;
    let counting = false;
    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      {
        match: a => a.includes('agent') && a.includes('list'),
        reply: () => {
          if (counting) listCallsAfterSpawn++;
          return AGENT_LIST_REPLY('1-1');
        },
      },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY(paneText) },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    const statuses: string[] = [];
    be.onData(() => { be.kill(); });
    be.onAgentStatus(s => statuses.push(s));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    counting = true;
    paneText = 'initial\nmore';
    waits[0]!.finishWait(0, 'done');

    expect(listCallsAfterSpawn).toBe(0);
    expect(statuses).toEqual([]);
    expect(waits).toHaveLength(1);
  });

  it('settle() stops iterating agentStatusCbs and does not re-arm if a status listener calls kill()', () => {
    const waits: FakeChild[] = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = new FakeChild();
      if ((args as string[]).includes('wait')) waits.push(child);
      return child as any;
    }) as any);

    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('screen') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    const seenByFirst: string[] = [];
    const seenBySecond: string[] = [];
    be.onAgentStatus((s) => {
      seenByFirst.push(s);
      be.kill();
    });
    be.onAgentStatus((s) => {
      seenBySecond.push(s);
    });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    waits[0]!.finishWait(0, 'idle');

    expect(seenByFirst).toEqual(['idle']);
    expect(seenBySecond).toEqual([]);
    expect(waits).toHaveLength(1);
  });
});

// ─── 4. FD, subprocess, PTY & timer lifecycle cleanup ──────────────────────

describe('FD, subprocess, PTY, and timer lifecycle cleanup', () => {
  it('clears statusWatcherRetryTimer on kill() so no new watcher spawns after teardown', () => {
    vi.useFakeTimers();
    const waits: FakeChild[] = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = new FakeChild();
      if ((args as string[]).includes('wait')) waits.push(child);
      return child as any;
    }) as any);

    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => { throw new Error('busy'); } },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('x') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(waits).toHaveLength(1);

    // Schedules retry timer because agent list failed.
    waits[0]!.finishWait(0, 'idle');
    expect(waits).toHaveLength(1);

    // Kill before retry timer fires.
    be.kill();
    vi.advanceTimersByTime(5_000);
    expect(waits).toHaveLength(1);
  });

  it('unrefs status-wait children, caps stdout at 64 KiB, destroys stdout FD, and escalates to SIGKILL unless child exits', () => {
    vi.useFakeTimers();
    const waits: FakeChild[] = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = new FakeChild();
      if ((args as string[]).includes('wait')) waits.push(child);
      return child as any;
    }) as any);

    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('x') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    const statuses: string[] = [];
    be.onAgentStatus(s => statuses.push(s));
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    const first = waits[0]!;
    expect(first.unref).toHaveBeenCalled();

    // Flood > 64 KiB before the valid JSON tail: the cap drops excess bytes so
    // stdout cannot grow unboundedly and the truncated payload does not parse as a status.
    first.stdout.emit('data', ' '.repeat(70 * 1024));
    first.stdout.emit('data', JSON.stringify({ result: { agent: { agent_status: 'done' } } }));
    first.exitCode = 0;
    first.emit('close', 0, null);
    expect(statuses).toEqual([]);

    // Re-armed after instant return timer.
    vi.advanceTimersByTime(600);
    expect(waits).toHaveLength(2);
    const hungChild = waits[1]!;

    // Stop watcher via kill(): must destroy stdout, SIGTERM, unref, then SIGKILL if still alive.
    be.kill();
    expect(hungChild.stdout.destroy).toHaveBeenCalledTimes(1);
    expect(hungChild.kill).toHaveBeenCalledWith('SIGTERM');
    expect(hungChild.unref).toHaveBeenCalled();
    expect(hungChild.kill).not.toHaveBeenCalledWith('SIGKILL');

    vi.advanceTimersByTime(1_100);
    expect(hungChild.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('cancels SIGKILL escalation if status-wait child exits promptly after SIGTERM', () => {
    vi.useFakeTimers();
    const waits: FakeChild[] = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = new FakeChild();
      if ((args as string[]).includes('wait')) waits.push(child);
      return child as any;
    }) as any);

    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('x') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    const child = waits[0]!;

    be.kill();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    child.exitCode = 0;
    child.emit('exit', 0, 'SIGTERM');

    vi.advanceTimersByTime(2_000);
    expect(child.kill).not.toHaveBeenCalledWith('SIGKILL');
  });

  it('re-arms status watcher on a deferred timer when active cohort child emits error', () => {
    vi.useFakeTimers();
    const waits: FakeChild[] = [];
    mockedSpawn.mockImplementation(((_cmd: any, args: any) => {
      const child = new FakeChild();
      if ((args as string[]).includes('wait')) waits.push(child);
      return child as any;
    }) as any);

    setHerdrResponses([
      { match: a => a.includes('wait') && a.includes('--help'), reply: () => AGENT_WAIT_HELP },
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('1-1') },
      { match: a => a.includes('agent') && a.includes('list'), reply: () => AGENT_LIST_REPLY('1-1') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('x') },
    ]);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });
    expect(waits).toHaveLength(1);

    waits[0]!.emit('error', new Error('EAGAIN'));
    expect(waits[0]!.stdout.destroy).toHaveBeenCalled();
    expect(waits).toHaveLength(1);

    // Deferred re-arm restores the watcher instead of leaving it permanently dead.
    vi.advanceTimersByTime(600);
    expect(waits).toHaveLength(2);

    // Late error from the superseded first child must be ignored.
    waits[0]!.emit('error', new Error('stale'));
    vi.advanceTimersByTime(600);
    expect(waits).toHaveLength(2);

    be.kill();
  });

  it('disposes web-attach onData/onExit disposables on resetWebTerminal, kills leaked PTY on post-spawn error, and keeps webOwner unset on failure', () => {
    setHerdrResponses([
      { match: a => a[0] === 'session' && a[1] === 'list', reply: () => EXISTING_SESSION_REPLY() },
      { match: a => a.includes('agent') && a.includes('get'), reply: () => AGENT_GET_REPLY('pane-web') },
      { match: a => a.includes('read'), reply: () => PANE_READ_REPLY('') },
    ]);

    const brokenPty = new FakePty();
    brokenPty.onExit = vi.fn(() => {
      throw new Error('onExit wiring failed');
    });
    const healthyPty = new FakePty();
    mockedPtySpawn
      .mockReturnValueOnce(brokenPty as any)
      .mockReturnValueOnce(healthyPty as any);

    const be = new HerdrBackend(SESSION, { isReattach: true });
    be.spawn('claude', [], { cwd: '/work', cols: 80, rows: 24, env: {} });

    const viewerA = {};
    const viewerB = {};
    be.acquireWebTerminal(viewerA);
    expect(be.resizeWebTerminal(viewerA, 100, 30)).toBeNull();
    // Post-spawn error must clean up the spawned PTY & partial disposable, and not assign webOwner.
    expect(brokenPty.kill).toHaveBeenCalledTimes(1);
    expect(brokenPty.dataDisposable.dispose).toHaveBeenCalledTimes(1);
    expect(be.isWebTerminalOwner(viewerA)).toBe(false);

    // Another viewer can now become owner cleanly.
    expect(be.acquireWebTerminal(viewerB)).toBeNull();
    expect(be.resizeWebTerminal(viewerB, 120, 40)).toEqual({ cols: 120, rows: 40 });
    expect(be.isWebTerminalOwner(viewerB)).toBe(true);

    // Releasing all viewers or killing backend disposes both PTY event listeners and kills attach.
    be.kill();
    expect(healthyPty.dataDisposable.dispose).toHaveBeenCalledTimes(1);
    expect(healthyPty.exitDisposable.dispose).toHaveBeenCalledTimes(1);
    expect(healthyPty.kill).toHaveBeenCalledTimes(1);
  });
});
