/**
 * A real Worker driving the built codex-app runner against a fake Codex app-server,
 * in a private tmux directory. Shared by the worker-codex-app-*.integration files.
 */
import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach } from 'vitest';
import { spawnNodeTsScript } from './ts-runner.js';
import { privateTmuxEnv } from './private-tmux-env.js';
import type { DaemonToWorker, WorkerToDaemon } from '../../src/types.js';
import { DEFAULT_MANAGED_TMUX_SOCKET } from '../../src/adapters/backend/tmux-socket.js';
import { readJsonLines } from './read-json-lines.js';

// 自带私有 tmux 目录，不依赖全局 tmux 围栏。没有它时，TMUX_TMPDIR 为空的运行（例如绕过
// setupFiles 的全量）会让 worker 的 `-L botmux` 落到宿主 /tmp/tmux-<uid>/botmux，和线上
// fleet 共用同一个 server；2026-11-06 就有测试 worker 在宿主 socket 上起了 server，线上会话被
// 迁到它上面，测试结束 server 退出，又断了一次。目录必须预先存在（tmux 对不存在的
// TMUX_TMPDIR 会静默回落 /tmp），路径要短（unix socket 路径上限约 104 字节）。
const tmuxRoot = mkdtempSync('/tmp/bmx-cr-');
export const tmuxEnv = privateTmuxEnv(tmuxRoot);
// socket 名由 BOTMUX_TMUX_SOCKET 决定，测试围栏不清这个变量；固定成默认的 botmux。
delete tmuxEnv.BOTMUX_TMUX_SOCKET;
// 测试侧按绝对路径找 worker 的 server：worker 一旦没用上私有目录，下面的 tmux 断言会直接失败，
// 不会因为全局围栏恰好也给了私有目录而继续变绿。
export const managedTmuxArgs = ['-S', join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`, DEFAULT_MANAGED_TMUX_SOCKET)];

export const children = new Set<ChildProcess>();
export const tempDirs = new Set<string>();
export const tmuxSessions = new Set<string>();

export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolvePromise => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 3_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolvePromise();
    });
    if (child.connected) child.send({ type: 'close' } satisfies DaemonToWorker);
    else child.kill('SIGTERM');
  });
}

export async function hardKillWorkerOnly(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolvePromise => {
    child.once('exit', () => resolvePromise());
    child.kill('SIGKILL');
  });
}

export function waitForChildExit(
  child: ChildProcess,
  logs: string[],
  // The tmux-pipe lifecycle watcher now backs off its pane probes (1s→3s→9s),
  // so a genuinely dead managed pane is torn down after ~13s worst-case
  // (3 backed-off misses + lenient confirm) instead of the old ~3-4s. Give the
  // worker-exit wait enough headroom to observe that teardown.
  timeoutMs = 30_000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      rejectPromise(new Error(`worker did not exit after CLI crash\n${logs.join('')}`));
    }, timeoutMs);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    };
    child.once('exit', onExit);
  });
}

/** Registers the per-case and per-file cleanup; call once at the top level of the test file. */
export function installCodexAppWorkerCleanup(): void {
  afterEach(async () => {
    await Promise.all([...children].map(stopChild));
    children.clear();
    for (const name of tmuxSessions) {
      try { execFileSync('tmux', [...managedTmuxArgs, 'kill-session', '-t', name], { stdio: 'ignore' }); } catch { /* gone */ }
    }
    tmuxSessions.clear();
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
    tempDirs.clear();
  });

  afterAll(() => {
    // 只关本文件私有目录里的 server，再删目录。
    const uidDir = join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`);
    let sockets: string[] = [];
    try { sockets = readdirSync(uidDir); } catch { /* no server was ever started */ }
    for (const socket of sockets) {
      spawnSync('tmux', ['-S', join(uidDir, socket), 'kill-server'], { stdio: 'ignore', timeout: 3_000 });
    }
    rmSync(tmuxRoot, { recursive: true, force: true });
  });
}

export function replacementSessionId(label: string): string {
  return `${randomBytes(4).toString('hex')}-${label}-${process.pid}-${Date.now()}`;
}

