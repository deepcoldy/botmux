import { sessionReadyHookCommand } from '../src/adapters/hook-command.js';
import { FAKE_PI_SUBMIT_READY_EMIT } from './helpers/fake-pi-submit-ready.js';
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

// The real worker resumes a fake Pi whose previous process died mid-turn (the
// 10-21 tmux server loss): the resumed CLI must receive the restart note and
// the daemon one user_notify. pty backend only — never the host tmux server.

// The workers below run with locale zh; expectations come from the same
// i18n keys and builders, so they pin what a message says, not its wording.
setDefaultLocale('zh');
const TURN_NOTE = restartInterruptionNote({ turnOpen: true, tasks: [] });
const piNotice = (noteDelivered: boolean) => restartInterruptionNotice(
  { turnOpen: true, tasks: [] }, { cliName: lookupCliDisplayName('pi') ?? 'CLI', noteDelivered },
);

let child: ChildProcess | undefined;
let root: string | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise<void>(done => child!.once('exit', () => done()));
    child.kill('SIGKILL');
    await Promise.race([stopped, new Promise<void>(done => setTimeout(done, 2_000))]);
  }
  child = undefined;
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

const PASTE_END = '\x1b[201~';
const OPEN_TURN_ROWS = [
  { role: 'user', content: [{ type: 'text', text: 'review PR 2048' }] },
  { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-0', name: 'read', arguments: { path: 'src/a.ts' } }] },
];

function setup(name: string, opts: { recordTurns: boolean; history?: object[] }) {
  root = mkdtempSync(join(tmpdir(), `botmux-${name}-`));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const cliSessionId = 'deadbeef-1234-4678-9abc-def012345680';
  const sessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
  mkdirSync(sessionsDir, { recursive: true });
  const transcript = join(sessionsDir, `20261020_${cliSessionId}.jsonl`);
  writeFileSync(transcript, (opts.history ?? []).map(message => JSON.stringify({
    type: 'message', timestamp: '2026-10-20T20:40:00.000Z', message,
  })).map(line => `${line}\n`).join(''));
  const inputLog = join(root, 'input.log');
  const crashFlag = join(root, 'crash');
  const busyFlag = join(root, 'busy');
  const fakePi = join(root, 'fake-pi');
  // Records every byte typed into it (one `--- start` line per process). With
  // recordTurns, a submitted line is written as Pi writes a turn cut off mid
  // tool call: the user record and an assistant `toolUse`, no final.
  // Dynamic import: runs as CommonJS or ESM, whatever package.json sits above
  // the temp dir.
  writeFileSync(fakePi, `#!/usr/bin/env node
import('node:fs').then(fs => {
fs.appendFileSync(${JSON.stringify(inputLog)}, '--- start\\n');
process.stdout.write('pi> ');
// The busy flag makes this fake stream Working from startup to simulate a
// CLI that never reaches its prompt (queued-input tests); the native
// session_start proof must not fire in that scenario, or the Pi gate would
// force ready past the busy simulation. For the crash-choreography tests the
// proof is also delayed past the first ticks: generations the test kills via
// crashFlag right after spawn must die before the proof releases the gate,
// matching the intended "resumed CLI dies before reaching its prompt" window.
// The delay mirrors real Pi startup, where session_start fires only after UI
// mount, extension init and managed-tool setup.
if (!fs.existsSync(${JSON.stringify(busyFlag)})) {
  const submitReadyTimer = setTimeout(() => {
${FAKE_PI_SUBMIT_READY_EMIT}
  }, 250);
  submitReadyTimer.unref?.();
}
let typed = '';
process.stdin.on('data', chunk => {
  const text = chunk.toString();
  fs.appendFileSync(${JSON.stringify(inputLog)}, text);
  typed += text;
  if (!${opts.recordTurns} || !typed.includes(${JSON.stringify(PASTE_END)}) || !/[\\r\\n]$/.test(typed)) return;
  const prompt = typed.replace(/\\x1b\\[20[01]~/g, '').trim();
  typed = '';
  const now = new Date().toISOString();
  const row = message => JSON.stringify({ type: 'message', timestamp: now, message });
  fs.appendFileSync(${JSON.stringify(transcript)}, [
    row({ role: 'user', content: [{ type: 'text', text: prompt }] }),
    row({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-' + Date.now(), name: 'read', arguments: { path: 'src/a.ts' } }] }),
  ].join('\\n') + '\\n');
});
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(crashFlag)})) { fs.unlinkSync(${JSON.stringify(crashFlag)}); process.exit(1); }
  if (fs.existsSync(${JSON.stringify(busyFlag)})) process.stdout.write('Working...\\n');
}, 20);
});
`);
  chmodSync(fakePi, 0o755);
  /** Input the n-th CLI process (0-based) received; complete once its paste ended. */
  const processInput = (n: number): string | undefined => {
    const processes = existsSync(inputLog) ? readFileSync(inputLog, 'utf8').split('--- start\n').slice(1) : [];
    return processes[n];
  };
  // Per test: a worker's owned CLI scope is named after the session, and a
  // previous test's teardown must not reach this test's CLI.
  const sid = `sid-${name}`;
  const unsentJournal = join(dataDir, 'turn-marks', `${sid}.unsent.json`);
  return { dataDir, cliSessionId, transcript, crashFlag, busyFlag, fakePi, processInput, sid, unsentJournal };
}

function startWorker(env: ReturnType<typeof setup>, init: Partial<Extract<DaemonToWorker, { type: 'init' }>> = {}) {
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env, HOME: root!, SESSION_DATA_DIR: env.dataDir,
      BOTMUX_SESSION_ID: env.sid, LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.send({
    type: 'init', sessionId: env.sid, chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: env.dataDir, cliId: 'pi', cliPathOverride: env.fakePi, cliSessionId: env.cliSessionId,
    backendType: 'pty', prompt: '', larkAppId: 'app_test', larkAppSecret: 'test-only', locale: 'zh', ...init,
  } satisfies DaemonToWorker);
  const notices = () => messages.filter((msg): msg is Extract<WorkerToDaemon, { type: 'user_notify' }> => msg.type === 'user_notify');
  return { messages, logs, notices };
}

async function crashAndRestart(env: ReturnType<typeof setup>, w: ReturnType<typeof startWorker>): Promise<void> {
  writeFileSync(env.crashFlag, '1');
  await waitUntil(() => w.messages.some(msg => msg.type === 'claude_exit'), w.logs);
  child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
}

describe('worker restart interruption notice (real worker, fake Pi)', () => {
  it('does not re-run a turn the CLI already started; hands it the note under that turn instead (#1650 on 10-21)', async () => {
    // The CLI wrote the message's user record and was working on it (mid tool
    // call) when the pane went away, twice.
    const env = setup('restart-started-turn', { recordTurns: true });
    const w = startWorker(env);
    await waitUntil(() => w.messages.some(msg => msg.type === 'prompt_ready'), w.logs, STARTUP_MS);
    child!.send({ type: 'message', content: 'review PR 1650', turnId: 'om_turn1' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(env.transcript, 'utf8').includes('review PR 1650'), w.logs);
    // Let the bridge read that record back.
    await new Promise(done => setTimeout(done, 1_500));
    await crashAndRestart(env, w);

    await waitUntil(() => !!env.processInput(1)?.includes(PASTE_END), w.logs);
    expect(env.processInput(1)).toContain(TURN_NOTE);
    expect(env.processInput(1)).not.toContain('review PR 1650');
    expect(w.notices()).toHaveLength(1);
    expect(w.notices()[0]).toMatchObject({ turnId: 'om_turn1' });
    expect(w.notices()[0].message).toBe(piNotice(true));
  }, 120_000);

  it('still re-delivers a started turn when the restart falls back to a fresh session', async () => {
    const env = setup('restart-started-fresh', { recordTurns: true });
    const w = startWorker(env);
    await waitUntil(() => w.messages.some(msg => msg.type === 'prompt_ready'), w.logs, STARTUP_MS);
    child!.send({ type: 'message', content: 'review PR 1650', turnId: 'om_turn1' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(env.transcript, 'utf8').includes('review PR 1650'), w.logs);
    await new Promise(done => setTimeout(done, 1_500));
    await crashAndRestart(env, w);
    // The resumed CLI dies before reaching its prompt: the next restart is the
    // second in a row and starts a fresh session, which never saw the message.
    const spawns = () => (w.logs.join('').match(/Spawning fresh CLI/g) ?? []).length;
    await waitUntil(() => spawns() >= 2, w.logs);
    writeFileSync(env.crashFlag, '1');
    await waitUntil(() => w.messages.filter(msg => msg.type === 'claude_exit').length >= 2, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('Resume fallback: dropping --resume'), w.logs);
    await waitUntil(() => !!env.processInput(2)?.includes(PASTE_END), w.logs);
    expect(env.processInput(2)).toContain('review PR 1650');
    // Cold ready (60s) plus the second-crash/fresh-fallback event chain.
  }, 150_000);

  it('once a resumed CLI is up on that turn, a later fresh fallback does not re-deliver it', async () => {
    const env = setup('restart-started-settled', { recordTurns: true });
    const w = startWorker(env);
    const promptReadies = () => w.messages.filter(msg => msg.type === 'prompt_ready').length;
    await waitUntil(() => promptReadies() >= 1, w.logs, STARTUP_MS);
    child!.send({ type: 'message', content: 'review PR 1650', turnId: 'om_turn1' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(env.transcript, 'utf8').includes('review PR 1650'), w.logs);
    await new Promise(done => setTimeout(done, 1_500));
    await crashAndRestart(env, w);
    // The resumed CLI reaches its prompt (it holds the turn and gets the note)…
    await waitUntil(() => promptReadies() >= 2 && !!env.processInput(1)?.includes(PASTE_END), w.logs);
    await new Promise(done => setTimeout(done, 1_500));
    // …then dies twice in a row, the second time before its prompt: the
    // fallback starts a fresh session.
    const exits = () => w.messages.filter(msg => msg.type === 'claude_exit').length;
    writeFileSync(env.crashFlag, '1');
    await waitUntil(() => exits() >= 2, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    const spawns = () => (w.logs.join('').match(/Spawning fresh CLI/g) ?? []).length;
    await waitUntil(() => spawns() >= 3, w.logs);
    writeFileSync(env.crashFlag, '1');
    await waitUntil(() => exits() >= 3, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('Resume fallback: dropping --resume'), w.logs);
    await waitUntil(() => promptReadies() >= 3 && env.processInput(3) !== undefined, w.logs);
    await new Promise(done => setTimeout(done, 1_500));
    expect(env.processInput(3)).not.toContain('review PR 1650');
    // Three crash/restart generations; keep the outer bound above the 60s
    // cold-ready window plus the sequential fallback event waits.
  }, 180_000);

  it('replays an input the CLI died before recording, with the note in front of it', async () => {
    // History ends mid-turn; this worker reports that once (notice only), then
    // a new message is typed in and the CLI dies before writing its record.
    const env = setup('restart-note-replay', { recordTurns: false, history: OPEN_TURN_ROWS });
    const w = startWorker(env, { resume: true });
    await waitUntil(() => w.notices().length === 1 && w.messages.some(msg => msg.type === 'prompt_ready'), w.logs, STARTUP_MS);
    child!.send({ type: 'message', content: 'review PR 2072', turnId: 'om_turn1' } satisfies DaemonToWorker);
    await waitUntil(() => !!env.processInput(0)?.includes(PASTE_END), w.logs);
    await crashAndRestart(env, w);

    await waitUntil(() => !!env.processInput(1)?.includes(PASTE_END), w.logs);
    const resumed = env.processInput(1)!;
    // The in-flight carry-over re-delivers the input, led by the note.
    expect(resumed.indexOf(TURN_NOTE)).toBeGreaterThanOrEqual(0);
    expect(resumed.indexOf(TURN_NOTE)).toBeLessThan(resumed.indexOf('review PR 2072'));
    expect(resumed.split(TURN_NOTE)).toHaveLength(2);
    expect(w.notices()).toHaveLength(2);
    expect(w.notices()[1]).toMatchObject({ turnId: 'om_turn1' });
    expect(w.notices()[1].message).toBe(piNotice(true));
  }, 120_000);

  it('hands the note in alone, under the last turn, when nothing is left to replay', async () => {
    // The previous process was mid-turn (its transcript ends on a tool call);
    // the last input it got was consumed, so nothing is carried over.
    const env = setup('restart-note-alone', { recordTurns: false, history: OPEN_TURN_ROWS });
    const w = startWorker(env, { resume: true });
    await waitUntil(() => w.messages.some(msg => msg.type === 'prompt_ready'), w.logs, STARTUP_MS);
    // This worker's first resume already reported the open turn (notice only:
    // it had written nothing yet).
    await waitUntil(() => w.notices().length === 1, w.logs);
    expect(w.notices()[0].message).toBe(piNotice(false));
    const readyCount = () => w.messages.filter(msg => msg.type === 'prompt_ready').length;
    const before = readyCount();
    child!.send({ type: 'message', content: 'keep going', turnId: 'om_turn2' } satisfies DaemonToWorker);
    await waitUntil(() => !!env.processInput(0)?.includes(PASTE_END) && readyCount() > before, w.logs);
    await crashAndRestart(env, w);

    await waitUntil(() => !!env.processInput(1)?.includes(PASTE_END), w.logs);
    const resumed = env.processInput(1)!;
    expect(resumed).toContain(TURN_NOTE);
    expect(resumed).not.toContain('keep going');
    expect(w.notices()).toHaveLength(2);
    expect(w.notices()[1]).toMatchObject({ turnId: 'om_turn2' });
    expect(w.notices()[1].message).toBe(piNotice(true));
  }, 120_000);

  it('re-delivers an argv-baked first prompt the CLI died before starting (#1931 / #1841 / #2016 on 10-21)', async () => {
    // A message cold-starts the session; Pi takes it as a launch argument. The
    // pane is gone before Pi shows any sign of running it.
    const env = setup('restart-argv-prompt', { recordTurns: false });
    const w = startWorker(env, { resume: true, prompt: 'review PR 1931', turnId: 'om_cold' });
    await waitUntil(() => env.processInput(0) !== undefined && w.logs.join('').includes('Argv-baked first prompt'), w.logs, STARTUP_MS);
    await crashAndRestart(env, w);

    await waitUntil(() => !!env.processInput(1)?.includes(PASTE_END), w.logs);
    expect(env.processInput(1)).toContain('review PR 1931');
    // Delivered, so nothing to report.
    expect(w.notices()).toHaveLength(0);
  }, 120_000);

  it('a message still queued when the daemon stops the worker reaches the next worker\'s CLI', async () => {
    const env = setup('restart-unsent', { recordTurns: false });
    writeFileSync(env.busyFlag, '1');
    const first = startWorker(env, { resume: true });
    await waitUntil(() => env.processInput(0) !== undefined, first.logs, STARTUP_MS);
    // The CLI never reaches its prompt, so the message waits in the worker.
    child!.send({ type: 'message', content: 'check the deploy', turnId: 'om_queued' } satisfies DaemonToWorker);
    await new Promise(done => setTimeout(done, 500));
    expect(env.processInput(0)).not.toContain('check the deploy');
    const exited = new Promise<void>(done => child!.once('exit', () => done()));
    child!.kill('SIGTERM');
    await exited;
    expect(existsSync(env.unsentJournal)).toBe(true);

    rmSync(env.busyFlag, { force: true });
    const second = startWorker(env, { resume: true });
    await waitUntil(() => !!env.processInput(1)?.includes(PASTE_END), second.logs, STARTUP_MS);
    expect(env.processInput(1)).toContain('check the deploy');
    // Written to the CLI: nothing is left for a later worker to report.
    await waitUntil(() => !existsSync(`${env.unsentJournal}.taken`), second.logs);
    expect(existsSync(env.unsentJournal)).toBe(false);
  }, 120_000);

  it('reports messages as unconfirmed when the worker delivering them died first', async () => {
    const env = setup('restart-unsent-unconfirmed', { recordTurns: false });
    writeFileSync(env.busyFlag, '1');
    const first = startWorker(env, { resume: true });
    await waitUntil(() => env.processInput(0) !== undefined, first.logs, STARTUP_MS);
    child!.send({ type: 'message', content: 'check the deploy', turnId: 'om_queued' } satisfies DaemonToWorker);
    await new Promise(done => setTimeout(done, 500));
    let exited = new Promise<void>(done => child!.once('exit', () => done()));
    child!.kill('SIGTERM');
    await exited;
    // The next worker takes them back but is killed outright before its CLI is
    // ready to receive them.
    const second = startWorker(env, { resume: true });
    await waitUntil(() => env.processInput(1) !== undefined
      && existsSync(`${env.unsentJournal}.taken`), second.logs, STARTUP_MS);
    exited = new Promise<void>(done => child!.once('exit', () => done()));
    child!.kill('SIGKILL');
    await exited;

    rmSync(env.busyFlag, { force: true });
    const third = startWorker(env, { resume: true });
    await waitUntil(() => third.notices().length > 0 && third.messages.some(msg => msg.type === 'prompt_ready'), third.logs, STARTUP_MS);
    expect(third.notices()).toHaveLength(1);
    expect(third.notices()[0]).toMatchObject({ turnId: 'om_queued' });
    expect(third.notices()[0].message).toBe(t('worker.unsent_inputs_unconfirmed', { count: 1 }));
    await new Promise(done => setTimeout(done, 800));
    expect(env.processInput(2)).not.toContain('check the deploy');
    // Three worker generations, each with a 60s cold-start gate.
  }, 150_000);

  it('reports a message saved too long ago as not delivered instead of typing it in', async () => {
    const env = setup('restart-unsent-expired', { recordTurns: false });
    mkdirSync(join(env.dataDir, 'turn-marks'), { recursive: true });
    writeFileSync(env.unsentJournal, JSON.stringify({
      version: 1, savedAtMs: Date.now() - 25 * 60 * 60 * 1000, inputs: [{ content: 'stale request', turnId: 'om_stale' }],
    }));
    const w = startWorker(env, { resume: true });
    await waitUntil(() => w.notices().length > 0 && w.messages.some(msg => msg.type === 'prompt_ready'), w.logs, STARTUP_MS);
    expect(w.notices()[0]).toMatchObject({ turnId: 'om_stale' });
    expect(w.notices()[0].message).toBe(t('worker.unsent_inputs_expired', { count: 1 }));
    await new Promise(done => setTimeout(done, 800));
    expect(env.processInput(0)).not.toContain('stale request');
  }, 120_000);

  it('a restart after a finished turn says nothing', async () => {
    const env = setup('restart-quiet', {
      recordTurns: false,
      history: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'hello' }] },
      ],
    });
    const w = startWorker(env, { resume: true });
    await waitUntil(() => w.messages.some(msg => msg.type === 'prompt_ready'), w.logs, STARTUP_MS);
    await new Promise(done => setTimeout(done, 800));
    expect(w.notices()).toHaveLength(0);
    expect(env.processInput(0)).not.toContain(TURN_NOTE);
  }, 120_000);
});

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
  const sid = `sid-restart-claude-${++claudeWorkers}`;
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
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.send({
    type: 'init', sessionId: sid, chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: workDir, cliId: 'claude-code', cliPathOverride: fakeClaude, cliSessionId,
    backendType: 'pty', prompt: '', resume: true, larkAppId: 'app_test', larkAppSecret: 'test-only', locale: 'zh',
  } satisfies DaemonToWorker);
  const notices = () => messages.filter((msg): msg is Extract<WorkerToDaemon, { type: 'user_notify' }> => msg.type === 'user_notify');
  const readies = () => messages.filter(msg => msg.type === 'prompt_ready').length;
  const crashCli = () => writeFileSync(crashFlag, '1');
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
  return { transcript, messages, logs, notices, readies, crashAndResume, crashCli, processInput, showPrompt, hidePrompt };
}

