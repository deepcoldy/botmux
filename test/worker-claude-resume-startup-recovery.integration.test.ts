/**
 * Real-worker lifecycle regression tests for the 2026-12-02 Claude `--resume` +
 * `startupCommands` stuck-message chain:
 *
 *   1. `--resume` with OSC 7501 `state=blocked` lasting past FIRST_PROMPT_TIMEOUT_MS
 *      must NOT falsely mark prompt ready or prematurely type `/effort xhigh`;
 *      once OSC 7501 transitions to `idle`, startup command + user prompt deliver cleanly.
 *   2. When a startup command (`/effort xhigh`) is unconfirmed and parked in the
 *      composer, a late OSC 7501 `state=idle` edge automatically re-drives submit
 *      (bounded), confirms the command, and delivers the held user prompt.
 *   3. When a person manually clears a stuck startup command from the composer,
 *      the hold releases cleanly (skips the unconfirmed startup command with a
 *      user notice) and delivers the held user prompt instead of deadlocking forever.
 *   4. When a single-line startup command ignores bounded submit retries (2/2),
 *      the worker clears its own exact untouched command with Ctrl-U once, verifies
 *      the composer is empty, skips with notice, and delivers the held user prompt.
 *   5. When the command was actually accepted and ran (empty composer plus the
 *      CLI's own working -> idle OSC turn) but its execution record is missing or
 *      unreadable, the worker must not replay the full command (at-most-once for
 *      non-idempotent commands such as /clear or /compact); it waits out the bounded
 *      empty cap, skips with a notice, and delivers the held user prompt.
 */
import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeAll, expect, it } from 'vitest';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { lookupCliDisplayName } from '../src/adapters/cli/display-names.js';
import { sessionReadyHookCommand } from '../src/adapters/hook-command.js';
import { t } from '../src/i18n/index.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { cleanupPrivateTmuxRoot } from './helpers/private-tmux-cleanup.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { killProcessTree } from './helpers/process-tree.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { useWorkerTestModulesCleanup, workerTestModules } from './helpers/worker-test-modules.js';

beforeAll(() => {
  workerTestModules({ forceSource: !!process.env.BOTMUX_TEST_WORKER_BINARY });
}, 120_000);
useWorkerTestModulesCleanup();

const activeCleanups = new Set<() => Promise<void>>();
afterEach(async () => {
  const errors: unknown[] = [];
  for (const cleanup of [...activeCleanups]) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors[0];
});

const tmuxAvailable = probeTmuxFunctional().ok;
const FIRST_PROMPT = 'check the resumed session and reply ok';

