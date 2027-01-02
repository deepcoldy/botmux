import { sessionReadyHookCommand } from '../src/adapters/hook-command.js';
import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { setDefaultLocale, t } from '../src/i18n/index.js';
import { lookupCliDisplayName } from '../src/adapters/cli/display-names.js';
import { restartInterruptionNote, restartInterruptionNotice } from '../src/services/restart-interruption.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';

// The workers below run with locale zh; expectations come from the same
// i18n keys and builders, so they pin what a message says, not its wording.
setDefaultLocale('zh');
const TURN_NOTE = restartInterruptionNote({ turnOpen: true, tasks: [] });
let child: ChildProcess | undefined;
let root: string | undefined;
let tmuxSession: string | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise<void>(done => child!.once('exit', () => done()));
    child.kill('SIGKILL');
    await Promise.race([stopped, new Promise<void>(done => setTimeout(done, 2_000))]);
  }
  child = undefined;
  if (tmuxSession) killWorkerTmuxSession(tmuxSession);
  tmuxSession = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

// Hosted 4-vCPU Bun shards run four heavy real-worker files concurrently; the
// old shared 20s waitUntil budget expired at ~20.1s on a cold prompt_ready
// under that load (#5407). Follow the repo's real-worker convention (60s
// startup / 30s event, #4513 family): waits still return on their deterministic
// signal, so the caps only bound a genuinely stuck chain.
const STARTUP_MS = 60_000;
const EVENT_MS = 30_000;

async function waitUntil(check: () => boolean, logs: string[], timeoutMs = EVENT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (child?.exitCode !== null || child?.signalCode !== null) throw new Error(`Worker exited\n${logs.join('')}`);
    await new Promise(done => setTimeout(done, 25));
  }
  throw new Error(`Timed out\n${logs.join('')}`);
}
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

/** Claude Code 2.1.305 records (times relative to now) for a background CI
 *  wait launched and its turn ended; `killedMinutesAgo` adds the `killed` stop. */
function claudeBackgroundTaskRows(opts: { killedMinutesAgo?: number }): object[] {
  return [
    { type: 'user', uuid: 'p1', timestamp: minutesAgo(180), message: { role: 'user', content: 'watch CI' } },
    { type: 'assistant', uuid: 'a1', timestamp: minutesAgo(179), message: { role: 'assistant', stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'gh run watch 1', description: 'Wait for CI run 1 to complete', run_in_background: true } },
    ] } },
    { type: 'user', uuid: 'u1', timestamp: minutesAgo(179), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'running' }] },
      toolUseResult: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'bqcj23cgb' } },
    { type: 'assistant', uuid: 'a2', timestamp: minutesAgo(178), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Waiting.' }] } },
    { type: 'system', subtype: 'turn_duration', timestamp: minutesAgo(178) },
    ...(opts.killedMinutesAgo !== undefined ? [{ type: 'queue-operation', operation: 'enqueue', timestamp: minutesAgo(opts.killedMinutesAgo), content:
      '<task-notification>\n<task-id>bqcj23cgb</task-id>\n<status>killed</status>\n<summary>Background command "Wait for CI run 1 to complete" was stopped</summary>\n</task-notification>' }] : []),
  ];
}

let claudeWorkers = 0;

