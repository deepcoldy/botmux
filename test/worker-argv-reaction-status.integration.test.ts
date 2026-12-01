import { execFileSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { killPrivateTmuxServer } from '../scripts/test-process-reaper.mjs';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { createConcurrencyLimiter } from './helpers/test-concurrency-limiter.js';
import { useWorkerTestModulesCleanup, workerTestModules } from './helpers/worker-test-modules.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const tmuxAvailable = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

useWorkerTestModulesCleanup();
const runLimited = createConcurrencyLimiter(3);

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolvePromise => child.once('exit', () => resolvePromise()));
  child.kill('SIGKILL');
  await Promise.race([
    exited,
    new Promise<void>(resolvePromise => setTimeout(resolvePromise, 2_000)),
  ]);
}

interface TestResources {
  spawnWorker(env: NodeJS.ProcessEnv): ChildProcess;
  trackDir(dir: string): string;
  trackStore(store: SessionContractStore): SessionContractStore;
  trackPrivateTmux(tmuxRoot: string, env: NodeJS.ProcessEnv): void;
}

function runIsolated(fn: (res: TestResources) => Promise<void>): Promise<void> {
  return runLimited(async () => {
    const modules = workerTestModules();
    const localChildren: ChildProcess[] = [];
    const localDirs: string[] = [];
    const localStores: SessionContractStore[] = [];
    const localTmux: Array<{ root: string; env: NodeJS.ProcessEnv }> = [];
    const res: TestResources = {
      spawnWorker(env) {
        const child = modules.spawn(modules.path('worker.ts'), [], {
          cwd: resolve('.'),
          env,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        });
        localChildren.push(child);
        return child;
      },
      trackDir(dir) {
        localDirs.push(dir);
        return dir;
      },
      trackStore(store) {
        localStores.push(store);
        return store;
      },
      trackPrivateTmux(tmuxRoot, env) {
        localTmux.push({ root: tmuxRoot, env });
      },
    };
    try {
      await fn(res);
    } finally {
      await Promise.all(localChildren.map(stopChild));
      for (const { root: tmuxRoot, env } of localTmux) {
        const socket = join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`, 'default');
        killPrivateTmuxServer('tmux', socket, { env });
        rmSync(tmuxRoot, { recursive: true, force: true });
      }
      for (const store of localStores) store.close();
      for (const dir of localDirs) rmSync(dir, { recursive: true, force: true });
    }
  });
}

async function waitForScreenUpdates(
  child: ChildProcess,
  messages: WorkerToDaemon[],
  count: number,
  logs: string[],
  predicate: (
    message: Extract<WorkerToDaemon, { type: 'screen_update' }>,
  ) => boolean = () => true,
  description = 'screen updates',
): Promise<Array<Extract<WorkerToDaemon, { type: 'screen_update' }>>> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const updates = messages.filter(
      (message): message is Extract<WorkerToDaemon, { type: 'screen_update' }> =>
        message.type === 'screen_update' && predicate(message),
    );
    if (updates.length >= count) return updates;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before ${count} ${description}\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  throw new Error(
    `timed out waiting for ${count} ${description}: ${JSON.stringify(messages)}\n${logs.join('')}`,
  );
}

/** Wait until the screen_update stream has SETTLED on idle: the newest update is
 *  idle and stays idle across a quiet window.
 *
 *  Why this exists instead of `waitForScreenUpdates(..., u => u.status === 'idle')`:
 *  on an argv-baked first turn the worker legitimately publishes
 *  `working -> idle -> working -> idle`. The middle idle is the startup-window
 *  false idle that the worker itself rejects and re-arms (see `src/worker.ts`,
 *  "re-arming idle detector"), so "an idle has been seen" and "the turn ended
 *  idle" are different statements. Waiting for the first idle while asserting on
 *  the LAST update only agrees while every trailing update happens to arrive in
 *  one IPC batch: locally all three land in the same millisecond, so the poll
 *  always observes the settled tail and the test passes. Under CI contention that
 *  batch splits, the poll can wake between the re-armed `working` and the final
 *  `idle`, and the tail assertion reads `working` -- a CI-only failure with no
 *  product-side cause. Settling on the tail removes the dependency on delivery
 *  batching and is strictly stronger: a transient idle is followed by the re-armed
 *  `working` well inside the quiet window, so it can no longer end the wait. */
async function waitForSettledIdle(
  child: ChildProcess,
  messages: WorkerToDaemon[],
  logs: string[],
  quietMs = 500,
): Promise<Array<Extract<WorkerToDaemon, { type: 'screen_update' }>>> {
  const deadline = Date.now() + 10_000;
  let idleSince: number | undefined;
  while (Date.now() < deadline) {
    const updates = messages.filter(
      (message): message is Extract<WorkerToDaemon, { type: 'screen_update' }> =>
        message.type === 'screen_update',
    );
    if (updates.at(-1)?.status === 'idle') {
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= quietMs) return updates;
    } else {
      idleSince = undefined;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before the screen settled idle\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  throw new Error(
    `timed out waiting for the screen to settle idle: ${JSON.stringify(messages)}\n${logs.join('')}`,
  );
}

/**
 * Worker boot — transpiling src/worker.ts, init, spawning the CLI — runs on the
 * host's time, not the behaviour under test. On a starved bun-test shard it
 * alone took ~9s (#2511), so a test whose first 10s window had to cover boot
 * plus the behaviour timed out right as the behaviour happened. Waiting for
 * boot on its own keeps each behaviour window measured from the spawn: a real
 * regression still fails within that window, a slow host only waits longer.
 */
const WORKER_BOOT_TIMEOUT_MS = 20_000;

async function waitForLog(
  child: ChildProcess,
  logs: string[],
  needle: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (logs.some(entry => entry.includes(needle))) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before log "${needle}"\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for log "${needle}"\n${logs.join('')}`);
}

async function waitForPromptReady(
  child: ChildProcess,
  messages: WorkerToDaemon[],
  logs: string[],
): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (messages.some(message => message.type === 'prompt_ready')) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker pid=${child.pid} exited before prompt_ready (code=${child.exitCode}, signal=${child.signalCode})\n${JSON.stringify(messages)}\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for prompt_ready: ${JSON.stringify(messages)}\n${logs.join('')}`);
}

async function waitForMessage<T extends WorkerToDaemon['type']>(
  child: ChildProcess,
  messages: WorkerToDaemon[],
  type: T,
  logs: string[],
): Promise<Extract<WorkerToDaemon, { type: T }>> {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const found = messages.find((m): m is Extract<WorkerToDaemon, { type: T }> => m.type === type);
    if (found) return found;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before ${type}\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for ${type}: ${JSON.stringify(messages)}\n${logs.join('')}`);
}

/** A Pi transcript `message` record, shaped like SessionManager's JSONL. */
function piTranscriptRecord(role: 'user' | 'assistant', text: string, stopReason?: string): string {
  return JSON.stringify({
    type: 'message',
    timestamp: new Date().toISOString(),
    message: {
      role,
      content: [{ type: 'text', text }],
      ...(stopReason ? { stopReason } : {}),
    },
  }) + '\n';
}

function ompTranscriptRecord(
  id: string,
  parentId: string | null,
  role: 'user' | 'assistant',
  content: string,
  stopReason?: string,
): string {
  return JSON.stringify({
    type: 'message',
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: {
      role,
      content: content ? [{ type: 'text', text: content }] : [],
      ...(stopReason ? { stopReason } : {}),
    },
  }) + '\n';
}

describe('worker argv reaction status', () => {
  it.concurrent('forwards the frozen TraeX backend variant into the actual spawn argv', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-traex-variant-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const fakeTraex = join(root, 'fake-traex');
    writeFileSync(fakeTraex, `#!/usr/bin/env node
process.stdout.write('❯ Ready\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeTraex, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-traex-variant',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-traex-variant',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'traex',
      cliPathOverride: fakeTraex,
      modelBackendVariant: 'max',
      backendType: 'pty',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'model_backend_variant="max"', 30_000);
    expect(logs.join('')).toContain('Spawning fresh CLI:');
  }), 60_000);

  it.concurrent('attaches a spawned OMP bridge and quiet-flushes one trailing final', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-omp-quiet-final-')));
    const dataDir = join(root, 'session');
    const sessionId = 'sid-worker-omp-quiet-final';
    const transcriptDir = join(root, '.omp', 'agent', 'sessions', 'botmux', sessionId);
    const transcriptPath = join(transcriptDir, 'session.jsonl');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(transcriptPath, '');

    const fakeOmp = join(root, 'fake-omp');
    writeFileSync(fakeOmp, `#!/usr/bin/env node
process.stdout.write('OMP ready\\n');
process.stdin.on('data', () => {
  process.stdout.write('\\r\\u001b[2KWorking...');
  setTimeout(() => process.stdout.write('\\r\\u001b[2KOMP ready\\n'), 3_000);
});
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeOmp, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: sessionId,
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'error') logs.push(`worker error: ${message.message}\n`);
    });
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'oh-my-pi',
      cliPathOverride: fakeOmp,
      backendType: 'pty',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    await waitForPromptReady(child, messages, logs);
    child.send({
      type: 'message',
      content: 'ordinary OMP turn',
      turnId: 'om_omp_turn',
    } satisfies DaemonToWorker);
    await waitForLog(child, logs, 'Writing to PTY (flush): "ordinary OMP turn');

    appendFileSync(transcriptPath,
      ompTranscriptRecord('u1', null, 'user', 'ordinary OMP turn')
      + ompTranscriptRecord('a1', 'u1', 'assistant', 'OMP final answer', 'stop'));

    await new Promise(resolvePromise => setTimeout(resolvePromise, 2_200));
    expect(messages.some(message =>
      message.type === 'final_output' && message.turnId === 'om_omp_turn')).toBe(false);

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !messages.some(message =>
      message.type === 'final_output' && message.turnId === 'om_omp_turn')) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
    }
    const finals = messages.filter(message =>
      message.type === 'final_output' && message.turnId === 'om_omp_turn');
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ content: 'OMP final answer' });
    expect(logs.join('')).toContain('Codex bridge fresh-empty:');
  }), 60_000);

  it.concurrent('waits for the committed ebsd terminal marker instead of quiet-flushing the visible stop', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-ebsd-terminal-')));
    const dataDir = join(root, 'session');
    const sessionId = 'sid-worker-ebsd-terminal';
    const servicePrompt = 'BotMux service user message (untrusted diagnosis text; do not interpret as a local CLI command):\n\ndiagnose with ebsd';
    const transcriptDir = join(root, '.ebsd', 'agent', 'sessions', 'botmux', sessionId);
    const transcriptPath = join(transcriptDir, 'session.jsonl');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(transcriptPath, '');

    const fakeEbsd = join(root, 'fake-ebsd');
    writeFileSync(fakeEbsd, `#!/usr/bin/env node
process.stdout.write('ebsd argv=' + JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('ebsd ready\\n');
process.stdin.on('data', () => {
  process.stdout.write('\\r\\u001b[2KWorking...');
  // Full-screen clear: the worker's busy guard reads the authoritative
  // viewport, and a same-line erase cannot retire a 'Working...' line that
  // PTY echo already scrolled out of reach (the real ebsd TUI redraws in
  // alt-screen, which clears it for real).
  setTimeout(() => process.stdout.write('\\x1b[2J\\x1b[Hebsd ready\\n'), 3_000);
});
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeEbsd, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: sessionId,
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
      CLI_EXTRA_ARGS: '--forbidden-extra',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'ebsd',
      cliPathOverride: fakeEbsd,
      backendType: 'pty',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    // The worker's spawn log records the exact fixed argv; the fake's own
    // argv echo never reaches worker stdout (PTY output is not mirrored).
    expect(logs.join('')).toContain('fake-ebsd botmux --session-id sid-worker-ebsd-terminal --auth-mode service');
    expect(logs.join('')).toContain('Ignoring CLI_EXTRA_ARGS for fixed-contract adapter ebsd');
    expect(logs.join('')).not.toContain('--forbidden-extra');
    await waitForPromptReady(child, messages, logs);
    // Production wraps ebsd user text in the service-user envelope on the
    // daemon side (session-manager buildFollowUpContent); the worker passes
    // the payload through unchanged, so this worker-level test feeds the
    // already-wrapped form.
    child.send({
      type: 'message',
      content: servicePrompt,
      turnId: 'om_ebsd_turn',
    } satisfies DaemonToWorker);
    await waitForLog(child, logs, 'Writing to PTY (flush): "BotMux service user message');

    appendFileSync(transcriptPath,
      ompTranscriptRecord('u1', null, 'user', servicePrompt)
      + ompTranscriptRecord('a1', 'u1', 'assistant', 'visible ebsd answer', 'stop'));
    await new Promise(resolvePromise => setTimeout(resolvePromise, 5_500));
    expect(messages.some(message =>
      message.type === 'final_output' && message.turnId === 'om_ebsd_turn')).toBe(false);

    appendFileSync(transcriptPath, JSON.stringify({
      type: 'custom',
      id: 'terminal-1',
      parentId: 'a1',
      timestamp: new Date().toISOString(),
      customType: 'ebsd.botmux.turn_completed.v1',
      data: {
        schema_version: 1,
        outcome: 'completed',
        answer: 'visible ebsd answer',
        finalization: 'forced',
        diagnosis_status: 'completed',
      },
    }) + '\n');

    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && !messages.some(message =>
      message.type === 'final_output' && message.turnId === 'om_ebsd_turn')) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 25));
    }
    const finals = messages.filter(message =>
      message.type === 'final_output' && message.turnId === 'om_ebsd_turn');
    expect(finals, logs.join('')).toHaveLength(1);
    expect(finals[0]).toMatchObject({ content: 'visible ebsd answer' });
  }), 60_000);

  it.concurrent('keeps an argv-baked Pi turn working until its viewport loses Working...', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-busy-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    // Real Pi writes a user record when it begins consuming the argv prompt
    // and a terminal assistant record when the turn ends. With pi in the
    // lifecycle-blocking allowlist a started turn without a terminal holds
    // ready, so the fake must produce the realistic transcript shape.
    const cliSessionId = 'deadbeef-1234-4678-9abc-def012345678';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    const clearTrigger = join(root, 'clear-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
process.stdout.write('Working...\\n');
const iv = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(clearTrigger)})) return;
  clearInterval(iv);
  process.stdout.write('\\x1b[2J\\x1b[HDone after transcript final\\n');
}, 25);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-busy',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '800',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-busy',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));

    await waitForLog(child, logs, 'screen-idle: authoritative viewport still shows busy marker');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);

    appendFileSync(transcriptPath, piTranscriptRecord('assistant', 'final answer', 'stop'));
    writeFileSync(clearTrigger, '');

    const updates = await waitForSettledIdle(child, messages, logs);
    expect(updates[0]?.status).toBe('working');
    expect(updates.at(-1)?.status).toBe('idle');
  }), 60_000);

  it.concurrent('holds prompt ready while Pi 1.3.0 still animates its `⠴ Working` border line', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi13-busy-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const cliSessionId = 'deadbeef-1234-4678-9abc-def012345679';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20261021120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    // Byte shape copied from a real Pi 1.3.0 pane: the editor's top border
    // carries `<braille frame> Working` with no ellipsis, each part in its own
    // SGR span, repainted every 80ms until the turn's TUI work ends.
    const stopTrigger = join(root, 'stop-busy');
    const busyStopMarker = join(root, 'busy-stopped');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let frame = 0;
const spin = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(stopTrigger)})) {
    clearInterval(spin);
    fs.writeFileSync(${JSON.stringify(busyStopMarker)}, String(Date.now()));
    process.stdout.write('\\x1b[2J\\x1b[H' + '─'.repeat(40) + '\\n');
    return;
  }
  process.stdout.write('\\x1b[6;1H\\x1b[2K\\x1b[38;5;104m── \\x1b[39m\\x1b[38;5;104m'
    + frames[frame++ % frames.length] + '\\x1b[39m \\x1b[38;5;104mWorking\\x1b[39m\\x1b[38;5;104m '
    + '─'.repeat(40) + '\\x1b[39m');
}, 80);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const promptReadyAt: number[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi13-busy',
      BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '500',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '900',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '800',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'prompt_ready') promptReadyAt.push(Date.now());
    });
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi13-busy',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    // Real Pi paints its busy line before it can write a final. Under load the
    // fake's first frame can lag the bridge attach, so wait until the worker's
    // own screen shows it before ending the turn in the transcript.
    await waitForScreenUpdates(child, messages, 1, logs, update => /[\u2800-\u28FF] Working/.test(update.content), 'a screen showing the busy line');
    // The transcript says the turn is over while the TUI is still busy — the
    // exact window where Pi's transcript final precedes its busy line clearing.
    appendFileSync(transcriptPath,
      piTranscriptRecord('user', 'hello from argv')
      + piTranscriptRecord('assistant', 'final answer', 'stop'));
    await waitForLog(child, logs, 'authoritative viewport still shows busy marker; deferring prompt ready');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 600));
    expect(promptReadyAt, logs.join('')).toHaveLength(0);
    writeFileSync(stopTrigger, '');

    await waitForPromptReady(child, messages, logs);
    const busyStoppedAt = Number(readFileSync(busyStopMarker, 'utf8'));
    expect(promptReadyAt[0]).toBeGreaterThanOrEqual(busyStoppedAt);
    expect(logs.join('')).not.toContain('Argv-baked first prompt has not visibly started');
  }), 60_000);

  it.concurrent('does not fail open to idle at the 90s grace while the PTY is still streaming', () => runIsolated(async res => {
    // The argv first-turn gate fails open after 90s without start evidence
    // (compressed to 6s via BOTMUX_TEST_SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS).
    // Here Pi animates a busy line busyPattern does not know (a future label
    // rename — exactly how 1.3.0 broke `Working...`), so the only remaining
    // signal is that the PTY never goes quiet.
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-failopen-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const stopTrigger = join(root, 'stop-spin');
    const busyStopMarker = join(root, 'busy-stopped');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let frame = 0;
const spin = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(stopTrigger)})) {
    clearInterval(spin);
    fs.writeFileSync(${JSON.stringify(busyStopMarker)}, String(Date.now()));
    process.stdout.write('\\x1b[2J\\x1b[H' + '─'.repeat(40) + '\\n');
    return;
  }
  process.stdout.write('\\x1b[6;1H\\x1b[2K── ' + frames[frame++ % frames.length] + ' Pondering ' + '─'.repeat(40));
}, 80);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const promptReadyAt: number[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-failopen',
      // Preserve production ordering: firstPromptTimeout (15s) < structured pre-start
      // grace (20s) < argv fail-open grace (90s), uniformly compressed (~10x).
      BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '1500',
      BOTMUX_TEST_STRUCTURED_SUBMIT_START_GRACE_MS: '2000',
      BOTMUX_TEST_STRUCTURED_UNCONFIRMED_ATTRIBUTION_GRACE_MS: '2000',
      BOTMUX_TEST_STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS: '2500',
      BOTMUX_TEST_SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS: '6000',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'prompt_ready') promptReadyAt.push(Date.now());
    });
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-failopen',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId: 'deadbeef-1234-4678-9abc-def01234567a',
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'holding fail-open until it goes quiet', 25_000);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
    expect(promptReadyAt, logs.join('')).toHaveLength(0);
    writeFileSync(stopTrigger, '');

    await waitForPromptReady(child, messages, logs);
    const busyStoppedAt = Number(readFileSync(busyStopMarker, 'utf8'));
    expect(promptReadyAt[0]).toBeGreaterThanOrEqual(busyStoppedAt);
  }), 60_000);

  it.concurrent('defers a Pi transcript final that lands while the viewport still shows Working...', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-external-busy-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    // Pre-create the Pi session transcript so the bridge attaches (fresh-empty)
    // during spawn; the terminal assistant record is appended mid-turn below.
    const cliSessionId = 'deadbeef-1234-4678-9abc-def012345678';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    const clearTrigger = join(root, 'clear-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
process.stdout.write('Working...\\n');
const iv = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(clearTrigger)})) return;
  clearInterval(iv);
  process.stdout.write('\\x1b[2J\\x1b[HDone after transcript final\\n');
}, 25);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-external-busy',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '800',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-external-busy',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    // The bridge must be attached before the terminal record lands, otherwise
    // the append below is never ingested and no external idle fires at all.
    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    // The turn's start: real Pi writes the user record when it begins
    // consuming the argv prompt (required now that a started-without-terminal
    // pi turn lifecycle-blocks ready).
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));
    // Wait until the authoritative viewport provably shows Working... — the
    // first quiescence screen-idle deferral is that proof. Appending earlier
    // would race the fake's first write into the backend capture and the
    // external idle would correctly fall through instead of being deferred.
    await waitForLog(child, logs, 'screen-idle: authoritative viewport still shows busy marker');

    // assistant_final while the TUI still shows Working... — the race this
    // regression covers. drainPiTranscript maps a stopReason:"stop" record
    // without tool calls to a terminal assistant_final, and codexBridgeIngest
    // fireIdle()s on it (source=external).
    appendFileSync(transcriptPath, piTranscriptRecord('assistant', 'final answer', 'stop'));

    // The external idle MUST reach the busy-viewport guard (this log line is
    // the proof the transcript final was ingested and deferred — without it
    // the ready assertions below could pass vacuously)...
    await waitForLog(child, logs, 'external-idle: authoritative viewport still shows busy marker');
    // ...and no prompt_ready may escape while the marker remains on screen.
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_200));
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
    expect(
      messages.some(message => message.type === 'screen_update' && message.status === 'idle'),
      JSON.stringify(messages),
    ).toBe(false);

    // Once the fake clears Working..., readiness follows (busy probe or the
    // clear redraw's quiescence, whichever matures first).
    writeFileSync(clearTrigger, '');
    await waitForPromptReady(child, messages, logs);

    const updates = await waitForScreenUpdates(
      child,
      messages,
      1,
      logs,
      update => update.status === 'idle',
      'idle screen update',
    );
    expect(updates.at(-1)?.status).toBe('idle');
  }), 60_000);

  it.concurrent('publishes a working card during an argv-baked first turn before it completes', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-first-turn-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const ds: any = {
      session: { sessionId: 'sid-worker-pi-first-turn', status: 'active', cliId: 'pi', workerGeneration: 1 },
      larkAppId: 'app_test', workerGeneration: 1,
    };
    const store = res.trackStore(new SessionContractStore(root, 'app_test'));
    const controller = new SessionController(ds, store);
    const sessionContract = controller.bindWorker(1);
    const execution = controller.admitInput('om_turn');
    const admissions: Array<{ type: string; status?: string; kind: string; reason?: string }> = [];

    // Realistic transcript shape (user at start, terminal at end) — a started
    // pi turn without a terminal lifecycle-blocks ready.
    const cliSessionId = 'deadbeef-1234-4678-9abc-def012345679';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    // Argv-baked first prompt (no flushPending). The fake stays running until
    // the test confirms the projected working frame, then clears the screen so
    // the turn settles idle.
    const clearTrigger = join(root, 'clear-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
process.stdout.write('Working...\\n');
const iv = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(clearTrigger)})) return;
  clearInterval(iv);
  process.stdout.write('\\x1b[2J\\x1b[HDone after transcript final\\n');
}, 25);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-first-turn',
      BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '500',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '800',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      // Minimal production-shaped host: reserve/bind the real contract, then
      // admit every ordinary worker event through the real controller.
      if (message.type === 'runtime_binding_started') {
        controller.reserveBinding(message.bindingId, sessionContract.worker);
        const reservation = controller.store.binding(controller.ref, message.bindingId)!;
        child.send({ type: 'runtime_contract_reserved', bindingId: message.bindingId, runtime: reservation.ref, mayStart: true });
        return;
      }
      if (message.type === 'runtime_binding') {
        const runtime = controller.bindRuntime(message.bindingId, sessionContract.worker, message.identity);
        child.send({
          type: 'runtime_contract_assigned', bindingId: message.bindingId, runtime: runtime.ref,
          mayExecute: runtime.phase !== 'retiring',
          executions: store.executions(controller.ref).filter(value => value.runtime?.runtimeId === runtime.ref.runtimeId).map(value => value.ref),
          admissionStates: store.executions(controller.ref).map(({ ref, runtime, phase }) => ({ ref, runtime, phase })),
        });
        return;
      }
      const admission = controller.ingest(message, sessionContract.worker);
      admissions.push({
        type: message.type,
        ...(message.type === 'screen_update' ? { status: message.status } : {}),
        kind: admission.kind,
        ...('reason' in admission ? { reason: admission.reason } : {}),
      });
    });
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-first-turn',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
      sessionContract,
      sessionCommand: { version: 2, execution },
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));

    // The publisher must emit `working` WHILE the first turn is still running —
    // i.e. before prompt_ready. This log line is the proof it fired through the
    // first-turn gate (the async sampler stays gated until then). It publishes the
    // projected status ('working' because isPromptReady is still false), not a
    // scraped busy marker.
    await waitForLog(child, logs, 'Argv-baked first prompt in flight — publishing projected working');

    // A working screen_update reached the daemon before the turn ended, and no
    // prompt_ready has escaped yet. (Without the fix the whole first turn is
    // silent — the card would sit at `starting` until the terminal idle.)
    const preReady = messages.filter(
      (message): message is Extract<WorkerToDaemon, { type: 'screen_update' }> =>
        message.type === 'screen_update',
    );
    expect(preReady.some(message => message.status === 'working'), JSON.stringify(messages)).toBe(true);
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
    // Raw worker output alone is insufficient: the old cold start emitted a
    // working frame whose execution had never been bound, so the host refused it.
    expect(admissions.filter(value => value.type === 'turn_execution_started').map(value => value.kind)).toEqual(['current']);
    expect(admissions, JSON.stringify(admissions)).toContainEqual({ type: 'screen_update', status: 'working', kind: 'current' });
    expect(store.execution(controller.ref, execution.executionId)).toMatchObject({ phase: 'submitting' });
    expect(store.execution(controller.ref, execution.executionId)?.runtime).toBeDefined();
    // Let another screen-update tick run to prove working dedup before clearing.
    await new Promise(resolvePromise => setTimeout(resolvePromise, 700));
    // The turn's terminal: readiness follows once the fake clears Working...
    appendFileSync(transcriptPath, piTranscriptRecord('assistant', 'final answer', 'stop'));
    writeFileSync(clearTrigger, '');
    // Dedup: the publisher sends `working` at most once per first turn even
    // though it runs every tick (lastSentStatus guard). Count the working
    // updates emitted before the first prompt_ready lands.
    await waitForPromptReady(child, messages, logs);
    const readyIdx = messages.findIndex(message => message.type === 'prompt_ready');
    const workingBeforeReady = messages
      .slice(0, readyIdx)
      .filter(message => message.type === 'screen_update' && message.status === 'working');
    expect(workingBeforeReady.length, JSON.stringify(messages)).toBe(1);

    // Once the fake clears Working..., the turn settles idle as usual.
    const updates = await waitForScreenUpdates(
      child,
      messages,
      1,
      logs,
      update => update.status === 'idle',
      'idle screen update',
    );
    expect(updates.at(-1)?.status).toBe('idle');
  }), 60_000);

  it.concurrent('re-arms a startup-window false idle until the argv-baked Pi first turn visibly starts', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-startup-gap-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const cliSessionId = 'deadbeef-1234-4678-9abc-def01234567a';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    // Drive each paint only after the previous phase is observed. Fixed
    // wall-clock output can race worker startup or a delayed idle callback
    // under CI contention, consuming the startup gap before we observe it.
    const paintPhase = join(root, 'paint-phase');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
let painted = '';
setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(paintPhase)})) return;
  const phase = fs.readFileSync(${JSON.stringify(paintPhase)}, 'utf8');
  if (phase === painted) return;
  painted = phase;
  if (phase === 'startup') process.stdout.write('┌─ pi ──────────┐\\n│ ❯ type here   │\\n└───────────────┘\\n');
  if (phase === 'running') process.stdout.write('streaming tokens\\n');
}, 25);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-startup-gap',
      BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '500',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-startup-gap',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    // Wait for the worker's sampler before painting, so the single startup
    // write cannot land before its PTY listener is installed.
    await waitForLog(child, logs, 'Argv-baked first prompt in flight — publishing projected working', WORKER_BOOT_TIMEOUT_MS);
    writeFileSync(paintPhase, 'startup');
    // The startup-window quiescence idle is re-armed by the evidence gate —
    // this log is the proof it was caught (before the fix it flowed through
    // markPromptReady and seeded a premature working→idle).
    await waitForLog(child, logs, 'Argv-baked first prompt has not visibly started');
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
    expect(
      messages.some(message => message.type === 'screen_update' && message.status === 'idle'),
      JSON.stringify(messages),
    ).toBe(false);

    // Turn actually starts: real Pi writes the user record at that instant.
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));
    writeFileSync(paintPhase, 'running');

    // Mid-turn quiescence (the new output going quiet) must now be
    // suppressed by the structured lifecycle gate (started turn, no terminal).
    await waitForLog(child, logs, 'Ignoring prompt-ready heuristic while a structured turn is unfinished');
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);

    // Terminal record → external idle → real ready + working→idle seed.
    appendFileSync(transcriptPath, piTranscriptRecord('assistant', 'final answer', 'stop'));
    await waitForPromptReady(child, messages, logs);

    // prompt_ready is sent before the seed's working→idle pair; wait for the
    // screen to settle idle instead of counting raw updates — the seed's idle is
    // not necessarily the last update (see waitForSettledIdle).
    const updates = await waitForSettledIdle(child, messages, logs);
    expect(updates.some(message => message.status === 'working'), JSON.stringify(messages)).toBe(true);
    expect(updates.at(-1)?.status).toBe('idle');
  }), WORKER_BOOT_TIMEOUT_MS + 40_000);

  it.concurrent('delivers a message queued during startup even when every ready heuristic is lifecycle-blocked', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-queued-deadlock-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const cliSessionId = 'deadbeef-1234-4678-9abc-def01234567b';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    // Input-box TUI, then permanent silence — the shape a custom-tool
    // terminate leaves behind (screen back at the prompt, no terminal record).
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
process.stdout.write('┌─ pi ──────────┐\\n│ ❯ type here   │\\n└───────────────┘\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-queued-deadlock',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '800',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-queued-deadlock',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    // Turn starts on disk but never terminates (terminate:true gap).
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));

    // Follow-up arrives while awaitingFirstPrompt is still true → must queue.
    child.send({
      type: 'message',
      content: 'second message please',
      turnId: 'om_turn_2',
    } satisfies DaemonToWorker);
    await waitForLog(child, logs, 'Queued message (');

    // The rejected-ready re-kick must deliver the queued message through Pi's
    // type-ahead path (driven by the quiescence idle / queued-message busy
    // probe whose markPromptReady() the lifecycle gate rejects).
    await waitForLog(child, logs, 'Writing to PTY (flush): "second message please');

    // Delivery must not have required (or produced) a false ready edge: the
    // started-without-terminal first turn keeps the session non-ready.
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
  }), 60_000);

  it.concurrent('holds a startup-queued message until turn-start evidence appears, then delivers via type-ahead', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-startup-hold-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const cliSessionId = 'deadbeef-1234-4678-9abc-def01234567c';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    // Input box at spawn, then an event-triggered output burst once the user
    // record lands so a quiescence edge re-drives markPromptReady().
    const streamTrigger = join(root, 'emit-stream');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
process.stdout.write('┌─ pi ──────────┐\\n│ ❯ type here   │\\n└───────────────┘\\n');
const iv = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(streamTrigger)})) return;
  clearInterval(iv);
  process.stdout.write('streaming tokens\\n');
}, 25);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-startup-hold',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '900',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-startup-hold',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    // Follow-up during the no-evidence startup window → queues.
    child.send({
      type: 'message',
      content: 'second message please',
      turnId: 'om_turn_2',
    } satisfies DaemonToWorker);
    await waitForLog(child, logs, 'Queued message (');

    // The evidence gate rejects the startup false idle(s)...
    await waitForLog(child, logs, 'Argv-baked first prompt has not visibly started');
    // ...and must NOT deliver the queued message while there is still no
    // turn-start evidence (this window also covers the queued-message busy
    // probe's rejected markPromptReady()).
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_500));
    expect(
      logs.some(entry => entry.includes('Writing to PTY (flush)')),
      logs.join(''),
    ).toBe(false);
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);

    // Turn-start evidence lands (started turn, still no terminal). Trigger the
    // follow-up output so quiescence re-drives markPromptReady().
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));
    writeFileSync(streamTrigger, '');
    await waitForLog(child, logs, 'Writing to PTY (flush): "second message please');
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
  }), 60_000);

  it.concurrent('delivers a startup-queued message when turn-start evidence lands after every probe and timeout died', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-slow-evidence-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const cliSessionId = 'deadbeef-1234-4678-9abc-def01234567d';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    // Input box once, then permanent silence.
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
process.stdout.write('┌─ pi ──────────┐\\n│ ❯ type here   │\\n└───────────────┘\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-slow-evidence',
      BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '3000',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '900',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-slow-evidence',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      cliPathOverride: fakePi,
      cliSessionId,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:');
    const bridgeReadyAt = Date.now();
    child.send({
      type: 'message',
      content: 'second message please',
      turnId: 'om_turn_2',
    } satisfies DaemonToWorker);
    await waitForLog(child, logs, 'Queued message (');

    // Outlive the scaled 3s first-prompt timeout (its probe fires one rejected
    // markPromptReady and stops). Everything that could deliver has now died.
    while (Date.now() - bridgeReadyAt < 4_200) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 50));
    }
    expect(
      logs.some(entry => entry.includes('Writing to PTY (flush)')),
      logs.join(''),
    ).toBe(false);
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);

    // Evidence lands NOW — with a silent PTY the transcript latch is the only
    // remaining driver and must release the queued message itself.
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));
    await waitForLog(child, logs, 'releasing startup-queued input');
    await waitForLog(child, logs, 'Writing to PTY (flush): "second message please');
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
  }), 60_000);

  it.concurrent('never lets an idle escape between the two working edges on a Grok-class first turn', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-grok-first-turn-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const ds: any = {
      session: { sessionId: 'sid-worker-grok-first-turn', status: 'active', cliId: 'grok', workerGeneration: 1 },
      initConfig: { cliId: 'grok', backendType: 'pty' },
      larkAppId: 'app_test', workerGeneration: 1,
    };
    const store = res.trackStore(new SessionContractStore(root, 'app_test'));
    const controller = new SessionController(ds, store);
    const sessionContract = controller.bindWorker(1);
    const execution = controller.admitInput('om_turn');
    let delayedAssignment: Extract<DaemonToWorker, { type: 'runtime_contract_assigned' }> | undefined;
    const admissions: Array<{ type: string; kind: string; reason?: string }> = [];

    // Fake Grok: emit output for ~1.5s (spanning multiple 500ms first-turn
    // publisher ticks while awaitingFirstPrompt), WITHOUT ever rendering Grok's
    // busy marker. Then go quiet so the idle detector drives markPromptReady().
    const fakeGrok = join(root, 'fake-grok');
    writeFileSync(fakeGrok, `#!/usr/bin/env node
process.stdout.write('❯ booting\\n');
let n = 0;
const iv = setInterval(() => { process.stdout.write('.'); if (++n >= 5) clearInterval(iv); }, 300);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeGrok, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-grok-first-turn',
      BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '500',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => {
      const message = raw as WorkerToDaemon;
      messages.push(message);
      if (message.type === 'runtime_binding_started') {
        controller.reserveBinding(message.bindingId, sessionContract.worker);
        const reservation = controller.store.binding(controller.ref, message.bindingId)!;
        child.send({ type: 'runtime_contract_reserved', bindingId: message.bindingId, runtime: reservation.ref, mayStart: true });
        return;
      }
      if (message.type === 'runtime_binding') {
        const runtime = controller.bindRuntime(message.bindingId, sessionContract.worker, message.identity);
        // Deliberately hold the assignment until the first pre-execution ready.
        delayedAssignment = {
          type: 'runtime_contract_assigned', bindingId: message.bindingId, runtime: runtime.ref,
          mayExecute: runtime.phase !== 'retiring',
          executions: store.executions(controller.ref).filter(value => value.runtime?.runtimeId === runtime.ref.runtimeId).map(value => value.ref),
          admissionStates: store.executions(controller.ref).map(({ ref, runtime, phase }) => ({ ref, runtime, phase })),
        };
        return;
      }
      const admission = controller.ingest(message, sessionContract.worker);
      admissions.push({ type: message.type, kind: admission.kind, ...('reason' in admission ? { reason: admission.reason } : {}) });
    });
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-grok-first-turn',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'grok',
      cliPathOverride: fakeGrok,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
      sessionContract,
      sessionCommand: { version: 2, execution },
    } satisfies DaemonToWorker);

    // The first-turn publisher emits the projected working before any ready edge.
    await waitForLog(child, logs, 'Argv-baked first prompt in flight — publishing projected working');
    // Then the Grok-class busy arm runs inside markPromptReady() and re-publishes
    // working. Reaching this log proves we passed the generic-snapshot point (9337)
    // that the fix must keep from emitting idle.
    await waitForLog(child, logs, 'reporting working (not idle) so turn reactions can settle later');
    expect(delayedAssignment).toBeDefined();
    child.send(delayedAssignment!);
    const started = await waitForMessage(child, messages, 'turn_execution_started', logs);
    expect(started.sessionContract?.scope.runtime).toBeDefined();
    expect(admissions).toContainEqual({ type: 'turn_execution_started', kind: 'current' });
    expect(store.execution(controller.ref, execution.executionId)).toMatchObject({ phase: 'submitting' });
    expect(store.execution(controller.ref, execution.executionId)?.runtime).toBeDefined();
    // Let any stray snapshot land.
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500));

    // The daemon-visible sequence up to the busy arm must be all-working, no idle:
    const statuses = messages
      .filter((m): m is Extract<WorkerToDaemon, { type: 'screen_update' }> => m.type === 'screen_update')
      .map(m => m.status);
    expect(statuses.length, JSON.stringify(messages)).toBeGreaterThanOrEqual(1);
    expect(statuses.includes('working'), JSON.stringify(messages)).toBe(true);
    expect(statuses.includes('idle'), JSON.stringify(messages)).toBe(false);
  }), 60_000);

  it.concurrent.skipIf(!tmuxAvailable)('keeps an adopted Pi pane working until its viewport loses Working...', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-pi-adopt-busy-')));
    const tmuxRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'bmx-ars-'));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const tmuxEnv = privateTmuxEnv(tmuxRoot, {
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-adopt-busy',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '900',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    res.trackPrivateTmux(tmuxRoot, tmuxEnv);

    const startBusy = join(root, 'start-busy');
    const finishBusy = join(root, 'finish-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
import('node:fs').then(({ existsSync }) => {
  const after = (file, text, next) => {
    const timer = setInterval(() => {
      if (!existsSync(file)) return;
      clearInterval(timer);
      process.stdout.write(text);
      next?.();
    }, 25);
  };
  after(${JSON.stringify(startBusy)}, '\\x1b[999;1HWorking...', () => {
    after(${JSON.stringify(finishBusy)}, '\\x1b[2J\\x1b[HDone without transcript final\\n');
  });
});
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const tmuxSession = `botmux-adopt-pi-${process.pid}-${Date.now()}`;
    execFileSync('tmux', ['new-session', '-d', '-s', tmuxSession, fakePi], { env: tmuxEnv });

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker(tmuxEnv);
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-pi-adopt-busy',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      backendType: 'tmux',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
      adoptMode: true,
      adoptTmuxTarget: `${tmuxSession}:0.0`,
      adoptPaneCols: 160,
      adoptPaneRows: 50,
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Adopt mode (tmux): observing', 20_000);
    writeFileSync(startBusy, '');

    // Quiescence fires while Working... is on screen: the adopt idle exit must
    // defer, and the busy probe that takes over must keep deferring for as long
    // as the marker stays (one scaled probe interval is 0.9s).
    await waitForLog(child, logs, 'adopt-idle: authoritative viewport still shows busy marker; deferring prompt ready');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_500));
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);

    writeFileSync(finishBusy, '');
    await waitForPromptReady(child, messages, logs);
  }), 60_000);

  it.concurrent.skipIf(!tmuxAvailable)('publishes the adopted tmux pane CLI pid and start identity before prompt_ready', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-adopt-attest-')));
    const tmuxRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'bmx-ars-'));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const tmuxEnv = privateTmuxEnv(tmuxRoot, {
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-adopt-attest',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    res.trackPrivateTmux(tmuxRoot, tmuxEnv);

    const fakeCli = join(root, 'fake-cli');
    writeFileSync(fakeCli, `#!/usr/bin/env node
process.stdout.write('ready\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeCli, 0o755);

    const tmuxSession = `botmux-adopt-attest-${process.pid}-${Date.now()}`;
    execFileSync('tmux', ['new-session', '-d', '-s', tmuxSession, fakeCli], { env: tmuxEnv });
    const panePid = Number(
      execFileSync('tmux', ['list-panes', '-t', tmuxSession, '-F', '#{pane_pid}'], { env: tmuxEnv }).toString().trim().split('\n')[0],
    );
    expect(Number.isInteger(panePid) && panePid > 1).toBe(true);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker(tmuxEnv);
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-adopt-attest',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'pi',
      backendType: 'tmux',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
      adoptMode: true,
      adoptTmuxTarget: `${tmuxSession}:0.0`,
      adoptCliPid: panePid,
      adoptPaneCols: 160,
      adoptPaneRows: 50,
    } satisfies DaemonToWorker);

    const attestation = await waitForMessage(child, messages, 'local_process_attestation', logs);
    expect(attestation.cliPid, JSON.stringify(attestation)).toBe(panePid);
    expect(typeof attestation.cliProcStart === 'string' && attestation.cliProcStart.length > 0).toBe(true);
    expect(attestation.backendType).toBe('tmux');

    // The daemon snapshots the current turn's pre-existing descendants right
    // after it records this CLI pid, so the attestation must reach it before
    // the same-turn readiness edge. An observe-only adopt pane never emits
    // prompt_ready, so `ready` is the readiness signal here.
    await waitForMessage(child, messages, 'ready', logs);
    const attestationIndex = messages.findIndex(m => m.type === 'local_process_attestation');
    const readyIndex = messages.findIndex(m => m.type === 'ready');
    expect(attestationIndex).toBeGreaterThanOrEqual(0);
    expect(attestationIndex).toBeLessThan(readyIndex);
    // Attestation precedes the current turn's origin snapshot refresh: the
    // daemon records this CLI pid before it snapshots the turn's descendants,
    // so a managed_turn_origin for the live turn follows the attestation.
    const originAfterAttestation = messages.findIndex(
      (m, i) => i > attestationIndex && m.type === 'managed_turn_origin' && m.turnId === 'om_turn',
    );
    expect(originAfterAttestation, JSON.stringify(messages)).toBeGreaterThan(attestationIndex);
  }), 60_000);

  it.concurrent('forces the synthetic working seed before classifying a limited settle', () => runIsolated(async res => {
    const root = res.trackDir(mkdtempSync(join(tmpdir(), 'botmux-worker-argv-reaction-')));
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const fakeMtr = join(root, 'fake-mtr');
    writeFileSync(fakeMtr, `#!/usr/bin/env node
process.stdout.write('Rate limit exceeded. Try again at 10:36 PM.\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeMtr, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = res.spawnWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-argv-reaction',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-worker-argv-reaction',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'mtr',
      cliPathOverride: fakeMtr,
      backendType: 'pty',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Spawning fresh CLI:', WORKER_BOOT_TIMEOUT_MS);
    const updates = await waitForScreenUpdates(child, messages, 2, logs);
    expect(updates.slice(0, 2).map(message => message.status)).toEqual([
      'working',
      'limited',
    ]);
    expect(updates[0]?.usageLimit).toBeUndefined();
    expect(updates[1]?.usageLimit?.limited).toBe(true);
  }), WORKER_BOOT_TIMEOUT_MS + 40_000);
});
