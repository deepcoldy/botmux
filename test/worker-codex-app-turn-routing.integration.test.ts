import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { nodeTsRunnerPrefix, spawnNodeTsScript } from './helpers/ts-runner.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { DEFAULT_MANAGED_TMUX_SOCKET } from '../src/adapters/backend/tmux-socket.js';
import { codexAppControlStatePath } from '../src/utils/codex-app-control.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { buildCredentialOnlySandboxArgs } from '../src/adapters/backend/sandbox.js';
import { backendSandboxCompatibilityUserMessage } from '../src/adapters/backend/session-backend-selector.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { normalizeCodexAppLifecycleEvent } from '../src/services/codex-app-runner-protocol.js';
import { CodexAppTurnDispatchQueue } from '../src/utils/codex-app-turn-dispatch.js';

describe('signed steer lifecycle correlation', () => {
  it.each([
    ['steer_accepted', 'normal'], ['steer_rejected_fallback', 'normal'], ['unknown_outcome', 'normal'],
    ['steer_accepted', 'early'], ['steer_accepted', 'ambiguous'], ['steer_accepted', 'display-only'],
  ])('relays %s once for the matching submission only (%s)', async (kind, order) => {
      const queue = new CodexAppTurnDispatchQueue();
      const reservation = queue.reserve('om_next', 2, 'dispatch-2', false, 'om_next', true);
      if (order === 'ambiguous') queue.reserve('om_next', 3, 'dispatch-3', false, 'om_next', true);
      const send = vi.fn();
      const scope: Record<string, any> = {
        lastInitConfig: { cliId: 'codex-app' }, cliName: () => 'codex-app', log: vi.fn(),
        shortCorrelationId: (id?: string) => id, send, normalizeCodexAppLifecycleEvent,
        submittedCodexAppReplyTurnIds: new Map(order === 'early' ? [] : [['om_next', reservation.handle]]),
        pendingCodexAppSteerAckIds: new Map(),
        acknowledgedCodexAppSteers: new Set(), CODEX_APP_CORRELATION_LIMIT: 256,
        codexAppTurnDispatchQueue: queue, failCodexAppControlGeneration: vi.fn(),
      };
      for (const name of ['rememberBounded', 'rememberBoundedMap', 'flushSteerReceipt']) scope[name] = loadWorkerFunction(name, scope);
      const handle = loadWorkerFunction<(...args: any[]) => Promise<boolean>>('handleTrustedCodexAppMarker', scope);
      const common = { replyTurnId: 'om_next', atMs: 1, appTurnId: 'native' };
      const result = { ...common, kind, ...(kind === 'steer_rejected_fallback' ? { category: 'definite_rejection' } :
        kind === 'unknown_outcome' ? { operation: 'turn/steer', category: 'transport' } : {}),
        ...(order === 'display-only' ? { deliveryOnly: true as const } : {}) };
      await handle('lifecycle', result);
      await handle('lifecycle', { ...common, kind: 'steer_attempt' });
      await handle('lifecycle', { ...result, replyTurnId: undefined });
      await handle('lifecycle', { ...result, appTurnId: 'other' });
      await handle('lifecycle', result);
      await handle('lifecycle', result);
      if (order === 'ambiguous') {
        expect(send).not.toHaveBeenCalled();
        return;
      }
      if (order === 'early') {
        expect(send).not.toHaveBeenCalled();
        scope.submittedCodexAppReplyTurnIds.set('om_next', reservation.handle);
        scope.flushSteerReceipt('om_next');
      }
      const identity = { turnId: 'om_next', appTurnId: 'native', dispatchId: 'dispatch-2', dispatchAttempt: 2 };
      expect(send.mock.calls.map(([event]) => event)).toEqual([
        { ...identity, type: 'steer_progress', phase: 'attempt' },
        kind === 'steer_accepted' && order !== 'display-only' ? { ...identity, type: 'steer_accepted' } :
          { ...identity, type: 'steer_progress', phase: kind === 'unknown_outcome' ? 'unknown' :
            order === 'display-only' ? 'accepted' : 'fallback' },
      ]);
      if (kind === 'unknown_outcome') {
        await handle('lifecycle', { kind: 'fatal', operation: 'turn/steer', category: 'transport', atMs: 2 });
        expect(scope.failCodexAppControlGeneration).toHaveBeenCalledOnce();
      }
    });

  it.each([['steer_rejected_fallback', 'fallback'], ['unknown_outcome', 'unknown']] as const)(
    'relays a batch %s once for every member', async (kind, phase) => {
      const queue = new CodexAppTurnDispatchQueue();
      const reservations = ['om_B', 'om_C'].map((turnId, index) =>
        queue.reserve(turnId, index + 2, `dispatch-${turnId}`, false, turnId, true));
      const send = vi.fn();
      const scope: Record<string, any> = {
        lastInitConfig: { cliId: 'codex-app' }, cliName: () => 'codex-app', log: vi.fn(),
        shortCorrelationId: (id?: string) => id, send, normalizeCodexAppLifecycleEvent,
        submittedCodexAppReplyTurnIds: new Map(reservations.map((entry, index) => [['om_B', 'om_C'][index], entry.handle])),
        pendingCodexAppSteerAckIds: new Map(), acknowledgedCodexAppSteers: new Set(), CODEX_APP_CORRELATION_LIMIT: 256,
        codexAppTurnDispatchQueue: queue, failCodexAppControlGeneration: vi.fn(),
      };
      for (const name of ['rememberBounded', 'rememberBoundedMap', 'flushSteerReceipt']) scope[name] = loadWorkerFunction(name, scope);
      const handle = loadWorkerFunction<(...args: any[]) => Promise<boolean>>('handleTrustedCodexAppMarker', scope);
      for (const turnId of ['om_B', 'om_C']) await handle('lifecycle', { kind: 'steer_attempt', replyTurnId: turnId, atMs: 1, appTurnId: 'native' });
      for (const turnId of ['om_B', 'om_C', 'om_B', 'om_C']) {
        await handle('lifecycle', { kind, replyTurnId: turnId, atMs: 2, appTurnId: 'native',
          ...(kind === 'steer_rejected_fallback' ? { category: 'definite_rejection' } : { operation: 'turn/steer', category: 'transport' }) });
      }
      for (const [index, turnId] of ['om_B', 'om_C'].entries()) {
        const identity = { turnId, appTurnId: 'native', dispatchId: `dispatch-${turnId}`, dispatchAttempt: index + 2 };
        expect(send.mock.calls.filter(([event]) => event.turnId === turnId).map(([event]) => event)).toEqual([
          { ...identity, type: 'steer_progress', phase: 'attempt' },
          { ...identity, type: 'steer_progress', phase },
        ]);
      }
    });
});

