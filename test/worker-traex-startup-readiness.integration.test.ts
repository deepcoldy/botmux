import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { cleanupPrivateTmuxRoot } from './helpers/private-tmux-cleanup.js';
import { workerTestModules, useWorkerTestModulesCleanup, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './helpers/worker-test-modules.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { preferredManagedTmuxSocket, tmuxSocketArgs } from '../src/adapters/backend/tmux-socket.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { traexRestoredComposerReady } from '../src/adapters/cli/traex-footer.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { WebSocket } from './helpers/node-ws.js';

// 0.211.1 uses cursor-positioned redraws: the rendered prompt starts a row,
// while stripped PTY bytes concatenate it with the preceding horizontal rule.
const COMPOSER = [
  '──────────────────────────────────────────────────────────',
  '❯ Use /skills to list available skills',
  '──────────────────────────────────────────────────────────',
  '  GPT-6-Astra xhigh · ~ · Context —',
  '  ☢ Full Access (shift+tab to cycle) · ? for shortcuts · ← for agents',
];
function redraw(rows: string[]): string {
  return '\x1b[2J\x1b[H' + rows.map((row, index) => `\x1b[${index + 1};1H${row}`).join('');
}

// per-bot-home: TRAE_HOME comes only from the bot's env (the worker's own env
// has none), so the submit receipt is only visible if the worker follows it.
type Scenario = 'fresh' | 'resume' | 'loaded-banner' | 'blocked-screens' | 'hostile-first' | 'hostile-dialog' | 'per-bot-home' | 'repository-notice' | 'resumed-repository-notice' | 'resumed-repository-notice-held-idle' | 'native-viewport' | 'native-viewport-loading' | 'native-viewport-race' | 'native-viewport-retry' | 'session-lock' | 'shortcut-only-footer' | 'bare-hint-two-row-footer' | 'truncated-cwd-footer' | 'warning-hint-footer' | 'initialized-single-hint-fresh' | 'initialized-single-hint-resume' | 'provisional-thread-start' | 'provisional-thread-resume' | 'web-protocol-replies' | 'web-protocol-missing-resume' | 'web-color-query-heartbeat';

beforeAll(() => {
  workerTestModules({ forceSource: !!process.env.BOTMUX_TEST_WORKER_BINARY });
}, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);
useWorkerTestModulesCleanup();
const activeCleanups = new Set<() => Promise<void>>();
afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of [...activeCleanups]) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
}, 120_000);
const tmuxAvailable = probeTmuxFunctional().ok;
for (const backendType of process.env.BOTMUX_TEST_WORKER_BINARY ? ['tmux'] as const : ['pty', 'tmux'] as const) {
  for (const mode of ['fresh', 'resume', 'loaded-banner', 'blocked-screens', 'hostile-first', 'hostile-dialog', 'per-bot-home', 'repository-notice', 'resumed-repository-notice', 'resumed-repository-notice-held-idle', 'native-viewport', 'native-viewport-loading', 'native-viewport-race', 'native-viewport-retry', 'session-lock', 'shortcut-only-footer', 'bare-hint-two-row-footer', 'truncated-cwd-footer', 'warning-hint-footer', 'initialized-single-hint-fresh', 'initialized-single-hint-resume', 'provisional-thread-start', 'provisional-thread-resume', 'web-protocol-replies', 'web-protocol-missing-resume', 'web-color-query-heartbeat'] as const) {
    if (mode.startsWith('native-viewport') && backendType !== 'tmux') continue;
    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
      `TraeX ${backendType} ${mode}: admits a quiet cursor-painted composer and submits the first input once`,
      () => runScenario(backendType, mode),
      mode === 'session-lock' ? 120_000 : 65_000,
    );
  }
}

