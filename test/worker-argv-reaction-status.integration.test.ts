import { execFileSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './helpers/worker-test-modules.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { FAKE_PI_SUBMIT_READY_EMIT } from './helpers/fake-pi-submit-ready.js';

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();
const tmuxSessions = new Set<string>();
const contractStores = new Set<SessionContractStore>();
const tmuxAvailable = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

beforeAll(() => {
  workerTestModules();
}, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);
useWorkerTestModulesCleanup();

function spawnCompiledWorker(env: NodeJS.ProcessEnv): ChildProcess {
  const modules = workerTestModules();
  const child = modules.spawn(modules.path('worker.ts'), [], {
    cwd: resolve('.'),
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  return child;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolvePromise => child.once('exit', () => resolvePromise()));
  child.kill('SIGKILL');
  await Promise.race([
    exited,
    new Promise<void>(resolvePromise => setTimeout(resolvePromise, 2_000)),
  ]);
}

afterEach(async () => {
  await Promise.all([...children].map(stopChild));
  children.clear();
  for (const session of tmuxSessions) {
    try { execFileSync('tmux', ['kill-session', '-t', session]); } catch { /* already stopped */ }
  }
  tmuxSessions.clear();
  for (const store of contractStores) store.close();
  contractStores.clear();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

// Timing budgets for the real-worker chain exercised by this file. Every case
// spawns a compiled worker (a large module graph plus the native node-pty
// binding) and a fake CLI, then drives real PTY frames, the idle detector and
// the Pi transcript bridge. The wait helpers below used hardcoded 10s windows
// (12s for readiness/IPC waits) sized on an idle host. Under the Bun shard's
// one-file-per-process isolation at the shard's four-way concurrency on a
// saturated runner, cold scheduling plus the scaled quiescence/probe ticks
// pushed the busy-marker waits to 10.7-11.4s and the 10s deadline fired first
// in repeated CI waves (#4376; same family as #4513/#4531, hardened by
// #4624/#4640). The caps only bound a genuinely stuck chain: every wait
// returns as soon as its deterministic signal is observed.
//
// Budget hierarchy — no individual wait may outlive its case timeout:
//   WORKER_BOOT_TIMEOUT_MS  60s  worker cold start through the first bridge /
//                                spawn marker. The snapshot compile runs in
//                                beforeAll (120s hook budget) and is not counted
//                                here; on a starved shard the worker boot chain
//                                alone once took ~9s (#2511).
//   EVENT_TIMEOUT_MS        30s  one post-boot behavioural signal (a screen
//                                frame, a log marker, settled idle,
//                                prompt_ready, an IPC message).
//   CASE_TIMEOUT_MS        120s  per-case ceiling, below the Bun shard runner's
//                                180s per-test default and above the longest
//                                staged chain in this file.
const WORKER_BOOT_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
const CASE_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 25;

function childStateLabel(child: ChildProcess): string {
  return child.exitCode === null && child.signalCode === null
    ? `pid=${child.pid} running`
    : `pid=${child.pid} exitCode=${child.exitCode ?? '-'} signal=${child.signalCode ?? '-'}`;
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
  timeoutMs: number = EVENT_TIMEOUT_MS,
): Promise<Array<Extract<WorkerToDaemon, { type: 'screen_update' }>>> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    const updates = messages.filter(
      (message): message is Extract<WorkerToDaemon, { type: 'screen_update' }> =>
        message.type === 'screen_update' && predicate(message),
    );
    if (updates.length >= count) return updates;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before ${count} ${description} (${childStateLabel(child)})\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, POLL_INTERVAL_MS));
  }
  throw new Error(
    `timed out waiting for ${count} ${description} after ${Date.now() - startedAt}ms `
    + `(budget ${timeoutMs}ms; ${childStateLabel(child)}): ${JSON.stringify(messages)}\n${logs.join('')}`,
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
  timeoutMs: number = EVENT_TIMEOUT_MS,
): Promise<Array<Extract<WorkerToDaemon, { type: 'screen_update' }>>> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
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
      throw new Error(`worker exited before the screen settled idle (${childStateLabel(child)})\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, POLL_INTERVAL_MS));
  }
  throw new Error(
    `timed out waiting for the screen to settle idle after ${Date.now() - startedAt}ms `
    + `(budget ${timeoutMs}ms; ${childStateLabel(child)}): ${JSON.stringify(messages)}\n${logs.join('')}`,
  );
}

async function waitForLog(
  child: ChildProcess,
  logs: string[],
  needle: string,
  timeoutMs: number = EVENT_TIMEOUT_MS,
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    // Match the joined stream, not a single stdout chunk: under load a long
    // marker line can be split across data chunks (same hardening as the
    // #4640 Pi-queued/Grok fixes).
    if (logs.join('').includes(needle)) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before log "${needle}" (${childStateLabel(child)})\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, POLL_INTERVAL_MS));
  }
  throw new Error(
    `timed out waiting for log "${needle}" after ${Date.now() - startedAt}ms `
    + `(budget ${timeoutMs}ms; ${childStateLabel(child)})\n${logs.join('')}`,
  );
}

async function waitForPromptReady(
  child: ChildProcess,
  messages: WorkerToDaemon[],
  logs: string[],
  timeoutMs: number = EVENT_TIMEOUT_MS,
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    if (messages.some(message => message.type === 'prompt_ready')) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker ${childStateLabel(child)} exited before prompt_ready\n${JSON.stringify(messages)}\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, POLL_INTERVAL_MS));
  }
  throw new Error(
    `timed out waiting for prompt_ready after ${Date.now() - startedAt}ms `
    + `(budget ${timeoutMs}ms; ${childStateLabel(child)}): ${JSON.stringify(messages)}\n${logs.join('')}`,
  );
}

async function waitForMessage<T extends WorkerToDaemon['type']>(
  child: ChildProcess,
  messages: WorkerToDaemon[],
  type: T,
  logs: string[],
  predicate: (message: Extract<WorkerToDaemon, { type: T }>) => boolean = () => true,
  timeoutMs: number = EVENT_TIMEOUT_MS,
): Promise<Extract<WorkerToDaemon, { type: T }>> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    const found = messages.find((m): m is Extract<WorkerToDaemon, { type: T }> => m.type === type && predicate(m));
    if (found) return found;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before ${type} (${childStateLabel(child)})\n${logs.join('')}`);
    }
    await new Promise(resolvePromise => setTimeout(resolvePromise, POLL_INTERVAL_MS));
  }
  throw new Error(
    `timed out waiting for ${type} after ${Date.now() - startedAt}ms `
    + `(budget ${timeoutMs}ms; ${childStateLabel(child)}): ${JSON.stringify(messages)}\n${logs.join('')}`,
  );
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
  it('forwards the frozen TraeX backend variant into the actual spawn argv', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-traex-variant-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const fakeTraex = join(root, 'fake-traex');
    writeFileSync(fakeTraex, `#!/usr/bin/env node
process.stdout.write('❯ Ready\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeTraex, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'model_backend_variant="max"', WORKER_BOOT_TIMEOUT_MS);
    expect(logs.join('')).toContain('Spawning fresh CLI:');
  }, CASE_TIMEOUT_MS);

  it('attaches a spawned OMP bridge and quiet-flushes one trailing final', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-omp-quiet-final-'));
    tempDirs.add(root);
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
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
    await waitForPromptReady(child, messages, logs);
    child.send({
      type: 'message',
      content: 'ordinary OMP turn',
      turnId: 'om_omp_turn',
    } satisfies DaemonToWorker);
    await waitForLog(child, logs, 'Writing to PTY (flush): "ordinary OMP turn');

    expect(messages.some(message =>
      message.type === 'final_output' && message.turnId === 'om_omp_turn'), logs.join('')).toBe(false);

    appendFileSync(transcriptPath,
      ompTranscriptRecord('u1', null, 'user', 'ordinary OMP turn')
      + ompTranscriptRecord('a1', 'u1', 'assistant', 'OMP final answer', 'stop'));

    const finalMessage = await waitForMessage(
      child,
      messages,
      'final_output',
      logs,
      message => message.turnId === 'om_omp_turn',
    );
    const finals = messages.filter(message =>
      message.type === 'final_output' && message.turnId === 'om_omp_turn');
    expect(finals).toHaveLength(1);
    expect(finalMessage).toMatchObject({ content: 'OMP final answer' });
    expect(logs.join('')).toContain('Codex bridge fresh-empty:');
  }, CASE_TIMEOUT_MS);

  it('waits for the committed ebsd terminal marker instead of quiet-flushing the visible stop', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-ebsd-terminal-'));
    tempDirs.add(root);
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
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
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

    const finalMessage = await waitForMessage(
      child,
      messages,
      'final_output',
      logs,
      message => message.turnId === 'om_ebsd_turn',
    );
    const finals = messages.filter(message =>
      message.type === 'final_output' && message.turnId === 'om_ebsd_turn');
    expect(finals, logs.join('')).toHaveLength(1);
    expect(finalMessage).toMatchObject({ content: 'visible ebsd answer' });
  }, CASE_TIMEOUT_MS);

  it('keeps an argv-baked Pi turn working until its viewport loses Working...', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-busy-'));
    tempDirs.add(root);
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

    const busyStartTrigger = join(root, 'busy-start');
    const clearTrigger = join(root, 'clear-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
${FAKE_PI_SUBMIT_READY_EMIT}
const fs = require('node:fs');
const busyStart = ${JSON.stringify(busyStartTrigger)};
const clearTrigger = ${JSON.stringify(clearTrigger)};
// The Working frame is phase-driven (opened via busyStart), not emitted at
// startup: the submit-ready OSC proof above is processed first and its
// rejected ready edge runs idleDetector.reset(), which cancels the quiescence
// timer armed by a frame coalesced into the same PTY read. Opening the frame
// after the test observes that barrier arms the 700ms screen-idle timer after
// the reset, so the busy-marker deferral is deterministic under load (#4376).
const paintBusy = setInterval(() => {
  if (!fs.existsSync(busyStart)) return;
  clearInterval(paintBusy);
  process.stdout.write('Working...\\n');
  const clearBusy = setInterval(() => {
    if (!fs.existsSync(clearTrigger)) return;
    clearInterval(clearBusy);
    process.stdout.write('\\x1b[2J\\x1b[HDone after transcript final\\n');
  }, 25);
}, 25);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
    // Barrier before opening the phase-gated busy frame: the submit-ready
    // proof's rejected ready edge runs idleDetector.reset() on a microtask;
    // observing its log means that reset has settled, so the Working frame's
    // quiescence timer is armed afterwards and cannot be cancelled by coalescing.
    await waitForLog(child, logs, 'Pi session_start submit-ready marker received', WORKER_BOOT_TIMEOUT_MS);
    writeFileSync(busyStartTrigger, '');
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));

    await waitForLog(child, logs, 'screen-idle: authoritative viewport still shows busy marker');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);

    appendFileSync(transcriptPath, piTranscriptRecord('assistant', 'final answer', 'stop'));
    writeFileSync(clearTrigger, '');

    const updates = await waitForSettledIdle(child, messages, logs);
    expect(updates[0]?.status).toBe('working');
    expect(updates.at(-1)?.status).toBe('idle');
  }, CASE_TIMEOUT_MS);

  it('holds prompt ready while Pi 1.3.0 still animates its `⠴ Working` border line', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi13-busy-'));
    tempDirs.add(root);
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
${FAKE_PI_SUBMIT_READY_EMIT}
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
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
    // Real Pi paints its busy line before it can write a final. Under load the
    // fake's first frame can lag the bridge attach, so wait until the worker's
    // own screen shows it before ending the turn in the transcript.
    await waitForScreenUpdates(child, messages, 1, logs, update => /[\u2800-\u28FF] Working/.test(update.content), 'a screen showing the busy line');
    // The Pi submit-ready proof can drive one early argv-gate re-arm at
    // session_start, before the fake's first busy frame; with the proof
    // handler's conditional flush that rejection is safe. This test guards the
    // stronger property that the animating Pi 1.3.0 border is recognised as
    // turn-start evidence once it is on screen, so scope the no-rearm
    // assertion to log output produced after the busy line was observed.
    const logsBeforeBusyLine = logs.join('').length;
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
    expect(logs.join('').slice(logsBeforeBusyLine)).not.toContain('Argv-baked first prompt has not visibly started');
  }, CASE_TIMEOUT_MS);

  it('does not fail open to idle at the 90s grace while the PTY is still streaming', async () => {
    // The argv first-turn gate fails open after 90s without start evidence
    // (compressed to 6s via BOTMUX_TEST_SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS).
    // Here Pi animates a busy line busyPattern does not know (a future label
    // rename — exactly how 1.3.0 broke `Working...`), so the only remaining
    // signal is that the PTY never goes quiet.
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-failopen-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const stopTrigger = join(root, 'stop-spin');
    const busyStopMarker = join(root, 'busy-stopped');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
${FAKE_PI_SUBMIT_READY_EMIT}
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
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'holding fail-open until it goes quiet', EVENT_TIMEOUT_MS);
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_000));
    expect(promptReadyAt, logs.join('')).toHaveLength(0);
    writeFileSync(stopTrigger, '');

    await waitForPromptReady(child, messages, logs);
    const busyStoppedAt = Number(readFileSync(busyStopMarker, 'utf8'));
    expect(promptReadyAt[0]).toBeGreaterThanOrEqual(busyStoppedAt);
  }, CASE_TIMEOUT_MS);

  it('defers a Pi transcript final that lands while the viewport still shows Working...', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-external-busy-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    // Pre-create the Pi session transcript so the bridge attaches (fresh-empty)
    // during spawn; the terminal assistant record is appended mid-turn below.
    const cliSessionId = 'deadbeef-1234-4678-9abc-def012345678';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    const busyStartTrigger = join(root, 'busy-start');
    const clearTrigger = join(root, 'clear-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
${FAKE_PI_SUBMIT_READY_EMIT}
const fs = require('node:fs');
const busyStart = ${JSON.stringify(busyStartTrigger)};
const clearTrigger = ${JSON.stringify(clearTrigger)};
// The Working frame is phase-driven (opened via busyStart), not emitted at
// startup: the submit-ready OSC proof above is processed first and its
// rejected ready edge runs idleDetector.reset(), which cancels the quiescence
// timer armed by a frame coalesced into the same PTY read. Opening the frame
// after the test observes that barrier arms the 700ms screen-idle timer after
// the reset, so the busy-marker deferral is deterministic under load (#4376).
const paintBusy = setInterval(() => {
  if (!fs.existsSync(busyStart)) return;
  clearInterval(paintBusy);
  process.stdout.write('Working...\\n');
  const clearBusy = setInterval(() => {
    if (!fs.existsSync(clearTrigger)) return;
    clearInterval(clearBusy);
    process.stdout.write('\\x1b[2J\\x1b[HDone after transcript final\\n');
  }, 25);
}, 25);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
    // Same submit-ready reset barrier as the argv-baked variant above.
    await waitForLog(child, logs, 'Pi session_start submit-ready marker received', WORKER_BOOT_TIMEOUT_MS);
    writeFileSync(busyStartTrigger, '');
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));
    await waitForLog(child, logs, 'screen-idle: authoritative viewport still shows busy marker');

    appendFileSync(transcriptPath, piTranscriptRecord('assistant', 'final answer', 'stop'));

    await waitForLog(child, logs, 'external-idle: authoritative viewport still shows busy marker');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_200));
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
    expect(
      messages.some(message => message.type === 'screen_update' && message.status === 'idle'),
      JSON.stringify(messages),
    ).toBe(false);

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
  }, CASE_TIMEOUT_MS);

  it('publishes a working card during an argv-baked first turn before it completes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-first-turn-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const ds: any = {
      session: { sessionId: 'sid-worker-pi-first-turn', status: 'active', cliId: 'pi', workerGeneration: 1 },
      larkAppId: 'app_test', workerGeneration: 1,
    };
    const store = new SessionContractStore(root, 'app_test');
    contractStores.add(store);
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

    // Argv-baked first prompt (no flushPending). The fake stays running for the
    // whole first turn, then clears the screen so the turn settles idle. The
    // window must span at least a couple of SCREEN_UPDATE_INTERVAL_MS ticks so the
    // first-turn publisher gets a chance to emit the projected working.
    const busyStartTrigger = join(root, 'busy-start');
    const clearTrigger = join(root, 'clear-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
${FAKE_PI_SUBMIT_READY_EMIT}
const fs = require('node:fs');
const busyStart = ${JSON.stringify(busyStartTrigger)};
const clearTrigger = ${JSON.stringify(clearTrigger)};
// The Working frame is phase-driven (opened via busyStart), not emitted at
// startup: the submit-ready OSC proof above is processed first and its
// rejected ready edge runs idleDetector.reset(), which cancels the quiescence
// timer armed by a frame coalesced into the same PTY read. Opening the frame
// after the test observes that barrier arms the 700ms screen-idle timer after
// the reset, so the busy-marker deferral is deterministic under load (#4376).
const paintBusy = setInterval(() => {
  if (!fs.existsSync(busyStart)) return;
  clearInterval(paintBusy);
  process.stdout.write('Working...\\n');
  const clearBusy = setInterval(() => {
    if (!fs.existsSync(clearTrigger)) return;
    clearInterval(clearBusy);
    process.stdout.write('\\x1b[2J\\x1b[HDone after transcript final\\n');
  }, 25);
}, 25);
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
      sessionContract,
      sessionCommand: { version: 2, execution },
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
    appendFileSync(transcriptPath, piTranscriptRecord('user', 'hello from argv'));
    // Open the phase-gated busy frame so the viewport carries the realistic
    // Working marker while the first-turn publisher fires its projected working.
    writeFileSync(busyStartTrigger, '');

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
    // Wait for the IPC message to be delivered and ingested: the publisher log
    // can appear before the ordered message handler has pushed the admission
    // under load (CI #6134 run 51565285767 attempt 1 bun 1/12, got []).
    await waitForMessage(child, messages, 'turn_execution_started', logs);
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
  }, CASE_TIMEOUT_MS);

  it('re-arms a startup-window false idle until the argv-baked Pi first turn visibly starts', async () => {
    // Pi's TUI paints its input box seconds before the CLI begins consuming
    // the argv prompt (extension/model loading). In that startup window the
    // screen shows no Working... and the transcript has no user record, so a
    // quiescence idle means "not started yet" — it must be re-armed (no
    // prompt_ready, no working→idle seed) and the card must stay 工作中. Once
    // the transcript user record lands, a mid-turn quiescence idle is
    // suppressed by the structured lifecycle gate, and the transcript final
    // then drives the real ready edge.
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-startup-gap-'));
    tempDirs.add(root);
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
${FAKE_PI_SUBMIT_READY_EMIT}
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
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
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
  }, CASE_TIMEOUT_MS);

  it('delivers a message queued during startup even when every ready heuristic is lifecycle-blocked', async () => {
    // The terminate-gap deadlock: the argv first turn is transcript-started
    // but never gets a terminal record. A follow-up message arriving while
    // awaitingFirstPrompt is still true skips handleMessage's type-ahead write
    // and queues, relying on markPromptReady()'s tail flush — but the
    // lifecycle gate rejects every ready heuristic (quiescence idle, the
    // queued-message busy probe, the 15s first-prompt timeout all funnel into
    // the same rejected markPromptReady()). Without the rejected-ready
    // re-kick the message sits in pendingMessages forever and the card pins
    // at 工作中. The re-kick must deliver it via Pi's type-ahead while the
    // turn correctly stays non-ready.
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-queued-deadlock-'));
    tempDirs.add(root);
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
${FAKE_PI_SUBMIT_READY_EMIT}
process.stdout.write('┌─ pi ──────────┐\\n│ ❯ type here   │\\n└───────────────┘\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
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
  }, CASE_TIMEOUT_MS);

  it('holds a startup-queued message until turn-start evidence appears, then delivers via type-ahead', async () => {
    // Startup input safety: before ANY turn-start evidence (no busy marker on
    // the PTY stream, no transcript user record) the TUI may still be loading
    // extensions/models, so a type-ahead paste could be dropped or land in a
    // half-drawn screen. The evidence-gate rejection must therefore NOT
    // re-kick flushPending() — the queued message stays queued through the
    // gate's false-idle rejections. Once the transcript user record lands
    // (evidence + started turn), the next lifecycle-rejected ready edge
    // delivers it via Pi's type-ahead.
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-startup-hold-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const cliSessionId = 'deadbeef-1234-4678-9abc-def01234567c';
    const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
    mkdirSync(piSessionsDir, { recursive: true });
    const transcriptPath = join(piSessionsDir, `20260810120000_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, '');

    // Input box at spawn, then one later output burst so a quiescence edge can
    // re-drive markPromptReady() after the user record lands.
    const streamTrigger = join(root, 'emit-stream');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
${FAKE_PI_SUBMIT_READY_EMIT}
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
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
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
  }, CASE_TIMEOUT_MS);

  it('delivers a startup-queued message when turn-start evidence lands after every probe and timeout died', async () => {
    // The slow-evidence deadlock: the transcript user record lands only AFTER
    // the 15s first-prompt timeout (whose probe fired a rejected
    // markPromptReady() and stopped), with a permanently silent PTY (no
    // quiescence edge will ever come) and the 90s fail-open standing down on
    // evidenceSeen. The evidence latch itself must act as the delivery
    // driver — without it the queued second message needs a third message or
    // fresh PTY output to unlock.
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-slow-evidence-'));
    tempDirs.add(root);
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
${FAKE_PI_SUBMIT_READY_EMIT}
process.stdout.write('┌─ pi ──────────┐\\n│ ❯ type here   │\\n└───────────────┘\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakePi, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    await waitForLog(child, logs, 'Codex bridge fresh-empty:', WORKER_BOOT_TIMEOUT_MS);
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
  }, CASE_TIMEOUT_MS);

  it('never lets an idle escape between the two working edges on a Grok-class first turn', async () => {
    // Grok arms spawnArgvInitialPromptBusy (argv-baked prompt +
    // reliableTurnTerminal): its FIRST ready edge is pre-execution — the argv-baked
    // first prompt is still running. markPromptReady() would otherwise publish a
    // generic snapshot (projected idle, since isPromptReady was just set true)
    // BEFORE the busy arm re-publishes working. Combined with the first-turn
    // publisher's working, the daemon would see working→idle and fire
    // finishTurnReactions() — a premature DONE mid-turn. This regression asserts the
    // fix: after the first working, no idle may reach the daemon before the busy arm.
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-grok-first-turn-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const ds: any = {
      session: { sessionId: 'sid-worker-grok-first-turn', status: 'active', cliId: 'grok', workerGeneration: 1 },
      initConfig: { cliId: 'grok', backendType: 'tmux' },
      larkAppId: 'app_test', workerGeneration: 1,
    };
    const store = new SessionContractStore(root, 'app_test');
    contractStores.add(store);
    const controller = new SessionController(ds, store);
    const sessionContract = controller.bindWorker(1);
    const execution = controller.admitInput('om_turn');
    let delayedAssignment: Extract<DaemonToWorker, { type: 'runtime_contract_assigned' }> | undefined;
    const admissions: Array<{ type: string; kind: string; reason?: string }> = [];

    // Fake Grok: emit output for ~4s (so the 2s first-turn publisher tick fires and
    // sends the projected working while awaitingFirstPrompt), WITHOUT ever rendering
    // Grok's busy marker (`Waiting for response…` / `Ctrl+c:cancel`) — otherwise the
    // screen-idle busy guard would defer readiness and markPromptReady()'s seed
    // (the code under test) would never run. Then go quiet so the idle detector
    // drives markPromptReady() (the ready-gate preflight fails without an installed
    // SessionStart hook, so readiness falls to the idle path — no session_ready IPC
    // needed). The composer `❯` renders idle-looking; the busy arm is what keeps the
    // turn `working`, exactly the pre-execution SessionStart shape.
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
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
      sessionContract,
      sessionCommand: { version: 2, execution },
    } satisfies DaemonToWorker);

    // The first-turn publisher emits the projected working before any ready edge.
    // This is the case's first synchronization point (no bridge wait ahead of
    // it), so its budget covers the cold worker chain like the bridge waits.
    await waitForLog(child, logs, 'Argv-baked first prompt in flight — publishing projected working', WORKER_BOOT_TIMEOUT_MS);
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
    // the publisher's working, then the arm's working — and crucially NO idle in
    // between (that idle is what fired the premature DONE / the 工作中→等待输入→工作中
    // flicker).
    const statuses = messages
      .filter((m): m is Extract<WorkerToDaemon, { type: 'screen_update' }> => m.type === 'screen_update')
      .map(m => m.status);
    expect(statuses.length, JSON.stringify(messages)).toBeGreaterThanOrEqual(1);
    expect(statuses.includes('working'), JSON.stringify(messages)).toBe(true);
    expect(statuses.includes('idle'), JSON.stringify(messages)).toBe(false);
  }, CASE_TIMEOUT_MS);

  it.skipIf(!tmuxAvailable)('keeps an adopted Pi pane working until its viewport loses Working...', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-adopt-busy-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    // The test, not a clock started at pane creation, moves the fake Pi
    // between phases. Under CI load the worker can take longer to attach than
    // any fixed busy window (5s on 2026-10-24); a pane that already settled
    // before attach never emits output again, so no idle edge ever arrives.
    // Printing Working... only after attach also makes it arrive as pane
    // output, so quiescence really fires while the viewport shows it. It goes
    // on the bottom row, where Pi draws it above its editor: the busy guard
    // only reads the tail of the viewport.
    const startBusy = join(root, 'start-busy');
    const finishBusy = join(root, 'finish-busy');
    const fakePi = join(root, 'fake-pi');
    writeFileSync(fakePi, `#!/usr/bin/env node
${FAKE_PI_SUBMIT_READY_EMIT}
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
    tmuxSessions.add(tmuxSession);
    execFileSync('tmux', ['new-session', '-d', '-s', tmuxSession, fakePi]);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-pi-adopt-busy',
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

    await waitForLog(child, logs, 'Adopt mode (tmux): observing', WORKER_BOOT_TIMEOUT_MS);
    writeFileSync(startBusy, '');

    // Quiescence fires while Working... is on screen: the adopt idle exit must
    // defer, and the busy probe that takes over must keep deferring for as long
    // as the marker stays (one scaled probe interval is 0.9s).
    await waitForLog(child, logs, 'adopt-idle: authoritative viewport still shows busy marker; deferring prompt ready');
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1_500));
    expect(messages.some(message => message.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);

    writeFileSync(finishBusy, '');
    await waitForPromptReady(child, messages, logs);
  }, CASE_TIMEOUT_MS);

  it.skipIf(!tmuxAvailable)('publishes the adopted tmux pane CLI pid and start identity before prompt_ready', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-adopt-attest-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    const fakeCli = join(root, 'fake-cli');
    writeFileSync(fakeCli, `#!/usr/bin/env node
process.stdout.write('ready\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeCli, 0o755);

    const tmuxSession = `botmux-adopt-attest-${process.pid}-${Date.now()}`;
    tmuxSessions.add(tmuxSession);
    execFileSync('tmux', ['new-session', '-d', '-s', tmuxSession, fakeCli]);
    const panePid = Number(
      execFileSync('tmux', ['list-panes', '-t', tmuxSession, '-F', '#{pane_pid}']).toString().trim().split('\n')[0],
    );
    expect(Number.isInteger(panePid) && panePid > 1).toBe(true);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
      ...process.env,
      HOME: root,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-worker-adopt-attest',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    });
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
  }, CASE_TIMEOUT_MS);

  it('forces the synthetic working seed before classifying a limited settle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-argv-reaction-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });

    // A single rate-limit render followed by quiescence reaches the natural
    // argv first-turn completion path in ~3s. The worker must emit raw working
    // first, then classify the real idle settle as limited. If the synthetic
    // tick is classified too, both updates collapse to limited and card-off
    // GoGoGo never sees the busy edge required to flip DONE.
    const fakeMtr = join(root, 'fake-mtr');
    writeFileSync(fakeMtr, `#!/usr/bin/env node
process.stdout.write('Rate limit exceeded. Try again at 10:36 PM.\\n');
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeMtr, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnCompiledWorker({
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
      backendType: 'tmux',
      prompt: 'hello from argv',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
    } satisfies DaemonToWorker);

    // Transpiling and booting the worker is host-load dependent; it must not
    // consume the 10s behaviour window that proves the fake CLI publishes the
    // expected working -> limited transition. Keep the post-spawn budget
    // strict so a real status-pipeline regression still fails quickly.
    await waitForLog(child, logs, 'Spawning fresh CLI:', WORKER_BOOT_TIMEOUT_MS);
    const updates = await waitForScreenUpdates(child, messages, 2, logs);
    expect(updates.slice(0, 2).map(message => message.status)).toEqual([
      'working',
      'limited',
    ]);
    expect(updates[0]?.usageLimit).toBeUndefined();
    expect(updates[1]?.usageLimit?.limited).toBe(true);
  }, CASE_TIMEOUT_MS);
});
