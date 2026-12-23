/**
 * Focused behavioral tests for TmuxPipeBackend.captureRecentText:
 * the native read must be bounded (timeout, SIGKILL, maxBuffer), ask tmux for
 * only the recent `-S -<N>` range (never full history), and return sanitized
 * text — or undefined on exited/empty/failed reads, never a rejection.
 */
// Stays first: this file fakes node:fs, so refuse to run outside the fence.
import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Synchronous require + spread: bun's vi shim has no importActual and links
// named exports for real, so a partial factory would fail the whole module
// graph (same rationale as tmux-pipe-backend.test.ts).
vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  return {
    ...actual,
    execSync: vi.fn(),
    execFile: vi.fn(),
    execFileSync: vi.fn(),
    spawnSync: vi.fn(),
  };
});

vi.mock('node:fs', () => {
  const actual: any = require('node:fs');
  return {
    ...actual,
    openSync: vi.fn(() => 7),
    createReadStream: vi.fn(() => ({ on() { return this; }, destroy: vi.fn() })),
    unlinkSync: vi.fn(),
    closeSync: vi.fn(),
    writeSync: vi.fn(),
    constants: actual.constants,
  };
});

vi.mock('../src/adapters/backend/tmux-anti-fork.js', () => ({
  createTmuxBootGate: vi.fn(() => ({ leadingArgs: () => [] })),
  TmuxCompetingServerBlockedError: class TmuxCompetingServerBlockedError extends Error {
    code = 'ETIMEDOUT';
  },
}));

import { execFile, execFileSync, execSync, spawnSync } from 'node:child_process';
import { TmuxPipeBackend, setStartupTmuxRetrySleepForTests } from '../src/adapters/backend/tmux-pipe-backend.js';
import {
  OBSERVE_TAIL_MAX_BUFFER_BYTES,
  OBSERVE_TAIL_MAX_LINES,
  OBSERVE_TAIL_READ_TIMEOUT_MS,
} from '../src/services/observe-terminal-tail.js';

setStartupTmuxRetrySleepForTests(() => {});

type ExecFileCb = (error: Error | null, stdout: string) => void;

function stubExecFile(implementation: (cb: ExecFileCb, args: string[], options: Record<string, unknown>) => void): void {
  vi.mocked(execFile).mockImplementation((((_bin: string, args: string[], options: Record<string, unknown>, cb: ExecFileCb) => {
    implementation(cb, args, options);
    return {};
  }) as unknown) as typeof execFile);
}

beforeEach(() => {
  vi.mocked(execFile).mockReset();
  vi.mocked(execFileSync).mockReset();
  vi.mocked(execSync).mockReset();
  vi.mocked(spawnSync).mockReset();
  vi.mocked(execFileSync).mockImplementation(((_bin: unknown, args: string[]) => {
    if (Array.isArray(args) && args[0] === '-V') return 'tmux 3.3a';
    return Buffer.from('') as unknown as ReturnType<typeof execFileSync>;
  }) as typeof execFileSync);
  vi.mocked(execSync).mockReturnValue(Buffer.from('') as unknown as string);
  vi.mocked(spawnSync).mockReturnValue({ status: 0 } as unknown as ReturnType<typeof spawnSync>);
});

describe('TmuxPipeBackend.captureRecentText', () => {
  it('issues one bounded capture-pane over the recent range and sanitizes the output', async () => {
    const be = new TmuxPipeBackend('test:2.0', { socketName: 'private-test' });
    const raw = '\x1b[31mred\x1b[0m line\nBearer abc.def.ghi-token\n\x1b]0;title\x07last row\n';
    stubExecFile((cb) => cb(null, raw));

    const out = (await be.captureRecentText(25))?.join('\n');

    expect(out).toBeDefined();
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('abc.def.ghi-token');
    expect(out).toContain('red line');
    expect(out).toContain('last row');
    expect(out).toMatch(/REDACTED|‹hidden›/);

    const [bin, args, options] = vi.mocked(execFile).mock.calls[0]!;
    expect(bin).toBe('tmux');
    expect(args).toEqual(['-L', 'private-test', 'capture-pane', '-p', '-t', 'test:2.0', '-S', '-25']);
    expect(options).toMatchObject({
      encoding: 'utf8',
      timeout: OBSERVE_TAIL_READ_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: OBSERVE_TAIL_MAX_BUFFER_BYTES,
    });
  });

  it('clamps the requested window to the hard max in the native argv', async () => {
    const be = new TmuxPipeBackend('test:2.0');
    stubExecFile((cb) => cb(null, 'only row\n'));

    await be.captureRecentText(OBSERVE_TAIL_MAX_LINES + 999);

    const args = vi.mocked(execFile).mock.calls[0]![1] as string[];
    expect(args.at(-2)).toBe('-S');
    expect(args.at(-1)).toBe(`-${OBSERVE_TAIL_MAX_LINES}`);
  });

  it('returns undefined without rejecting when the native read fails', async () => {
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const be = new TmuxPipeBackend('test:2.0', { socketName: 'private-test' });
    stubExecFile((cb) => cb(Object.assign(new Error('SIGKILL timeout'), { killed: true, signal: 'SIGKILL' }), ''));

    await expect(be.captureRecentText(10)).resolves.toBeUndefined();
    errSpy.mockRestore();
  });

  it('returns undefined for empty pane output', async () => {
    const be = new TmuxPipeBackend('test:2.0');
    stubExecFile((cb) => cb(null, ''));

    await expect(be.captureRecentText(10)).resolves.toBeUndefined();
  });

  it('returns undefined when the backend has already exited', async () => {
    const be = new TmuxPipeBackend('test:2.0');
    be.kill();

    await expect(be.captureRecentText(10)).resolves.toBeUndefined();
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();
  });

  it('discards a read that completes after teardown instead of returning stale text', async () => {
    const be = new TmuxPipeBackend('test:2.0');
    let finish: ExecFileCb | undefined;
    stubExecFile((cb) => { finish = cb; });

    const pending = be.captureRecentText(10);
    be.kill();
    finish?.(null, 'stale frame after exit\n');
    await expect(pending).resolves.toBeUndefined();
  });

  it('masks a value coming from the process environment', async () => {
    process.env.OBSERVE_TAIL_TEST_TOKEN = 'env-injected-secret-value';
    try {
      const be = new TmuxPipeBackend('test:2.0');
      stubExecFile((cb) => cb(null, 'running with env-injected-secret-value inside\n'));

      const out = (await be.captureRecentText(5))?.join('\n');
      expect(out).toBeDefined();
      expect(out).not.toContain('env-injected-secret-value');
    } finally {
      delete process.env.OBSERVE_TAIL_TEST_TOKEN;
    }
  });
});