async function runScenario(backendType: 'pty' | 'tmux', mode: Scenario): Promise<void> {
  const modules = workerTestModules({ forceSource: !!process.env.BOTMUX_TEST_WORKER_BINARY });
  const root = mkdtempSync('/tmp/bmx-traex-startup-');
  const sessionId = randomUUID();
  const nativeId = randomUUID();
  const dataDir = join(root, 'data');
  const traeHome = mode === 'per-bot-home' ? join(root, 'bot-trae') : join(root, '.trae');
  const sessionsDir = join(traeHome, 'cli', 'sessions', '2026', '10', '23');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const rollout = join(sessionsDir, `rollout-2026-10-23T00-00-00-${nativeId}.jsonl`);
  const history = join(traeHome, 'cli', 'history.jsonl');
  const frameFile = join(root, 'frame.json');
  const seenFile = join(root, 'seen');
  const inputFile = join(root, 'input');
  const confirmFile = join(root, 'confirm');
  const pidFile = join(root, 'pid');
  const captureStarted = join(root, 'capture-started');
  const captureReleased = join(root, 'capture-released');
  const idleHeld = join(root, 'idle-held');
  const startupVetoed = join(root, 'startup-vetoed');
  const threadReady = join(root, 'thread-ready');
  const fakeCli = join(root, 'traex');
  const nativeViewport = mode.startsWith('native-viewport');
  const heldIdle = mode === 'resumed-repository-notice-held-idle';
  const initializedSingleHint = mode === 'initialized-single-hint-fresh' || mode === 'initialized-single-hint-resume';
  // provisional-thread-resume replays the recorded 0.216.0 cold resume: the
  // resumed TUI paints the shortcut-only composer, reports idle on it, and
  // only a later redraw with the model/context row can submit.
  const coldResume = mode === 'provisional-thread-resume' || mode === 'initialized-single-hint-resume';
  const provisionalThread = mode === 'provisional-thread-start' || mode === 'provisional-thread-resume';
  const idleReported = join(root, 'idle-reported');
  const recordedFrame = (name: string) => readFileSync(
    resolve(`test/fixtures/traex-cold-resume/0.216.0-resume-${name}.txt`), 'utf8').trimEnd().split('\n');
  const webProtocol = mode.startsWith('web-');
  let web: WebSocket | undefined;
  let replyTimer: ReturnType<typeof setInterval> | undefined;
  let nextFrame = 0;
  function paint(rows: string[]): number {
    const id = ++nextFrame;
    writeFileSync(`${frameFile}.tmp`, JSON.stringify({ id, bytes: redraw(rows) }));
    renameSync(`${frameFile}.tmp`, frameFile);
    return id;
  }
  const initial = mode === 'session-lock'
    ? readFileSync(resolve('test/fixtures/stuck-pages/traex-0.213.1-session-lock.txt'), 'utf8').trimEnd().split('\n')
    : initializedSingleHint
    ? ['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '  /tmp/repo', '',
        '  Good afternoon, user', '',
        coldResume ? '  ▍ earlier native request' : '  Tip: Use /fork to branch the current chat into a new thread.', '',
        ...COMPOSER.slice(0, 3).map(row => row.replace('Use /skills to list available skills', 'Ask TRAE CLI to do anything')),
        '  ? for shortcuts']
    : mode === 'provisional-thread-resume'
    ? recordedFrame('provisional')
    : nativeViewport
    ? COMPOSER.map(row => mode === 'native-viewport-loading' ? row.replace('GPT-6-Astra xhigh', 'loading') : row)
    : mode.startsWith('resumed-repository-notice')
    ? ['■ Conversation interrupted - use /feedback if something went wrong', '',
        ...COMPOSER.slice(0, 3).map(row => row.replace('Use /skills to list available skills', 'Write tests for @filename')),
        '  无法访问 Git 仓库 `git@example.invalid`，请确认该仓库权限或地址。']
    : mode === 'repository-notice'
    ? ['  █ ◆ ◆ █  TRAE CLI (v0.212.1)', '  ~/projects', '  permissions: YOLO mode',
        ...COMPOSER.slice(0, 3).map(row => row.replace('Use /skills to list available skills', 'Ask TRAE CLI to do anything')),
        '  无法访问 Git 仓库 `git@example.invalid`，请确认该仓库权限或地址。']
    : mode === 'hostile-first'
    ? COMPOSER.map(row => row.replace('GPT-6-Astra xhigh', 'loading'))
    : mode === 'hostile-dialog'
      ? ['Sign in to TraeCode CLI', '❯ 1. Sign in with browser', ...COMPOSER.slice(2)]
      : mode === 'blocked-screens'
    ? ['│ model: loading /model to change │', '│ directory: /tmp │', ...COMPOSER]
    : mode === 'loaded-banner'
      ? ['│ model: GPT-6-Astra xhigh /model to change │', '│ directory: /tmp/loading │',
        ...COMPOSER.map(row => row.replace(' · ~ · ', ' · /tmp/loading · '))]
      : mode === 'shortcut-only-footer' || provisionalThread || webProtocol
        // TraeX 0.214.1 cold start: empty composer plus a bare shortcut hint,
        // with no model/context footer until the model list fetch resolves.
        ? ['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '  /tmp/repo', '  permissions: YOLO mode',
          ...COMPOSER.slice(0, 3).map(row => row.replace('Use /skills to list available skills', 'Ask TRAE CLI to do anything')),
          '  ? for shortcuts']
        : mode === 'bare-hint-two-row-footer'
          // approval_policy=never or a custom permission profile suppresses
          // the standard permission label: the context row stays, but the
          // second footer row is only the native shortcut hint.
          ? ['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '  /tmp/repo',
            ...COMPOSER.slice(0, 3).map(row => row.replace('Use /skills to list available skills', 'Ask TRAE CLI to do anything')),
            '  GPT-6-Astra xhigh · /tmp/repo · Context —',
            '  ? for shortcuts']
          : mode === 'truncated-cwd-footer'
            // A cwd wider than the pane truncates the model/context row with
            // U+2026 before the Context cell renders.
            ? ['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '  /tmp/repo',
              ...COMPOSER.slice(0, 3).map(row => row.replace('Use /skills to list available skills', 'Ask TRAE CLI to do anything')),
              '  GPT-6-Astra xhigh · /tmp/repo/very-long-directory-name-component-0123456789/very-long-directory-name-compo…',
              '  ? for shortcuts']
            : mode === 'warning-hint-footer'
              // A startup diagnostic warning is right-aligned on the bare
              // hint row (`⚠ N warning(s) · f2 to view`); it is a notice and
              // must not block first-prompt admission.
              ? ['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '  /tmp/repo',
                ...COMPOSER.slice(0, 3).map(row => row.replace('Use /skills to list available skills', 'Ask TRAE CLI to do anything')),
                '  GPT-6-Astra xhigh · /tmp/repo · Context —',
                '  ? for shortcuts' + ' '.repeat(80) + '⚠ 1 warning · f2 to view']
              : ['TraeCode CLI (v0.211.1)', '', ...COMPOSER];
  // #2247 later taught the byte-stream readyPattern the same cursor-painted
  // shape: the stripped redraw now matches through the preceding rule, so
  // recognition no longer depends on the viewport poller. The same rule arm
  // also matches the loading-cell hostile frame below, so first-prompt
  // admission additionally requires the adapter's rendered-viewport composer
  // predicate (a gate on the ready edge); the viewport poller re-drives that
  // edge once the initialized composer renders.
  const pattern = createTraexAdapter('/bin/true').readyPattern!;
  expect(pattern.test(redraw(COMPOSER).replace(/\x1b\[[0-9;]*[A-Za-z]/g, ''))).toBe(true);
  expect(pattern.test(COMPOSER.join('\n'))).toBe(true);
  paint(initial);
  writeFileSync(history, '');
  writeFileSync(fakeCli, `#!/usr/bin/env node
const fs = require('node:fs');
const fd = fs.openSync(${JSON.stringify(rollout)}, 'a');
fs.writeSync(fd, JSON.stringify({type:'session_meta', payload:{id:${JSON.stringify(nativeId)}, cwd:process.cwd()}})+'\\n');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdin.setRawMode(true);
process.stdout.write('\\x1b[?2004h');
let lastFrame = 0, input = '', receipt = false, text = '', reportedReady = false;
function paint() {
  const frame = JSON.parse(fs.readFileSync(${JSON.stringify(frameFile)}, 'utf8'));
  if (frame.id === lastFrame) return;
  lastFrame = frame.id;
  // The real pane gets a complete frame. The worker bootstrap below loses
  // those bytes, as a pipe-pane subscription can when the first draw precedes
  // attachment. Only the later, partial composer repaint reaches its renderer.
  process.stdout.write(${JSON.stringify(nativeViewport)}
    ? '\\x1b]0;fixture-full-frame\\x07' + frame.bytes
      + '\\x1b]0;fixture-partial-frame\\x07' + ${JSON.stringify(redraw(COMPOSER.slice(0, 3)).replace('\x1b[2J\x1b[H', ''))}
    : frame.bytes);
  fs.writeFileSync(${JSON.stringify(seenFile)}, String(frame.id));
}
paint();
// tmux pipe-pane may subscribe after the first draw. Repaint during boot;
// after 450ms the fixture stays silent, so later redraws cannot rescue readySeen.
for (const delay of [100, 250, 450]) setTimeout(() => { lastFrame = 0; paint(); }, delay);
// Real TRAE with an attached xterm viewer emits this non-rendering query
// every second. Input-only response fixtures do not exercise the output-side
// quiescence starvation: keep queries active across the resolved composer.
if (${JSON.stringify(mode === 'web-color-query-heartbeat')}) {
  setInterval(() => process.stdout.write('\\x1b]11;?\\x1b\\\\'), 150);
}
// A standalone worker cannot import the source observer below. Its fixture
// instead completes a native initialization stage after the quiescence window;
// the parent observes that event or early bytes, then releases thread readiness.
if (${JSON.stringify(provisionalThread && !!process.env.BOTMUX_TEST_WORKER_BINARY)}) {
  setTimeout(() => fs.writeFileSync(${JSON.stringify(startupVetoed)}, 'initialization stage completed'), 3_500);
}
process.stdin.on('data', chunk => {
  fs.appendFileSync(${JSON.stringify(inputFile)}, chunk);
  input += chunk.toString();
  const match = input.match(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~/);
  if (match && /[\\r\\n]/.test(input.slice(match.index + match[0].length))) text = match[1];
});
setInterval(() => {
  paint();
  if (${JSON.stringify(provisionalThread || webProtocol || initializedSingleHint)} && !reportedReady && fs.existsSync(${JSON.stringify(threadReady)})) {
    reportedReady = true;
    process.stdout.write('\\x1b]7501;state=idle:app=traex\\x07');
    fs.writeFileSync(${JSON.stringify(idleReported)}, 'idle');
  }
  if (!receipt && text && fs.existsSync(${JSON.stringify(confirmFile)})) {
    receipt = true;
    fs.appendFileSync(${JSON.stringify(history)}, JSON.stringify({session_id:${JSON.stringify(nativeId)}, text, ts:Date.now()/1000})+'\\n');
    fs.writeSync(fd, JSON.stringify({type:'event_msg', payload:{type:'user_message', message:text, images:[], local_images:[]}})+'\\n');
  }
}, 25);
`);
  chmodSync(fakeCli, 0o755);
  const env = privateTmuxEnv(root, {
    HOME: root, ...(mode === 'per-bot-home' ? {} : { TRAE_HOME: traeHome }), SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId,
    CLI_EXTRA_ARGS: '', LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test',
  });
  // Keep the inherited test fences, not the invoking bot's plugin/identity/
  // wrapper capabilities. The fixture owns only its disposable native home.
  // BOTMUX_TMUX_SERVER_LOG is the tmux-fence reaper registry: its name has no
  // TEST/FENCE substring, so the generic filter below would otherwise strip it
  // and make cleanupPrivateTmuxRoot's settled reconciliation bypass (the CI
  // shard3 inspection_unknown false-red root cause, run 46811771183).
  for (const key of Object.keys(env)) {
    if (key.startsWith('BOTMUX_') && key !== 'BOTMUX_SESSION_ID'
      && key !== 'BOTMUX_FENCED_RUN' && key !== 'BOTMUX_TMUX_SERVER_LOG'
      && !key.includes('TEST') && !key.includes('FENCE')) delete env[key];
  }
  env.BOTMUX_WRAPPER_BIN = join(root, 'wrapper-bin');
  // Compress quiescence (2s -> 600ms), spinner guard (3s -> 900ms) and fast
  // viewport polling (1s -> 300ms) uniformly while preserving every gate order.
  env.BOTMUX_TIME_SCALE = '0.25';
  env.BOTMUX_TEST_IDLE_QUIESCENCE_MS = '600';
  env.BOTMUX_TEST_IDLE_SPINNER_GUARD_MS = '900';
  env.BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS = '300';
  env.BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS = '800';
  env.BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS = '500';
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let workerScript = join(root, `worker-bootstrap.${modules.scriptExtension}`);
  const preload = `
await import(${JSON.stringify(modules.path('worker-ipc-preload.ts'))});
`;
  writeFileSync(workerScript, `
(async () => {
${preload}
await import(${JSON.stringify(modules.path('worker.ts'))});
process.send?.({ type: 'worker_ipc_ready' });
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
  if (nativeViewport || heldIdle || provisionalThread) {
    workerScript = join(root, `worker-native-viewport.${modules.scriptExtension}`);
    writeFileSync(workerScript, `
(async () => {
${preload}
const { TmuxPipeBackend } = await import(${JSON.stringify(modules.path('adapters/backend/tmux-pipe-backend.ts'))});
const originalOnData = TmuxPipeBackend.prototype.onData;
TmuxPipeBackend.prototype.onData = function (callback) {
  let pending = '', dropping = false;
  originalOnData.call(this, data => {
    pending += data;
    while (pending) {
      const marker = dropping ? '\\x1b]0;fixture-partial-frame\\x07' : '\\x1b]0;fixture-full-frame\\x07';
      const index = pending.indexOf(marker);
      if (index >= 0) {
        if (!dropping && index) callback(pending.slice(0, index));
        pending = pending.slice(index + marker.length);
        dropping = !dropping;
        continue;
      }
      let keep = 0;
      for (let size = 1; size < marker.length; size++) {
        if (pending.endsWith(marker.slice(0, size))) keep = size;
      }
      if (!dropping) callback(pending.slice(0, pending.length - keep));
      pending = keep ? pending.slice(-keep) : '';
      break;
    }
  });
};
const fs = await import('node:fs');
if (${JSON.stringify(provisionalThread)}) {
  const { IdleDetector } = await import(${JSON.stringify(modules.path('utils/idle-detector.ts'))});
  const originalOnIdle = IdleDetector.prototype.onIdle;
  const originalReset = IdleDetector.prototype.reset;
  let idleEdgeObserved = false;
  IdleDetector.prototype.onIdle = function (callback) {
    return originalOnIdle.call(this, source => {
      idleEdgeObserved = true;
      return callback(source);
    });
  };
  IdleDetector.prototype.reset = function (options) {
    // Observe the real callback's veto, not log text or a fixed sleep. Removing
    // the guard instead produces actual input bytes and makes the test fail.
    if (idleEdgeObserved && !options?.inputCycle) fs.writeFileSync(${JSON.stringify(startupVetoed)}, 'veto');
    idleEdgeObserved = false;
    return originalReset.call(this, options);
  };
}
if (${JSON.stringify(heldIdle)}) {
  const { IdleDetector } = await import(${JSON.stringify(modules.path('utils/idle-detector.ts'))});
  const originalOnIdle = IdleDetector.prototype.onIdle;
  IdleDetector.prototype.onIdle = function (callback) {
    let held = false;
    originalOnIdle.call(this, source => {
      if (!held) {
        held = true;
        fs.writeFileSync(${JSON.stringify(idleHeld)}, 'first idle not admitted');
        return;
      }
      callback(source);
    });
  };
}
const originalCapture = TmuxPipeBackend.prototype.captureViewportAsync;
let capturedOnce = false;
TmuxPipeBackend.prototype.captureViewportAsync = async function () {
  if (${JSON.stringify(mode === 'native-viewport-retry')} && !capturedOnce) {
    capturedOnce = true;
    throw new Error('temporary capture failure');
  }
  const screen = await originalCapture.call(this);
  if (${JSON.stringify(mode === 'native-viewport-race')} && !capturedOnce) {
    capturedOnce = true;
    fs.writeFileSync(${JSON.stringify(captureStarted)}, 'captured');
    while (!fs.existsSync(${JSON.stringify(captureReleased)})) {
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
  }
  return screen;
};
await import(${JSON.stringify(modules.path('worker.ts'))});
process.send?.({ type: 'worker_ipc_ready' });
})().catch(error => { console.error(error); process.exitCode = 1; });
`);
  }
  let child: ChildProcess | undefined;
  async function waitFor(predicate: () => boolean, description: string, timeoutMs = 12_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= until || child?.exitCode != null) {
        const received = existsSync(inputFile) ? readFileSync(inputFile, 'utf8').slice(-4096) : '';
        const events = messages.map(message => ({ type: message.type,
          ...('reason' in message ? { reason: message.reason } : {}) }));
        throw new Error(`${description}\n${logs.join('')}\nreceived=${JSON.stringify(received)}\nevents=${JSON.stringify(events)}`);
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
  }
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    activeCleanups.delete(cleanup);
    if (replyTimer) clearInterval(replyTimer);
    web?.terminate();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>(resolveExit => child!.once('exit', () => resolveExit()));
      child.kill('SIGKILL');
      await Promise.race([exited, new Promise(resolveWait => setTimeout(resolveWait, 2_000))]);
    }
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    if (backendType === 'tmux') {
      // Pass the fence registry explicitly from the TEST process env: the
      // scenario env above is filtered for fixture isolation, and the reaper's
      // settled/reconcile path needs the registry root to clear transient
      // inspection_unknown via socket probes.
      const fenceRegistryRoot = process.env.BOTMUX_TMUX_SERVER_LOG
        ? dirname(process.env.BOTMUX_TMUX_SERVER_LOG)
        : undefined;
      const tmuxErrors = cleanupPrivateTmuxRoot(root, env, [preferredManagedTmuxSocket(env) ?? 'default', 'default'], {
        registryRoot: fenceRegistryRoot,
      });
      if (tmuxErrors.length) throw new Error(tmuxErrors.join('\n'));
    } else {
      rmSync(root, { recursive: true, force: true });
    }
  };
  activeCleanups.add(cleanup);
  try {
    const options = { cwd: resolve('.'), env, serialization: 'json' as const, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] as any };
    child = process.env.BOTMUX_TEST_WORKER_BINARY
      ? spawn(process.env.BOTMUX_TEST_WORKER_BINARY, ['__worker'], options)
      : modules.spawn(workerScript, [], options);
    child.on('message', message => messages.push(message as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    // Source fixtures ACK after the full handler is installed, so cold tsx
    // imports do not consume the CLI's first-frame window. Standalone mode
    // uses its real preload ACK; only its harmless bootstrap probes repeat.
    const bootstrapDeadline = Date.now() + 30_000;
    while (!messages.some(message => message.type === 'worker_ipc_ready')) {
      if (Date.now() >= bootstrapDeadline || child.exitCode != null) throw new Error(`worker IPC bootstrap\n${logs.join('')}`);
      if (process.env.BOTMUX_TEST_WORKER_BINARY) {
        child.send({ type: 'worker_ipc_probe' } satisfies DaemonToWorker);
      }
      await new Promise(resolveWait => setTimeout(resolveWait, 50));
    }
    child.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_test',
      workingDir: dataDir, cliId: 'traex', cliPathOverride: fakeCli, backendType,
      ...(provisionalThread || webProtocol || initializedSingleHint ? { cliVersion: coldResume ? '0.216.0' : '0.214.1' } : {}),
      ...(coldResume ? { resume: true, cliSessionId: nativeId } : {}),
      ...(mode === 'web-protocol-missing-resume' ? { resume: true } : {}),
      ...(mode === 'resume' || mode === 'session-lock' || mode.startsWith('resumed-repository-notice') || nativeViewport ? { resume: true, cliSessionId: nativeId } : {}),
      ...(mode === 'per-bot-home' ? { env: { TRAE_HOME: traeHome } } : {}),
      prompt: 'only-this-traex-startup-input', turnId: 'om_first',
      dispatchAttempt: 1, durablePrimaryInbox: true,
      larkAppId: 'app_test', larkAppSecret: 'test',
    } satisfies DaemonToWorker);
    await waitFor(() => existsSync(seenFile), 'first frame', mode === 'session-lock' ? 60_000 : 12_000);
    if (initializedSingleHint) writeFileSync(threadReady, 'initialized');
    if (webProtocol) {
      await waitFor(() => messages.some(message => message.type === 'ready'), 'writable Web terminal');
      const ready = messages.find(message => message.type === 'ready') as Extract<WorkerToDaemon, { type: 'ready' }>;
      expect(ready.token).toBeTruthy();
      web = new WebSocket(`ws://127.0.0.1:${ready.port}/?token=${encodeURIComponent(ready.token)}`);
      await new Promise<void>((resolveOpen, rejectOpen) => {
        web!.once('open', resolveOpen);
        web!.once('error', rejectOpen);
      });
      const reply = '\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\';
      const sendReply = () => {
        if (web?.readyState === WebSocket.OPEN) web.send(JSON.stringify({ type: 'input', data: reply }));
      };
      sendReply();
      replyTimer = setInterval(sendReply, 150);
      // No keyboard action: the actual writable WS keeps delivering the
      // neutral response while native thread initialization is still pending.
      await new Promise(resolveWait => setTimeout(resolveWait, 1_500));
      const early = existsSync(inputFile) ? readFileSync(inputFile, 'utf8') : '';
      expect(early).toContain(reply);
      expect(early).not.toContain('only-this-traex-startup-input');
      expect(messages.some(message => message.type === 'turn_input_committed')).toBe(false);
      writeFileSync(threadReady, 'initialized');
      paint(['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '', ...COMPOSER]);
    }
    if (provisionalThread) {
      await waitFor(() => existsSync(startupVetoed) || existsSync(inputFile)
        || messages.some(message => message.type === 'prompt_ready'), 'startup admission attempted');
      expect(existsSync(inputFile), logs.join('')).toBe(false);
      expect(messages.some(message => message.type === 'prompt_ready')).toBe(false);
      // The native idle arrives while the hint-only composer is still drawn
      // (recorded on 0.214.1 and 0.216.0 while the model catalog fetch
      // stalls); an Enter there is dropped. Idle alone must not admit.
      writeFileSync(threadReady, 'ready');
      await waitFor(() => existsSync(idleReported), 'native idle on the provisional composer');
      // Past the next scaled quiet-screen/spinner idle edge (~1s), where an
      // idle-trusting admission would write.
      await new Promise(resolveWait => setTimeout(resolveWait, 1_800));
      expect(existsSync(inputFile), logs.join('')).toBe(false);
      expect(messages.some(message => message.type === 'prompt_ready')).toBe(false);
      // The model/context row resolves: the first admission happens now.
      paint(coldResume ? recordedFrame('resolved') : ['  █ ◆ ◆ █  TRAE CLI (v0.214.1)', '', ...COMPOSER]);
    }
    if (mode === 'session-lock') {
      await waitFor(() => messages.some(message => message.type === 'stuck_warning'
        && message.reason === 'input_held' && message.matchedPattern === 'session lock'),
      'session-lock hold card', 25_000);
      expect(existsSync(inputFile), logs.join('')).toBe(false);
      expect(messages.some(message => message.type === 'turn_input_committed')).toBe(false);
      paint(['TraeCode CLI (v0.213.1)', '', ...COMPOSER]);
    }
    if (heldIdle) await waitFor(() => existsSync(idleHeld), 'first idle edge held');
    if (nativeViewport) {
      const pane = execFileSync('tmux', [...tmuxSocketArgs(preferredManagedTmuxSocket(env)),
        'capture-pane', '-p', '-t', `bmx-${sessionId.substring(0, 8)}`], { env, encoding: 'utf8' });
      expect(traexRestoredComposerReady(pane)).toBe(mode !== 'native-viewport-loading');
      if (mode === 'native-viewport-race') {
        await waitFor(() => existsSync(captureStarted), 'native ready capture started');
        const id = paint(COMPOSER.map(row => row.replace('GPT-6-Astra xhigh', 'loading')));
        await waitFor(() => readFileSync(seenFile, 'utf8') === String(id), 'loading repaint after captured ready viewport');
        await new Promise(resolveWait => setTimeout(resolveWait, 200));
        writeFileSync(captureReleased, 'release stale ready capture');
        await new Promise(resolveWait => setTimeout(resolveWait, 1_300));
        expect(existsSync(inputFile), logs.join('')).toBe(false);
        expect(messages.some(message => message.type === 'prompt_ready')).toBe(false);
        paint(COMPOSER);
      }
      if (mode === 'native-viewport-loading') {
        await new Promise(resolveWait => setTimeout(resolveWait, 2_200));
        expect(existsSync(inputFile), logs.join('')).toBe(false);
        expect(messages.some(message => message.type === 'prompt_ready')).toBe(false);
        paint(COMPOSER);
      }
    }
    if (mode === 'hostile-first' || mode === 'hostile-dialog') {
      // No loading banner precedes these frames: only the viewport predicate
      // can reject them after PTY silence and the spinner guard both expire.
      await new Promise(resolveWait => setTimeout(resolveWait, 2_200));
      expect(existsSync(inputFile), initial.join('\n') + '\n' + logs.join('')).toBe(false);
      expect(messages.some(message => message.type === 'prompt_ready')).toBe(false);
      paint(['TraeCode CLI (v0.211.1)', '', ...COMPOSER]);
    }
    if (mode === 'blocked-screens') {
      // Cross the quiet/spinner thresholds on each input owner. Even a visible
      // composer/footer cannot authorize a paste while another surface owns it.
      const blocked = [
        initial,
        COMPOSER.map(row => row.replace('GPT-6-Astra xhigh', 'loading')),
        ['Sign in to TraeCode CLI', '❯ 1. Sign in with browser', ...COMPOSER.slice(2)],
        [...COMPOSER.slice(0, 1), '❯ 1. Pick a model', ...COMPOSER.slice(2)],
        [...COMPOSER.slice(0, 1), '❯ my unsent draft', ...COMPOSER.slice(2)],
        [...COMPOSER.slice(0, 2), '  a wrapped draft continuation', ...COMPOSER.slice(2)],
        ['◆ Working… (3s • esc to interrupt)', ...COMPOSER],
        ['◆ Queued for capacity (30s • esc to interrupt)', ...COMPOSER],
      ];
      for (const frame of blocked) {
        const id = paint(frame);
        await waitFor(() => readFileSync(seenFile, 'utf8') === String(id), 'blocked frame painted');
        await new Promise(resolveWait => setTimeout(resolveWait, 1_200));
        expect(existsSync(inputFile), frame.join('\n') + '\n' + logs.join('')).toBe(false);
        expect(messages.some(message => message.type === 'prompt_ready')).toBe(false);
      }
      paint(['TraeCode CLI (v0.211.1)', '', ...COMPOSER]);
    }
    await waitFor(() => messages.some(message => message.type === 'prompt_ready'), 'first prompt ready before soft timeout');
    let input = '';
    await waitFor(() => {
      if (!existsSync(inputFile)) return false;
      input = readFileSync(inputFile, 'utf8');
      return input.includes('\x1b[201~') && input.includes('\r');
    }, 'first paste and Enter');
    expect(input.match(/only-this-traex-startup-input/g)).toHaveLength(1);
    expect(messages.some(message => message.type === 'turn_input_committed')).toBe(false);
    writeFileSync(confirmFile, 'confirm');
    await waitFor(() => messages.some(message => message.type === 'turn_input_committed' && message.turnId === 'om_first'), 'native submit receipt');
    expect(readFileSync(inputFile, 'utf8').match(/only-this-traex-startup-input/g)).toHaveLength(1);
    expect(logs.join('')).not.toContain('WARN First prompt hard timeout');
  } finally {
    await cleanup();
  }
}