function startClaudeWorker(rows: object[], opts: { recordTurns?: boolean; delayedPrompt?: boolean; readyHook?: boolean } = {}) {
  root = mkdtempSync(join(tmpdir(), 'botmux-restart-claude-'));
  const sid = `${randomBytes(4).toString('hex')}-restart-claude-${++claudeWorkers}`;
  tmuxSession = `bmx-${sid.slice(0, 8)}`;
  const workDir = join(root, 'work');
  const dataDir = join(root, 'data');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const cliSessionId = 'deadbeef-1234-4678-9abc-def012345681';
  const projectDir = join(root, '.claude', 'projects', realpathSync(workDir).replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(projectDir, { recursive: true });
  if (opts.readyHook) writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: sessionReadyHookCommand() }] }] },
  }));
  const transcript = join(projectDir, `${cliSessionId}.jsonl`);
  writeFileSync(transcript, rows.map(row => `${JSON.stringify(row)}\n`).join(''));
  const fakeClaude = join(root, 'fake-claude');
  const crashFlag = join(root, 'crash');
  const inputLog = join(root, 'input.log');
  // Logs what is typed (one `--- start` line per process). With recordTurns a
  // submitted line becomes the user record Claude Code writes, so the bridge
  // sees the turn start.
  writeFileSync(fakeClaude, `#!/usr/bin/env node
import('node:fs').then(fs => {
fs.appendFileSync(${JSON.stringify(inputLog)}, '--- start\\n');
if (${!!opts.delayedPrompt}) {
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(join(root, 'show-prompt'))})) return;
    clearInterval(timer);
    process.stdout.write('❯ ');
  }, 30);
}
else process.stdout.write('❯ ');
let typed = '';
process.stdin.on('data', chunk => {
  const text = chunk.toString();
  fs.appendFileSync(${JSON.stringify(inputLog)}, text);
  typed += text;
  if (!${!!opts.recordTurns} || !/[\\r\\n]$/.test(typed)) return;
  // A multi-line message arrives as one bracketed paste.
  if (typed.includes('\\x1b[200~') && !typed.includes('\\x1b[201~')) return;
  const prompt = typed.replace(/\\x1b\\[20[01]~/g, '').trim();
  typed = '';
  fs.appendFileSync(${JSON.stringify(transcript)}, JSON.stringify({ type: 'user', uuid: 'u-' + Date.now(), timestamp: new Date().toISOString(),
    message: { role: 'user', content: prompt } }) + '\\n');
});
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(crashFlag)})) { fs.unlinkSync(${JSON.stringify(crashFlag)}); process.exit(1); }
}, 20);
});
`);
  chmodSync(fakeClaude, 0o755);
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env, HOME: root, SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: sid, LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only',
      // The CLI dies on purpose here: confirm the missing pane quickly.
      BOTMUX_TEST_LIFECYCLE_SETBACK_BASE_MS: '100',
      // Only a CLI that withholds its prompt waits out this soft timeout.
      ...(opts.delayedPrompt ? { BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '5000' } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.send({
    type: 'init', sessionId: sid, chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: workDir, cliId: 'claude-code', cliPathOverride: fakeClaude, cliSessionId,
    backendType: 'tmux', prompt: '', resume: true, larkAppId: 'app_test', larkAppSecret: 'test-only', locale: 'zh',
  } satisfies DaemonToWorker);
  const notices = () => messages.filter((msg): msg is Extract<WorkerToDaemon, { type: 'user_notify' }> => msg.type === 'user_notify');
  const readies = () => messages.filter(msg => msg.type === 'prompt_ready').length;
  const pidMarkers = () => (logs.join('').match(/CLI PID marker written/g) ?? []).length;
  const crashCli = () => writeFileSync(crashFlag, '1');
  /** Soft first-prompt timeouts so far, across every CLI generation. */
  const softTimeouts = () => logs.join('').split('First prompt timeout — enabling screen updates').length - 1;
  /** Crash the CLI inside this worker, as the daemon's auto-restart answers. */
  const crashAndResume = async (): Promise<void> => {
    await waitUntil(() => readies() > 0, logs);
    const before = readies();
    const exits = messages.filter(msg => msg.type === 'claude_exit').length;
    crashCli();
    await waitUntil(() => messages.filter(msg => msg.type === 'claude_exit').length > exits, logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => readies() > before, logs, 45_000);
    await new Promise(done => setTimeout(done, 800));
  };
  const processInput = (n: number): string | undefined =>
    (existsSync(inputLog) ? readFileSync(inputLog, 'utf8').split('--- start\n').slice(1) : [])[n];
  const showPrompt = () => writeFileSync(join(root!, 'show-prompt'), '');
  const hidePrompt = () => rmSync(join(root!, 'show-prompt'), { force: true });
  return { transcript, messages, logs, notices, readies, pidMarkers, crashAndResume, crashCli, softTimeouts, processInput, showPrompt, hidePrompt };
}
describe('worker restart interruption notice (real worker, fake Claude Code)', () => {
  it('keeps a started input for fresh re-delivery when the timeout-settled resume crashes before its prompt', async () => {
    // Overlap regression: the soft timeout settles the interruption on an
    // unconfirmed prompt, but the started carry-over must survive that
    // settlement. If this resumed CLI crashes before reaching its prompt, the
    // second consecutive in-worker restart forces a tier-2 FRESH spawn; the
    // fresh transcript has no history of the started turn, so spawnCli must
    // re-queue the carried input (worker.ts takeStartedCarryOver at spawn).
    const w = startClaudeWorker([], { delayedPrompt: true, recordTurns: true });
    w.showPrompt();
    await waitUntil(() => w.readies() > 0, w.logs, STARTUP_MS);
    const previous = 'summarize the changes';
    child!.send({ type: 'message', content: previous, turnId: 'om_consumed' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(w.transcript, 'utf8').includes(previous), w.logs);
    await new Promise(done => setTimeout(done, 1_500));

    // First crash: the consumed turn's input is tracked as started carry-over.
    w.hidePrompt();
    const softTimeouts = w.softTimeouts();
    let exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);

    // The resumed CLI never shows a prompt; its soft timeout settles the note.
    await waitUntil(() => w.softTimeouts() > softTimeouts, w.logs, 30_000);
    await waitUntil(() => w.notices().length > 0, w.logs, 10_000);

    // Second crash before any confirmed prompt → restart count 2 → tier-2 FRESH.
    exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('Resume fallback: dropping --resume'), w.logs, 30_000);
    await waitUntil(() => w.processInput(2) !== undefined, w.logs, 15_000);

    // The fresh CLI reaches its prompt and receives the original started input.
    w.showPrompt();
    await waitUntil(() => (w.processInput(2) ?? '').includes(previous), w.logs, 25_000);
    expect(w.logs.join('')).toContain('Re-queued 1 started input(s) for the fresh CLI');
    expect(w.processInput(2)).toContain(previous);
  }, 120_000);

  it('retires the started carry at the post-timeout confirmed prompt so a later fresh fallback does not replay it', async () => {
    // Reverse overlap (R2 finding): the soft timeout settles the notice while the
    // prompt is unconfirmed and (correctly) keeps startedCarryOver. When that same
    // resumed CLI later reaches its REAL prompt, the carry must be retired then.
    // If it is not, a later crash chain that ends in a tier-2 FRESH spawn
    // re-queues the old started input and re-runs a turn the resumed
    // conversation already owned (invariant guarded by the Pi test
    // "once a resumed CLI is up on that turn, a later fresh fallback does not
    // re-deliver it").
    const w = startClaudeWorker([], { delayedPrompt: true, recordTurns: true });
    w.showPrompt();
    await waitUntil(() => w.readies() >= 1, w.logs, STARTUP_MS);
    const previous = 'summarize the changes';
    child!.send({ type: 'message', content: previous, turnId: 'om_consumed' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(w.transcript, 'utf8').includes(previous), w.logs);
    await new Promise(done => setTimeout(done, 1_500));

    // CLI#0 crashes → restart → CLI#1 resume (restart count 1), delayed prompt.
    w.hidePrompt();
    const softTimeouts = w.softTimeouts();
    let exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);

    // CLI#1 hits the soft timeout and settles the interruption notice.
    await waitUntil(() => w.softTimeouts() > softTimeouts, w.logs, 30_000);
    await waitUntil(() => w.notices().length > 0, w.logs, 10_000);

    // CLI#1 then confirms its real prompt: the started carry must be retired.
    w.showPrompt();
    await waitUntil(() => w.readies() >= 2, w.logs, 20_000);
    await waitUntil(() => w.logs.join('').includes('Resumed conversation already holds 1 started input(s); not re-delivering them'), w.logs, 10_000);

    // CLI#1 crashes after confirming (the ready edge reset the restart budget).
    exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    // CLI#2 must crash before its prompt, but only after tmux has attached the
    // new generation; otherwise the backend correctly reports a fatal startup.
    w.hidePrompt();
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.processInput(2) !== undefined && w.pidMarkers() >= 3, w.logs, 15_000);

    // CLI#2 (resume, count 1) dies before its prompt → restart count 2 → CLI#3 tier-2 FRESH.
    exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('Resume fallback: dropping --resume'), w.logs, 30_000);
    await waitUntil(() => w.processInput(3) !== undefined, w.logs, 15_000);

    // CLI#3 reaches its prompt and gets the recovery note, but the original
    // started input must NOT be replayed (CLI#1 already owned that turn).
    w.showPrompt();
    await waitUntil(() => w.readies() >= 3, w.logs, 30_000);
    await waitUntil(() => (w.processInput(3) ?? '').includes(TURN_NOTE), w.logs, 20_000);
    expect(w.processInput(3) ?? '').not.toContain(previous);
    expect(w.logs.join('')).not.toContain('Re-queued 1 started input(s) for the fresh CLI');
  }, 150_000);

  it('retires the started carry on the real prompt edge after a ready-gate settle published ready early (readyHook)', async () => {
    // R3 finding: with the SessionStart ready-gate armed, the soft timeout
    // leaves the timeout marker in place (the gate still holds). The later
    // gate settle calls markPromptReady() through the marker else-if (notice
    // only) and latches isPromptReady before the genuine screen-prompt edge;
    // the C3 third else is then unreachable because markPromptReady dedupes at
    // the isPromptReady guard. The carry retirement must still happen on the
    // real evidence edge (dedup re-entry), while a crash before that edge
    // still leaves the queue for fresh requeue (covered by the readyHook=false
    // direction-A test).
    const w = startClaudeWorker([], { delayedPrompt: true, recordTurns: true, readyHook: true });
    await waitUntil(() => w.logs.join('').includes('Ready gate armed'), w.logs, 15_000);

    // CLI#0: release the gate and reveal the prompt, then consume the turn.
    child!.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);
    w.showPrompt();
    await waitUntil(() => w.readies() >= 1, w.logs, 30_000);
    const previous = 'summarize the changes';
    child!.send({ type: 'message', content: previous, turnId: 'om_consumed' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(w.transcript, 'utf8').includes(previous), w.logs);
    await new Promise(done => setTimeout(done, 1_500));

    // CLI#0 crashes → CLI#1 resume with the gate armed and no prompt marker.
    w.hidePrompt();
    const softTimeouts = w.softTimeouts();
    let exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.processInput(1) !== undefined, w.logs, 15_000);

    // CLI#1 soft timeout while the gate still holds: the marker is retained and
    // the timeout settlement is skipped.
    await waitUntil(() => w.softTimeouts() > softTimeouts, w.logs, 30_000);

    // SessionStart opens the gate and the real prompt is shown. The gate
    // settle publishes ready via the marker branch; the screen idle edge must
    // still retire the started carry on dedup re-entry.
    child!.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);
    w.showPrompt();
    await waitUntil(() => w.logs.join('').includes('Resumed conversation already holds 1 started input(s); not re-delivering them'), w.logs, 20_000);

    // CLI#1 crashes after confirming (the ready edge reset the restart budget).
    exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    // CLI#2 must crash before its prompt, but only after tmux has attached the
    // new generation; otherwise the backend correctly reports a fatal startup.
    w.hidePrompt();
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.processInput(2) !== undefined && w.pidMarkers() >= 3, w.logs, 15_000);

    // CLI#2 (resume, count 1) dies before prompt → count 2 → CLI#3 tier-2 FRESH.
    exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('Resume fallback: dropping --resume'), w.logs, 30_000);
    await waitUntil(() => w.processInput(3) !== undefined, w.logs, 15_000);

    // CLI#3 fresh: release its gate and reveal the prompt. The recovery note
    // may be delivered, but the old started input must not be replayed.
    child!.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);
    w.showPrompt();
    await waitUntil(() => (w.processInput(3) ?? '').includes(TURN_NOTE), w.logs, 30_000);
    expect(w.processInput(3) ?? '').not.toContain(previous);
    expect(w.logs.join('')).not.toContain('Re-queued 1 started input(s) for the fresh CLI');
  }, 180_000);

  it('names the started turns nobody continues after a crash, but not the one the note continues', async () => {
    const w = startClaudeWorker([], { recordTurns: true });
    await waitUntil(() => w.readies() > 0, w.logs, STARTUP_MS);
    const abandoned = () => w.messages.flatMap(message => message.type === 'turns_abandoned' ? message.turnIds : []);
    for (const turnId of ['om_first', 'om_last']) {
      child!.send({ type: 'message', content: `question ${turnId}`, turnId } satisfies DaemonToWorker);
      await waitUntil(() => readFileSync(w.transcript, 'utf8').includes(`question ${turnId}`), w.logs);
    }
    await new Promise(done => setTimeout(done, 1_500));
    await w.crashAndResume();
    await waitUntil(() => abandoned().length > 0, w.logs);
    await waitUntil(() => (w.processInput(1) ?? '').includes(TURN_NOTE), w.logs);
    expect(abandoned()).toEqual(['om_first']);
  }, 120_000);
});
