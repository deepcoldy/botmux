/**
 * A real worker (claude-code adapter + transcript bridge, tmux or pty backend)
 * driving a fake Claude Code that keeps its state the way 2.1.305+ does:
 * `/clear`, an in-pane `/resume` and `--fork-session` move it to another
 * conversation and rewrite `sessions/<pid>.json`'s sessionId; `/compact`
 * appends to the same transcript; `--resume` of an id whose transcript holds no
 * conversation record exits with "No conversation found". Background-task wake-ups are terminal-local
 * turns with no Lark message behind them.
 *
 * Each test drives generations of workers the way the daemon does: SIGKILL one
 * (its tmux pane and CLI survive) and re-attach (`restart`), or lose the CLI
 * too and launch it again from the daemon's record (`coldRestart`). Which
 * launch layers sit in front of the fake depends on the host (the OSC 7501
 * relay needs bun to run from source, the session scope needs a user systemd).
 */
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { killPrivateTmuxServer } from '../../scripts/test-process-reaper.mjs';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { claudeJsonlPathForSession } from '../../src/adapters/cli/claude-code.js';
import { preferredManagedTmuxSocket } from '../../src/adapters/backend/tmux-socket.js';
import { probeTmuxFunctional } from '../../src/setup/ensure-tmux.js';
import { locateExecutable } from '../../src/utils/executable.js';
import type { DaemonToWorker, WorkerToDaemon } from '../../src/types.js';
import { privateTmuxEnv } from './private-tmux-env.js';
import { readJsonLines } from './read-json-lines.js';
import { killProcessTree } from './process-tree.js';
import { useWorkerTestModulesCleanup, workerTestModules } from './worker-test-modules.js';
import { attachTargetPersistenceAck } from './ts-runner.js';

useWorkerTestModulesCleanup();

export const claudeHarnessRunnable = process.platform === 'linux' && probeTmuxFunctional().ok;

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
if (process.argv.includes('--version')) { console.log('2.1.305 (Claude Code)'); process.exit(0); }
const cfg = JSON.parse(fs.readFileSync(__CONFIG__, 'utf8'));
// A native install's comm is "claude".
if (cfg.commAsClaude) fs.writeFileSync('/proc/self/comm', 'claude');
const args = process.argv.slice(2);
const after = flag => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const resumed = after('--resume');
// --fork-session continues the resumed conversation under a new id: its
// transcript gets a copy of the source plus what follows on first use.
let forkFrom = args.includes('--fork-session') ? resumed : undefined;
let sid = forkFrom ? cfg.forkSid : resumed || after('--session-id');
const spawnSid = sid;
const stat = fs.readFileSync('/proc/self/stat', 'utf8');
const procStart = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\\s+/)[19];
const ev = o => fs.appendFileSync(cfg.events, JSON.stringify({ t: Date.now(), pid: process.pid, sid, ...o }) + '\\n');
const transcriptOf = id => path.join(cfg.projectDir, id + '.jsonl');
// As Claude does: resuming needs a transcript with a user or assistant record.
const holdsConversation = id => fs.existsSync(transcriptOf(id)) && fs.readFileSync(transcriptOf(id), 'utf8').split('\\n')
  .some(line => { try { return ['user', 'assistant'].includes(JSON.parse(line).type); } catch { return false; } });
