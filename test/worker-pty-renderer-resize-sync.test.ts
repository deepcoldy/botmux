import { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { TerminalRenderer } from '../src/utils/terminal-renderer.js';
import { headlessRendererFollowsWebResize } from '../src/adapters/backend/types.js';
import { resolveInheritedSpawnGrid, isValidTerminalGrid } from '../src/utils/render-dimensions.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const children: ChildProcess[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Build one Ink-style inline redraw frame padded to `cols` columns (like cursor-agent). */
function buildWideInkFrame(cols: number, tick: number, seconds: number, erasePrev: boolean): string {
  const pad = (text: string): string => text.padEnd(cols, ' ');
  const lines = [
    pad(`  [i] Running  12.1k tokens (tick ${tick})`),
    pad(`  import fs from 'node:fs'; ${seconds}s`),
    pad(`  ctrl+b twice to send to background`),
    pad(`  > Add a follow-up`),
    pad(`  gemini-4-neon · 632.31k tokens`),
  ];
  const prefix = erasePrev ? `\r\x1b[${lines.length - 1}A\x1b[J` : '';
  return prefix + lines.join('\r\n');
}

async function waitFor(predicate: () => boolean, message: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>(resolveDelay => setTimeout(resolveDelay, 50));
  }
  throw new Error(message);
}

function openSocket(url: string, frames?: string[]): Promise<WebSocket> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(url);
    socket.on('message', data => frames?.push(String(data)));
    const timer = setTimeout(() => rejectPromise(new Error('Web Terminal socket timeout')), 5_000);
    socket.once('open', () => {
      clearTimeout(timer);
      resolvePromise(socket);
    });
    socket.once('error', error => {
      clearTimeout(timer);
      rejectPromise(error);
    });
  });
}