// 自带私有 tmux 目录，不依赖全局 tmux 围栏。没有它时，TMUX_TMPDIR 为空的运行（例如绕过
// setupFiles 的全量）会让 worker 的 `-L botmux` 落到宿主 /tmp/tmux-<uid>/botmux，和线上
// fleet 共用同一个 server；2026-11-06 就有测试 worker 在宿主 socket 上起了 server，线上会话被
// 迁到它上面，测试结束 server 退出，又断了一次。目录必须预先存在（tmux 对不存在的
// TMUX_TMPDIR 会静默回落 /tmp），路径要短（unix socket 路径上限约 104 字节）。
const tmuxRoot = mkdtempSync('/tmp/bmx-cr-');
const tmuxEnv = privateTmuxEnv(tmuxRoot);
// socket 名由 BOTMUX_TMUX_SOCKET 决定，测试围栏不清这个变量；固定成默认的 botmux。
delete tmuxEnv.BOTMUX_TMUX_SOCKET;
// 测试侧按绝对路径找 worker 的 server：worker 一旦没用上私有目录，下面的 tmux 断言会直接失败，
// 不会因为全局围栏恰好也给了私有目录而继续变绿。
const managedTmuxArgs = ['-S', join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`, DEFAULT_MANAGED_TMUX_SOCKET)];

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();
const tmuxSessions = new Set<string>();

async function stopChild(child: ChildProcess): Promise<void> {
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

async function hardKillWorkerOnly(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>(resolvePromise => {
    child.once('exit', () => resolvePromise());
    child.kill('SIGKILL');
  });
}

function waitForChildExit(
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

function replacementSessionId(label: string): string {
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

function spawnWorker(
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

function replacementInit(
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
const STARTUP_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
const CASE_TIMEOUT_MS = 120_000;

function waitFor(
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

function readRequests(path: string): Array<Record<string, any>> {
  return readJsonLines(path);
}

const pidNamespaceAvailable = process.platform === 'linux' && spawnSync('bwrap', [
  '--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc', '--', '/bin/true',
], { stdio: 'ignore', timeout: 5_000 }).status === 0;

describe.skipIf(process.platform !== 'linux')('Codex App worker engine identity', () => {
  it.each(['same', 'changed', 'dropped', 'restart', 'gap-restart'] as const)(
    'handles signed engine states on one connection: %s', async mode => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-worker-engine-'));
      tempDirs.add(root);
      const fakeCodex = join(root, 'fake-codex');
      copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
      chmodSync(fakeCodex, 0o755);
      const report = join(root, 'proofs.jsonl');
      const trigger = join(root, 'next-state');
      const logs: string[] = [];
      const messages: WorkerToDaemon[] = [];
      const sessionId = replacementSessionId(`engine-${mode}`);
      const child = spawnWorker(root, sessionId, fakeCodex, join(root, 'requests.jsonl'), 'success', logs, messages, undefined, {
        BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('test/fixtures/codex-app-identity-runner.ts'),
        FAKE_CODEX_IDENTITY_MODE: mode,
        FAKE_CODEX_IDENTITY_REPORT: report,
        FAKE_CODEX_IDENTITY_TRIGGER: trigger,
      });
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => readJsonLines<{ ack: number }>(report).some(entry => entry.ack === 1)
        && messages.some(message => message.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      const proofs = readJsonLines<{ proofs: Array<{ pid: number; procStart: string }> }>(report)[0]!.proofs;
      expect(messages.findLast(message => message.type === 'local_process_attestation')).toMatchObject({
        enginePid: proofs[0]!.pid, engineProcStart: proofs[0]!.procStart,
      });
      expect(messages.some(message => message.type === 'prompt_ready')).toBe(true);
      writeFileSync(trigger, 'go');
      if (mode === 'restart' || mode === 'gap-restart') {
        const finalSeq = mode === 'restart' ? 2 : 3;
        await waitFor(child, logs, () => readJsonLines<{ ack: number }>(report).some(entry => entry.ack === finalSeq));
        const replacement = readJsonLines<{ replacement?: { pid: number; procStart: string } }>(report)
          .find(entry => entry.replacement)!.replacement!;
        // The runner's ack travels over the control socket; the attestation over
        // worker IPC. They are not ordered with each other, so wait for the IPC
        // side instead of assuming it already arrived.
        const lastAttestation = () => messages.filter(message => message.type === 'local_process_attestation').at(-1);
        await waitFor(child, logs, () => lastAttestation()?.enginePid === replacement.pid, 10_000);
        const attestations = messages.filter(message => message.type === 'local_process_attestation');
        expect(attestations.at(-1)).toMatchObject({ enginePid: replacement.pid, engineProcStart: replacement.procStart });
        expect(replacement.pid).not.toBe(proofs[0]!.pid);
        expect(readProcessStartIdentity(proofs[0]!.pid)).not.toBe(proofs[0]!.procStart);
        if (mode === 'gap-restart') {
          const first = attestations.findIndex(message => message.enginePid === proofs[0]!.pid);
          expect(attestations.slice(first + 1, -1).some(message => message.enginePid === undefined)).toBe(true);
        }
        expect(child.exitCode).toBeNull();
        expect(messages.filter(message => message.type === 'error')).toEqual([]);
      } else if (mode === 'same') {
        await waitFor(child, logs, () => readJsonLines<{ ack: number }>(report).some(entry => entry.ack === 2));
        expect(child.exitCode).toBeNull();
        expect(messages.filter(message => message.type === 'error')).toEqual([]);
      } else {
        const exit = await waitForChildExit(child, logs, 10_000);
        expect(exit.code).not.toBe(0);
        // The process exit and its last IPC messages are separate channels.
        await vi.waitFor(() => expect(messages.some(message => message.type === 'error')).toBe(true), { timeout: 5_000 });
        expect(logs.join('')).toContain(mode === 'changed'
          ? 'invalid or changed app-server process' : 'dropped its attested app-server process');
        // A rejected frame must neither gain a new engine root nor be ACKed.
        expect(readJsonLines<{ ack: number }>(report).some(entry => entry.ack === 2)).toBe(false);
        expect(messages.some(message => message.type === 'local_process_attestation'
          && message.enginePid === proofs[1]!.pid)).toBe(false);
        expect(messages.findLast(message => message.type === 'local_process_attestation'))
          .not.toHaveProperty('enginePid');
      }
    }, CASE_TIMEOUT_MS,
  );

  it.skipIf(!pidNamespaceAvailable)('tmux publishes a host engine PID through the production credential-only wrapper', async () => {
    const backendType = 'tmux' as const;
      const root = mkdtempSync(join(tmpdir(), 'botmux-worker-engine-ns-'));
      tempDirs.add(root);
      const fakeCodex = join(root, 'fake-codex');
      copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
      chmodSync(fakeCodex, 0o755);
      // Exercise the actual credential-only argv, including its PID namespace
      // and authority mask. Full oncall/scratch have a separate early gate.
      const hidden = join(root, 'masked-authority');
      mkdirSync(hidden);
      const bwrapArgs = buildCredentialOnlySandboxArgs({
        hideDirectories: [realpathSync(hidden)], hideFiles: [], workingDir: resolve('.'),
        cliBin: nodeTsRunnerPrefix().command, cliArgs: [resolve('dist/codex-app-runner.js')],
      });
      const wrapper = join(root, 'runner.mjs');
      writeFileSync(wrapper, `
        import { spawn } from 'node:child_process';
        const child = spawn('bwrap', [...${JSON.stringify(bwrapArgs)}, ...process.argv.slice(2)], { stdio: 'inherit' });
        child.on('error', error => { console.error(error); process.exit(1); });
        child.on('exit', code => process.exit(code ?? 1));
      `);
      const logs: string[] = [];
      const messages: WorkerToDaemon[] = [];
      const sessionId = replacementSessionId('engine-namespace');
      if (backendType === 'tmux') tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
      const pidPath = join(root, 'app-server.pid');
      const child = spawnWorker(root, sessionId, fakeCodex, join(root, 'requests.jsonl'), 'success', logs, messages, undefined, {
        BOTMUX_TEST_CODEX_APP_RUNNER_PATH: wrapper,
        FAKE_CODEX_PID_PATH: pidPath,
      });
      child.send(replacementInit(sessionId, fakeCodex, 'hello', {
        backendType, turnId: 'om_namespace_turn',
        promptCodexAppInput: { text: 'hello', clientUserMessageId: 'om_namespace_turn' },
      }));
      await waitFor(child, logs, () => messages.some(message => message.type === 'final_output'));
      const attestation = messages.findLast(
        (message): message is Extract<WorkerToDaemon, { type: 'local_process_attestation' }> => (
          message.type === 'local_process_attestation'
        ),
      )!;
      const namespacePid = Number(readFileSync(pidPath, 'utf8').trim());
      expect(attestation.enginePid).toBeGreaterThan(1);
      expect(attestation.enginePid).not.toBe(namespacePid);
      expect(attestation.engineProcStart).toBe(readProcessStartIdentity(attestation.enginePid!));
      const status = readFileSync(`/proc/${attestation.enginePid}/status`, 'utf8');
      expect(Number(status.match(/^NSpid:\s+(.+)$/m)![1]!.trim().split(/\s+/).at(-1))).toBe(namespacePid);
      expect(messages.filter(message => message.type === 'error')).toEqual([]);
      expect(child.exitCode).toBeNull();
    }, CASE_TIMEOUT_MS,
  );

  it('tmux resumes the existing thread after a real idle app-server exit', async () => {
    const backendType = 'tmux' as const;
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-idle-engine-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const requestLog = join(root, 'requests.jsonl');
    const sessionId = replacementSessionId('idle-engine');
    if (backendType === 'tmux') tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const child = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs, messages, undefined, {
      FAKE_CODEX_VERSION: '0.144.6',
    });
    const input = (turnId: string) => ({ text: turnId, clientUserMessageId: turnId });
    const waitIdle = (finalCount: number) => waitFor(child, logs, () => (
      messages.filter(message => message.type === 'final_output').length === finalCount
      && messages.findLastIndex(message => message.type === 'prompt_ready')
        > messages.findLastIndex(message => message.type === 'final_output')
    ));
    const engine = () => messages.findLast(
      (message): message is Extract<WorkerToDaemon, { type: 'local_process_attestation' }> => (
        message.type === 'local_process_attestation' && message.enginePid !== undefined
      ),
    )!;
    child.send(replacementInit(sessionId, fakeCodex, 'before', {
      backendType, turnId: 'om_idle_before', promptCodexAppInput: input('om_idle_before'),
    }));
    await waitIdle(1);
    const old = engine();
    process.kill(old.enginePid!, 'SIGTERM');
    await waitFor(child, logs, () => readProcessStartIdentity(old.enginePid!) !== old.engineProcStart);
    child.send({ type: 'message', content: 'after', turnId: 'om_idle_after', codexAppInput: input('om_idle_after') });
    await waitIdle(2);
    const replacement = engine();
    expect(replacement.enginePid).not.toBe(old.enginePid);
    expect(replacement.engineProcStart).toBe(readProcessStartIdentity(replacement.enginePid!));
    child.send({ type: 'message', content: 'next', turnId: 'om_idle_next', codexAppInput: input('om_idle_next') });
    await waitIdle(3);
    expect(engine()).toMatchObject({ enginePid: replacement.enginePid, engineProcStart: replacement.engineProcStart });
    expect(messages.filter(message => message.type === 'error')).toEqual([]);
    expect(messages.filter(message => message.type === 'final_output').map(message => message.content))
      .toEqual(['fake answer 1', 'fake answer 1', 'fake answer 2']);
    const requests = readRequests(requestLog);
    expect(requests.filter(request => request.method === 'initialize')).toHaveLength(2);
    expect(requests.filter(request => request.method === 'thread/start')).toHaveLength(1);
    expect(requests.filter(request => request.method === 'thread/resume').map(request => request.params.threadId))
      .toEqual(['thread-fake']);
    expect(requests.filter(request => request.method === 'turn/start').map(request => request.params.clientUserMessageId))
      .toEqual(['om_idle_before', 'om_idle_after', 'om_idle_next']);
  }, CASE_TIMEOUT_MS);

  it.each(['oncall', 'scratch', 'environment', 'legacy-read'] as const)(
    'rejects an unsupported Linux file sandbox immediately: %s', async mode => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-worker-file-gate-'));
      tempDirs.add(root);
      const fakeCodex = join(root, 'fake-codex');
      copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
      chmodSync(fakeCodex, 0o755);
      const logs: string[] = [];
      const messages: WorkerToDaemon[] = [];
      const requestLog = join(root, 'requests.jsonl');
      const sessionId = replacementSessionId('file-gate');
      const child = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs, messages, undefined,
        mode === 'environment' ? { BOTMUX_SANDBOX: 'oncall' } : {});
      child.send(replacementInit(sessionId, fakeCodex, '', {
        backendType: 'tmux',
        ...(mode === 'legacy-read' ? { readIsolation: true }
          : mode === 'environment' ? {} : { sandbox: mode }),
      }));
      await waitForChildExit(child, logs, 10_000);
      expect(messages.filter(message => message.type === 'error').map(message => message.message))
        .toContain(backendSandboxCompatibilityUserMessage('codex_app_file_sandbox_unsupported'));
      expect(messages.some(message => message.type === 'ready')).toBe(false);
      expect(readRequests(requestLog)).toEqual([]);
    },
  );
});

describe('Codex App worker queued-turn attribution', () => {
  it.each([
    ['join_first', 'success', false],
    ['om_first', 'steer-admit-reject-buffered', false],
    ['join_first', 'success', true],
    ['om_first', 'success', 'lost-marker'],
  ] as const)('hands off tool identity before the next turn/start (%s, %s, restart=%s)', async (first, behavior, restart) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-handoff-'));
    tempDirs.add(root);
    const sessionId = replacementSessionId('handoff');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const requestLog = join(root, 'requests.jsonl');
    const daemonOrigin = join(root, 'daemon-origin.json');
    writeFileSync(daemonOrigin, JSON.stringify({ turnId: null }));
    const env = {
      FAKE_CODEX_LOG: requestLog,
      FAKE_CODEX_BEHAVIOR: behavior,
      FAKE_CODEX_FINISH_GATE: join(root, 'finish'),
      FAKE_CODEX_MARKER_DIR: join(root, '.botmux-cli-pids'),
      FAKE_CODEX_DAEMON_ORIGIN_PATH: daemonOrigin,
    };
    const steer = behavior === 'success' ? {} : { codexAppSteerable: true as const };
    const messages: WorkerToDaemon[] = [], logs: string[] = [];
    let firstSettlement: Extract<WorkerToDaemon, { type: 'final_output' }>['codexAppSettlement'];
    let releaseSecondOrigin: (() => void) | undefined;
    const applyOrigin = (worker: ChildProcess, msg: Extract<WorkerToDaemon, { type: 'managed_turn_origin' }>) => {
      expect(msg).toMatchObject({ requestId: expect.any(String), workerGeneration: 1 });
      // Model the daemon boundary faithfully: mutate its visible origin before
      // sending the exact application ACK, never merely on receiving the frame.
      writeFileSync(daemonOrigin, JSON.stringify({ turnId: msg.turnId ?? null }));
      worker.send({
        type: 'managed_turn_origin_applied', sessionId: msg.sessionId, requestId: msg.requestId!,
        workerGeneration: msg.workerGeneration!, ...(msg.turnId ? { turnId: msg.turnId } : {}),
        ...(msg.dispatchAttempt !== undefined ? { dispatchAttempt: msg.dispatchAttempt } : {}),
        capability: msg.capability, ok: true,
      } satisfies DaemonToWorker);
    };
    const startWorker = () => spawnWorker(root, sessionId, fakeCodex, requestLog, behavior, logs, messages, (msg, worker) => {
      if (msg.type === 'managed_turn_origin') {
        if (msg.turnId === 'om_second') releaseSecondOrigin = () => applyOrigin(worker, msg);
        else applyOrigin(worker, msg);
        return;
      }
      const requestId = msg.type === 'codex_app_dispatch_transition' ? msg.requestId
        : msg.type === 'final_output' ? msg.codexAppSettlement?.requestId : undefined;
      if (msg.type === 'final_output' && msg.turnId === first) firstSettlement = msg.codexAppSettlement;
      else if (requestId) worker.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
    });
    let child = startWorker();
    child.send(replacementInit(sessionId, fakeCodex, 'first', {
      turnId: first, codexAppDispatchId: 'dispatch-first', env, managedOriginAckGeneration: 1, ...steer,
    }));
    const starts = () => readRequests(requestLog).filter(r => r.method === 'turn/start');
    await waitFor(child, logs, () => existsSync(requestLog) && starts().length === 1, STARTUP_TIMEOUT_MS);
    child.send({
      type: 'message', turnId: 'om_second', codexAppDispatchId: 'dispatch-second', content: 'second', ...steer,
    } satisfies DaemonToWorker);
    if (behavior === 'success') {
      await waitFor(child, logs, () => messages.some(m => m.type === 'type_ahead_delivered' && m.turnId === 'om_second'));
      writeFileSync(env.FAKE_CODEX_FINISH_GATE, 'go');
    }

    // Hold the predecessor's durable settlement while the runner drains its own queue.
    await waitFor(child, logs, () => !!firstSettlement);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(starts()).toHaveLength(1);
    const { requestId, generation, seq } = firstSettlement!;
    if (restart) {
      // The daemon committed the first final but its ACK never reached the old worker.
      await hardKillWorkerOnly(child);
      if (restart === 'lost-marker') {
        // The runner still owns both frames, but no volatile attribution survived.
        for (const name of readdirSync(env.FAKE_CODEX_MARKER_DIR)) {
          if (/^\d+$/.test(name)) rmSync(join(env.FAKE_CODEX_MARKER_DIR, name));
        }
      }
      child = startWorker();
      child.send(replacementInit(sessionId, fakeCodex, '', {
        env, resume: true, cliSessionId: 'thread-fake', managedOriginAckGeneration: 1,
        codexAppGenerationCommits: [{ generation, committedThrough: seq }],
        codexAppRecoveredDispatches: [
          { turnId: 'om_second', dispatchId: 'dispatch-second', content: 'second', state: 'prepared',
            ...(restart === 'lost-marker' ? { requesterOpenId: 'ou_peer', requesterIsBot: true, deliverySink: 'lark' as const,
              trustedCaller: { requestLarkAppId: 'app_worker_replacement', requestUserOpenId: 'ou_peer', senderType: 'bot' as const } } : {}) },
        ],
      }));
    } else {
      child.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
    }
    // The worker has switched its local identity, but the second native request
    // must remain fenced until the daemon applies that exact origin.
    await waitFor(child, logs, () => !!releaseSecondOrigin);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(starts()).toHaveLength(1);
    expect(JSON.parse(readFileSync(daemonOrigin, 'utf8')).turnId).toBe(first);
    releaseSecondOrigin!();
    releaseSecondOrigin = undefined;
    writeFileSync(env.FAKE_CODEX_FINISH_GATE, 'go');
    await waitFor(child, logs, () => messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_second'));
    expect(starts().map(r => ({ marker: r.markerTurnId, daemon: r.daemonTurnId }))).toEqual([
      { marker: first, daemon: first }, { marker: 'om_second', daemon: 'om_second' },
    ]);
    expect(messages).toContainEqual(expect.objectContaining({ type: 'managed_turn_origin', turnId: 'om_second' }));
    expect(readRequests(requestLog).filter(r => r.method === 'turn/steer')).toHaveLength(behavior === 'success' ? 0 : 1);
    expect(messages.filter(m => m.type === 'final_output').map(m => m.turnId)).toEqual([first, 'om_second']);
  }, CASE_TIMEOUT_MS);

  it.each(['mismatch', 'reject', 'timeout'] as const)('fails closed before turn/start on origin ACK %s', async mode => {
    const root = mkdtempSync(join(tmpdir(), `botmux-worker-origin-${mode}-`));
    tempDirs.add(root);
    const sessionId = replacementSessionId(`origin-${mode}`);
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const requestLog = join(root, 'requests.jsonl');
    const messages: WorkerToDaemon[] = [], logs: string[] = [];
    const child = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs, messages, (msg, worker) => {
      if (msg.type === 'codex_app_dispatch_transition') {
        worker.send({ type: 'codex_app_dispatch_persisted', requestId: msg.requestId, ok: true } satisfies DaemonToWorker);
        return;
      }
      if (msg.type !== 'managed_turn_origin' || mode === 'timeout') return;
      worker.send({
        type: 'managed_turn_origin_applied', sessionId: msg.sessionId, requestId: msg.requestId!,
        workerGeneration: msg.workerGeneration!, ...(msg.turnId ? { turnId: msg.turnId } : {}),
        ...(msg.dispatchAttempt !== undefined ? { dispatchAttempt: msg.dispatchAttempt } : {}),
        capability: mode === 'mismatch' ? 'wrong-capability' : msg.capability,
        ok: mode !== 'reject', ...(mode === 'reject' ? { error: 'injected rejection' } : {}),
      } satisfies DaemonToWorker);
    }, mode === 'timeout' ? { BOTMUX_TEST_CODEX_APP_MANAGED_ORIGIN_ACK_TIMEOUT_MS: '100' } : {});
    child.send(replacementInit(sessionId, fakeCodex, 'first', {
      turnId: 'om_origin_fence', codexAppDispatchId: 'dispatch-origin-fence', managedOriginAckGeneration: 1,
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
    }));
    await waitFor(child, logs, () => messages.some(m => m.type === 'error'
      && m.message.includes('Codex App submission could not acquire the dispatch head identity')), STARTUP_TIMEOUT_MS);
    expect(readRequests(requestLog).filter(r => r.method === 'turn/start')).toHaveLength(0);
  }, CASE_TIMEOUT_MS);

  it('routes and ACKs turn N before N+1 after both inputs were written in one flush', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-routing-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = `codex-routing-${process.pid}-${Date.now()}`;
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const nodeOptions = [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' ');
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...tmuxEnv,
        HOME: root,
        NODE_ENV: 'test',
        NODE_OPTIONS: nodeOptions,
        BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts'),
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_worker_routing',
        LARK_APP_SECRET: 'secret',
        FAKE_CODEX_LOG: requestLog,
        FAKE_CODEX_PID_PATH: join(root, 'app-server.pid'),
        FAKE_CODEX_VERSION: '0.136.0',
        // Hold turn 1 open so flushPending deterministically writes turn 2 and
        // overwrites its legacy singleton globals before final 1 arrives.
        FAKE_CODEX_BEHAVIOR: 'delayed-first',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    let followUpSent = false;
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'error') logs.push(`[worker-ipc-error] ${message.message}\n`);
      // `ready` means the adapter/backend are installed, while Codex App's
      // authenticated runner still has to initialize and render its first ›.
      // Queue turn 2 in that deterministic gap.
      if (message.type === 'ready' && !followUpSent) {
        followUpSent = true;
        child.send(followUp);
      }
    });

    const init: DaemonToWorker = {
      type: 'init',
      sessionId,
      chatId: 'oc_worker_routing',
      rootMessageId: 'om_worker_routing_root',
      // Keep Node package resolution anchored at the checkout so the nested
      // source runner can load the tsx hook supplied through NODE_OPTIONS.
      workingDir: resolve('.'),
      cliId: 'codex-app',
      cliPathOverride: fakeCodex,
      backendType: 'tmux',
      prompt: '<user_message>turn one legacy</user_message>',
      promptCodexAppInput: {
        text: 'turn one',
        clientUserMessageId: 'om_worker_turn_1',
      },
      larkAppId: 'app_worker_routing',
      larkAppSecret: 'secret',
      turnId: 'om_worker_turn_1',
    };
    const followUp: DaemonToWorker = {
      type: 'message',
      content: '<user_message>turn two legacy</user_message>',
      codexAppInput: {
        text: 'turn two',
        clientUserMessageId: 'om_worker_turn_2',
      },
      turnId: 'om_worker_turn_2',
    };

    try {
      child.send(init);
      await waitFor(child, logs, () => (
        messages.filter(message => message.type === 'final_output').length >= 2
        && messages.filter(message => message.type === 'turn_terminal').length >= 2
      ));

      const finals = messages.filter(
        (message): message is Extract<WorkerToDaemon, { type: 'final_output' }> => message.type === 'final_output',
      );
      if (process.platform === 'linux') {
        const enginePid = Number(readFileSync(join(root, 'app-server.pid'), 'utf8').trim());
        const attestation = messages.findLast(message => message.type === 'local_process_attestation');
        expect(attestation).toMatchObject({
          enginePid,
          engineProcStart: readProcessStartIdentity(enginePid),
        });
        expect(enginePid).toBeGreaterThan(1);
      }
      expect(finals.map(final => ({
        turnId: final.turnId,
        content: final.content,
        dispatchAttempt: final.dispatchAttempt,
      }))).toEqual([
        { turnId: 'om_worker_turn_1', content: 'fake answer 1', dispatchAttempt: undefined },
        { turnId: 'om_worker_turn_2', content: 'fake answer 2', dispatchAttempt: undefined },
      ]);
      const terminals = messages.filter(
        (message): message is Extract<WorkerToDaemon, { type: 'turn_terminal' }> => message.type === 'turn_terminal',
      );
      expect(terminals.map(terminal => ({
        turnId: terminal.turnId,
        status: terminal.status,
      }))).toEqual([
        { turnId: 'om_worker_turn_1', status: 'completed' },
        { turnId: 'om_worker_turn_2', status: 'completed' },
      ]);

      const turnStarts = readRequests(requestLog).filter(request => request.method === 'turn/start');
      expect(turnStarts.map(request => request.params.clientUserMessageId)).toEqual([
        'om_worker_turn_1',
        'om_worker_turn_2',
      ]);
      const joinedLogs = logs.join('');
      const secondWrite = joinedLogs.indexOf('turn two legacy');
      const firstFinalMap = joinedLogs.indexOf('mapped to botmux turn om_worker_tu');
      expect(secondWrite).toBeGreaterThan(-1);
      expect(firstFinalMap).toBeGreaterThan(secondWrite);
      expect(joinedLogs).not.toContain('rejected final marker');
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  // Blocking 2 (codex review 4849144576): the runner aggregates four-bucket
  // token usage into the signed final marker, but the worker's final_output IPC
  // dropped it — so the daemon async-trigger sink (worker-pool recordCompleted,
  // which reads msg.usage) always saw undefined. This is the cross-layer hop
  // that runner-only and daemon-only tests each miss. Assert the whole chain:
  // fake app-server tokenUsage → runner signed final → worker final_output.usage.
  it('forwards the runner signed final four-bucket usage onto the final_output IPC', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-usage-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = `codex-usage-${process.pid}-${Date.now()}`;
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const nodeOptions = [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' ');
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...tmuxEnv,
        HOME: root,
        NODE_ENV: 'test',
        NODE_OPTIONS: nodeOptions,
        BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts'),
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_worker_usage',
        LARK_APP_SECRET: 'secret',
        FAKE_CODEX_LOG: requestLog,
        FAKE_CODEX_VERSION: '0.136.0',
        FAKE_CODEX_BEHAVIOR: 'success',
        FAKE_TOKEN_USAGE: '1',
        FAKE_COMMENTARY: '1',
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
    });

    const init: DaemonToWorker = {
      type: 'init',
      sessionId,
      chatId: 'oc_worker_usage',
      rootMessageId: 'om_worker_usage_root',
      workingDir: resolve('.'),
      cliId: 'codex-app',
      cliPathOverride: fakeCodex,
      backendType: 'tmux',
      prompt: '<user_message>usage turn</user_message>',
      promptCodexAppInput: { text: 'usage turn', clientUserMessageId: 'om_worker_usage_1' },
      larkAppId: 'app_worker_usage',
      larkAppSecret: 'secret',
      turnId: 'om_worker_usage_1',
    };

    try {
      child.send(init);
      await waitFor(child, logs, () => messages.some(message => message.type === 'final_output'));
      const final = messages.find(
        (message): message is Extract<WorkerToDaemon, { type: 'final_output' }> => message.type === 'final_output',
      );
      expect(messages.filter(m => m.type === 'codex_commentary')).toMatchObject([
        { turnId: init.turnId, text: 'First finding.' },
      ]);
      expect(messages).toContainEqual(expect.objectContaining({ type: 'turn_progress', turnId: init.turnId, stage: 'model_output' }));
      expect(messages.some(m => m.type === 'turn_execution_started' && m.turnId === init.turnId)).toBe(true);
      // fixture total inputTokens=100, cachedInputTokens=40, outputTokens=30,
      // cacheWriteInputTokens=0 → runner four buckets: fresh input 60, output 30,
      // cacheRead 40, cacheCreate 0. The worker MUST forward this verbatim.
      expect(final?.usage).toEqual({
        inputTokens: 60,
        outputTokens: 30,
        cacheReadTokens: 40,
        cacheCreateTokens: 0,
      });
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  // Blocking 2 companion: a malformed/poisoned tokenUsage packet must leave the
  // final_output usage absent (normalizeFinalUsage drops non-integer/negative),
  // never forwarding a partial/garbage count the daemon would persist.
  it('omits final_output usage when the runner saw a poisoned tokenUsage packet', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-usage-poison-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = `codex-usage-poison-${process.pid}-${Date.now()}`;
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const nodeOptions = [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' ');
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...tmuxEnv,
        HOME: root,
        NODE_ENV: 'test',
        NODE_OPTIONS: nodeOptions,
        BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts'),
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_worker_usage',
        LARK_APP_SECRET: 'secret',
        FAKE_CODEX_LOG: requestLog,
        FAKE_CODEX_VERSION: '0.136.0',
        FAKE_CODEX_BEHAVIOR: 'success',
        FAKE_TOKEN_USAGE_POISON: '1',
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
    });

    const init: DaemonToWorker = {
      type: 'init',
      sessionId,
      chatId: 'oc_worker_usage',
      rootMessageId: 'om_worker_usage_root',
      workingDir: resolve('.'),
      cliId: 'codex-app',
      cliPathOverride: fakeCodex,
      backendType: 'tmux',
      prompt: '<user_message>usage poison turn</user_message>',
      promptCodexAppInput: { text: 'usage poison turn', clientUserMessageId: 'om_worker_usage_p1' },
      larkAppId: 'app_worker_usage',
      larkAppSecret: 'secret',
      turnId: 'om_worker_usage_p1',
    };

    try {
      child.send(init);
      await waitFor(child, logs, () => messages.some(message => message.type === 'final_output'));
      const final = messages.find(
        (message): message is Extract<WorkerToDaemon, { type: 'final_output' }> => message.type === 'final_output',
      );
      expect(final).toBeDefined();
      expect(final?.usage).toBeUndefined();
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it.each(['retry-exhausted-429', 'quoted-429'])('projects only a proven native rate limit: %s', async behavior => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-worker-rate-'));
    tempDirs.add(dir);
    const fakeCodex = join(dir, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('rate');
    const messages: WorkerToDaemon[] = [], logs: string[] = [];
    const child = spawnWorker(dir, sessionId, fakeCodex, join(dir, 'requests.jsonl'), behavior, logs, messages, (msg, worker) => {
      const requestId = msg.type === 'codex_app_dispatch_transition' ? msg.requestId
        : msg.type === 'final_output' ? msg.codexAppSettlement?.requestId : undefined;
      if (requestId) worker.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
    }, { BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts') });
    try {
      child.send(replacementInit(sessionId, fakeCodex, 'check', {
        backendType: 'tmux', turnId: 'om_rate', codexAppDispatchId: 'dispatch-rate',
      }));
      await waitFor(child, logs, () => messages.some(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_rate'));
      const frames = messages.filter(msg => msg.type === 'screen_update' && msg.structuredNativeGatewayLimit);
      const finals = messages.filter(msg => msg.type === 'final_output');
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({ turnId: 'om_rate', turnFailed: true, turnFailureCode: 'codex_app_turn_failed' });
      if (behavior === 'retry-exhausted-429') {
        expect(frames).toMatchObject([{ turnId: 'om_rate', status: 'limited', usageLimit: { kind: 'rate', retryLabel: '5-10 min' } }]);
        expect(finals[0]?.codexAppRateLimitRetryLabel).toBe('5-10 min');
      } else {
        expect(frames).toHaveLength(0);
        expect(finals[0]?.codexAppRateLimitRetryLabel).toBeUndefined();
      }
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it.each(['legacy-rate', 'structured-rate'])('uses the signed runner capability before suppressing screen 429 (%s)', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-rate-capability-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const trigger = join(root, 'print-429');
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId(mode);
    const child = spawnWorker(root, sessionId, fakeCodex, join(root, 'requests.jsonl'), 'success', logs, messages, undefined, {
      BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('test/fixtures/codex-app-identity-runner.ts'),
      FAKE_CODEX_IDENTITY_MODE: mode,
      FAKE_CODEX_IDENTITY_REPORT: join(root, 'proofs.jsonl'),
      FAKE_CODEX_IDENTITY_TRIGGER: trigger,
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(message => message.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      writeFileSync(trigger, 'go');
      await waitFor(child, logs, () => messages.some(message => message.type === 'screen_update' && message.content.includes('429 Too Many Requests')));
      const frame = messages.find(message => message.type === 'screen_update' && message.content.includes('429 Too Many Requests'));
      expect(frame?.type === 'screen_update' && frame.usageLimit?.kind).toBe(mode === 'legacy-rate' ? 'rate' : undefined);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('native compact traverses the worker control socket and restores readiness', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logPath = join(root, 'requests.jsonl');
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact');
    const child = spawnWorker(root, sessionId, fakeCodex, logPath, 'success', logs, messages);
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;
      child.send({ type: 'raw_input', turnId: 'om_compact', content: '/compact' });
      await waitFor(child, logs, () => messages.some(m => m.type === 'turn_terminal')
        && messages.some(m => m.type === 'prompt_ready'));
      expect(messages.filter(m => m.type === 'turn_terminal')).toMatchObject([
        { turnId: 'om_compact', status: 'completed' },
      ]);
      expect(readJsonLines<{ method: string }>(logPath).map(r => r.method)
        .filter(method => ['thread/compact/start', 'turn/start', 'turn/steer'].includes(method)))
        .toEqual(['thread/compact/start']);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('warns once for the first uncertain compact but stays quiet on repeated unattended retries', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-notify-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logPath = join(root, 'requests.jsonl');
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-notify');
    // Runner compact timeout (80ms) precedes the fake server's 350ms completion,
    // so the compact outcome is uncertain and the runner advertises
    // supportsCompact:false for the rest of this process.
    const child = spawnWorker(root, sessionId, fakeCodex, logPath, 'success', logs, messages, undefined, {
      BOTMUX_TEST_COMPACT_MS: '80',
      FAKE_COMPACT_MODE: 'timeout',
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;

      // First unattended compact: the one genuine uncertainty is reported once.
      child.send({ type: 'raw_input', turnId: 'auto-compact:reg1', content: '/compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'user_notify' && m.turnId === 'auto-compact:reg1',
      ));
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === 'auto-compact:reg1')).toHaveLength(1);
      expect(messages.filter(m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:reg1')).toHaveLength(1);

      // Let the sticky supportsCompact:false state propagate to the worker.
      await new Promise(resolve => setTimeout(resolve, 700));
      messages.length = 0;

      // A later unattended retry is rejected at the capability gate and must not
      // post a second topic warning (the daemon coordinator re-dispatches on cooldown).
      child.send({ type: 'raw_input', turnId: 'auto-compact:reg2', content: '/compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:reg2',
      ));
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === 'auto-compact:reg2')).toHaveLength(0);

      // A real user-initiated compact still gets the explicit warning.
      child.send({ type: 'raw_input', turnId: 'om_manual_compact', content: '/compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'user_notify' && m.turnId === 'om_manual_compact',
      ), 20_000);
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === 'om_manual_compact')).toHaveLength(1);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('leaves an idle auto-compact uncertainty notice to the daemon sweep', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-idle-notify-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-idle-notify');
    const turnId = 'auto-compact:idle:probe';
    const child = spawnWorker(root, sessionId, fakeCodex, join(root, 'requests.jsonl'), 'success', logs, messages, undefined, {
      BOTMUX_TEST_COMPACT_MS: '80',
      BOTMUX_TEST_COMPACT_RECOVERY_TIMEOUT_MS: '2000',
      FAKE_COMPACT_MODE: 'timeout',
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;
      child.send({ type: 'raw_input', turnId, content: '/compact' });
      await waitFor(child, logs, () => messages.some(m => m.type === 'turn_terminal' && m.turnId === turnId));
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(messages.filter(m => m.type === 'turn_terminal' && m.turnId === turnId)).toEqual([
        expect.objectContaining({ status: 'ambiguous', errorCode: 'compact_unconfirmed' }),
      ]);
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === turnId)).toEqual([]);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('fails the worker generation closed when an uncertain compact terminal is permanently lost', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-lost-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logPath = join(root, 'requests.jsonl');
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-lost');
    const child = spawnWorker(root, sessionId, fakeCodex, logPath, 'success', logs, messages, undefined, {
      BOTMUX_TEST_COMPACT_MS: '80',
      BOTMUX_TEST_COMPACT_RECOVERY_TIMEOUT_MS: '500',
      FAKE_COMPACT_MODE: 'lost-terminal',
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      child.send({ type: 'raw_input', turnId: 'auto-compact:lost', content: '/compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'user_notify' && m.turnId === 'auto-compact:lost',
      ));
      child.send({ type: 'raw_input', turnId: 'om_after_lost_compact', content: 'after' });
      await waitForChildExit(child, logs, 20_000);
      expect(messages.some(m => m.type === 'error'
        && m.message.includes('runner/protocol'))).toBe(true);
      expect(messages.filter(m => m.type === 'final_output' && m.turnId === 'om_after_lost_compact')).toEqual([]);
      expect(readRequests(logPath).filter(request => request.method === 'turn/start')).toEqual([]);
      expect(readRequests(logPath).some(request => request.method === 'thread/turns/list')).toBe(true);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it.each(['om_compact_early_fatal', 'auto-compact:idle:early_fatal'])('settles compact before an early runner fatal, %s', async turnId => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-early-fatal-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-early-fatal');
    const child = spawnWorker(root, sessionId, fakeCodex, join(root, 'requests.jsonl'), 'success', logs, messages, undefined, {
      FAKE_COMPACT_MODE: 'stale-evidence-after-start',
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;
      child.send({ type: 'raw_input', turnId, content: '/compact' });
      await waitForChildExit(child, logs, 20_000);
      expect(messages.filter(m => m.type === 'turn_terminal' && m.turnId === turnId)).toEqual([
        expect.objectContaining({ status: 'ambiguous', errorCode: 'compact_unconfirmed' }),
      ]);
      expect(messages.some(m => m.type === 'error' && m.message.includes('runner/protocol'))).toBe(true);
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === turnId))
        .toHaveLength(turnId.startsWith('auto-compact:idle:') ? 0 : 1);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('settles a pending native compact exactly once when the CLI generation restarts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-restart-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logPath = join(root, 'requests.jsonl');
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-restart');
    const child = spawnWorker(root, sessionId, fakeCodex, logPath, 'success', logs, messages, undefined, {
      FAKE_COMPACT_MODE: 'lost-terminal',
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      child.send({ type: 'raw_input', turnId: 'om_compact_restart', content: '/compact' });
      await waitFor(child, logs, () => readRequests(logPath).some(request => request.method === 'thread/compact/start'));
      child.send({ type: 'restart', reason: 'operator', attemptId: 'restart-during-compact' });
      await waitFor(child, logs, () =>
        messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_compact_restart')
        && messages.some(m => m.type === 'user_notify' && m.turnId === 'om_compact_restart'),
      10_000);
      expect(messages.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_compact_restart')).toEqual([
        expect.objectContaining({ status: 'ambiguous', errorCode: 'compact_unconfirmed' }),
      ]);
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === 'om_compact_restart')).toHaveLength(1);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('does not spend the replacement generation warning budget on an old auto-compact close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-restart-auto-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logPath = join(root, 'requests.jsonl');
    const compactModePath = join(root, 'compact-mode');
    writeFileSync(compactModePath, 'lost-terminal');
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-restart-auto');
    const child = spawnWorker(root, sessionId, fakeCodex, logPath, 'success', logs, messages, undefined, {
      FAKE_COMPACT_MODE_PATH: compactModePath,
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;
      child.send({ type: 'raw_input', turnId: 'auto-compact:old-generation', content: '/compact' });
      await waitFor(child, logs, () => readRequests(logPath).some(request => request.method === 'thread/compact/start'));
      child.send({ type: 'restart', reason: 'operator', attemptId: 'restart-auto-compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:old-generation',
      ), 10_000);
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === 'auto-compact:old-generation')).toHaveLength(1);

      writeFileSync(compactModePath, 'rpc-error');
      child.send({ type: 'raw_input', turnId: 'auto-compact:new-generation', content: '/compact' });
      await waitFor(child, logs, () =>
        messages.some(m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:new-generation')
        && messages.some(m => m.type === 'user_notify' && m.turnId === 'auto-compact:new-generation'),
      );
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === 'auto-compact:new-generation')).toHaveLength(1);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('warns once across repeated unattended compacts when the RPC keeps failing definitely', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-rpcerr-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logPath = join(root, 'requests.jsonl');
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-rpcerr');
    // A definite JSON-RPC rejection does NOT stick compactUncertain in the
    // runner, so the daemon gate keeps re-dispatching on its cooldown.
    const child = spawnWorker(root, sessionId, fakeCodex, logPath, 'success', logs, messages, undefined, {
      FAKE_COMPACT_MODE: 'rpc-error',
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;
      child.send({ type: 'raw_input', turnId: 'auto-compact:e1', content: '/compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'user_notify' && m.turnId === 'auto-compact:e1',
      ));

      // Wait for the runner to settle back to ready before the coordinator's
      // next cooldown-dispatched attempt.
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;
      child.send({ type: 'raw_input', turnId: 'auto-compact:e2', content: '/compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:e2',
      ));
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(messages.filter(m => m.type === 'user_notify')).toHaveLength(0);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('warns once per generation when an older runner has no compact capability', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-compact-no-capability-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const logs: string[] = [], messages: WorkerToDaemon[] = [];
    const sessionId = replacementSessionId('compact-no-capability');
    const child = spawnWorker(root, sessionId, fakeCodex, join(root, 'requests.jsonl'), 'success', logs, messages, undefined, {
      BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('test/fixtures/codex-app-identity-runner.ts'),
      FAKE_CODEX_IDENTITY_MODE: 'same',
      FAKE_CODEX_IDENTITY_REPORT: join(root, 'identity.jsonl'),
      FAKE_CODEX_IDENTITY_TRIGGER: join(root, 'identity-trigger'),
    });
    try {
      child.send(replacementInit(sessionId, fakeCodex, '', { backendType: 'tmux' }));
      await waitFor(child, logs, () => messages.some(m => m.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);
      messages.length = 0;
      child.send({ type: 'raw_input', turnId: 'auto-compact:no-capability-1', content: '/compact' });
      await waitFor(child, logs, () =>
        messages.some(m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:no-capability-1')
        && messages.some(m => m.type === 'user_notify' && m.turnId === 'auto-compact:no-capability-1'),
      );
      expect(messages.filter(m => m.type === 'user_notify' && m.turnId === 'auto-compact:no-capability-1')).toHaveLength(1);

      messages.length = 0;
      child.send({ type: 'raw_input', turnId: 'auto-compact:no-capability-2', content: '/compact' });
      await waitFor(child, logs, () => messages.some(
        m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:no-capability-2',
      ));
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(messages.filter(m => m.type === 'turn_terminal' && m.turnId === 'auto-compact:no-capability-2')).toEqual([
        expect.objectContaining({ status: 'failed', errorCode: 'compact_unavailable' }),
      ]);
      expect(messages.filter(m => m.type === 'user_notify')).toEqual([]);
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);

  it('steers the public messages and keeps the private attachment in its own reply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-worker-duty-'));
    tempDirs.add(dir);
    const fakeCodex = join(dir, 'fake-codex');
    const log = join(dir, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('duty');
    const messages: WorkerToDaemon[] = [], logs: string[] = [];
    const screenshot = join(dir, 'screenshot.png');
    writeFileSync(screenshot, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j/zQAAAAASUVORK5CYII=', 'base64'));
    const input = (id: string, substitute: boolean) => ({ text: id, clientUserMessageId: id,
      ...(id === 'trg_duty_history_D' ? { localImages: [{ path: screenshot, detail: 'original' as const }] } : {}),
      ...(substitute ? { additionalContext: { botmux_substitute_policy: { kind: 'application' as const, value: 'substitute' } } } : {}) });
    const child = spawnWorker(dir, sessionId, fakeCodex, log, 'steer-started-first', logs, messages, (msg, worker) => {
      const requestId = msg.type === 'codex_app_dispatch_transition' ? msg.requestId
        : msg.type === 'final_output' ? msg.codexAppSettlement?.requestId : undefined;
      if (requestId) worker.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
    }, { BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts'), FAKE_CODEX_STEER_FIRST_TURN_ONLY: '1' });
    const ids = ['om_A', 'om_B', 'om_C', 'trg_duty_history_D'];
    try {
      child.send(replacementInit(sessionId, fakeCodex, ids[0], {
        backendType: 'tmux', promptCodexAppInput: input(ids[0], true), turnId: ids[0], codexAppDispatchId: 'dispatch0' }));
      await waitFor(child, logs, () => readRequests(log).some(r => r.method === 'turn/start'));
      for (const [i, id] of ids.entries()) {
        if (!i) continue;
        child.send({ type: 'message', content: id, turnId: id, codexAppInput: input(id, false),
          codexAppDispatchId: 'dispatch' + i, ...(i === 1 || i === 2 ? { codexAppSteerable: true } : {}) } satisfies DaemonToWorker);
      }
      const guideTarget = () => messages.filter(m => m.type === 'codex_app_interrupt_target').map(m => m.target)
        .find(t => t?.guide?.tailId === ids[3]);
      await waitFor(child, logs, () => !!guideTarget());
      const target = guideTarget()!;
      expect(target.guide?.count).toBe(2);
      expect(readRequests(log).filter(r => r.method === 'turn/steer')).toHaveLength(0);
      child.send({ type: 'codex_app_guide_queue', requestId: 'manual', generation: target.generation,
        turnEpoch: target.turnEpoch, tailId: ids[3] } satisfies DaemonToWorker);
      await waitFor(child, logs, () => messages.filter(msg => msg.type === 'final_output').length === 4);
      const finals = messages.filter(msg => msg.type === 'final_output');
      expect(finals.map(msg => [msg.codexAppSettlement?.dispatchId, msg.turnId, msg.content])).toEqual(
        ids.map((id, i) => ['dispatch' + i, id, ['fake answer 1', '', '', 'fake answer 2'][i]]));
      const requests = readRequests(log);
      const steers = requests.filter(r => r.method === 'turn/steer');
      expect(steers).toHaveLength(1);
      // Both ordinary members get exactly one result. Only the batch head gets
      // the legacy chat acknowledgement; the earlier member is display-only.
      const receipts = (turnId: string) => messages.filter(msg =>
        (msg.type === 'steer_progress' || msg.type === 'steer_accepted') && msg.turnId === turnId);
      expect(receipts('om_B')).toMatchObject([
        { type: 'steer_progress', phase: 'attempt', dispatchId: 'dispatch1' },
        { type: 'steer_progress', phase: 'accepted', dispatchId: 'dispatch1' },
      ]);
      expect(receipts('om_C')).toMatchObject([
        { type: 'steer_progress', phase: 'attempt', dispatchId: 'dispatch2' },
        { type: 'steer_accepted', dispatchId: 'dispatch2' },
      ]);
      expect(JSON.stringify(steers[0].params.input)).not.toContain(screenshot);
      const privateStart = requests.find(r => r.method === 'turn/start' && r.params.clientUserMessageId === ids[3]);
      expect(privateStart?.params.input).toContainEqual({ type: 'localImage', path: screenshot, detail: 'original' });
    } finally { await stopChild(child); }
  }, CASE_TIMEOUT_MS);

  it.each([
    { behavior: 'steer', receiveOnly: false },
    { behavior: 'steer-429', receiveOnly: false },
    { behavior: 'steer', receiveOnly: true },
  ])('settles only the last member of an ordered steer group ($behavior, receive-only root $receiveOnly)', async ({ behavior, receiveOnly }) => {
    // Blocking 1 end-to-end through the worker: two follow-ups steer into an open
    // turn/start (the `steer` fixture holds the turn open until the 2nd steer,
    // then completes). The worker must expand the one native completion into
    // three final_output IPCs — the first two carry disposition:'steer_superseded'
    // with empty content + suppressDelivery:true + NO usage (durable FIFO advance,
    // never delivered), and the last carries the real answer. This is the cross
    // hop the runner-only test cannot cover: it proves the worker forwards the
    // superseded disposition, suppresses delivery, and orders the FIFO commits.
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-superseded-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = `codex-superseded-${process.pid}-${Date.now()}`;
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const nodeOptions = [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' ');
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...tmuxEnv,
        HOME: root,
        NODE_ENV: 'test',
        NODE_OPTIONS: nodeOptions,
        BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts'),
        SESSION_DATA_DIR: root,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_worker_superseded',
        LARK_APP_SECRET: 'secret',
        FAKE_CODEX_LOG: requestLog,
        FAKE_CODEX_VERSION: '0.136.0',
        // Holds turn/start open; completes after the 2nd steer.
        FAKE_CODEX_BEHAVIOR: behavior,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    let firstSent = false;
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'error') logs.push(`[worker-ipc-error] ${message.message}\n`);
      // After the runner is ready, queue both steerable follow-ups. They steer
      // into the still-open root turn/start before its final.
      const requestId = message.type === 'codex_app_dispatch_transition' ? message.requestId
        : message.type === 'final_output' ? message.codexAppSettlement?.requestId : undefined;
      if (requestId) child.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
      if (message.type === 'ready' && !firstSent) {
        firstSent = true;
        child.send({
          type: 'message',
          content: '<user_message>follow one</user_message>',
          codexAppInput: { text: 'follow one', clientUserMessageId: 'om_sup_2' },
          turnId: 'om_sup_2',
          codexAppDispatchId: 'dispatch-sup-2',
          codexAppSteerable: true,
        } as DaemonToWorker);
        child.send({
          type: 'message',
          content: '<user_message>follow two</user_message>',
          codexAppInput: { text: 'follow two', clientUserMessageId: 'om_sup_3' },
          turnId: 'om_sup_3',
          codexAppDispatchId: 'dispatch-sup-3',
          codexAppSteerable: true,
        } as DaemonToWorker);
      }
    });

    const init: DaemonToWorker = {
      type: 'init',
      sessionId,
      chatId: 'oc_worker_superseded',
      rootMessageId: 'om_worker_superseded_root',
      workingDir: resolve('.'),
      cliId: 'codex-app',
      cliPathOverride: fakeCodex,
      backendType: 'tmux',
      prompt: '<user_message>root turn</user_message>',
      promptCodexAppInput: { text: 'root turn', clientUserMessageId: 'om_sup_1' },
      larkAppId: 'app_worker_superseded',
      larkAppSecret: 'secret',
      turnId: 'om_sup_1',
      codexAppDispatchId: 'dispatch-sup-1',
      ...(receiveOnly ? { codexAppReceiveSteer: true as const } : { codexAppSteerable: true as const }),
    };

    try {
      child.send(init);
      await waitFor(child, logs, () => (
        messages.filter(message => message.type === 'final_output').length >= 3
      ));
      const finals = messages.filter(
        (message): message is Extract<WorkerToDaemon, { type: 'final_output' }> => message.type === 'final_output',
      );
      // Three finals in strict FIFO order: root + follow one superseded, follow
      // two real. Superseded carry empty content + suppressDelivery + no usage.
      expect(finals.map(f => ({
        turnId: f.turnId,
        content: f.content,
        suppressDelivery: (f as any).suppressDelivery === true,
        disposition: (f as any).disposition,
        hasUsage: f.usage !== undefined,
      }))).toEqual([
        { turnId: 'om_sup_1', content: '', suppressDelivery: true, disposition: 'steer_superseded', hasUsage: false },
        { turnId: 'om_sup_2', content: '', suppressDelivery: true, disposition: 'steer_superseded', hasUsage: false },
        { turnId: 'om_sup_3',
          content: behavior === 'steer-429'
            ? 'Codex App turn failed: exceeded retry limit, last status: 429 Too Many Requests' : 'fake answer 1',
          suppressDelivery: false, disposition: undefined, hasUsage: false },
      ]);
      const limits = messages.filter(message => message.type === 'screen_update' && message.structuredNativeGatewayLimit);
      if (behavior === 'steer-429') {
        expect(limits).toMatchObject([{ turnId: 'om_sup_3', status: 'limited', codexAppSteerDispatchId: 'dispatch-sup-3',
          usageLimit: { source: 'codex-app-terminal' } }]);
        expect(finals.map(final => final.codexAppRateLimitRetryLabel)).toEqual([undefined, undefined, '5-10 min']);
      } else {
        expect(limits).toHaveLength(0);
      }
      // One turn/start + two turn/steer (ordered steer, not three serial starts).
      const turnMethods = readRequests(requestLog)
        .filter(r => r.method === 'turn/start' || r.method === 'turn/steer')
        .map(r => r.method);
      expect(turnMethods).toEqual(['turn/start', 'turn/steer', 'turn/steer']);
      expect(logs.join('')).not.toContain('rejected final marker');
    } finally {
      await stopChild(child);
    }
  }, CASE_TIMEOUT_MS);
});

describe('Codex App worker replacement durable handoff', () => {
  it('turns a real tmux runner exit with prepared durable ownership into a Node worker exit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-cli-exit-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('cli-exit');
    const tmuxSession = `bmx-${sessionId.slice(0, 8)}`;
    tmuxSessions.add(tmuxSession);
    const entry = {
      dispatchId: 'dispatch-cli-exit-1',
      turnId: 'turn-cli-exit-1',
      dispatchAttempt: 17,
      content: '<user_message>crash runner after prepared</user_message>',
      codexAppInput: { text: 'crash runner after prepared', clientUserMessageId: 'turn-cli-exit-1' },
    };

    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const prematureAdmissionSignals: WorkerToDaemon[] = [];
    const worker = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'success', logs, messages,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        // Withhold settlement durability so the exact dispatch remains
        // prepared when the runner process exits.
        if (message.type === 'claude_exit'
            || (message.type === 'turn_terminal' && message.status === 'ambiguous')) {
          // Either edge would let a durable receiver consider N complete and
          // admit N+1 before the worker-exit recovery fence is armed.
          prematureAdmissionSignals.push(message);
        }
      },
    );
    worker.send(replacementInit(sessionId, fakeCodex, entry.content, {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      turnId: entry.turnId,
      dispatchAttempt: entry.dispatchAttempt,
      codexAppDispatchId: entry.dispatchId,
      promptCodexAppInput: entry.codexAppInput,
    }));

    await waitFor(worker, logs, () => messages.some(message =>
      message.type === 'final_output'
      && message.codexAppSettlement?.dispatchId === entry.dispatchId));

    const workerExit = waitForChildExit(worker, logs);
    // Kill the actual runner pane while leaving the Node worker alive. This
    // exercises backend.onExit's direct prepared-generation fail-close path,
    // unlike SIGKILLing the worker process as the replacement tests below do.
    execFileSync('tmux', [...managedTmuxArgs, 'send-keys', '-t', tmuxSession, 'C-c'], { stdio: 'ignore' });
    const exited = await workerExit;

    expect(prematureAdmissionSignals).toEqual([]);
    expect(exited).toEqual({ code: null, signal: 'SIGKILL' });
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'error',
      message: expect.stringContaining('prepared dispatch'),
      turnId: entry.turnId,
      dispatchAttempt: entry.dispatchAttempt,
    }));
    expect(logs.join('')).toContain('worker replacement requires exact recovery');
    expect(readRequests(requestLog).filter(request => request.method === 'turn/start'))
      .toHaveLength(1);
  }, CASE_TIMEOUT_MS);

  it.each([
    [false, false],
    [false, true],
    [true, false],
  ])('checks the recovered caller across a build mismatch (foreign backlog %s, receive-only root %s)', async (backlog, receiveOnly) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-upgrade-follow-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const log = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('follow');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const env = { FAKE_CODEX_LOG: log, FAKE_CODEX_BEHAVIOR: 'steer-started-first', FAKE_CODEX_VERSION: '0.144.6' };
    const trustedCaller = { requestLarkAppId: 'app_worker_replacement', requestUserOpenId: 'ou_owner', senderType: 'user' as const };
    const steerPolicy = receiveOnly ? { codexAppReceiveSteer: true as const } : { codexAppSteerable: true as const };
    const entry = {
      dispatchId: 'dispatch-root', turnId: 'om_root', state: 'prepared' as const, content: 'root',
      codexAppInput: { text: 'root', clientUserMessageId: 'om_root' }, ...steerPolicy,
      requesterOpenId: trustedCaller.requestUserOpenId, requesterIsBot: false,
      replyTargetSenderOpenId: 'ou_quoted', replyTargetSenderIsBot: false,
    };
    const launch = (logs: string[], messages: WorkerToDaemon[]) =>
      spawnWorker(root, sessionId, fakeCodex, log, env.FAKE_CODEX_BEHAVIOR, logs, messages, (msg, worker) => {
        const requestId = msg.type === 'codex_app_dispatch_transition' ? msg.requestId
          : msg.type === 'final_output' ? msg.codexAppSettlement?.requestId : undefined;
        if (requestId) worker.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true });
      }, env);
    const firstLogs: string[] = [];
    const firstMessages: WorkerToDaemon[] = [];
    const first = launch(firstLogs, firstMessages);
    first.send(replacementInit(sessionId, fakeCodex, entry.content, {
      env, turnId: entry.turnId, runnerBuildId: 'old', codexAppDispatchId: entry.dispatchId,
      ...steerPolicy, promptCodexAppInput: entry.codexAppInput,
    }));
    const live = (msgs: WorkerToDaemon[]) => msgs.some(m => m.type === 'codex_app_interrupt_target'
      && m.target?.replyTurnId === entry.turnId);
    await waitFor(first, firstLogs, () => live(firstMessages), STARTUP_TIMEOUT_MS);
    await hardKillWorkerOnly(first);

    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const second = launch(logs, messages);
    const foreign = { ...entry, dispatchId: 'dispatch-foreign', turnId: 'om_foreign', state: 'accepted' as const,
      content: 'foreign', codexAppInput: { text: 'foreign', clientUserMessageId: 'om_foreign' }, requesterOpenId: 'ou_foreign' };
    second.send(replacementInit(sessionId, fakeCodex, backlog ? 'init' : '', {
      ...(backlog ? { trustedCaller, turnId: 'om_init', codexAppDispatchId: 'dispatch-init', codexAppSteerable: true as const,
        promptCodexAppInput: { text: 'init', clientUserMessageId: 'om_init' } } : {}),
      env, resume: true, cliSessionId: 'thread-fake', codexAppRecoveredDispatches: backlog ? [entry, foreign] : [entry],
      runnerBuildId: 'new', persistedRunnerBuildId: 'old',
    }));
    await waitFor(second, logs, () => live(messages), STARTUP_TIMEOUT_MS);
    second.send({ type: 'message', turnId: 'om_follow', content: 'follow', trustedCaller,
      codexAppDispatchId: 'dispatch-follow', codexAppSteerable: true,
      codexAppInput: { text: 'follow', clientUserMessageId: 'om_follow' } } satisfies DaemonToWorker);
    if (backlog) {
      await waitFor(second, logs, () => messages.some(m => m.type === 'user_notify' && m.turnId === 'om_follow'));
      expect(messages.some(m => m.type === 'codex_app_dispatch_transition')).toBe(false);
      expect(readRequests(log).filter(r => r.method === 'turn/steer')).toHaveLength(0);
      return;
    }
    await waitFor(second, logs, () => messages.some(m => m.type === 'final_output' && m.turnId === 'om_follow'));
    expect(logs.join('')).toContain('freshness=stale_waiting_idle');
    expect(messages.filter(m => m.type === 'final_output').map(m => m.codexAppSettlement?.dispatchId))
      .toEqual(['dispatch-root', 'dispatch-follow']);
    expect(readRequests(log).map(r => r.method).filter(m => m === 'turn/start' || m === 'turn/steer'))
      .toEqual(['turn/start', 'turn/steer']);
  }, CASE_TIMEOUT_MS);

  it('reattaches a surviving tmux runner and settles its unacked final with an empty replacement prompt', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-replace-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('replay');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const entry = {
      dispatchId: 'dispatch-replay-1',
      turnId: 'turn-replay-1',
      state: 'prepared' as const,
      content: '<user_message>survive worker kill</user_message>',
      codexAppInput: { text: 'survive worker kill', clientUserMessageId: 'turn-replay-1' },
    };

    const logs1: string[] = [];
    const messages1: WorkerToDaemon[] = [];
    const worker1 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'success', logs1, messages1,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        // Intentionally withhold the final settlement ACK. The runner keeps
        // final-end unacked while this worker is SIGKILLed.
      },
    );
    worker1.send(replacementInit(sessionId, fakeCodex, entry.content, {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      turnId: entry.turnId,
      codexAppDispatchId: entry.dispatchId,
      promptCodexAppInput: entry.codexAppInput,
    }));

    await waitFor(worker1, logs1, () => messages1.some(message =>
      message.type === 'final_output'
      && message.codexAppSettlement?.dispatchId === entry.dispatchId));
    await hardKillWorkerOnly(worker1);

    const logs2: string[] = [];
    const messages2: WorkerToDaemon[] = [];
    const worker2 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'success', logs2, messages2,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'final_output' && message.codexAppSettlement) {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.codexAppSettlement.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
      },
    );
    worker2.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      resume: true,
      cliSessionId: 'thread-fake',
      codexAppRecoveredDispatches: [entry],
    }));

    await waitFor(worker2, logs2, () => messages2.some(message =>
      message.type === 'turn_terminal'
      && message.turnId === entry.turnId
      && message.status === 'completed'));

    const replayed = messages2.find((message): message is Extract<WorkerToDaemon, { type: 'final_output' }> =>
      message.type === 'final_output' && message.codexAppSettlement?.dispatchId === entry.dispatchId);
    expect(replayed).toMatchObject({
      sessionId,
      turnId: entry.turnId,
      content: 'fake answer 1',
    });
    expect(logs2.join('')).toContain('warm reattach');
    expect(readRequests(requestLog).filter(request => request.method === 'turn/start')).toHaveLength(1);
  }, CASE_TIMEOUT_MS);

  it('replaces a surviving runner it cannot authenticate on the server that pane lives on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-unauth-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('unauth');
    const tmuxSession = `bmx-${sessionId.slice(0, 8)}`;
    tmuxSessions.add(tmuxSession);
    const panePid = (): string => {
      try {
        // `=name:` — exact session match in a pane target (a bare `=name` is
        // read as a window name and resolves to nothing).
        return execFileSync('tmux', [...managedTmuxArgs, 'display-message', '-p', '-t', `=${tmuxSession}:`, '#{pane_pid}'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch { return ''; }
    };
    const ackDurability = (message: WorkerToDaemon, child: ChildProcess) => {
      if (message.type === 'codex_app_dispatch_transition') {
        child.send({ type: 'codex_app_dispatch_persisted', requestId: message.requestId, ok: true } satisfies DaemonToWorker);
      }
      if (message.type === 'final_output' && message.codexAppSettlement) {
        child.send({ type: 'codex_app_dispatch_persisted', requestId: message.codexAppSettlement.requestId, ok: true } satisfies DaemonToWorker);
      }
    };

    const logs1: string[] = [];
    const messages1: WorkerToDaemon[] = [];
    const worker1 = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs1, messages1, ackDurability);
    worker1.send(replacementInit(sessionId, fakeCodex, 'first turn', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      turnId: 'turn-unauth-1',
    }));
    await waitFor(worker1, logs1, () => messages1.some(message => message.type === 'final_output'));
    await hardKillWorkerOnly(worker1);
    const survivingRunner = panePid();
    expect(survivingRunner).not.toBe('');

    // Without its persisted control identity the surviving runner can never be
    // authenticated: the next worker must remove THAT pane (on the managed
    // server) and cold-spawn, not leave it running behind a fresh generation.
    rmSync(codexAppControlStatePath(root, sessionId), { force: true });

    const logs2: string[] = [];
    const messages2: WorkerToDaemon[] = [];
    const worker2 = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs2, messages2, ackDurability);
    worker2.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      resume: true,
      cliSessionId: 'thread-fake',
    }));
    await waitFor(worker2, logs2, () => logs2.join('').includes('has no valid public control identity'));
    await waitFor(worker2, logs2, () => {
      const current = panePid();
      return current !== '' && current !== survivingRunner;
    });
    let survivorAlive = true;
    try { process.kill(Number(survivingRunner), 0); } catch { survivorAlive = false; }
    expect(survivorAlive).toBe(false);
  }, CASE_TIMEOUT_MS);

  it('kills a rejected fresh generation on the server its pane lives on', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-reject-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('reject');
    const tmuxSession = `bmx-${sessionId.slice(0, 8)}`;
    tmuxSessions.add(tmuxSession);
    const paneAlive = () => spawnSync('tmux', [...managedTmuxArgs, 'has-session', '-t', `=${tmuxSession}`]).status === 0;
    let paneSeen = false;
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs, messages);
    const watchPane = setInterval(() => { paneSeen ||= paneAlive(); }, 20);
    // A fresh runner cannot prove whether an earlier generation buffered this
    // prepared frame: once it authenticates the worker rejects the generation,
    // and the runner (which outlives a worker by design) must go with it.
    worker.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'success' },
      codexAppRecoveredDispatches: [{
        dispatchId: 'dispatch-reject-1',
        turnId: 'turn-reject-1',
        state: 'prepared',
        content: '<user_message>rejected</user_message>',
        codexAppInput: { text: 'rejected', clientUserMessageId: 'turn-reject-1' },
      }],
    }));
    try {
      await waitForChildExit(worker, logs);
    } finally {
      clearInterval(watchPane);
    }
    expect(logs.join('')).toContain('cannot adopt a recovered prepared dispatch');
    expect(paneSeen).toBe(true);
    expect(paneAlive()).toBe(false);
  }, CASE_TIMEOUT_MS);

  it('holds N+1 behind replayed empty N until daemon durability ACKs final-end', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-empty-replace-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);

    const sessionId = replacementSessionId('empty');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const first = {
      dispatchId: 'dispatch-empty-1',
      turnId: 'turn-empty-1',
      state: 'prepared' as const,
      content: '<user_message>empty first</user_message>',
      codexAppInput: { text: 'empty first', clientUserMessageId: 'turn-empty-1' },
    };
    const second = {
      dispatchId: 'dispatch-empty-2',
      turnId: 'turn-empty-2',
      content: '<user_message>second after empty</user_message>',
      codexAppInput: { text: 'second after empty', clientUserMessageId: 'turn-empty-2' },
    };

    const logs1: string[] = [];
    const messages1: WorkerToDaemon[] = [];
    const worker1 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'empty-first', logs1, messages1,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
      },
    );
    worker1.send(replacementInit(sessionId, fakeCodex, first.content, {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'empty-first' },
      turnId: first.turnId,
      codexAppDispatchId: first.dispatchId,
      promptCodexAppInput: first.codexAppInput,
    }));
    await waitFor(worker1, logs1, () => messages1.some(message =>
      message.type === 'final_output'
      && message.codexAppSettlement?.dispatchId === first.dispatchId
      && message.content === ''));
    await hardKillWorkerOnly(worker1);

    const logs2: string[] = [];
    const messages2: WorkerToDaemon[] = [];
    let secondSent = false;
    let firstAcked = false;
    let secondSubmittedBeforeFirstAck = false;
    const order: string[] = [];
    const worker2 = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'empty-first', logs2, messages2,
      (message, child) => {
        if (message.type === 'ready' && !secondSent) {
          secondSent = true;
          child.send({
            type: 'message',
            content: second.content,
            codexAppInput: second.codexAppInput,
            turnId: second.turnId,
            codexAppDispatchId: second.dispatchId,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'codex_app_dispatch_transition') {
          if (message.entries[0]?.dispatchId === second.dispatchId) {
            secondSubmittedBeforeFirstAck = !firstAcked;
            order.push('submit-second');
          }
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'final_output' && message.codexAppSettlement) {
          if (message.codexAppSettlement.dispatchId === first.dispatchId) {
            order.push('final-first');
            setTimeout(() => {
              firstAcked = true;
              order.push('ack-first');
              if (child.connected) child.send({
                type: 'codex_app_dispatch_persisted',
                requestId: message.codexAppSettlement!.requestId,
                ok: true,
              } satisfies DaemonToWorker);
            }, 250);
          } else if (message.codexAppSettlement.dispatchId === second.dispatchId) {
            order.push('final-second');
            child.send({
              type: 'codex_app_dispatch_persisted',
              requestId: message.codexAppSettlement.requestId,
              ok: true,
            } satisfies DaemonToWorker);
          }
        }
      },
    );
    worker2.send(replacementInit(sessionId, fakeCodex, '', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'empty-first' },
      resume: true,
      cliSessionId: 'thread-fake',
      codexAppRecoveredDispatches: [first],
    }));

    await waitFor(worker2, logs2, () => messages2.filter(message =>
      message.type === 'turn_terminal'
      && (message.turnId === first.turnId || message.turnId === second.turnId)
      && message.status === 'completed').length === 2, 30_000);

    const finals = messages2.filter(
      (message): message is Extract<WorkerToDaemon, { type: 'final_output' }> =>
        message.type === 'final_output' && !!message.codexAppSettlement,
    );
    expect(finals.map(final => ({ turnId: final.turnId, content: final.content }))).toEqual([
      { turnId: first.turnId, content: '' },
      { turnId: second.turnId, content: 'fake answer 2' },
    ]);
    expect(secondSubmittedBeforeFirstAck).toBe(false);
    expect(order).toEqual(['final-first', 'ack-first', 'submit-second', 'final-second']);
    expect(readRequests(requestLog).filter(request => request.method === 'turn/start'))
      .toHaveLength(2);
  }, CASE_TIMEOUT_MS);

  it('R7-B2: worker durable superseded expansion — each member persists (codexAppSettlement), commits only after ACK, clears awaiting on the real final, and a genuine second cycle runs (no wedge)', async () => {
    // WORKER-SIDE of the round-trip (the daemon-side ledger preview/store/ACK is
    // proven separately in bridge-final-output-retry via setupWorkerHandlers).
    // Here the ACK is a deterministic stand-in so we can assert the WORKER's real
    // behaviour: each member carries a codexAppDispatchId → the worker calls
    // waitForCodexAppDaemonPersistence and commits ONLY after the ACK; the group
    // expands to N final_output (first N−1 superseded); the REAL final clears
    // codexAppCompletionAwaitingFinal (proven by a fresh prompt_ready AND a genuine
    // second start→steer→final cycle afterwards — a stuck awaiting would have
    // fenced the signed idle instead). The `steer` fixture holds each turn open
    // until steered (global steerCount ≥2 completes a held turn on one steer).
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-codex-sup-rt-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = `codex-sup-rt-${process.pid}-${Date.now()}`;
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);

    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    let followsSent = false;
    let secondCycleSent = false;
    const worker = spawnWorker(
      root, sessionId, fakeCodex, requestLog, 'steer', logs, messages,
      (message, child) => {
        // ACK every durable persistence so the worker can commit each settlement.
        if (message.type === 'final_output' && message.codexAppSettlement && child.connected) {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.codexAppSettlement.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        if (message.type === 'codex_app_dispatch_transition' && child.connected) {
          child.send({
            type: 'codex_app_dispatch_persisted',
            requestId: message.requestId,
            ok: true,
          } satisfies DaemonToWorker);
        }
        // After the runner is ready, queue two steerable follow-ups (each durable).
        if (message.type === 'ready' && !followsSent) {
          followsSent = true;
          child.send({
            type: 'message',
            content: '<user_message>follow one</user_message>',
            codexAppInput: { text: 'follow one', clientUserMessageId: 'om_rt_2' },
            turnId: 'om_rt_2',
            codexAppDispatchId: 'dispatch-rt-2',
            codexAppSteerable: true,
          } as DaemonToWorker);
          child.send({
            type: 'message',
            content: '<user_message>follow two</user_message>',
            codexAppInput: { text: 'follow two', clientUserMessageId: 'om_rt_3' },
            turnId: 'om_rt_3',
            codexAppDispatchId: 'dispatch-rt-3',
            codexAppSteerable: true,
          } as DaemonToWorker);
        }
        // codex R7 delta (BEST proof): once the group's REAL final settled and the
        // runner republished prompt_ready, drive a genuine SECOND cycle — a fresh
        // native turn/start plus one steer to close it (global steerCount is
        // already ≥2, so a single steer completes the fixture's held turn). This
        // proves the runner did not merely emit ready but actually STARTS and
        // SETTLES a new native turn after the group — impossible if awaiting stayed
        // true (the signed idle would have fenced before this prompt_ready).
        if (message.type === 'prompt_ready'
          && !secondCycleSent
          && messages.some(m => m.type === 'final_output' && (m as any).disposition === undefined)
          && child.connected) {
          secondCycleSent = true;
          child.send({
            type: 'message',
            content: '<user_message>cycle two open</user_message>',
            codexAppInput: { text: 'cycle two open', clientUserMessageId: 'om_rt_4' },
            turnId: 'om_rt_4',
            codexAppDispatchId: 'dispatch-rt-4',
            codexAppSteerable: true,
          } as DaemonToWorker);
          child.send({
            type: 'message',
            content: '<user_message>cycle two close</user_message>',
            codexAppInput: { text: 'cycle two close', clientUserMessageId: 'om_rt_5' },
            turnId: 'om_rt_5',
            codexAppDispatchId: 'dispatch-rt-5',
            codexAppSteerable: true,
          } as DaemonToWorker);
        }
      },
    );
    worker.send(replacementInit(sessionId, fakeCodex, '<user_message>root</user_message>', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'steer' },
      turnId: 'om_rt_1',
      codexAppDispatchId: 'dispatch-rt-1',
      codexAppSteerable: true,
      promptCodexAppInput: { text: 'root', clientUserMessageId: 'om_rt_1' },
    }));

    try {
      await waitFor(worker, logs, () => messages.filter(m => m.type === 'final_output').length >= 3, 30_000);
      const finals = messages.filter(
        (m): m is Extract<WorkerToDaemon, { type: 'final_output' }> => m.type === 'final_output',
      );
      // All three went through the durable settlement path (codexAppSettlement).
      expect(finals.every(f => f.codexAppSettlement !== undefined)).toBe(true);
      for (const n of [2, 3]) {
        const id = { turnId: `om_rt_${n}`, dispatchId: `dispatch-rt-${n}` };
        const receipts = messages.filter(m => (m.type === 'steer_progress' || m.type === 'steer_accepted')
          && m.turnId === id.turnId);
        expect(receipts).toMatchObject([
          { type: 'steer_progress', phase: 'attempt', ...id }, { type: 'steer_accepted', ...id },
        ]);
      }
      expect(finals.slice(0, 3).map(f => ({
        turnId: f.turnId,
        disposition: (f as any).disposition,
        suppress: (f as any).suppressDelivery === true,
      }))).toEqual([
        { turnId: 'om_rt_1', disposition: 'steer_superseded', suppress: true },
        { turnId: 'om_rt_2', disposition: 'steer_superseded', suppress: true },
        { turnId: 'om_rt_3', disposition: undefined, suppress: false },
      ]);
      // The group's ordered steer is deterministically the FIRST three request
      // log entries (root turn/start → steer om_rt_2 → steer om_rt_3), appended
      // before anything else. Assert it as a PREFIX, not an exact-equals: the
      // post-group prompt_ready triggers a second cycle whose turn/start+turn/steer
      // race into this same log, so an exact-equals here could observe 4–5 entries
      // and flake. The COMPLETE method sequence is asserted at the end of the test,
      // once the second cycle has fully settled (deterministic total, no race).
      const groupTurnMethods = readRequests(requestLog)
        .filter(r => r.method === 'turn/start' || r.method === 'turn/steer').map(r => r.method);
      expect(groupTurnMethods.slice(0, 3)).toEqual(['turn/start', 'turn/steer', 'turn/steer']);
      // Each member reached a completed terminal — i.e. the worker ran
      // commitExactHead after each ACK and retired the member's liveness slot.
      // This (3 completed terminals for the 3 durable settlements, in order) is
      // the worker-side proof the group settled cleanly: a wrongly-committed
      // superseded head or an uncleared awaiting-final would strand a member and
      // this count would never reach 3.
      await waitFor(worker, logs, () =>
        messages.filter(m => m.type === 'turn_terminal'
          && (m as any).status === 'completed'
          && ['om_rt_1', 'om_rt_2', 'om_rt_3'].includes((m as any).turnId)).length >= 3, 15_000);
      const terminals = messages.filter(
        (m): m is Extract<WorkerToDaemon, { type: 'turn_terminal' }> =>
          m.type === 'turn_terminal' && ['om_rt_1', 'om_rt_2', 'om_rt_3'].includes((m as any).turnId));
      expect(terminals.map(t => ({ turnId: (t as any).turnId, status: (t as any).status }))).toEqual([
        { turnId: 'om_rt_1', status: 'completed' },
        { turnId: 'om_rt_2', status: 'completed' },
        { turnId: 'om_rt_3', status: 'completed' },
      ]);
      // No wedge / mis-commit: no rejected final and no FIFO-empty error.
      expect(logs.join('')).not.toContain('rejected final marker');
      expect(logs.join('')).not.toContain('no_pending_turn');
      // BLOCKING (codex R7 delta): the 3 terminals above fire unconditionally at
      // the post-commit block, so they do NOT prove the LAST final cleared
      // codexAppCompletionAwaitingFinal. The real proof of "awaiting cleared and
      // the runner can start again" is a NEW prompt_ready AFTER the group's real
      // final: only the real final clears awaiting (worker.ts:6895), which lets the
      // runner sequence signed state{busy:false} → markPromptReady. If awaiting
      // stayed true, that signed idle would instead FENCE
      // ("published idle before the required final transaction", worker.ts:6588)
      // and NO further prompt_ready would ever be emitted — the session wedges.
      await waitFor(worker, logs, () => {
        const lastRealFinalIdx = messages.findLastIndex(
          m => m.type === 'final_output' && (m as any).disposition === undefined
            && (m as any).turnId === 'om_rt_3');
        const readyAfter = messages.findIndex(
          (m, i) => i > lastRealFinalIdx && m.type === 'prompt_ready');
        return lastRealFinalIdx >= 0 && readyAfter > lastRealFinalIdx;
      }, 15_000);
      const groupRealFinalIdx = messages.findLastIndex(
        m => m.type === 'final_output' && (m as any).disposition === undefined
          && (m as any).turnId === 'om_rt_3');
      const readyIdxs = messages
        .map((m, i) => (m.type === 'prompt_ready' ? i : -1))
        .filter(i => i >= 0);
      expect(readyIdxs.some(i => i > groupRealFinalIdx)).toBe(true);
      // BEST proof (codex R7 delta): the post-group prompt_ready actually lets a
      // genuine SECOND cycle run — a fresh native turn/start (om_rt_4) that is then
      // steered closed (om_rt_5), producing a real final + completed terminal for
      // om_rt_5. This is the "real independent turn afterwards" codex asked for:
      // it can only happen if awaiting was cleared and the FIFO/liveness reset.
      await waitFor(worker, logs, () =>
        messages.some(m => m.type === 'final_output'
          && (m as any).disposition === undefined
          && (m as any).turnId === 'om_rt_5')
        && messages.some(m => m.type === 'turn_terminal'
          && (m as any).status === 'completed'
          && (m as any).turnId === 'om_rt_5'), 20_000);
      // A genuinely NEW native turn/start ran for the second cycle (not just more
      // steers into the first). Assert the COMPLETE, deterministic request-method
      // sequence once the second cycle has fully settled (no race now — the second
      // cycle's final already arrived above): the group is start+steer+steer, then
      // the second cycle opens a fresh start and needs only ONE steer to close it
      // (the fixture's global steerCount is already ≥2, so a held turn completes on
      // the first steer). Total: [start, steer, steer, start, steer].
      await waitFor(worker, logs, () =>
        readRequests(requestLog)
          .filter(r => r.method === 'turn/start' || r.method === 'turn/steer')
          .length >= 5, 15_000);
      const allTurnMethods = readRequests(requestLog)
        .filter(r => r.method === 'turn/start' || r.method === 'turn/steer').map(r => r.method);
      expect(allTurnMethods).toEqual([
        'turn/start', 'turn/steer', 'turn/steer', // the ordered-steer group
        'turn/start', 'turn/steer',               // the genuine second cycle
      ]);
    } finally {
      await stopChild(worker);
    }
  }, CASE_TIMEOUT_MS);
});

it('correlates Codex App side answers to the exact Feishu message while the business turn stays live', async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-worker-btw-'));
  tempDirs.add(root);
  const fakeCodex = join(root, 'fake-codex');
  const requestLog = join(root, 'requests.jsonl');
  copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
  chmodSync(fakeCodex, 0o755);
  const sessionId = replacementSessionId('side');
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'side-question', logs, messages,
    (message, child) => {
      const requestId = message.type === 'codex_app_dispatch_transition' ? message.requestId
        : message.type === 'final_output' ? message.codexAppSettlement?.requestId : undefined;
      if (requestId) child.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
    }, { BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts') });
  try {
    worker.send(replacementInit(sessionId, fakeCodex, 'business task', {
      backendType: 'tmux', env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'side-question' },
      turnId: 'om_business', codexAppDispatchId: 'dispatch-business',
      promptCodexAppInput: { text: 'business task', clientUserMessageId: 'om_business' },
    }));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'turn/start'));
    const input = { type: 'codex_app_btw', question: 'What is the side context?', messageId: 'om_side_command',
      nativeSessionId: 'thread-fake' } satisfies DaemonToWorker;
    worker.send(input);
    worker.send({ ...input, messageId: 'om_parallel_side' } satisfies DaemonToWorker);
    await waitFor(worker, logs, () => messages.some(m => m.type === 'final_output' && m.turnId === 'om_business')
      && messages.filter(m => m.type === 'codex_app_btw_result').length === 2);

    expect(messages.filter(m => m.type === 'codex_app_btw_result')).toEqual([
      { ...input, type: 'codex_app_btw_result', messageId: 'om_parallel_side', reason: 'busy' },
      { ...input, type: 'codex_app_btw_result', answer: 'Side answer using inherited context' },
    ]);
    expect(messages.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_business', content: 'fake answer 0' }),
    ]);
  } finally {
    await stopChild(worker);
  }
}, CASE_TIMEOUT_MS);

describe('Codex App worker native stop', () => {
  it('settles the exact interrupted dispatch and accepts another turn on the same thread', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-interrupt-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('interrupt');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'operator-interrupt', logs, messages,
      (message, child) => {
        const requestId = message.type === 'codex_app_dispatch_transition' ? message.requestId
          : message.type === 'final_output' ? message.codexAppSettlement?.requestId : undefined;
        if (requestId) child.send({ type: 'codex_app_dispatch_persisted', requestId, ok: true } satisfies DaemonToWorker);
      }, { BOTMUX_TEST_CODEX_APP_RUNNER_PATH: resolve('src/codex-app-runner.ts') });
    const target = (turnId: string) => messages.find(
      message => message.type === 'codex_app_interrupt_target' && message.target?.replyTurnId === turnId,
    ) as Extract<WorkerToDaemon, { type: 'codex_app_interrupt_target' }> | undefined;
    const stop = (requestId: string, turnId: string) => {
      const { generation, turnEpoch } = target(turnId)!.target!;
      worker.send({ type: 'codex_app_interrupt', requestId, generation, turnEpoch } satisfies DaemonToWorker);
    };
    worker.send(replacementInit(sessionId, fakeCodex, 'first task', {
      backendType: 'tmux',
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: 'operator-interrupt' },
      turnId: 'om_first', codexAppDispatchId: 'dispatch-first',
      promptCodexAppInput: { text: 'first task', clientUserMessageId: 'om_first' },
    }));
    await waitFor(worker, logs, () => !!target('om_first'));
    stop('first', 'om_first');
    // The interrupt reply and the terminal event arrive independently over IPC.
    await waitFor(worker, logs, () => messages.some(
      message => message.type === 'turn_terminal' && message.turnId === 'om_first' && message.status === 'cancelled',
    ) && messages.some(
      message => message.type === 'codex_app_interrupt_result' && message.requestId === 'first',
    ));
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'codex_app_interrupt_result', requestId: 'first', status: 'delivered',
    }));
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'final_output', turnId: 'om_first', content: '', codexAppCancelled: true, suppressDelivery: true,
      codexAppSettlement: expect.objectContaining({ dispatchId: 'dispatch-first' }),
    }));
    worker.send({
      type: 'message', content: 'next task', turnId: 'om_next', codexAppDispatchId: 'dispatch-next',
      codexAppInput: { text: 'next task', clientUserMessageId: 'om_next' },
    } satisfies DaemonToWorker);
    await waitFor(worker, logs, () => !!target('om_next'));
    stop('old-card', 'om_first');
    await waitFor(worker, logs, () => messages.some(
      message => message.type === 'codex_app_interrupt_result' && message.requestId === 'old-card',
    ));
    expect(messages).toContainEqual(expect.objectContaining({
      type: 'codex_app_interrupt_result', requestId: 'old-card', status: 'stale_turn',
    }));
    stop('next', 'om_next');
    await waitFor(worker, logs, () => messages.some(
      message => message.type === 'turn_terminal' && message.turnId === 'om_next' && message.status === 'cancelled',
    ));
    expect(readRequests(requestLog).filter(request => request.method === 'turn/interrupt').map(request => request.params)).toEqual([
      { threadId: 'thread-fake', turnId: 'turn-fake-1' },
      { threadId: 'thread-fake', turnId: 'turn-fake-2' },
    ]);
    expect(worker.exitCode).toBeNull();
  }, CASE_TIMEOUT_MS);
});

describe('Codex App worker live effort', () => {
  it.each([
    ['effort-complete', 'applied', undefined],
    ['effort-feature-disabled-complete', 'future_only', 'step_model_switching_disabled'],
  ] as const)('%s delivers the control frame through tmux and preserves the business final', async (behavior, status, reason) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-effort-'));
    tempDirs.add(root);
    const fakeCodex = join(root, 'fake-codex');
    const requestLog = join(root, 'requests.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fakeCodex);
    chmodSync(fakeCodex, 0o755);
    const sessionId = replacementSessionId('effort');
    tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, behavior, logs, messages,
      (message, child) => {
        if (message.type === 'codex_app_dispatch_transition') {
          child.send({ type: 'codex_app_dispatch_persisted', requestId: message.requestId, ok: true } satisfies DaemonToWorker);
        }
      });
    worker.send(replacementInit(sessionId, fakeCodex, 'business task', {
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: behavior },
      turnId: 'om_effort_business',
      codexAppDispatchId: 'dispatch-effort-business',
      promptCodexAppInput: { text: 'business task', clientUserMessageId: 'om_effort_business' },
    }));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'turn/start'));
    worker.send({ type: 'codex_app_effort', requestId: 'request-effort-worker', effort: 'high' } satisfies DaemonToWorker);
    await waitFor(worker, logs, () => messages.some(m => m.type === 'codex_app_effort_result'));
    expect(messages).toContainEqual(expect.objectContaining({ type: 'codex_app_effort_result', requestId: 'request-effort-worker', status }));
    expect(messages.find(m => m.type === 'codex_app_effort_result')).toMatchObject(reason ? { reason } : { status });
    await waitFor(worker, logs, () => messages.some(m => m.type === 'final_output'));
    expect(messages.filter(m => m.type === 'final_output')).toEqual([
      expect.objectContaining({ turnId: 'om_effort_business', content: expect.stringContaining('fake answer 1'),
        codexAppSettlement: expect.objectContaining({ dispatchId: 'dispatch-effort-business' }) }),
    ]);
    const requests = readRequests(requestLog);
    expect(requests.filter(r => r.method === 'turn/start')).toHaveLength(1);
    expect(requests.some(r => r.method === 'turn/steer' || r.method === 'turn/interrupt')).toBe(false);
    expect(requests.filter(r => r.method === 'turn/settings/update').map(r => r.params)).toEqual([
      { threadId: 'thread-fake', turnId: 'turn-fake-1', effort: 'high' },
    ]);
  }, CASE_TIMEOUT_MS);
});

describe('Codex App resume reasoning gate', () => {
  function prepareUnavailableCatalog(root: string) {
    const fixture = join(root, 'fake-codex-fixture.mjs');
    const fakeCodex = join(root, 'fake-codex.mjs');
    const requestLog = join(root, 'requests.jsonl');
    const probeLog = join(root, 'debug-models.jsonl');
    copyFileSync(resolve('test/fixtures/fake-codex-app-server.mjs'), fixture);
    writeFileSync(fakeCodex, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
if (process.argv[2] === 'debug' && process.argv[3] === 'models') {
  appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ pid: process.pid }) + '\\n');
  process.exit(1);
}
const child = spawn(process.execPath, [${JSON.stringify(fixture)}, ...process.argv.slice(2)], {
  stdio: 'inherit', env: process.env,
});
child.on('error', error => { console.error(error); process.exit(1); });
child.on('exit', code => process.exit(code ?? 1));
`);
    chmodSync(fakeCodex, 0o755);
    return { fakeCodex, requestLog, probeLog };
  }

  function resumeInit(sessionId: string, fakeCodex: string, requestLog: string, behavior: string) {
    return replacementInit(sessionId, fakeCodex, '', {
      backendType: 'tmux',
      model: 'gpt-6.3-sol',
      reasoningEffort: 'max',
      resume: true,
      cliSessionId: 'thread-existing-1',
      turnId: 'om_resume_gate',
      env: { FAKE_CODEX_LOG: requestLog, FAKE_CODEX_BEHAVIOR: behavior },
    });
  }

  it('successful thread resume neither probes nor claims a default-effort launch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-resume-gate-'));
    tempDirs.add(root);
    const { fakeCodex, requestLog, probeLog } = prepareUnavailableCatalog(root);
    const sessionId = replacementSessionId('resume-gate-success');
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'success', logs, messages);
    worker.send(resumeInit(sessionId, fakeCodex, requestLog, 'success'));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'thread/resume')
      && messages.some(message => message.type === 'prompt_ready'), STARTUP_TIMEOUT_MS);

    const resume = readRequests(requestLog).find(r => r.method === 'thread/resume');
    expect(resume.params.config?.model_reasoning_effort).toBeUndefined();
    expect(resume.params.model).toBeUndefined();
    expect(existsSync(probeLog)).toBe(false);
    expect(messages.filter(message => message.type === 'user_notify'
      && message.message.includes('本次启动未使用思考强度'))).toEqual([]);
  }, CASE_TIMEOUT_MS);

  it('missing-thread fallback still gates the real fresh thread/start and notifies once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-resume-fallback-gate-'));
    tempDirs.add(root);
    const { fakeCodex, requestLog, probeLog } = prepareUnavailableCatalog(root);
    const sessionId = replacementSessionId('resume-gate-fallback');
    const logs: string[] = [];
    const messages: WorkerToDaemon[] = [];
    const worker = spawnWorker(root, sessionId, fakeCodex, requestLog, 'resume-not-found', logs, messages);
    worker.send(resumeInit(sessionId, fakeCodex, requestLog, 'resume-not-found'));
    await waitFor(worker, logs, () => readRequests(requestLog).some(r => r.method === 'thread/start')
      && messages.some(message => message.type === 'user_notify'
        && message.message.includes('本次启动未使用思考强度 max')));

    const requests = readRequests(requestLog);
    expect(requests.filter(r => r.method === 'thread/resume')).toHaveLength(1);
    const start = requests.find(r => r.method === 'thread/start');
    expect(start.params.model).toBe('gpt-6.3-sol');
    expect(start.params.config?.model_reasoning_effort).toBeUndefined();
    expect(readFileSync(probeLog, 'utf8').trim().split('\n')).toHaveLength(1);
    const notices = messages.filter(message => message.type === 'user_notify'
      && message.message.includes('本次启动未使用思考强度'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      turnId: 'om_resume_gate',
      message: expect.stringContaining('已按 CLI 默认强度启动；设置未改动'),
    });
  }, CASE_TIMEOUT_MS);
});