describe('worker restart interruption notice (real worker, fake Claude Code)', () => {
  it.each([false, true])('reports the interrupted task once at the first prompt timeout (queued=%s)', async queued => {
    const w = startClaudeWorker(claudeBackgroundTaskRows({ killedMinutesAgo: 1 }), { delayedPrompt: true });
    const marker = 'check pending tests';
    if (queued) child!.send({ type: 'message', content: marker, turnId: 'om_delayed' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates and flushing queued messages'), w.logs, 40_000);
    await waitUntil(() => w.notices().length > 0, w.logs, 2_000);
    expect(w.notices()).toHaveLength(1);
    expect(w.notices()[0].message).toContain('bqcj23cgb');
    w.showPrompt();
    if (queued) {
      await waitUntil(() => !!w.processInput(0)?.includes(marker), w.logs, 12_000);
      const typed = w.processInput(0)!;
      expect(typed).toContain('bqcj23cgb');
      expect(typed.indexOf('bqcj23cgb')).toBeLessThan(typed.indexOf(marker));
      expect(typed.split(marker)).toHaveLength(2);
      expect(w.notices()[0].turnId).toBe('om_delayed');
    } else {
      await waitUntil(() => w.readies() > 0, w.logs, 45_000);
      expect(w.processInput(0) ?? '').not.toContain('bqcj23cgb');
    }
    expect(w.notices()).toHaveLength(1);
  }, 90_000);

  it('waits for the real ready hook when the first prompt timeout cannot release a queued input', async () => {
    const w = startClaudeWorker(claudeBackgroundTaskRows({ killedMinutesAgo: 1 }), { delayedPrompt: true, readyHook: true });
    await waitUntil(() => w.logs.join('').includes('Ready gate armed'), w.logs, 15_000);
    child!.send({ type: 'message', content: 'behind the startup selector', turnId: 'om_gated' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates and flushing queued messages'), w.logs, 30_000);
    expect(w.notices()).toHaveLength(0);
    expect(w.processInput(0) ?? '').not.toContain('behind the startup selector');
    child!.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);
    w.showPrompt();
    await waitUntil(() => !!w.processInput(0)?.includes('behind the startup selector'), w.logs, 20_000);
    expect(w.processInput(0)).toContain('bqcj23cgb');
    expect(w.notices().map(notice => notice.turnId)).toEqual(['om_gated']);
  }, 70_000);

  it('only notifies at a soft timeout when the previous input was consumed and no new input is queued', async () => {
    const w = startClaudeWorker([], { delayedPrompt: true, recordTurns: true });
    w.showPrompt();
    await waitUntil(() => w.readies() > 0, w.logs, STARTUP_MS);
    const previous = 'summarize the changes';
    child!.send({ type: 'message', content: previous, turnId: 'om_consumed' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(w.transcript, 'utf8').includes(previous), w.logs);
    await new Promise(done => setTimeout(done, 1_500));
    w.hidePrompt();
    w.crashCli();
    await waitUntil(() => w.messages.some(message => message.type === 'claude_exit'), w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates'), w.logs, 30_000);
    await waitUntil(() => w.notices().length > 0, w.logs);
    expect(w.notices()[0]).toMatchObject({
      turnId: 'om_consumed',
      message: restartInterruptionNotice({ turnOpen: true, tasks: [] }, {
        cliName: lookupCliDisplayName('claude-code') ?? 'CLI', noteDelivered: false,
      }),
    });
    const before = w.readies();
    w.showPrompt();
    await waitUntil(() => w.readies() > before, w.logs);
    expect(w.processInput(1)).not.toContain(TURN_NOTE);
    expect(w.processInput(1)).not.toContain(previous);
    expect(w.notices()).toHaveLength(1);
    // The first ready gate now uses the 60s startup budget; keep outer above it.
  }, 90_000);

  it('does not settle a replaced CLI timeout when the new session gate opens', async () => {
    const w = startClaudeWorker(claudeBackgroundTaskRows({ killedMinutesAgo: 1 }), { delayedPrompt: true, readyHook: true });
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates'), w.logs, 30_000);
    expect(w.notices()).toHaveLength(0);
    w.crashCli();
    await waitUntil(() => w.messages.some(message => message.type === 'claude_exit'), w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.processInput(1) !== undefined, w.logs);
    child!.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('Ready-gate settle done'), w.logs);
    expect(w.notices()).toHaveLength(0);
    w.showPrompt();
    await waitUntil(() => w.notices().length > 0, w.logs);
    expect(w.notices()).toHaveLength(1);
    expect(w.notices()[0].message).toContain('bqcj23cgb');
    expect(w.processInput(1)).not.toContain('bqcj23cgb');
  }, 75_000);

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
    let exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);

    // The resumed CLI never shows a prompt; its soft timeout settles the note.
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates'), w.logs, 30_000);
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
    let exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);

    // CLI#1 hits the soft timeout and settles the interruption notice.
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates'), w.logs, 30_000);
    await waitUntil(() => w.notices().length > 0, w.logs, 10_000);

    // CLI#1 then confirms its real prompt: the started carry must be retired.
    w.showPrompt();
    await waitUntil(() => w.readies() >= 2, w.logs, 20_000);
    await waitUntil(() => w.logs.join('').includes('Resumed conversation already holds 1 started input(s); not re-delivering them'), w.logs, 10_000);

    // CLI#1 crashes after confirming (the ready edge reset the restart budget).
    exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.processInput(2) !== undefined, w.logs, 15_000);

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
    let exits = w.messages.filter(message => message.type === 'claude_exit').length;
    w.crashCli();
    await waitUntil(() => w.messages.filter(message => message.type === 'claude_exit').length > exits, w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.processInput(1) !== undefined, w.logs, 15_000);

    // CLI#1 soft timeout while the gate still holds: the marker is retained and
    // the timeout settlement is skipped.
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates'), w.logs, 30_000);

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
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.processInput(2) !== undefined, w.logs, 15_000);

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

  it('reads the Claude transcript at the bridge baseline, names the killed background task, and says it once per worker', async () => {
    // Killed a minute ago: within any time bound, so only the per-worker
    // dedupe keeps the next crash from reporting it again.
    const w = startClaudeWorker(claudeBackgroundTaskRows({ killedMinutesAgo: 1 }));
    await waitUntil(() => w.notices().length > 0, w.logs, 45_000);
    expect(w.notices()).toHaveLength(1);
    // No turn cut off, one task named; this new worker never wrote a turn, so
    // the CLI is not handed the note.
    expect(w.notices()[0].message).toBe(restartInterruptionNotice({
      turnOpen: false,
      tasks: [{ taskId: 'bqcj23cgb', kind: 'shell', description: 'Wait for CI run 1 to complete' }],
    }, { cliName: lookupCliDisplayName('claude-code') ?? 'CLI', noteDelivered: false }));

    await w.crashAndResume();
    expect(w.notices()).toHaveLength(1);
  }, 90_000);

  it('does not re-send a message whose user record Claude Code already wrote; hands it the note instead', async () => {
    const w = startClaudeWorker([
      { type: 'user', uuid: 'p0', timestamp: minutesAgo(200), message: { role: 'user', content: 'hi' } },
      { type: 'assistant', uuid: 'a0', timestamp: minutesAgo(199), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] } },
    ], { recordTurns: true });
    await waitUntil(() => w.readies() > 0, w.logs, 45_000);
    child!.send({ type: 'message', content: 'review PR 1931', turnId: 'om_c1' } satisfies DaemonToWorker);
    await waitUntil(() => readFileSync(w.transcript, 'utf8').includes('review PR 1931'), w.logs);
    await new Promise(done => setTimeout(done, 1_500));
    await w.crashAndResume();
    await waitUntil(() => !!w.processInput(1)?.includes(TURN_NOTE), w.logs);
    await new Promise(done => setTimeout(done, 1_000));
    expect(w.processInput(1)).not.toContain('review PR 1931');
    expect(w.notices()).toHaveLength(1);
    expect(w.notices()[0]).toMatchObject({ turnId: 'om_c1' });
  }, 90_000);

  it('a stop made long before the CLI ended is not reported once the worker has seen that end', async () => {
    // Nothing interrupted when this worker starts. Later the transcript shows
    // the task stopped an hour ago (a TUI stop on an idle session looks just
    // like an exit kill); the worker saw its CLI end just now, so it is not
    // reported. A new worker without that record would report it.
    const w = startClaudeWorker([
      { type: 'user', uuid: 'p0', timestamp: minutesAgo(200), message: { role: 'user', content: 'hi' } },
      { type: 'assistant', uuid: 'a0', timestamp: minutesAgo(199), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] } },
    ]);
    await waitUntil(() => w.readies() > 0, w.logs, 45_000);
    expect(w.notices()).toHaveLength(0);
    appendFileSync(w.transcript, claudeBackgroundTaskRows({ killedMinutesAgo: 60 }).slice(1)
      .map(row => `${JSON.stringify(row)}\n`).join(''));
    await w.crashAndResume();
    expect(w.notices()).toHaveLength(0);
  }, 90_000);
});