describe('PTY headless renderer resize sync', () => {
  it('prevents duplicated Ink redraw frames when renderer resizes with the wide PTY', async () => {
    const staleRenderer = new TerminalRenderer(160, 50);
    const syncedRenderer = new TerminalRenderer(160, 50);
    try {
      syncedRenderer.resize(211, 50);
      const frames = [
        buildWideInkFrame(211, 1, 12, false),
        buildWideInkFrame(211, 2, 12, true),
        buildWideInkFrame(211, 3, 13, true),
        buildWideInkFrame(211, 4, 13, true),
      ];
      for (const frame of frames) {
        await staleRenderer.writeAndFlush(frame);
        await syncedRenderer.writeAndFlush(frame);
      }

      const staleSnap = staleRenderer.rawSnapshot();
      const syncedSnap = syncedRenderer.rawSnapshot();
      const staleMatches = staleSnap.match(/\[i\] Running\s+12\.1k tokens/g) ?? [];
      const syncedMatches = syncedSnap.match(/\[i\] Running\s+12\.1k tokens/g) ?? [];

      // Unsynced 160-col renderer wraps 211-col lines, causing \x1b[4A to under-erase and stack old frames.
      expect(staleMatches.length).toBeGreaterThan(1);
      expect(staleSnap).toContain("import fs from 'node:fs'; 12s");
      expect(staleSnap).toContain("import fs from 'node:fs'; 13s");

      // Synced 211-col renderer keeps exactly the latest frame with no stacked duplicates.
      expect(syncedMatches.length).toBe(1);
      expect(syncedSnap).not.toContain("import fs from 'node:fs'; 12s");
      expect(syncedSnap).toContain("import fs from 'node:fs'; 13s");
    } finally {
      staleRenderer.dispose();
      syncedRenderer.dispose();
    }
  });

  it('broadcasts follower grid updates to read-only viewers on owned pty sessions', () => {
    const reader = { readyState: WebSocket.OPEN, send: vi.fn() };
    const writer = { readyState: WebSocket.OPEN, send: vi.fn() };
    const backend = {};
    const scope = {
      effectiveBackendType: 'pty',
      isPipeMode: false,
      lastInitConfig: { adoptMode: false },
      backend,
      webResizedBackendGrid: { backend, cols: 211, rows: 45 },
      wsClients: new Set([reader, writer]),
      authedClients: new Set([writer]),
      WebSocket,
    };
    loadWorkerFunction<() => void>('broadcastOwnedPaneReadOnlyFollowerGrid', scope)();
    expect(reader.send).toHaveBeenCalledWith('\x1b]1989;follower;211;45\x07');
    expect(writer.send).not.toHaveBeenCalled();
  });

  it('keeps read-only resize local and syncs renderer on writable PTY resize end-to-end', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-pty-resize-sync-'));
    tempDirs.push(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const fakeCli = join(root, 'fake-cursor');
    writeFileSync(fakeCli, `#!/usr/bin/env node
process.stdin.setRawMode?.(true);
process.stdin.resume();
let tick = 0;
function render(erasePrev) {
  const cols = process.stdout.columns || 160;
  const rows = process.stdout.rows || 50;
  tick += 1;
  const pad = (s) => s.padEnd(cols, ' ');
  const lines = [
    pad('  [i] Running  12.1k tokens (tick ' + tick + ')'),
    pad('  SIZE=' + cols + 'x' + rows + ' tick=' + tick),
    pad('  > Add a follow-up'),
  ];
  const prefix = erasePrev ? '\\r\\x1b[' + (lines.length - 1) + 'A\\x1b[J' : '';
  process.stdout.write(prefix + lines.join('\\r\\n'));
}
render(false);
process.stdout.on('resize', () => {
  // Emit several consecutive wide redraws right after SIGWINCH.
  process.stdout.write('\\x1b[2J\\x1b[H');
  render(false);
  render(true);
  render(true);
  render(true);
});
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeCli, 0o755);

    const sessionId = randomUUID();
    const logs: string[] = [];
    const child = spawnTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '100',
        LARK_APP_ID: 'app_pty_resize_sync',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    child.stderr?.on('data', chunk => logs.push(String(chunk)));

    let latestScreenContent = '';
    const readyPromise = new Promise<Extract<WorkerToDaemon, { type: 'ready' }>>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error(`worker ready timeout\n${logs.join('')}`)), 15_000);
      child.on('message', raw => {
        const message = raw as WorkerToDaemon;
        if (message.type === 'ready') {
          clearTimeout(timer);
          resolveReady(message);
        } else if (message.type === 'screen_update' && typeof message.content === 'string') {
          latestScreenContent = message.content;
        } else if (message.type === 'error') {
          clearTimeout(timer);
          rejectReady(new Error(`worker error: ${message.message}\n${logs.join('')}`));
        }
      });
    });

    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_pty_resize_sync',
      rootMessageId: 'om_pty_resize_sync',
      workingDir: dataDir,
      cliId: 'cursor',
      cliPathOverride: fakeCli,
      backendType: 'pty',
      prompt: 'test resize sync',
      larkAppId: 'app_pty_resize_sync',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const ready = await readyPromise;

    const readFrames: string[] = [];
    const readSocket = await openSocket(
      `ws://127.0.0.1:${ready.port}/?viewToken=${encodeURIComponent(ready.viewToken!)}`,
      readFrames,
    );
    await waitFor(
      () => readFrames.join('').includes('\x1b]1989;160;50\x07'),
      `read-only initial grid pin missing: ${JSON.stringify(readFrames)}`,
    );

    // Read-only resize must stay local and must not resize the shared PTY.
    readSocket.send(JSON.stringify({ type: 'resize', cols: 60, rows: 30 }));
    await new Promise<void>(resolveDelay => setTimeout(resolveDelay, 250));
    expect(readFrames.join('')).not.toContain('\x1b]1989;follower;60;30\x07');

    // Writable resize to 211x45 must resize PTY + renderer and notify read-only followers.
    const writeSocket = await openSocket(
      `ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`,
    );
    writeSocket.send(JSON.stringify({ type: 'resize', cols: 211, rows: 45 }));
    await waitFor(
      () => readFrames.join('').includes('\x1b]1989;follower;211;45\x07'),
      `read-only follower did not receive 211x45 grid update: ${JSON.stringify(readFrames)}`,
    );

    // Wait for worker screen_update (driven by headless renderer) to report the 211x45 redraw.
    await waitFor(
      () => latestScreenContent.includes('SIZE=211x45'),
      `renderer never observed SIZE=211x45; last screen:\n${latestScreenContent}`,
    );

    const runningMatches = latestScreenContent.match(/\[i\] Running\s+12\.1k tokens/g) ?? [];
    expect(runningMatches.length).toBe(1);

    readSocket.close();
    writeSocket.close();

    const childExit = new Promise<void>(resolveExit => child.once('exit', () => resolveExit()));
    child.send({ type: 'close' } satisfies DaemonToWorker);
    await childExit;
  }, 30_000);
});