ev({ kind: 'start', args });
if (resumed && !holdsConversation(resumed)) {
  console.error('No conversation found with session ID: ' + resumed);
  process.exit(1);
}
// The latest main-thread record of a transcript leaves its turn open: a prompt
// or tool result, or an assistant tool_use, with nothing closing it after.
const lastTurnOpen = id => {
  const rows = fs.readFileSync(transcriptOf(id), 'utf8').split('\\n').filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch { return undefined; }
  }).filter(row => row && !row.isSidechain);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.type === 'system' && row.subtype === 'turn_duration') return false;
    if (row.type === 'assistant') return !!row.message && row.message.stop_reason === 'tool_use';
    if (row.type === 'user') return true;
  }
  return false;
};
// A fork child's file opens with metadata records before the conversation lands
// in it — tens of ms on 2.1.308. The fake stays in that state until its first
// turn, so that bridge ticks see it.
if (forkFrom) {
  fs.mkdirSync(cfg.projectDir, { recursive: true });
  fs.writeFileSync(transcriptOf(sid), [{ type: 'mode', mode: 'normal' }, { type: 'permission-mode', permissionMode: 'bypassPermissions' }]
    .map(row => JSON.stringify({ ...row, sessionId: sid }) + '\\n').join(''));
}
const record = o => {
  fs.mkdirSync(cfg.projectDir, { recursive: true });
  if (forkFrom) fs.appendFileSync(transcriptOf(sid), fs.readFileSync(transcriptOf(forkFrom)));
  forkFrom = undefined;
  fs.appendFileSync(transcriptOf(sid), JSON.stringify({
    uuid: randomUUID(), timestamp: new Date().toISOString(), sessionId: sid, cwd: cfg.workingDir, ...o,
  }) + '\\n');
};
// Default: rewrite in place the way Claude does, so the worker has to read
// through a torn record. Runtime-handoff tests opt into atomic publication:
// they control whether identity exists, rather than racing the 200ms writer.
// Withheld until the gate file exists when the scenario wants a transcript
// nobody can locate.
const pidStateFile = path.join(cfg.claudeDir, 'sessions', process.pid + '.json');
// While the stall file exists, a turn's end leaves the record the way Claude's
// own rewrite on that busy→idle edge reads while the writer waits between its
// truncate and its write: empty, until the test removes the file.
let rewriteStalled = false;
const stallPidStateRewrite = () => {
  if (!fs.existsSync(cfg.rewriteStallFile) || !fs.existsSync(pidStateFile)) return;
  fs.writeFileSync(pidStateFile, '');
  rewriteStalled = true;
};
const pidState = () => {
  if (cfg.pidStateGate && !fs.existsSync(cfg.pidStateGate)) return;
  if (rewriteStalled && fs.existsSync(cfg.rewriteStallFile)) return;
  rewriteStalled = false;
  fs.mkdirSync(path.join(cfg.claudeDir, 'sessions'), { recursive: true });
  const file = pidStateFile;
  const contents = JSON.stringify({
    pid: process.pid, cwd: cfg.workingDir, procStart, kind: 'interactive',
    // 2.1.123 keeps the spawn-time sessionId in the record across /clear.
    sessionId: cfg.stalePidState ? spawnSid : sid,
    version: cfg.stalePidState ? '2.1.123' : '2.1.305',
  });
  if (cfg.atomicPidState) {
    fs.writeFileSync(file + '.tmp', contents);
    fs.renameSync(file + '.tmp', file);
  } else fs.writeFileSync(file, contents);
};
// Claude holds the active session's tasks dir open, across /clear too.
let tasksLock;
const holdTasksDir = () => {
  if (!cfg.holdTasksDir) return;
  if (tasksLock !== undefined) fs.closeSync(tasksLock);
  const dir = path.join(cfg.claudeDir, 'tasks', sid);
  fs.mkdirSync(dir, { recursive: true });
  tasksLock = fs.openSync(path.join(dir, '.lock'), 'a');
};
pidState();
holdTasksDir();
setInterval(pidState, 200);
// Claude Code resuming a conversation whose last turn was cut off (its process
// died mid-turn) closes that turn with a synthetic no-reply record — seen on
// 2.1.316 at the 2026-11-02 tmux server loss.
if (resumed && !forkFrom && lastTurnOpen(sid)) {
  record({ type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }], stop_reason: 'stop_sequence' } });
}
process.stdin.setRawMode(true);
let composer = '';
let busy = false;
let toolRunning = false;
// OSC 7501 the way Claude Code reports it when the terminal answered its
// probe: working while a turn runs, idle once it ends.
const programStatus = state => { if (cfg.programStatus) process.stdout.write('\\x1b]7501;state=' + state + '\\x1b\\\\'); };
let spin = 0;
const rule = '─'.repeat(48);
const render = () => {
  process.stdout.write('\\x1b[2J\\x1b[H Fake Claude Code ' + (busy ? '|/-+'[spin++ % 4] : '') + '\\r\\n\\r\\n' + rule
    + (toolRunning ? '\\r\\n     (ctrl+b ctrl+b (twice) to run in background)' : '')
    + '\\r\\n❯ ' + composer + '\\r\\n' + rule + '\\r\\n  ⏵⏵ bypass permissions on (shift+tab to cycle)'
    + (busy && !toolRunning ? ' · esc to interrupt' : '') + '\\r\\n');
};
// A status clock ticking until the first turn: the screen never goes quiet, so
// the worker never sees the prompt settle and falls back to its first-prompt
// timeout, which reads the prompt off the screen instead.
let startupTicker = cfg.startupTicker
  ? setInterval(() => process.stdout.write('\x1b7\x1b[1;40H' + new Date().toISOString().slice(11, 19) + '\x1b8'), 500)
  : undefined;
