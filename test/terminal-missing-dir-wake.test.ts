/**
 * Regression for the passive terminal-wake storm on a session whose working
 * directory was deleted (merged worktree cleaned up, session never /close'd).
 *
 * Every browser-tab reconnect / workbench poll used to cold-fork, hit
 * MissingWorkingDirError inside forkWorker, fire onMissingWorkingDir -> a fresh
 * recovery card (the in-memory dedupe state is gone after each daemon restart),
 * and repeat the warn log every few seconds. The gate in ensureTerminalWorkerPort
 * must return unavailable BEFORE probing/forking, with bounded log throttling.
 *
 * Active Feishu paths (human message / /restart / card buttons) fork through
 * other entries and are covered elsewhere; this file only covers passive wake.
 *
 * Written without vi.hoisted / importOriginal so it runs under both Vitest and
 * `bun test`.
 *
 * Run:
 *   bun run vitest run --project unit test/terminal-missing-dir-wake.test.ts
 *   PATH=/root/.bun/bin:$PATH bun test test/terminal-missing-dir-wake.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/core/worker-pool.js', () => ({
  forkWorker: vi.fn(() => true),
  // ensureTerminalWorkerPort wraps forkWorker with the spawn-retry seam;
  // this boundary test executes the mocked fork once without backoff.
  withWorkerSpawnRetry: vi.fn(async (_ds: any, operation: (attempt: number) => any) => operation(0)),
}));

vi.mock('../src/core/persistent-backend.js', () => ({
  getSessionPersistentBackendType: vi.fn(() => 'tmux'),
  persistentBackendTargetForSession: vi.fn(() => ({ backendType: 'tmux', sessionName: 'bmx-test' })),
  probePersistentBackendTarget: vi.fn(() => 'missing'),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { forkWorker } from '../src/core/worker-pool.js';
import { probePersistentBackendTarget } from '../src/core/persistent-backend.js';
import { logger } from '../src/utils/logger.js';
import {
  ensureTerminalWorkerPort,
  terminalWakeMissingWorkingDir,
  __resetTerminalMissingDirThrottleForTest,
} from '../src/core/session-manager.js';
import type { DaemonSession } from '../src/core/types.js';

const forkWorkerMock = vi.mocked(forkWorker);
const probeMock = vi.mocked(probePersistentBackendTarget);
const warnMock = vi.mocked(logger.warn);

function makeDs(workingDir?: string): DaemonSession {
  return {
    session: { sessionId: 'sess-missing-dir-wake', status: 'active', backendType: 'tmux' },
    worker: undefined,
    workerPort: null,
    ...(workingDir ? { workingDir } : {}),
  } as unknown as DaemonSession;
}

function uniqueMissingDir(): string {
  return join(tmpdir(), `botmux-term-gone-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

describe('terminalWakeMissingWorkingDir decision seam', () => {
  let existingDir: string;

  beforeEach(() => {
    existingDir = mkdtempSync(join(tmpdir(), 'botmux-term-existing-'));
  });

  afterEach(() => {
    rmSync(existingDir, { recursive: true, force: true });
  });

  it('returns the missing dir when there is no live worker', () => {
    expect(terminalWakeMissingWorkingDir(makeDs(uniqueMissingDir()))).toBeTruthy();
  });

  it('returns undefined when the directory exists', () => {
    expect(terminalWakeMissingWorkingDir(makeDs(existingDir))).toBeUndefined();
  });

  it('gates a killed worker object as no live worker', () => {
    const ds = makeDs(uniqueMissingDir());
    ds.worker = { killed: true } as DaemonSession['worker'];
    expect(terminalWakeMissingWorkingDir(ds)).toBeTruthy();
  });

  it('gates a disconnected worker (connected === false) as not serving', () => {
    const ds = makeDs(uniqueMissingDir());
    ds.worker = { killed: false, connected: false } as DaemonSession['worker'];
    expect(terminalWakeMissingWorkingDir(ds)).toBeTruthy();
  });

  it('does not gate a booting worker whose connected flag is still unset', () => {
    const ds = makeDs(uniqueMissingDir());
    ds.worker = { killed: false } as DaemonSession['worker'];
    expect(terminalWakeMissingWorkingDir(ds)).toBeUndefined();
  });
});

describe('ensureTerminalWorkerPort — missing working dir passive wake', () => {
  beforeEach(() => {
    __resetTerminalMissingDirThrottleForTest();
    forkWorkerMock.mockClear();
    probeMock.mockClear();
    warnMock.mockClear();
  });

  it('returns unavailable and never probes/forks for a missing dir, even across repeated polls', async () => {
    const missingDir = uniqueMissingDir();
    const ds = makeDs(missingDir);
    // If the gate were removed, the mocked fork would bind a port immediately;
    // that makes the mutation fail on the first poll instead of waiting out the
    // cold-wake budget. Under the fix this implementation is never reached.
    forkWorkerMock.mockImplementation((target: DaemonSession) => {
      target.worker = {} as DaemonSession['worker'];
      target.workerPort = 47_000;
      return true;
    });
    for (let i = 0; i < 6; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await expect(ensureTerminalWorkerPort(ds)).resolves.toBeUndefined();
    }
    expect(forkWorkerMock).not.toHaveBeenCalled();
    // The gate is before the backing-pane probe: no tmux probe storm either.
    expect(probeMock).not.toHaveBeenCalled();
    // Bounded log throttle: six passive accesses -> exactly one skip warning.
    const skipWarnings = warnMock.mock.calls.filter(call => String(call[0]).includes('terminal wake skipped'));
    expect(skipWarnings).toHaveLength(1);
    expect(String(skipWarnings[0]?.[0])).toContain(missingDir);
  });

  it('still wakes normally when the directory exists (gate does not narrow the happy path)', async () => {
    const existingDir = mkdtempSync(join(tmpdir(), 'botmux-term-ok-'));
    try {
      forkWorkerMock.mockImplementation((target: DaemonSession) => {
        target.worker = {} as DaemonSession['worker'];
        target.workerPort = 47_999;
        return true;
      });
      const ds = makeDs(existingDir);
      await expect(ensureTerminalWorkerPort(ds)).resolves.toBe(47_999);
      expect(forkWorkerMock).toHaveBeenCalledOnce();
    } finally {
      rmSync(existingDir, { recursive: true, force: true });
    }
  });
});