function withCompactRunnerEnvironment(root: string, extraEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const compactKeys = ['BOTMUX_TEST_COMPACT_MS', 'BOTMUX_TEST_COMPACT_RECOVERY_TIMEOUT_MS', 'FAKE_COMPACT_MODE', 'FAKE_COMPACT_MODE_PATH'];
  if (!compactKeys.some(key => extraEnv[key] !== undefined)) return extraEnv;
  const target = extraEnv.BOTMUX_TEST_CODEX_APP_RUNNER_PATH ?? resolve('dist/codex-app-runner.js');
  const runner = join(root, 'compact-fault-runner.mjs');
  const assignments = Object.entries(extraEnv)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  writeFileSync(runner, `
process.env.NODE_ENV = 'test';
for (const [key, value] of ${JSON.stringify(assignments)}) process.env[key] = value;
await import(${JSON.stringify(target)});
`);
  return { ...extraEnv, BOTMUX_TEST_CODEX_APP_RUNNER_PATH: runner };
}

export function spawnWorker(
  root: string,
  sessionId: string,
  fakeCodex: string,
  requestLog: string,
  behavior: string,
  logs: string[],
  messages: WorkerToDaemon[],
  onMessage?: (message: WorkerToDaemon, child: ChildProcess) => void,
  extraEnv: NodeJS.ProcessEnv = {},
): ChildProcess {
  const runnerEnv = withCompactRunnerEnvironment(root, extraEnv);
  const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...tmuxEnv,
      HOME: root,
      NODE_ENV: 'test',
      NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' '),
      // tmux launch scripts intentionally sanitize NODE_OPTIONS, so use the
      // built JS runner rather than relying on the parent's tsx loader.
      BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('dist/codex-app-runner.js'),
      SESSION_DATA_DIR: root,
      BOTMUX_SESSION_ID: sessionId,
      LARK_APP_ID: 'app_worker_replacement',
      LARK_APP_SECRET: 'secret',
      FAKE_CODEX_LOG: requestLog,
      FAKE_CODEX_VERSION: '0.136.0',
      FAKE_CODEX_BEHAVIOR: behavior,
      ...runnerEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.on('message', raw => {
    const message = raw as WorkerToDaemon;
    messages.push(message);
    if (message.type === 'error') logs.push(`[worker-ipc-error] ${message.message}\n`);
    if (message.type === 'final_output') {
      logs.push(`[worker-ipc-final] turn=${message.turnId} dispatch=${message.codexAppSettlement?.dispatchId ?? '-'} content=${JSON.stringify(message.content)}\n`);
    }
    onMessage?.(message, child);
  });
  return child;
}

export function replacementInit(
  sessionId: string,
  fakeCodex: string,
  prompt: string,
  extra: Partial<Extract<DaemonToWorker, { type: 'init' }>> = {},
): Extract<DaemonToWorker, { type: 'init' }> {
  return {
    type: 'init',
    sessionId,
    chatId: 'oc_worker_replacement',
    rootMessageId: 'om_worker_replacement_root',
    workingDir: resolve('.'),
    cliId: 'codex-app',
    cliPathOverride: fakeCodex,
    backendType: 'tmux',
    prompt,
    larkAppId: 'app_worker_replacement',
    larkAppSecret: 'secret',
    ...extra,
  };
}

// Hosted 4-vCPU Bun shards run four heavy real-worker files concurrently; each
// case spawns a Node+tsx worker, the built codex-app runner and often a private
// tmux server. The old shared 20s waitFor budget expired at ~20.1-24s on the
// cold worker/runner authentication chain under that load (#5407). Follow the
// repo's real-worker convention (60s startup / 30s event / 120s case, #4513
// family): every wait still returns on its deterministic signal, so the caps
// only bound a genuinely stuck chain. Explicit shorter budgets that encode
// product timers (compact recovery, exit teardown) are intentionally kept.
export const STARTUP_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
export const CASE_TIMEOUT_MS = 120_000;

export function waitFor(
  child: ChildProcess,
  logs: string[],
  predicate: () => boolean,
  timeoutMs = EVENT_TIMEOUT_MS,
): Promise<void> {
  if (predicate()) return Promise.resolve();
  return new Promise((resolvePromise, rejectPromise) => {
    const poll = setInterval(() => {
      if (!predicate()) return;
      cleanup();
      resolvePromise();
    }, 20);
    const timer = setTimeout(() => {
      cleanup();
      rejectPromise(new Error(`worker routing timeout\n${logs.join('')}`));
    }, timeoutMs);
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      // A fail-closed worker can emit its expected error and exit between polls.
      if (predicate()) {
        resolvePromise();
        return;
      }
      rejectPromise(new Error(`worker exited early (${code ?? signal})\n${logs.join('')}`));
    };
    const cleanup = () => {
      clearInterval(poll);
      clearTimeout(timer);
      child.off('exit', onExit);
    };
    child.once('exit', onExit);
  });
}

export function readRequests(path: string): Array<Record<string, any>> {
  return readJsonLines(path);
}