const runTurn = (prompt, reply, opts) => {
  if (startupTicker) { clearInterval(startupTicker); startupTicker = undefined; }
  busy = true;
  programStatus('working');
  record({
    type: 'user',
    ...(opts && opts.promptSource ? { promptSource: opts.promptSource, turnOrigin: 'task_notification' } : {}),
    message: { role: 'user', content: prompt },
  });
  render();
  const spinner = setInterval(render, 300);
  setTimeout(() => {
    clearInterval(spinner);
    if (opts && opts.monitorTaskId) {
      record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake', content: [{ type: 'tool_use', id: 'toolu_mon', name: 'Monitor', input: { command: 'watch', description: 'watch CI', persistent: opts.persistent === true, timeout_ms: 1800000 } }], stop_reason: 'tool_use' } });
      record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_mon', content: 'Monitor started' }] }, toolUseResult: { taskId: opts.monitorTaskId, timeoutMs: 1800000, persistent: opts.persistent === true } });
    }
    if (opts && opts.thinking) {
      record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake', content: [{ type: 'thinking', thinking: opts.thinking }] } });
    }
    record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text: reply }], stop_reason: 'end_turn' } });
    record({ type: 'system', subtype: 'turn_duration', durationMs: cfg.turnMs });
    busy = false;
    stallPidStateRewrite();
    render();
    programStatus('idle');
    ev({ kind: 'turn', reply });
  }, cfg.turnMs);
};
// A turn that ends on an API error the way Claude 2.1.296 writes it ("API
// Error: Connection lost mid-response."): a thinking block, then the error
// record and turn_duration. quietMs first parks the turn on a quiet, non-busy screen
// mid-work, which the worker reads as the turn ending.
const failTurn = (prompt, quietMs) => {
  busy = true;
  record({ type: 'user', message: { role: 'user', content: prompt } });
  render();
  let spinner = setInterval(render, 300);
  setTimeout(() => {
    record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake', content: [{ type: 'tool_use', id: 'toolu_fake', name: 'Bash', input: {} }], stop_reason: 'tool_use' } });
    clearInterval(spinner);
    busy = !quietMs;
    render();
    setTimeout(() => {
      busy = true;
      spinner = setInterval(render, 300);
      setTimeout(() => {
        clearInterval(spinner);
        record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake', content: [{ type: 'thinking', thinking: 'next step' }], stop_reason: 'end_turn' } });
        record({ type: 'assistant', isApiErrorMessage: true, error: 'server_error', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: Connection lost mid-response. The response above may be incomplete.' }], stop_reason: 'stop_sequence' } });
        record({ type: 'system', subtype: 'turn_duration', durationMs: cfg.turnMs });
        busy = false;
        render();
        ev({ kind: 'turn-failed', prompt });
      }, cfg.turnMs);
    }, quietMs || 0);
  }, cfg.turnMs);
};
// A turn running a foreground Bash tool, the way Claude Code draws it: the
// spinner keeps redrawing, but the footer has no 「esc to interrupt」 segment.
// 'done' ends it after holdMs with its result and answer; 'hang' never ends;
// 'interrupted' stops after holdMs with Claude's cancel note and no closing
// record, then sits at its prompt.
const toolTurn = (prompt, holdMs, outcome) => {
  if (startupTicker) { clearInterval(startupTicker); startupTicker = undefined; }
  busy = true;
  toolRunning = true;
  programStatus('working');
  record({ type: 'user', message: { role: 'user', content: prompt } });
  record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake', content: [{ type: 'tool_use', id: 'toolu_long', name: 'Bash', input: { command: 'make' } }], stop_reason: 'tool_use' } });
  ev({ kind: 'tool-start', prompt });
  render();
  const spinner = setInterval(render, 300);
  if (outcome === 'hang') return;
  setTimeout(() => {
    clearInterval(spinner);
    toolRunning = false;
    if (outcome === 'interrupted') {
      record({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
      busy = false;
      render();
      programStatus('idle');
      ev({ kind: 'interrupted', prompt });
      return;
    }
    const reply = 'reply: ' + prompt;
    record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_long', content: 'ok' }] } });
    record({ type: 'assistant', message: { role: 'assistant', model: 'claude-fake', content: [{ type: 'text', text: reply }], stop_reason: 'end_turn' } });
    record({ type: 'system', subtype: 'turn_duration', durationMs: holdMs });
    busy = false;
    render();
    programStatus('idle');
    ev({ kind: 'turn', reply });
  }, holdMs);
};
const command = (name, value) => {
  record({ type: 'user', message: { role: 'user', content: '<command-name>' + name + '</command-name>\\n<command-args>' + (value || '') + '</command-args>' } });
  record({ type: 'user', message: { role: 'user', content: '<local-command-stdout></local-command-stdout>' } });
};
const submit = () => {
  const text = composer.replace(/\\x1b\\[20[01]~/g, '').trim();
  composer = '';
  if (!text) { render(); return; }
  ev({ kind: 'submit', text });
  const m = /^\\/(\\S+)(?:\\s+(.*))?$/.exec(text);
  if (m && m[1] === 'clear') { sid = cfg.clearSid; command('/clear'); pidState(); holdTasksDir(); }
  else if (m && m[1] === 'resume') { sid = m[2]; command('/resume', m[2]); pidState(); }
  else if (m && m[1] === 'compact') {
    record({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual' } });
    record({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation.' } });
  } else if (m) command('/' + m[1], m[2]);
  else if (text.startsWith('LONGTOOL')) { toolTurn(text, Number(text.split(/\\s+/)[1]) || 20000, 'done'); return; }
  else if (text.startsWith('HANG')) { toolTurn(text, 0, 'hang'); return; }
  else if (text.startsWith('INTERRUPTED')) { toolTurn(text, 500, 'interrupted'); return; }
  else if (text.startsWith('FAIL_AFTER_QUIET')) { failTurn(text, Number(text.split(/\\s+/)[1]) || 4000); return; }
  else if (text.startsWith('FAIL')) { failTurn(text, 0); return; }
  else if (text.startsWith('MONITOR:')) {
    const taskId = text.slice('MONITOR:'.length).trim() || 'mon-1';
    runTurn(text, 'reply: ' + text, { monitorTaskId: taskId, persistent: false });
    return;
  }
  else { runTurn(text, 'reply: ' + text); return; }
  ev({ kind: 'command', text });
  render();
};
// A resumed launch can be held back from drawing its prompt, so nothing can be
// written into it for that long.
setTimeout(() => {
  render();
  process.stdin.on('data', buf => {
    const s = buf.toString('utf8');
    // Claude reads a backslash right before Enter as a soft newline.
    if (s === '\\r' && composer.endsWith('\\\\')) { composer = composer.slice(0, -1) + '\\n'; render(); return; }
    if (s === '\\r') { submit(); return; }
    composer += s.replace(/\\r/g, '\\n');
    render();
  });
}, resumed && cfg.resumeReadyDelayMs ? cfg.resumeReadyDelayMs : 300);
// A background task finishing: Claude wakes up on its own and answers — a
// terminal-local turn with no Lark message behind it.
setInterval(() => {
  if (busy) return;
  for (const name of fs.readdirSync(cfg.notifyDir).sort()) {
    const file = path.join(cfg.notifyDir, name);
    const raw = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    if (raw.startsWith('{')) {
      const payload = JSON.parse(raw);
      runTurn(payload.notice, payload.reply, {
        promptSource: payload.promptSource || 'system',
        thinking: payload.thinking,
      });
    } else {
      runTurn('<task-notification>\\n<task-id>' + name + '</task-id>\\n<status>completed</status>\\n</task-notification>', raw);
    }
    return;
  }
}, 100);
`;

export interface Harness {
  root: string;
  sessionId: string;
  workingDir: string;
  claudeDir: string;
  transcript: (sid: string) => string;
  clearSid: string;
  /** The id a `--fork-session` launch mints. */
  forkSid: string;
  pidStateGate: string;
  /** From now on a turn's end leaves the pid-state record mid-rewrite (empty)
   *  until `landPidStateRewrite`. */
  stallPidStateRewrite: () => void;
  landPidStateRewrite: () => void;
  notify: (reply: string) => void;
  notifyEvent: (payload: { notice: string; reply: string; thinking?: string; promptSource?: string }) => void;
  commands: () => string[];
  /** Every CLI launch: the session it opened and its argv. */
  launches: () => Array<{ sid: string; args: string[] }>;
  /** Lose the CLI and its tmux server — what a pty worker's death or a lost
   *  pane does to it. */
  killCli: () => void;
  /** When the fake finished `kind` (a command, or the turn that replied `text`). */
  doneAt: (kind: 'command' | 'turn', text: string) => number | undefined;
  /** When a turn started with a FAIL… prompt ended on its API error. */
  failedAt: (prompt: string) => number | undefined;
  /** When a LONGTOOL / HANG / INTERRUPTED turn started its tool, and when an
   *  INTERRUPTED one was cancelled. */
  toolStartedAt: (prompt: string) => number | undefined;
  interruptedAt: (prompt: string) => number | undefined;
  /** SIGKILL only the newest fake CLI process: the pane's relay exits with it
   *  and the worker sees its CLI die, while the tmux server and the worker
   *  stay up — an in-worker CLI crash. */
  crashCli: () => void;
  startWorker: (init?: Partial<Extract<DaemonToWorker, { type: 'init' }>>) => Generation;
  /** `onPath` only: take the `claude` command off PATH, and put it back. */
  hideCli: () => void;
  restoreCli: () => void;
}

/** The subset of a worker child the event-driven wait needs. A real ChildProcess
 *  satisfies it; a plain EventEmitter stands in for the unit test. */
export interface MessageWaiterChild {
  on(event: 'message', listener: (message: unknown) => void): unknown;
  off(event: 'message', listener: (message: unknown) => void): unknown;
  readonly exitCode: number | null;
}

/**
 * Build a `waitFor` that re-checks a CONDITION as soon as the worker emits a
 * message, instead of only when the 50 ms polling timer fires.
 *
 * Scope: a latency refinement of the test harness, NOT a change to what a wait
 * can satisfy. The condition predicate stays the single source of truth and the
 * deadline / child-exit guards are unchanged, so a report the worker never sends
 * still fails the wait — the subscription only re-runs the predicate up to one
 * 50 ms poll earlier. Two semantics that follow:
 *  - The 50 ms timer remains as the fallback for conditions backed by logs or
 *    files, which no message wakes.
 *  - A message arriving after the deadline fails on the next predicate check
 *    rather than on the next tick. This is therefore not a strict superset of
 *    pure polling (which evaluates the predicate before the deadline and could
 *    still pass on a tick just past it); the gap is bounded by one 50 ms
 *    interval and the earlier fail-fast is intended.
 *
 * Timer ownership: a message wake clears the pending 50 ms timer. Otherwise a
 * timer left over from the previous round fires later and nulls the NEXT round's
 * `wake`, delaying a message that should have resolved the wait immediately.
 */
export function createMessageAwareWaiter(
  child: MessageWaiterChild,
  timeoutSnapshot: () => string,
): (cond: () => boolean, what: string, timeoutMs?: number) => Promise<void> {
  return async function waitFor(cond, what, timeoutMs = 45_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let wake: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onMessage = () => {
      if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
      wake?.();
    };
    child.on('message', onMessage);
    try {
      while (!cond()) {
        if (Date.now() >= deadline || child.exitCode !== null) {
          throw new Error(`timed out waiting for ${what}\n${timeoutSnapshot()}`);
        }
        await new Promise<void>(done => {
          wake = done;
          timer = setTimeout(() => { timer = undefined; wake = undefined; done(); }, 50);
          timer.unref?.();
        });
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      child.off('message', onMessage);
    }
  };
}

/** Test seam: a minimal child emitting in-memory messages like an IPC channel. */
export function fakeMessageChild(exitCode: number | null = null): MessageWaiterChild & {
  emitMessage(m: unknown): void;
  messageListenerCount(): number;
} {
  const emitter = new EventEmitter();
  return {
    exitCode,
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    emitMessage: (m: unknown) => emitter.emit('message', m),
    messageListenerCount: () => emitter.listenerCount('message'),
  };
}

export interface Generation {
  child: ChildProcess;
  messages: WorkerToDaemon[];
  logs: string[];
  /** Arrival time of every prompt_ready. */
  readyAt: number[];
  finals: () => string[];
  notices: () => Extract<WorkerToDaemon, { type: 'user_notify' }>[];
  waitFor: (cond: () => boolean, what: string, timeoutMs?: number) => Promise<void>;
  kill: () => Promise<void>;
}

const cleanups: Array<() => void | Promise<void>> = [];
/** Register with `afterEach`: kills every worker, fake CLI and tmux server the
 *  test started, and removes its files. Workers go first, each with the tmux
 *  calls it still has in flight, so none of them outlives its TMUX_TMPDIR. */
export async function cleanUpClaudeHarnesses(): Promise<void> {
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* best effort */ }
  }
}

export function setupFakeClaude(opts: {
  turnMs: number;
  pidStateGated?: boolean;
  /** Keep an existing PID identity readable across periodic writes. Opt-in
   *  for runtime-handoff tests; default in-place writes retain torn-record
   *  coverage, and pidStateGated still controls missing-identity scenarios. */
  atomicPidState?: boolean;
  history?: { sid: string; reply: string };
  /** Launch the fake through a layer botmux does not know: a launcher that
   *  runs it as a child instead of exec'ing it.
   *  - `node-cli`: the fake is an interpreter-run install (`node …/claude`).
   *  - `cli-named-launcher`: the launcher's own argv names `claude`, and below
   *    it runs a native-looking Claude (comm `claude`). */
  unknownLayer?: 'node-cli' | 'cli-named-launcher';
  /** The pid-state record keeps the spawn-time sessionId (2.1.123), and the
   *  fake holds its active session's tasks dir open. */
  stalePidState?: boolean;
  /** Keep the screen busy with a status clock until the first turn, so the
   *  worker only finds the prompt through its first-prompt timeout. */
  startupTicker?: boolean;
  /** Report turns over OSC 7501 (working / idle), as Claude Code does once
   *  the terminal answered its program-status probe. */
  programStatus?: boolean;
  /** How long a `--resume` launch waits before drawing its prompt. */
  resumeReadyDelayMs?: number;
  /** Install the fake as `claude` in a directory of its own on the worker's
   *  PATH and launch it by name, with no CLI path configured — the way a
   *  global install is found. The worker gets a HOME of its own and a PATH
   *  without the directories that hold another `claude`; setup fails if a
   *  shell lookup the way the worker does it still finds one. */
  onPath?: boolean;
  /** Optional extra environment variables passed to spawned workers. */
  workerEnv?: Record<string, string>;
}): Harness {
  mkdirSync(join(homedir(), '.botmux'), { recursive: true, mode: 0o700 });
  const root = mkdtempSync(join(tmpdir(), 'bmx-clear-restore-'));
  const sessionId = randomUUID();
  const clearSid = randomUUID();
  const forkSid = randomUUID();
  const workingDir = join(root, 'work');
  const claudeDir = join(root, 'claude-config');
  const dataDir = join(root, 'data');
  const notifyDir = join(root, 'notify');
  for (const dir of [workingDir, claudeDir, dataDir, notifyDir]) mkdirSync(dir);
  const transcript = (sid: string) => claudeJsonlPathForSession(sid, workingDir, claudeDir);
  const events = join(root, 'events.jsonl');
  const pidStateGate = join(root, 'pid-state-gate');
  const rewriteStallFile = join(root, 'pid-state-rewrite-stall');
  if (opts.history) {
    // An older conversation of this session, answered an hour ago.
    const ago = (ms: number) => new Date(Date.now() - 3_600_000 + ms).toISOString();
    mkdirSync(dirname(transcript(opts.history.sid)), { recursive: true });
    writeFileSync(transcript(opts.history.sid), [
      { type: 'user', uuid: randomUUID(), timestamp: ago(0), message: { role: 'user', content: '<task-notification>\n<task-id>old</task-id>\n</task-notification>' } },
      { type: 'assistant', uuid: randomUUID(), timestamp: ago(1_000), message: { role: 'assistant', content: [{ type: 'text', text: opts.history.reply }], stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'turn_duration', durationMs: 1_000, uuid: randomUUID(), timestamp: ago(1_100) },
    ].map(row => `${JSON.stringify({ sessionId: opts.history!.sid, ...row })}\n`).join(''));
  }
  const configFile = join(root, 'fake-claude.json');
  writeFileSync(configFile, JSON.stringify({
    events, claudeDir, workingDir, notifyDir, clearSid, forkSid, turnMs: opts.turnMs, rewriteStallFile,
    projectDir: dirname(transcript(sessionId)),
    ...(opts.pidStateGated ? { pidStateGate } : {}),
    ...(opts.atomicPidState ? { atomicPidState: true } : {}),
    ...(opts.stalePidState ? { stalePidState: true, holdTasksDir: true } : {}),
    ...(opts.unknownLayer === 'cli-named-launcher' ? { commAsClaude: true } : {}),
    ...(opts.startupTicker ? { startupTicker: true } : {}),
    ...(opts.programStatus ? { programStatus: true } : {}),
    ...(opts.resumeReadyDelayMs ? { resumeReadyDelayMs: opts.resumeReadyDelayMs } : {}),
  }));
  // An extensionless script follows the nearest package.json; never inherit a
  // stray `"type": "module"` from a parent directory.
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  const pathDir = join(root, 'path-bin');
  const fakeCli = opts.onPath ? join(pathDir, 'claude') : join(root, 'claude');
  mkdirSync(dirname(fakeCli), { recursive: true });
  writeFileSync(fakeCli, FAKE_CLAUDE.replace('__CONFIG__', JSON.stringify(configFile)));
  chmodSync(fakeCli, 0o755);
  const launcher = opts.unknownLayer === 'cli-named-launcher' ? join(root, 'wrap', 'claude') : join(root, 'launcher');
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(fakeCli)}, ...process.argv.slice(2)], { stdio: 'inherit' });
child.on('exit', code => process.exit(code ?? 1));
`);
  chmodSync(launcher, 0o755);
  // The fake appends one line per event while tests poll this file.
  const readEvents = () => readJsonLines(events);
  const killCli = () => {
    for (const pid of new Set(readEvents().map(e => e.pid as number))) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
    }
    // Never a bare kill-server: should TMUX_TMPDIR be missing, tmux silently
    // falls back to /tmp and the host's default server would be the target.
    // Managed sessions live on the dedicated socket, both under this root.
    for (const name of new Set(['default', preferredManagedTmuxSocket() ?? 'default'])) {
      const socket = join(root, `tmux-${process.getuid?.() ?? 0}`, name);
      killPrivateTmuxServer('tmux', socket, { env: privateTmuxEnv(root) });
    }
  };
  cleanups.push(() => {
    killCli();
    rmSync(root, { recursive: true, force: true });
  });

  let notified = 0;
  const workerHome = join(root, 'home');
  mkdirSync(workerHome);
  const parkedCli = join(root, 'claude.parked');
  const workerPath = opts.onPath
    ? [pathDir, ...(process.env.PATH ?? '').split(':').filter(dir => dir && !existsSync(join(dir, 'claude')))].join(':')
    : undefined;
  const pathEnv: NodeJS.ProcessEnv = workerPath
    ? { PATH: workerPath, HOME: workerHome, ZDOTDIR: workerHome, SHELL: '/bin/sh' }
    : {};
  if (opts.onPath) {
    // The fake runs on whatever `node` the test runs on, even if that lives in
    // a directory left out above for holding a `claude` too.
    const node = locateExecutable('node');
    if (!node) throw new Error('onPath: no node on PATH for the fake claude');
    symlinkSync(node, join(pathDir, 'node'));
    // Nothing but the fake may answer to `claude`, the way the worker looks it
    // up: on PATH, then through login and interactive shells — /etc/profile
    // can put system directories back. Never launch a real Claude.
    const env = privateTmuxEnv(root, pathEnv);
    renameSync(fakeCli, parkedCli);
    try {
      for (const sh of ['/bin/sh', '/bin/zsh', '/bin/bash'].filter(existsSync)) {
        for (const flags of ['-lc', '-ic']) {
          const found = spawnSync(sh, [flags, 'command -v claude'], { env, encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] });
          if (found.status === 0 && found.stdout.trim()) {
            throw new Error(`onPath: ${sh} ${flags} finds a claude outside the test: ${found.stdout.trim()}`);
          }
        }
      }
    } finally {
      renameSync(parkedCli, fakeCli);
    }
  }
  const harness: Harness = {
    // Moved out of and back into the PATH directory, as a reinstall does.
    hideCli: () => renameSync(fakeCli, parkedCli),
    restoreCli: () => renameSync(parkedCli, fakeCli),
    root, sessionId, workingDir, claudeDir, transcript, clearSid, forkSid, pidStateGate, killCli,
    stallPidStateRewrite: () => writeFileSync(rewriteStallFile, ''),
    landPidStateRewrite: () => rmSync(rewriteStallFile, { force: true }),
    // Staged outside notifyDir and renamed in: the fake polls notifyDir every
    // 100ms, and a file it reads between creation and write is an empty reply.
    notify: reply => {
      const name = String(++notified).padStart(4, '0');
      const staged = join(root, `notify-${name}.tmp`);
      writeFileSync(staged, reply);
      renameSync(staged, join(notifyDir, name));
    },
    notifyEvent: payload => {
      const name = String(++notified).padStart(4, '0');
      const staged = join(root, `notify-${name}.tmp`);
      writeFileSync(staged, JSON.stringify(payload));
      renameSync(staged, join(notifyDir, name));
    },
    commands: () => readEvents().filter(e => e.kind === 'command').map(e => e.text as string),
    launches: () => readEvents().filter(e => e.kind === 'start').map(e => ({ sid: e.sid as string, args: e.args as string[] })),
    doneAt: (kind, text) => readEvents().find(e => e.kind === kind && (kind === 'command' ? e.text === text : e.reply === text))?.t,
    failedAt: prompt => readEvents().find(e => e.kind === 'turn-failed' && e.prompt === prompt)?.t,
    toolStartedAt: prompt => readEvents().find(e => e.kind === 'tool-start' && e.prompt === prompt)?.t,
    interruptedAt: prompt => readEvents().find(e => e.kind === 'interrupted' && e.prompt === prompt)?.t,
    crashCli: () => {
      const pid = readEvents().filter(e => e.kind === 'start').at(-1)?.pid as number | undefined;
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
    },
    startWorker: (init = {}) => {
      const messages: WorkerToDaemon[] = [];
      const logs: string[] = [];
      const readyAt: number[] = [];
      const spawnOptions: SpawnOptions = {
        cwd: resolve('.'),
        env: privateTmuxEnv(root, {
          SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId,
          LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret',
          ...pathEnv,
          ...opts.workerEnv,
        }),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      };
      const child = process.env.BOTMUX_TEST_WORKER_BINARY
        ? spawn(process.env.BOTMUX_TEST_WORKER_BINARY, ['__worker'], spawnOptions)
        : (() => {
            const modules = workerTestModules();
            return modules.spawn(modules.path('worker.ts'), [], spawnOptions);
          })();
      attachTargetPersistenceAck(child);
      child.on('message', m => {
        messages.push(m as WorkerToDaemon);
        if ((m as WorkerToDaemon).type === 'prompt_ready') readyAt.push(Date.now());
      });
      child.stdout?.on('data', b => logs.push(b.toString()));
      child.stderr?.on('data', b => logs.push(b.toString()));
      const kill = () => killProcessTree(child, 3_000);
      cleanups.push(kill);
      child.send({
        type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir,
        cliId: 'claude-code', cliPathOverride: opts.onPath ? undefined : opts.unknownLayer ? launcher : fakeCli, cliConfigDir: claudeDir, backendType: 'tmux',
        prompt: '', promptInjection: 'none', larkAppId: 'app_test', larkAppSecret: 'secret', locale: 'zh',
        ...init,
      } satisfies DaemonToWorker);
      const generation: Generation = {
        child, messages, logs, readyAt, kill,
        finals: () => messages.flatMap(m => (m.type === 'final_output' ? [m.content] : [])),
        notices: () => messages.filter((m): m is Extract<WorkerToDaemon, { type: 'user_notify' }> => m.type === 'user_notify'),
        waitFor: createMessageAwareWaiter(child, () =>
          `${logs.join('')}\n${JSON.stringify(messages.filter(m => m.type !== 'screen_update'))}`),
      };
      return generation;
    },
  };
  return harness;
}

export const promptReadyCount = (g: Generation) => g.messages.filter(m => m.type === 'prompt_ready').length;

/** The worker is back at the prompt after the fake finished `kind`, so the
 *  next step starts out of idle — the way a background wake-up does. */
export async function settled(h: Harness, g: Generation, kind: 'command' | 'turn', text: string): Promise<void> {
  await g.waitFor(() => {
    const at = h.doneAt(kind, text);
    return at !== undefined && g.readyAt.some(ready => ready > at);
  }, `the CLI back at its prompt after "${text}"`);
}

/** Let the CLI run a background turn to the end. */
export async function runBackgroundTurn(h: Harness, g: Generation, reply: string): Promise<void> {
  h.notify(reply);
  await settled(h, g, 'turn', reply);
}

/** ... and wait for its reply to be forwarded. */
export async function backgroundTurn(h: Harness, g: Generation, reply: string): Promise<void> {
  await runBackgroundTurn(h, g, reply);
  await g.waitFor(() => g.finals().some(text => text.includes(reply)), `the forwarded reply "${reply}"`);
}

export async function passthrough(h: Harness, g: Generation, command: string): Promise<string> {
  const turnId = `om_${randomUUID().slice(0, 8)}`;
  g.child.send({ type: 'raw_input', content: command, turnId } satisfies DaemonToWorker);
  await settled(h, g, 'command', command);
  // One bridge poll tick (1s) for the worker to observe the rotation.
  await new Promise(done => setTimeout(done, 1_500));
  return turnId;
}

/** SIGKILL the worker (pane and CLI survive), then re-attach a new one. */
export async function restart(h: Harness, g: Generation): Promise<Generation> {
  await g.kill();
  const next = h.startWorker({ resume: true });
  await next.waitFor(() => promptReadyCount(next) > 0, 'the re-attached CLI to be ready');
  return next;
}

/** What the daemon has on record after a generation: the CLI session id the
 *  worker reported last, else what it had before. */
export function recordedCliSessionId(g: Generation, before?: string): string | undefined {
  return g.messages.flatMap(m => (m.type === 'cli_session_id' ? [m.cliSessionId] : [])).at(-1) ?? before;
}

/** The worker dies and takes the CLI with it — a daemon restart on the pty
 *  backend, or a tmux pane that is gone — and a new one launches the CLI from
 *  the daemon's record. */
export async function coldRestart(
  h: Harness,
  g: Generation,
  init: Partial<Extract<DaemonToWorker, { type: 'init' }>>,
): Promise<Generation> {
  await g.kill();
  h.killCli();
  const next = h.startWorker({ resume: true, ...init });
  await next.waitFor(() => promptReadyCount(next) > 0, 'the relaunched CLI to be ready');
  return next;
}
