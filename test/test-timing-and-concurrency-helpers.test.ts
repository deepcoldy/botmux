import { mkdtempSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTestMsEnv } from '../src/utils/timing.js';
import {
  nextTraexFirstPromptPollDelayMs,
  TRAEX_FIRST_PROMPT_FAST_POLL_MS,
  TRAEX_FIRST_PROMPT_SLOW_POLL_MS,
} from '../src/core/traex-first-prompt-readiness.js';
import { readTraexCatalogWithRetry } from '../src/services/traex-model-catalog-retry.js';
import {
  decideSessionStartGatedSubmitWarning,
  SUBMIT_GATED_MIN_WAIT_MS,
  SUBMIT_POST_SESSION_START_GRACE_MS,
} from '../src/services/submit-failure-diagnosis.js';
import { cleanupPrivateTmuxRoot } from './helpers/private-tmux-cleanup.js';
import { tmuxFenceShimScript, realTmuxBinary } from './helpers/tmux-fence.js';
import { killChildAndWaitExit } from './helpers/child-exit.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { TMUX_SERVER_LOG_BASENAME } from '../scripts/test-process-reaper.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseTestMsEnv', () => {
  it('returns undefined when unset or invalid so production defaults stay untouched', () => {
    const key = 'BOTMUX_TEST_PARSE_MS_UNIT';
    vi.stubEnv(key, undefined);
    expect(parseTestMsEnv(key)).toBeUndefined();

    for (const invalid of ['', '0', '-50', 'NaN', 'Infinity', 'abc']) {
      vi.stubEnv(key, invalid);
      expect(parseTestMsEnv(key), `invalid value ${JSON.stringify(invalid)}`).toBeUndefined();
    }
  });

  it('parses strictly positive finite millisecond values', () => {
    const key = 'BOTMUX_TEST_PARSE_MS_UNIT';
    vi.stubEnv(key, '2500');
    expect(parseTestMsEnv(key)).toBe(2500);
  });
});

describe('test-only timer overrides preserve production defaults when unset', () => {
  it('nextTraexFirstPromptPollDelayMs uses production constants when env is unset and overrides only fast poll when set', () => {
    vi.stubEnv('BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS', undefined);
    expect(nextTraexFirstPromptPollDelayMs(0, 10_000)).toBe(TRAEX_FIRST_PROMPT_FAST_POLL_MS);
    expect(nextTraexFirstPromptPollDelayMs(10_000, 10_000)).toBe(TRAEX_FIRST_PROMPT_SLOW_POLL_MS);

    vi.stubEnv('BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS', '300');
    expect(nextTraexFirstPromptPollDelayMs(0, 10_000)).toBe(300);
    expect(nextTraexFirstPromptPollDelayMs(10_000, 10_000)).toBe(TRAEX_FIRST_PROMPT_SLOW_POLL_MS);
  });

  it('readTraexCatalogWithRetry keeps 30s default retry wait when unset and honors env override when set', async () => {
    const observedDefault: number[] = [];
    vi.stubEnv('BOTMUX_TEST_TRAEX_CATALOG_RETRY_WAIT_MS', undefined);
    await readTraexCatalogWithRetry({
      read: async () => null,
      isCurrent: () => true,
      wait: async ms => { observedDefault.push(ms); },
    });
    // P3 (Kimi R3): assert the contract — two equal, positive default waits —
    // instead of copying the internal 30_000 literal; tuning the default must
    // not turn this behavior test red.
    expect(observedDefault).toHaveLength(2);
    expect(observedDefault[0]).toBeGreaterThan(0);
    expect(observedDefault[0]).toBe(observedDefault[1]);

    const observedOverride: number[] = [];
    vi.stubEnv('BOTMUX_TEST_TRAEX_CATALOG_RETRY_WAIT_MS', '1000');
    await readTraexCatalogWithRetry({
      read: async () => null,
      isCurrent: () => true,
      wait: async ms => { observedOverride.push(ms); },
    });
    expect(observedOverride).toEqual([1_000, 1_000]);
  });

  it('decideSessionStartGatedSubmitWarning keeps default grace/minWait when unset and honors env overrides when set', () => {
    vi.stubEnv('BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS', undefined);
    vi.stubEnv('BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS', undefined);
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_POST_SESSION_START_GRACE_MS - 1,
    })).toEqual({ warn: false, reason: 'post-session-start-grace' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_GATED_MIN_WAIT_MS - 1,
    })).toEqual({ warn: false, reason: 'min-wait' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: SUBMIT_GATED_MIN_WAIT_MS,
    })).toEqual({ warn: true, reason: 'record-missing-after-session-start' });

    vi.stubEnv('BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS', '1000');
    vi.stubEnv('BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS', '4000');
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 999,
    })).toEqual({ warn: false, reason: 'post-session-start-grace' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 3999,
    })).toEqual({ warn: false, reason: 'min-wait' });
    expect(decideSessionStartGatedSubmitWarning({
      sessionStartAtMs: 0,
      waitingSinceMs: 0,
      nowMs: 4000,
    })).toEqual({ warn: true, reason: 'record-missing-after-session-start' });
  });
});