describe('headless renderer grid follows authoritative local resize only', () => {
  const observeBackend = {
    captureViewport: () => '',
    getPaneSize: () => ({ cols: 160, rows: 50 }),
    captureCurrentScreen: () => '',
  };

  it('syncs for a local PTY backend', () => {
    expect(headlessRendererFollowsWebResize('pty', {})).toBe(true);
  });

  it('does not sync for observe backends (tmux pipe / hc) that render transient snapshots', () => {
    expect(headlessRendererFollowsWebResize('tmux', observeBackend)).toBe(false);
    expect(headlessRendererFollowsWebResize('hc', observeBackend)).toBe(false);
  });

  it('does not sync for Remote Runner even though it lacks captureViewport', () => {
    // RemoteRunner exposes getPaneSize/captureCurrentScreen but not
    // captureViewport, so the observe duck-type alone would admit it. Its
    // resize is capability-gated/async and the provider grid is authoritative.
    const remoteRunner = {
      getPaneSize: () => ({ cols: 160, rows: 50 }),
      captureCurrentScreen: () => '',
    };
    expect(headlessRendererFollowsWebResize('remote-runner', remoteRunner)).toBe(false);
  });
});

describe('inherited spawn grid after PTY restart', () => {
  it('passes a usable saved grid through unchanged', () => {
    expect(resolveInheritedSpawnGrid({ cols: 100, rows: 30 })).toEqual({ cols: 100, rows: 30 });
  });

  it.each([null, undefined, { cols: 0, rows: 30 }, { cols: 100, rows: -2 }, { cols: 1.5, rows: 30 }, { cols: Number.NaN, rows: 30 }, { cols: 1001, rows: 30 }, { cols: 100, rows: 1001 }])
  ('falls back to defaults for %p', saved => {
    expect(resolveInheritedSpawnGrid(saved as { cols: number; rows: number } | null | undefined)).toBeNull();
  });

  it('accepts the inherited grid at the safety ceiling', () => {
    expect(resolveInheritedSpawnGrid({ cols: 1000, rows: 1000 })).toEqual({ cols: 1000, rows: 1000 });
  });
});

describe('web resize grid validation', () => {
  it.each([
    [160, 50], [211, 45], [1, 1], [1000, 1000], [80, 24],
  ])('accepts realistic safe grid %sx%s', (cols, rows) => {
    expect(isValidTerminalGrid(cols, rows)).toBe(true);
  });

  it.each([
    // Kimi R2 OOM probe: an oversized grid must never reach PTY/renderer.
    [1_000_000, 1000],
    [1001, 1000], [1000, 1001], [10_000, 100],
    [0, 50], [-1, 50], [160, 0], [160, -5],
    [1.5, 50], [160, 2.25], [Number.NaN, 50], [Number.Infinity, 50],
    ['211', 45], [211, '45'], [null, 50], [undefined, 50], [{}, 50],
  ])('rejects invalid grid %p x %p', (cols, rows) => {
    expect(isValidTerminalGrid(cols, rows)).toBe(false);
  });
});