interface FakeEvent {
  t: number;
  kind: 'ready' | 'blocked' | 'idle' | 'chunk' | 'paste' | 'swallowed' | 'ctrl_u' | 'manual_clear' | 'submit' | 'osc_turn';
  text?: string;
}

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('2.1.320 (Claude Code)'); process.exit(0); }
const cfg = JSON.parse(fs.readFileSync(__CONFIG__, 'utf8'));
const ev = o => fs.appendFileSync(cfg.events, JSON.stringify({ t: Date.now(), ...o }) + '\\n');
fs.writeFileSync(cfg.pidFile, String(process.pid));
process.stdin.setRawMode(true);
let __fpInFrame = false;
let __fpBuf = '';
function __fpStrip(chunk) {
  __fpBuf += chunk;
  let out = '';
  const OPEN = String.fromCharCode(27) + '[200~';
  const CLOSE = String.fromCharCode(27) + '[201~';
  for (;;) {
    if (__fpInFrame) {
      const ci = __fpBuf.indexOf(CLOSE);
      if (ci < 0) return out;
      out += __fpBuf.slice(0, ci);
      __fpBuf = __fpBuf.slice(ci + CLOSE.length);
      __fpInFrame = false;
      continue;
    }
    const oi = __fpBuf.indexOf(OPEN);
    if (oi < 0) { out += __fpBuf; __fpBuf = ''; return out; }
    out += __fpBuf.slice(0, oi);
    __fpBuf = __fpBuf.slice(oi + OPEN.length);
    __fpInFrame = true;
  }
}
let composer = '';
let swallowsLeft = cfg.swallowCommandEnters || 0;
let emittedWorkingOnSwallow = false;
let releasedBlocked = false;
let emittedLateIdle = false;
let clearedManually = false;
const rule = '─'.repeat(48);
const emitOsc = state => {
  if (!cfg.osc) return;
  process.stdout.write('\\x1b]7501;state=' + state + '\\x1b\\\\');
};
const render = () => {
  process.stdout.write('\\x1b[2J\\x1b[H Fake Claude Code\\r\\n\\r\\n' + rule + '\\r\\n❯ '
    + composer.split('\\n').join('\\r\\n  ') + '\\r\\n' + rule + '\\r\\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\\r\\n');
};
const record = content => {
  fs.mkdirSync(path.dirname(cfg.transcript), { recursive: true });
  fs.appendFileSync(cfg.transcript, JSON.stringify({
    type: 'user',
    timestamp: new Date().toISOString(),
    message: { role: 'user', content },
  }) + '\\n');
};
const submit = () => {
  const text = composer.trim();
  if (!text) return;
  composer = '';
  ev({ kind: 'submit', text });
  const m = /^(\\/[\\w:.-]+)(?:\\s+(.*))?$/.exec(text);
  if (m) {
    // Scenario 5: the command is accepted and runs (composer cleared, own
    // OSC busy -> idle turn) but its <command-name> execution record is
    // missing/unreadable, so confirmation stays false.
    if (!cfg.omitCommandRecord) {
      record('<command-name>' + m[1] + '</command-name>\\n<command-args>' + (m[2] || '') + '</command-args>');
      record('<local-command-stdout>ok</local-command-stdout>');
    }
    if (cfg.commandTurnOsc) {
      ev({ kind: 'osc_turn', text: 'working' });
      emitOsc('working');
      setTimeout(() => {
        ev({ kind: 'osc_turn', text: 'idle' });
        emitOsc('idle');
      }, 500);
    }
  } else {
    record(text);
  }
  render();
};
const onData = buf => {
  let s = __fpStrip(buf.toString('utf8'));
  // Strip OSC 7501 probe reply if any reaches stdin.
  s = s.replace(/\\x1b\\]7501;\\?(?:\\x07|\\x1b\\\\)/g, '');
  if (!s) return;
  ev({ kind: 'chunk', text: s });
  if (s === '\\x15') {
    ev({ kind: 'ctrl_u', text: composer });
    composer = '';
    render();
    return;
  }
  if (s.startsWith('\\r') && composer.endsWith('\\\\')) {
    composer = composer.slice(0, -1) + '\\n';
    s = s.slice(1);
    if (!s) { render(); return; }
  }
  if (s.length > 1 && s.includes('\\r')) {
    composer += s.replace(/\\r/g, '\\n');
    ev({ kind: 'paste', text: s });
    render();
    return;
  }
  if (s === '\\r') {
    if (composer.endsWith('\\\\')) { composer = composer.slice(0, -1) + '\\n'; render(); return; }
    if (composer.trim().startsWith('/') && swallowsLeft > 0) {
      swallowsLeft -= 1;
      ev({ kind: 'swallowed', text: composer });
      if (cfg.oscWorkingOnSwallow && !emittedWorkingOnSwallow) {
        emittedWorkingOnSwallow = true;
        emitOsc('working');
      }
      render();
      return;
    }
    submit();
    return;
  }
  composer += s;
  render();
};
process.stdin.on('data', onData);
if (cfg.startBlocked) {
  // Draw a prompt glyph with no busy footer (reproducing --resume mid-load)
  // while authoritatively reporting OSC 7501 state=blocked.
  render();
  emitOsc('blocked');
  ev({ kind: 'blocked' });
} else {
  render();
  if (cfg.osc) emitOsc('idle');
  ev({ kind: 'ready' });
}
setInterval(() => {
  if (cfg.releaseBlockedFile && !releasedBlocked && fs.existsSync(cfg.releaseBlockedFile)) {
    releasedBlocked = true;
    render();
    emitOsc('idle');
    ev({ kind: 'idle' });
  }
  if (cfg.lateIdleFile && !emittedLateIdle && fs.existsSync(cfg.lateIdleFile)) {
    emittedLateIdle = true;
    emitOsc('idle');
    ev({ kind: 'idle' });
  }
  if (cfg.manualClearFile && !clearedManually && fs.existsSync(cfg.manualClearFile)) {
    clearedManually = true;
    composer = '';
    ev({ kind: 'manual_clear' });
    render();
  }
}, 100);
setInterval(() => {}, 1000);
`;

interface Scenario {
  name: string;
  resume?: boolean;
  osc?: boolean;
  startBlocked?: boolean;
  installSessionStartHook?: boolean;
  swallowCommandEnters?: number;
  oscWorkingOnSwallow?: boolean;
  /** Fake CLI accepts the command but writes no execution record. */
  omitCommandRecord?: boolean;
  /** Fake CLI emits its own OSC working -> idle turn after accepting a slash command. */
  commandTurnOsc?: boolean;
  mode: 'resume-blocked' | 'late-idle-resubmit' | 'manual-clear' | 'exhausted-ctrl-u' | 'executed-record-unreadable';
}

interface ScenarioRun {
  events: FakeEvent[];
  messages: WorkerToDaemon[];
  logs: string;
  transcript: string;
  idleTriggeredAt?: number;
  clearedAt?: number;
}

function matchesLocalizedNotice(message: string, key: 'worker.startup_command_skipped' | 'worker.startup_command_unconfirmed'): boolean {
  const params = { cliName: lookupCliDisplayName('claude-code'), command: '/effort xhigh', secs: 3 };
  return (['zh', 'en'] as const).some(loc => {
    const rendered = t(key, params, loc);
    return key === 'worker.startup_command_skipped'
      ? message === rendered
      : message.includes('/effort xhigh') && (message.includes('尚未确认执行') || message.includes('is not confirmed yet'));
  });
}

async function runScenario(
  scenario: Scenario,
  modules: ReturnType<typeof workerTestModules>,
): Promise<ScenarioRun> {
  const sessionId = randomUUID();
  const botmuxDir = join(homedir(), '.botmux');
  mkdirSync(botmuxDir, { recursive: true, mode: 0o700 });
  chmodSync(botmuxDir, 0o700);
  // Keep root under /tmp so tmux socket sun_path stays well below 108 bytes.
  const root = mkdtempSync(join('/tmp', 'bmx-res-rec-'));
  const dataDir = join(root, 'data');
  const workingDir = join(root, 'work');
  const claudeDir = join(root, 'claude-config');
  mkdirSync(dataDir);
  mkdirSync(workingDir);
  mkdirSync(claudeDir);

  const eventsFile = join(root, 'events.jsonl');
  const pidFile = join(root, 'cli-pid');
  const releaseBlockedFile = join(root, 'release-blocked');
  const lateIdleFile = join(root, 'late-idle');
  const manualClearFile = join(root, 'manual-clear');
  const transcript = claudeJsonlPathForSession(sessionId, workingDir, claudeDir);

  if (scenario.resume) {
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, [
      JSON.stringify({ type: 'user', timestamp: '2026-12-02T10:00:00.000Z', message: { role: 'user', content: 'earlier turn' } }),
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-02T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'earlier reply' }], stop_reason: 'end_turn' } }),
      JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 5000 }),
    ].join('\n') + '\n');
  }
  if (scenario.installSessionStartHook) {
    writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: sessionReadyHookCommand() }] }] },
    }));
  }

  const configFile = join(root, 'fake-claude.json');
  writeFileSync(configFile, JSON.stringify({
    events: eventsFile,
    pidFile,
    transcript,
    osc: scenario.osc === true,
    startBlocked: scenario.startBlocked === true,
    swallowCommandEnters: scenario.swallowCommandEnters ?? 0,
    oscWorkingOnSwallow: scenario.oscWorkingOnSwallow === true,
    omitCommandRecord: scenario.omitCommandRecord === true,
    commandTurnOsc: scenario.commandTurnOsc === true,
    releaseBlockedFile: scenario.mode === 'resume-blocked' ? releaseBlockedFile : undefined,
    lateIdleFile: scenario.mode === 'late-idle-resubmit' || scenario.mode === 'exhausted-ctrl-u' ? lateIdleFile : undefined,
    manualClearFile: scenario.mode === 'manual-clear' ? manualClearFile : undefined,
  }));

  const fakeCli = join(root, 'claude');
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(fakeCli, FAKE_CLAUDE.replace('__CONFIG__', JSON.stringify(configFile)));
  chmodSync(fakeCli, 0o755);

  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let child: ChildProcess | undefined;
  const readEvents = () => readJsonLines<FakeEvent>(eventsFile);
  const waitFor = async (condition: () => boolean, timeoutMs: number, what: string): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() >= deadline || child?.exitCode != null) {
        throw new Error(
          `[${scenario.name}] timed out waiting for ${what}\n`
          + `logs:\n${logs.join('')}\n`
          + `events:\n${JSON.stringify(existsSync(eventsFile) ? readEvents() : [])}\n`
          + `messages:\n${JSON.stringify(messages.filter(m => m.type !== 'screen_update'))}`,
        );
      }
      await new Promise(r => setTimeout(r, 50));
    }
  };

  const run: ScenarioRun = { events: [], messages, logs: '', transcript: '' };
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    activeCleanups.delete(cleanup);
    if (existsSync(eventsFile)) run.events = readEvents();
    run.logs = logs.join('');
    run.transcript = existsSync(transcript) ? readFileSync(transcript, 'utf8') : '';
    if (child) await killProcessTree(child);
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    const tmuxErrors = cleanupPrivateTmuxRoot(root, privateTmuxEnv(root), ['default']);
    if (tmuxErrors.length) throw new Error(tmuxErrors.join('\n'));
  };
  activeCleanups.add(cleanup);

  try {
    const spawnOptions: SpawnOptions = {
      cwd: resolve('.'),
      env: privateTmuxEnv(root, {
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
        BOTMUX_TEST_IDLE_QUIESCENCE_MS: '600',
        BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '2500',
        BOTMUX_TEST_FIRST_PROMPT_STARTUP_RECHECK_MS: '500',
        BOTMUX_TEST_FIRST_PROMPT_HARD_TIMEOUT_MS: '20000',
        BOTMUX_TEST_STARTUP_COMMAND_ACK_TIMEOUT_MS: '2500',
        BOTMUX_TEST_STARTUP_CMD_RESUBMIT_COOLDOWN_MS: '1000',
        BOTMUX_TEST_STARTUP_CMD_EMPTY_SETTLE_MS: '1200',
        BOTMUX_TEST_STARTUP_CMD_NON_OSC_RESUBMIT_DELAY_MS: scenario.mode === 'manual-clear' ? '30000' : '1500',
        // Scenario 5 compresses the bounded empty-composer cap so the
        // no-replay release is exercised in seconds; other scenarios keep
        // the production 60s default (their own recovery paths fire first).
        BOTMUX_TEST_STARTUP_CMD_EMPTY_HOLD_CAP_MS: scenario.mode === 'executed-record-unreadable' ? '3000' : '60000',
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    };
    child = process.env.BOTMUX_TEST_WORKER_BINARY
      ? spawn(process.env.BOTMUX_TEST_WORKER_BINARY, ['__worker'], spawnOptions)
      : modules.spawn(modules.path('worker.ts'), [], spawnOptions);
    child.on('message', m => messages.push(m as WorkerToDaemon));
    child.stdout?.on('data', b => logs.push(b.toString()));
    child.stderr?.on('data', b => logs.push(b.toString()));
    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir,
      cliId: 'claude-code',
      cliPathOverride: fakeCli,
      cliConfigDir: claudeDir,
      backendType: 'tmux',
      resume: scenario.resume === true,
      startupCommands: ['/effort xhigh'],
      prompt: FIRST_PROMPT,
      turnId: 'om_test',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const submits = () => readEvents().filter(e => e.kind === 'submit');

    if (scenario.mode === 'resume-blocked') {
      await waitFor(
        () => logs.join('').includes('[program-status] status received (state=blocked); authority engaged'),
        30_000,
        'OSC 7501 blocked authority engaged',
      );
      child.send({ type: 'session_ready', source: 'resume' } satisfies DaemonToWorker);
      await waitFor(
        () => logs.join('').includes('program status reports blocked; keeping'),
        20_000,
        'first-prompt timeout deferral under program-status blocked',
      );
      // Stay blocked past another 1.5s to ensure repeated rechecks do NOT leak any input.
      await new Promise(r => setTimeout(r, 1_500));
      expect(readEvents().filter(e => e.kind === 'chunk' || e.kind === 'submit'), logs.join('')).toEqual([]);
      expect(logs.join('')).not.toContain('first-prompt-timeout idle probe: busy marker absent, marking prompt ready');

      run.idleTriggeredAt = Date.now();
      writeFileSync(releaseBlockedFile, 'idle');
      await waitFor(() => submits().length >= 2, 30_000, 'startup command and user prompt after idle');
      await new Promise(r => setTimeout(r, 1_000));
    } else if (scenario.mode === 'late-idle-resubmit') {
      await waitFor(
        () => messages.some(m => m.type === 'user_notify' && matchesLocalizedNotice(m.message, 'worker.startup_command_unconfirmed')),
        30_000,
        'startup command unconfirmed hold notice',
      );
      expect(submits(), logs.join('')).toEqual([]);
      run.idleTriggeredAt = Date.now();
      writeFileSync(lateIdleFile, 'idle');
      await waitFor(() => submits().length >= 2, 30_000, 'auto-resubmitted startup command and user prompt');
      await new Promise(r => setTimeout(r, 1_000));
    } else if (scenario.mode === 'manual-clear') {
      await waitFor(
        () => messages.some(m => m.type === 'user_notify' && matchesLocalizedNotice(m.message, 'worker.startup_command_unconfirmed')),
        30_000,
        'startup command unconfirmed hold notice',
      );
      // Let at least one 1s hold poll observe the parked command in the composer.
      await new Promise(r => setTimeout(r, 1_500));
      expect(submits(), logs.join('')).toEqual([]);
      run.clearedAt = Date.now();
      writeFileSync(manualClearFile, 'clear');
      await waitFor(() => submits().some(s => s.text === FIRST_PROMPT), 30_000, 'user prompt delivered after manual clear');
      await new Promise(r => setTimeout(r, 1_000));
    } else if (scenario.mode === 'exhausted-ctrl-u') {
      await waitFor(
        () => messages.some(m => m.type === 'user_notify' && matchesLocalizedNotice(m.message, 'worker.startup_command_unconfirmed')),
        30_000,
        'startup command unconfirmed hold notice',
      );
      run.idleTriggeredAt = Date.now();
      writeFileSync(lateIdleFile, 'idle');
      await waitFor(() => submits().some(s => s.text === FIRST_PROMPT), 30_000, 'user prompt delivered after bounded retries + Ctrl-U clear');
      await new Promise(r => setTimeout(r, 1_000));
    } else if (scenario.mode === 'executed-record-unreadable') {
      // The command was accepted and ran (fake emits its own working->idle
      // turn) but no execution record exists. The hold must ride out the
      // bounded empty cap and release the queue WITHOUT re-typing the command.
      await waitFor(
        () => messages.some(m => m.type === 'user_notify' && matchesLocalizedNotice(m.message, 'worker.startup_command_unconfirmed')),
        30_000,
        'startup command unconfirmed hold notice (execution record unreadable)',
      );
      await waitFor(() => submits().some(s => s.text === FIRST_PROMPT), 30_000, 'user prompt delivered after bounded cap without replay');
      await new Promise(r => setTimeout(r, 1_000));
    }
  } finally {
    await cleanup();
  }
  return run;
}

it.skipIf(!tmuxAvailable)(
  'recovers cleanly across --resume program-status=blocked, late program-status=idle, manual clear, exhausted retries+Ctrl-U, and no-replay when the execution record is unreadable',
  async () => {
    const modules = workerTestModules({ forceSource: !!process.env.BOTMUX_TEST_WORKER_BINARY });
    const [resumeBlocked, lateIdle, manualClear, exhaustedCtrlU, executedRecord] = await Promise.all([
      runScenario({
        name: '1 --resume blocked >15s',
        resume: true,
        osc: true,
        startBlocked: true,
        installSessionStartHook: true,
        mode: 'resume-blocked',
      }, modules),
      runScenario({
        name: '2 late program-status idle auto-resubmit',
        osc: true,
        swallowCommandEnters: 1,
        oscWorkingOnSwallow: true,
        mode: 'late-idle-resubmit',
      }, modules),
      runScenario({
        name: '3 manual composer clear unblocks queue',
        osc: false,
        swallowCommandEnters: 10,
        mode: 'manual-clear',
      }, modules),
      runScenario({
        name: '4 bounded retries + Ctrl-U clear unblocks queue',
        osc: true,
        swallowCommandEnters: 10,
        oscWorkingOnSwallow: true,
        mode: 'exhausted-ctrl-u',
      }, modules),
      runScenario({
        name: '5 executed command with unreadable record is never replayed',
        osc: true,
        omitCommandRecord: true,
        commandTurnOsc: true,
        mode: 'executed-record-unreadable',
      }, modules),
    ]);

    // 1. --resume blocked >15s: zero premature writes; idle triggers /effort xhigh -> user prompt.
    const submits1 = resumeBlocked.events.filter(e => e.kind === 'submit').map(e => e.text ?? '');
    expect(submits1, resumeBlocked.logs).toHaveLength(2);
    expect(submits1[0], resumeBlocked.logs).toBe('/effort xhigh');
    expect(submits1[1], resumeBlocked.logs).toContain(FIRST_PROMPT);
    expect(submits1[1], resumeBlocked.logs).not.toContain('/effort');
    expect(resumeBlocked.events.filter(e => e.kind === 'paste'), resumeBlocked.logs).toEqual([]);
    const firstChunk1 = resumeBlocked.events.find(e => e.kind === 'chunk')!;
    expect(firstChunk1.t, resumeBlocked.logs).toBeGreaterThanOrEqual(resumeBlocked.idleTriggeredAt!);
    expect(resumeBlocked.transcript, resumeBlocked.logs).toContain('<command-name>/effort</command-name>');
    expect(resumeBlocked.transcript, resumeBlocked.logs).toContain(FIRST_PROMPT);

    // 2. Late program-status=idle after hold: auto-resubmits /effort xhigh and delivers user prompt.
    const submits2 = lateIdle.events.filter(e => e.kind === 'submit').map(e => e.text);
    expect(submits2, lateIdle.logs).toEqual(['/effort xhigh', FIRST_PROMPT]);
    expect(lateIdle.events.filter(e => e.kind === 'paste'), lateIdle.logs).toEqual([]);
    expect(lateIdle.logs).toContain('pressing submit (1/2)');
    const cmdSubmit2 = lateIdle.events.find(e => e.kind === 'submit' && e.text === '/effort xhigh')!;
    const promptSubmit2 = lateIdle.events.find(e => e.kind === 'submit' && e.text === FIRST_PROMPT)!;
    expect(cmdSubmit2.t, lateIdle.logs).toBeGreaterThanOrEqual(lateIdle.idleTriggeredAt!);
    expect(promptSubmit2.t, lateIdle.logs).toBeGreaterThan(cmdSubmit2.t);
    expect(lateIdle.transcript, lateIdle.logs).toContain('<command-name>/effort</command-name>');

    // 3. Manual clear of stuck startup command: skips startup command with notice, delivers user prompt cleanly.
    const submits3 = manualClear.events.filter(e => e.kind === 'submit').map(e => e.text);
    expect(submits3, manualClear.logs).toEqual([FIRST_PROMPT]);
    expect(manualClear.events.filter(e => e.kind === 'paste'), manualClear.logs).toEqual([]);
    expect(manualClear.logs).toContain('Startup command skipped (cleared-from-composer)');
    expect(
      manualClear.messages.some(m => m.type === 'user_notify' && matchesLocalizedNotice(m.message, 'worker.startup_command_skipped')),
      manualClear.logs,
    ).toBe(true);
    const promptSubmit3 = manualClear.events.find(e => e.kind === 'submit' && e.text === FIRST_PROMPT)!;
    expect(promptSubmit3.t, manualClear.logs).toBeGreaterThan(manualClear.clearedAt!);

    // 4. Exhausted retries (2/2) + single Ctrl-U clear: verifies empty, skips with notice, delivers user prompt.
    const submits4 = exhaustedCtrlU.events.filter(e => e.kind === 'submit').map(e => e.text);
    expect(submits4, exhaustedCtrlU.logs).toEqual([FIRST_PROMPT]);
    expect(exhaustedCtrlU.events.filter(e => e.kind === 'ctrl_u'), exhaustedCtrlU.logs).toHaveLength(1);
    expect(exhaustedCtrlU.logs).toContain('pressing submit (1/2)');
    expect(exhaustedCtrlU.logs).toContain('pressing submit (2/2)');
    expect(exhaustedCtrlU.logs).toContain('Startup command skipped (cleared-by-recovery)');
    expect(
      exhaustedCtrlU.messages.some(m => m.type === 'user_notify' && matchesLocalizedNotice(m.message, 'worker.startup_command_skipped')),
      exhaustedCtrlU.logs,
    ).toBe(true);

    // 5. The startup command was accepted and executed (composer emptied and the
    //    CLI emitted its own OSC working -> idle turn) but its execution record
    //    is missing/unreadable. The ambiguous empty+after-busy state must NOT
    //    trigger a full re-send: the command is submitted exactly once and the
    //    queue is released after the bounded empty cap with a skip notice.
    const cmdSubmits5 = executedRecord.events.filter(e => e.kind === 'submit' && e.text === '/effort xhigh');
    expect(cmdSubmits5, executedRecord.logs).toHaveLength(1);
    expect(
      executedRecord.events.filter(e => e.kind === 'submit' && e.text === FIRST_PROMPT),
      executedRecord.logs,
    ).toHaveLength(1);
    expect(executedRecord.events.filter(e => e.kind === 'osc_turn').map(e => e.text), executedRecord.logs).toEqual(['working', 'idle']);
    expect(executedRecord.logs, executedRecord.logs).not.toContain('re-sending after late idle');
    expect(executedRecord.logs).toContain('Startup command skipped (empty-hold-cap)');
    expect(
      executedRecord.messages.some(m => m.type === 'user_notify' && matchesLocalizedNotice(m.message, 'worker.startup_command_skipped')),
      executedRecord.logs,
    ).toBe(true);
  },
  240_000,
);