describe('cleanupPrivateTmuxRoot', () => {
  it('preserves tmuxRoot and reports failure when a live socket cannot be proven dead', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-tmux-cleanup-'));
    tempDirs.push(root);
    const uid = process.getuid?.() ?? 0;
    const sockDir = join(root, `tmux-${uid}`);
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(join(sockDir, 'botmux'), '');

    const failures = cleanupPrivateTmuxRoot(root, {}, ['botmux', 'default'], {
      killServer: (_tmux, socket) => socket.endsWith('/botmux')
        ? { ok: false, killServerStatus: 42, tmuxFailed: ['inspection_unknown'] }
        : { ok: false, killServerStatus: 1, tmuxFailed: [] },
    });

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('inspection_unknown');
    expect(existsSync(root)).toBe(true);
  });

  it('removes tmuxRoot when started sockets prove dead and absent sockets have no failures', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-tmux-cleanup-'));
    tempDirs.push(root);
    const uid = process.getuid?.() ?? 0;
    const sockDir = join(root, `tmux-${uid}`);
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(join(sockDir, 'botmux'), '');

    const failures = cleanupPrivateTmuxRoot(root, {}, ['botmux', 'default'], {
      killServer: (_tmux, socket) => socket.endsWith('/botmux')
        ? { ok: true, killServerStatus: 0, tmuxFailed: [] }
        : { ok: false, killServerStatus: 1, tmuxFailed: [] },
    });

    expect(failures).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });

  it('keeps tmuxRoot and reports startup_unsettled when a pending intent cannot settle', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-tmux-cleanup-'));
    tempDirs.push(root);
    const uid = process.getuid?.() ?? 0;
    const sockDir = join(root, `tmux-${uid}`);
    mkdirSync(sockDir, { recursive: true });
    writeFileSync(join(sockDir, 'botmux'), '');

    const failures = cleanupPrivateTmuxRoot(root, {}, ['botmux', 'default'], {
      killServer: (_tmux, socket) => socket.endsWith('/botmux')
        ? { ok: false, killServerStatus: 1, tmuxFailed: [{ pid: 0, identity: 'startup_unsettled', socket }] }
        : { ok: true, killServerStatus: 0, tmuxFailed: [] },
    });

    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('startup_unsettled');
    expect(existsSync(root)).toBe(true);
  });

  it('forwards an explicit registryRoot to the settled kill server for env-stripped callers', () => {
    // Root cause of CI shard3 inspection_unknown false-red: the traex scenario
    // strips BOTMUX_* env keys (including BOTMUX_TMUX_SERVER_LOG), so the
    // settled reaper had no registry root and returned after the first kill
    // pass without reconcile. Callers must be able to wire the fence registry
    // explicitly; cleanupPrivateTmuxRoot forwards it into every kill call.
    const root = mkdtempSync(join(tmpdir(), 'botmux-tmux-cleanup-'));
    tempDirs.push(root);
    const registryRoot = mkdtempSync(join(tmpdir(), 'botmux-tmux-registry-'));
    tempDirs.push(registryRoot);
    const seen: Array<{ socket: string; registryRoot?: string }> = [];

    const failures = cleanupPrivateTmuxRoot(root, {}, ['botmux', 'default'], {
      registryRoot,
      killServer: (_tmux, socket, options) => {
        seen.push({ socket, registryRoot: options?.registryRoot });
        return { ok: true, killServerStatus: 0, tmuxFailed: [] };
      },
    });

    expect(failures).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
    for (const call of seen) expect(call.registryRoot).toBe(registryRoot);
  });
});