describe('PTY grid survives an in-worker CLI restart', () => {
  it('replacement PTY spawns at the last writable web grid and read-only pins match', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-pty-restart-grid-'));
    tempDirs.push(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const fakeCli = join(root, 'fake-cursor-restart');
    writeFileSync(fakeCli, `#!/usr/bin/env node
process.stdin.setRawMode?.(true);
process.stdin.resume();
function report(tag) {
  const cols = process.stdout.columns || 160;
  const rows = process.stdout.rows || 50;
  const pad = (s) => s.padEnd(cols, ' ');
  // Cursor-ready-shaped frame so the adapter clears awaitingFirstPrompt quickly.
  const frame = [
    pad('  [i] Running  12.1k tokens'),
    pad('  import fs from node:fs'),
    pad('  > Add a follow-up'),
  ];
  process.stdout.write(frame.join('\\r\\n') + '\\r\\n');
  process.stdout.write('GRIDMARK ' + tag + ' pid=' + process.pid + ' cols=' + cols + ' rows=' + rows + '\\r\\n');
}
report('boot');
process.stdout.on('resize', () => report('resize'));
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeCli, 0o755);

    const sessionId = randomUUID();
    const logs: string[] = [];
    const child = spawnTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '100',
        LARK_APP_ID: 'app_pty_restart_grid',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    child.stderr?.on('data', chunk => logs.push(String(chunk)));

    const readyPromise = new Promise<Extract<WorkerToDaemon, { type: 'ready' }>>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error(`worker ready timeout\n${logs.join('')}`)), 15_000);
      child.on('message', raw => {
        const message = raw as WorkerToDaemon;
        if (message.type === 'ready') {
          clearTimeout(timer);
          resolveReady(message);
        } else if (message.type === 'error') {
          clearTimeout(timer);
          rejectReady(new Error(`worker error: ${message.message}\n${logs.join('')}`));
        }
      });
    });

    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_pty_restart_grid',
      rootMessageId: 'om_pty_restart_grid',
      workingDir: dataDir,
      cliId: 'cursor',
      cliPathOverride: fakeCli,
      backendType: 'pty',
      prompt: 'test restart grid',
      larkAppId: 'app_pty_restart_grid',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const ready = await readyPromise;

    // Raw PTY bytes are relayed to every web socket independent of the
    // first-prompt screen-update gate, so observe GRIDMARK through frames.
    const writeFrames: string[] = [];
    const writeSocket = await openSocket(
      `ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`,
      writeFrames,
    );
    const framesText = () => writeFrames.join('');

    // Wait for the baseline boot at the spawn default before resizing, so the
    // resize cannot race the child's first grid read. The line arrives via the
    // connection seed or live relay.
    await waitFor(
      () => /GRIDMARK boot pid=\d+ cols=160 rows=50/.test(framesText()),
      `baseline 160x50 boot missing: ${framesText().slice(-800)}`,
      15_000,
    );
    const oldPid = framesText().match(/GRIDMARK boot pid=(\d+) cols=160 rows=50/)?.[1];
    expect(oldPid).toBeTruthy();

    // Writable resize to a non-default grid.
    writeSocket.send(JSON.stringify({ type: 'resize', cols: 100, rows: 30 }));
    await waitFor(
      () => new RegExp(`GRIDMARK resize pid=${oldPid} cols=100 rows=30`).test(framesText()),
      `writable resize not observed: ${framesText().slice(-800)} logs=${logs.join('').slice(-1200)}`,
    );

    // Trigger an in-worker CLI restart: a fresh PtyBackend is spawned.
    child.send({ type: 'restart', reason: 'operator' } satisfies DaemonToWorker);
    await waitFor(
      () => new RegExp(`GRIDMARK boot pid=(?!${oldPid}\\b)\\d+ cols=100 rows=30`).test(framesText()),
      `replacement PTY did not inherit 100x30; frames tail:\n${framesText().slice(-1000)}`,
      20_000,
    );

    // A new read-only viewer must be pinned to the inherited grid, not 160x50.
    const readFrames: string[] = [];
    const readSocket = await openSocket(
      `ws://127.0.0.1:${ready.port}/?viewToken=${encodeURIComponent(ready.viewToken!)}`,
      readFrames,
    );
    await waitFor(
      () => readFrames.join('').includes('\x1b]1989;100;30\x07'),
      `read-only pin after restart missing 100x30: ${JSON.stringify(readFrames)}`,
    );

    writeSocket.close();
    readSocket.close();
    const childExit = new Promise<void>(resolveExit => child.once('exit', () => resolveExit()));
    child.send({ type: 'close' } satisfies DaemonToWorker);
    await childExit;
  }, 45_000);
});
