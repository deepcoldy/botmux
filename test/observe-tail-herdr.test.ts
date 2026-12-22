/**
 * Focused behavioral tests for HerdrBackend.captureRecentText:
 * one bounded async `herdr agent read --source recent --lines <N+1>
 * --format text`, unwrapping both the raw-byte (>=0.7.5) and legacy JSON
 * output contracts, with sanitized text returned and undefined on
 * exited/empty/failed reads — never a rejection.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Bare name assertions whether or not this host has herdr on PATH.
vi.mock('../src/utils/herdr-executable.js', () => ({ herdrExecutable: () => 'herdr' }));

vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  return {
    ...actual,
    execFileSync: vi.fn(),
    execFile: vi.fn(),
    spawn: vi.fn(),
  };
});

vi.mock('../src/utils/pty.js', () => ({ spawn: vi.fn() }));

import { execFile, execFileSync } from 'node:child_process';
import { HerdrBackend } from '../src/adapters/backend/herdr-backend.js';
import {
  OBSERVE_TAIL_MAX_BUFFER_BYTES,
  OBSERVE_TAIL_MAX_LINES,
  OBSERVE_TAIL_READ_TIMEOUT_MS,
} from '../src/services/observe-terminal-tail.js';

type ExecFileCb = (error: Error | null, stdout: string) => void;

function stubRead(implementation: (cb: ExecFileCb) => void): void {
  vi.mocked(execFile).mockImplementation((((_bin: string, _args: string[], _options: Record<string, unknown>, cb: ExecFileCb) => {
    implementation(cb);
    return {};
  }) as unknown) as typeof execFile);
}

beforeEach(() => {
  vi.mocked(execFile).mockReset();
  vi.mocked(execFileSync).mockReset();
  vi.mocked(execFileSync).mockImplementation((() => Buffer.from('')) as typeof execFileSync);
});

describe('HerdrBackend.captureRecentText', () => {
  it('bounds the native recent read and sanitizes raw-byte output (>=0.7.5 contract)', async () => {
    const be = new HerdrBackend('sess-1');
    const raw = '\x1b[32mworking\x1b[0m\nexport API_TOKEN=supersecretvalue123\nprompt> ';
    stubRead((cb) => cb(null, raw));

    const out = (await be.captureRecentText(30))?.join('\n');

    expect(out).toBeDefined();
    expect(out).not.toContain('\x1b');
    expect(out).not.toContain('supersecretvalue123');
    expect(out).toContain('working');
    expect(out).toMatch(/REDACTED|‹hidden›/);

    const [bin, args, options] = vi.mocked(execFile).mock.calls[0]!;
    expect(bin).toBe('herdr');
    expect(args).toEqual([
      '--session', 'sess-1',
      'agent', 'read', 'botmux',
      '--source', 'recent',
      '--lines', '31',
      '--format', 'text',
    ]);
    expect(options).toMatchObject({
      encoding: 'utf8',
      timeout: OBSERVE_TAIL_READ_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: OBSERVE_TAIL_MAX_BUFFER_BYTES,
    });
    // The recent window is server-side bounded, not a full transcript pull.
    expect(args).not.toContain('10000');
    expect(args).not.toContain('ansi');
  });

  it('unwraps the legacy JSON envelope result.read.text (0.6.x contract)', async () => {
    const be = new HerdrBackend('sess-2');
    const envelope = JSON.stringify({ result: { read: { text: 'legacy\nBearer abc.def.ghi-token\nrow' } } });
    stubRead((cb) => cb(null, envelope));

    const out = (await be.captureRecentText(10))?.join('\n');
    expect(out).toBeDefined();
    expect(out).toContain('legacy');
    expect(out).toContain('row');
    expect(out).not.toContain('abc.def.ghi-token');
    expect(out).not.toContain('"read"');
  });

  it('addresses an adopted pane by its external pane id', async () => {
    const be = new HerdrBackend('sess-3', {
      externalTarget: { sessionName: 'sess-3', target: 'pane-target', paneId: 'pane-42' },
    });
    stubRead((cb) => cb(null, 'adopted pane row\n'));

    await be.captureRecentText(7);

    const args = vi.mocked(execFile).mock.calls[0]![1] as string[];
    expect(args.slice(0, 4)).toEqual(['--session', 'sess-3', 'agent', 'read']);
    expect(args[4]).toBe('pane-42');
    expect(args).toContain('8');
  });

  it('bounds the native window without leaking an extra row into the response', async () => {
    const be = new HerdrBackend('sess-4');
    const rawRows = Array.from({ length: OBSERVE_TAIL_MAX_LINES + 1 }, (_, index) => `row ${index}`);
    stubRead((cb) => cb(null, rawRows.join('\n')));

    const out = await be.captureRecentText(OBSERVE_TAIL_MAX_LINES + 500);

    const args = vi.mocked(execFile).mock.calls[0]![1] as string[];
    const linesIndex = args.indexOf('--lines');
    expect(args[linesIndex + 1]).toBe(String(OBSERVE_TAIL_MAX_LINES + 1));
    expect(out).toEqual(rawRows.slice(1));
  });

  it('returns undefined without rejecting on native failure', async () => {
    const be = new HerdrBackend('sess-5');
    stubRead((cb) => cb(Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' }), ''));

    await expect(be.captureRecentText(10)).resolves.toBeUndefined();
  });

  it('returns undefined for empty reads, including an empty JSON envelope', async () => {
    const be = new HerdrBackend('sess-6');
    stubRead((cb) => cb(null, ''));
    await expect(be.captureRecentText(10)).resolves.toBeUndefined();

    stubRead((cb) => cb(null, JSON.stringify({ result: { read: { text: '' } } })));
    await expect(be.captureRecentText(10)).resolves.toBeUndefined();
  });

  it('returns undefined once the backend has exited, including reads in flight at teardown', async () => {
    const be = new HerdrBackend('sess-7');
    be.kill();
    await expect(be.captureRecentText(10)).resolves.toBeUndefined();
    expect(vi.mocked(execFile)).not.toHaveBeenCalled();

    let finish: ExecFileCb | undefined;
    const be2 = new HerdrBackend('sess-8');
    stubRead((cb) => { finish = cb; });
    const pending = be2.captureRecentText(10);
    be2.kill();
    finish?.(null, 'stale post-exit frame\n');
    await expect(pending).resolves.toBeUndefined();
  });

  it('masks a process-environment value that appears in the pane text', async () => {
    process.env.OBSERVE_HERDR_TEST_TOKEN = 'herdr-env-secret-value';
    try {
      const be = new HerdrBackend('sess-9');
      stubRead((cb) => cb(null, 'line with herdr-env-secret-value inside\n'));

      const out = (await be.captureRecentText(5))?.join('\n');
      expect(out).toBeDefined();
      expect(out).not.toContain('herdr-env-secret-value');
    } finally {
      delete process.env.OBSERVE_HERDR_TEST_TOKEN;
    }
  });
});