describe('killChildAndWaitExit', () => {
  interface FakeChild {
    exitCode: number | null;
    signalCode: string | null;
    killCalls: string[];
    killReturn: boolean;
    kill: (signal?: string) => boolean;
    once: (event: string, fn: (...args: unknown[]) => void) => unknown;
    emitExit: (code?: number) => void;
  }

  function fakeChild(init: { exitCode?: number | null; killReturn?: boolean } = {}): FakeChild {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const child: FakeChild = {
      exitCode: init.exitCode ?? null,
      signalCode: null,
      killCalls: [],
      killReturn: init.killReturn ?? true,
      kill(signal = 'SIGTERM') {
        this.killCalls.push(signal);
        return this.killReturn;
      },
      once(event, fn) {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
        return this;
      },
      emitExit(code = 9) {
        child.exitCode = code;
        for (const fn of listeners.get('exit') ?? []) fn(code, null);
      },
    };
    return child;
  }

  it('returns immediately when the child already exited and never signals', async () => {
    const child = fakeChild({ exitCode: 137 });
    await killChildAndWaitExit(child as unknown as ChildProcess, { timeoutMs: 50 });
    expect(child.killCalls).toEqual([]);
  });

  it('signals SIGKILL and resolves once the exit event fires', async () => {
    const child = fakeChild();
    const pending = killChildAndWaitExit(child as unknown as ChildProcess, { timeoutMs: 1_000, label: 'fake' });
    expect(child.killCalls).toEqual(['SIGKILL']);
    setImmediate(() => child.emitExit());
    await pending;
    expect(child.exitCode).toBe(9);
  });

  it('resolves when kill() returns false but the exit event still arrives', async () => {
    const child = fakeChild({ killReturn: false });
    const pending = killChildAndWaitExit(child as unknown as ChildProcess, { timeoutMs: 1_000 });
    setImmediate(() => child.emitExit());
    await pending;
    expect(child.killCalls).toEqual(['SIGKILL']);
  });

  it('rejects on timeout instead of letting the caller start a replacement', async () => {
    const child = fakeChild();
    let thrown: unknown;
    try {
      await killChildAndWaitExit(child as unknown as ChildProcess, { timeoutMs: 20, label: 'slow-worker' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toContain('slow-worker');
    expect(String((thrown as Error).message)).toContain('exit was not observed within 20ms');
  });
});

describe('cleanupPrivateTmuxRoot pending tmux intents (real tmux)', () => {
  const tmuxFunctional = probeTmuxFunctional().ok;

  it.skipIf(!tmuxFunctional)('reaps a server that binds its socket after the pending intent was registered and removes the root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-tmux-pending-'));
    tempDirs.push(root);
    const uid = process.getuid?.() ?? 0;
    const sockDir = join(root, `tmux-${uid}`);
    mkdirSync(sockDir, { recursive: true });
    const socket = join(sockDir, 'default');
    const serverLog = join(root, TMUX_SERVER_LOG_BASENAME);
    const env: NodeJS.ProcessEnv = { ...process.env, BOTMUX_TMUX_SERVER_LOG: serverLog };

    // Use the production fence shim as the late binder: its pending token and
    // monitor-written done belong to the SAME client process that starts the
    // server, so an unrelated early completion record cannot let cleanup delete
    // the root before the real late bind. The delayed real tmux sleeps only for
    // start commands, keeping kill/probe spawns fast.
    const realTmux = realTmuxBinary(env);
    if (!realTmux) return; // covered by skipIf; keeps the path type-narrowed
    // Executables live OUTSIDE the root: an early cleanup that deletes the root
    // must not remove the still-running late binder before it rebinds.
    const binRoot = mkdtempSync(join(tmpdir(), 'botmux-pending-bin-'));
    tempDirs.push(binRoot);
    const binDir = join(binRoot, 'bin');
    mkdirSync(binDir, { recursive: true });
    const bindMarker = join(binRoot, 'delayed-start-reached');
    // Cleanup creates this marker on its first display/kill query through the
    // same shim; the late start waits for it so cleanup is already inside its
    // outstanding-intent loop regardless of scheduler ordering.
    const handshakeMarker = join(binRoot, 'cleanup-started');
    const delayedReal = join(binDir, 'delayed-real-tmux');
    writeFileSync(delayedReal, [
      '#!/bin/sh',
      '# The shim forwards the original args ("-S <socket> new-session …"), so',
      '# the start command is not necessarily $1. Scan all args.',
      'delay=0',
      'for a in "$@"; do',
      '  case "$a" in new-session|new|start-server|start) delay=1 ;; esac',
      'done',
      `if [ "$delay" = 1 ]; then`,
      '  i=0',
      `  while [ ! -e ${JSON.stringify(handshakeMarker)} ] && [ "$i" -lt 100 ]; do`,
      '    sleep 0.05; i=$((i+1))',
      '  done',
      '  sleep 0.4',
      '  # Recreate the socket directory: if cleanup wrongly removed the root',
      '  # first, the late bind must still succeed so the leak is observable.',
      `  mkdir -p ${JSON.stringify(sockDir)}`,
      `  touch ${JSON.stringify(bindMarker)}`,
      'else',
      `  touch ${JSON.stringify(handshakeMarker)}`,
      'fi',
      `exec ${JSON.stringify(realTmux)} "$@"`,
    ].join('\n'), { mode: 0o755 });
    const shim = join(binDir, 'tmux');
    writeFileSync(shim, tmuxFenceShimScript(delayedReal, [], join(binRoot, 'denied.log'), serverLog), { mode: 0o755 });
    env.PATH = `${binDir}${delimiter}${env.PATH ?? process.env.PATH ?? ''}`;

    let lateClient!: ChildProcess;
    let failures: string[] = [];
    try {
      lateClient = spawn(shim, ['-S', socket, 'new-session', '-d', '-s', 'anchor', 'sleep', '300'], {
        env: { ...env, TMUX: undefined, TMUX_PANE: undefined },
        stdio: 'ignore',
        detached: true,
      });

      // Barrier: never start cleanup before the shim recorded this client's
      // pending intent; an empty intent must not be treated as cleanable.
      const pendingDeadline = Date.now() + 5_000;
      let pendingReady = false;
      while (Date.now() < pendingDeadline) {
        try {
          if (readFileSync(serverLog, 'utf8').includes(`pending\t${socket}\t${lateClient.pid}\t`)) {
            pendingReady = true;
            break;
          }
        } catch { /* log not created yet */ }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      expect(pendingReady).toBe(true);

      failures = cleanupPrivateTmuxRoot(root, env, ['default']);

      // The production protocol waits for the client's done, so by cleanup
      // return it has exited. Bound the wait for a prematurely-returning buggy
      // cleanup that leaves the delayed client sleeping.
      const clientDeadline = Date.now() + 5_000;
      while (lateClient.exitCode === null && lateClient.signalCode === null && Date.now() < clientDeadline) {
        await new Promise(resolveWait => setTimeout(resolveWait, 50));
      }
      // The real tmux start launcher must have exited cleanly (positive proof
      // that the server start command succeeded, not merely that the marker
      // was touched before exec).
      expect(lateClient.signalCode).toBeNull();
      expect(lateClient.exitCode).toBe(0);

      // Positive evidence that the start-command selector matched and the
      // 0.4s delayed bind branch ran (catches a wrong positional selector).
      expect(existsSync(bindMarker)).toBe(true);
      // Let the detached late binder finish its start sequence; the settled
      // cleanup has already reaped the server before returning, this wait only
      // closes scheduling gaps for the post-conditions.
      await new Promise(resolveWait => setTimeout(resolveWait, 1_200));

      expect(failures).toEqual([]);
      expect(existsSync(root)).toBe(false);

      // The reaped server must not answer on the socket.
      let stillServing = true;
      try {
        execFileSync(realTmux, ['-S', socket, 'display-message', '-p', '#{pid}'], { env, timeout: 3_000, stdio: 'ignore' });
      } catch {
        stillServing = false;
      }
      expect(stillServing).toBe(false);
    } finally {
      // Surviving server/client cleanup only AFTER the leak query above, so a
      // buggy early cleanup cannot kill the evidence before the assertion. This
      // also covers errors thrown by the barrier or cleanup itself.
      try { execFileSync(realTmux, ['-S', socket, 'kill-server'], { env, timeout: 3_000, stdio: 'ignore' }); } catch { /* gone */ }
      if (lateClient) try { lateClient.kill('SIGKILL'); } catch { /* already exited */ }
    }
  }, 30_000);
});
