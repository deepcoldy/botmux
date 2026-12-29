import { sessionReadyHookCommand } from '../src/adapters/hook-command.js';
import { FAKE_PI_SUBMIT_READY_EMIT } from './helpers/fake-pi-submit-ready.js';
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

// The real worker resumes a fake Pi whose previous process died mid-turn (the
// 10-21 tmux server loss): the resumed CLI must receive the restart note and
// the daemon one user_notify. Real tmux runs inside the per-file test fence.

// The workers below run with locale zh; expectations come from the same
// i18n keys and builders, so they pin what a message says, not its wording.
setDefaultLocale('zh');
const TURN_NOTE = restartInterruptionNote({ turnOpen: true, tasks: [] });
const piNotice = (noteDelivered: boolean) => restartInterruptionNotice(
  { turnOpen: true, tasks: [] }, { cliName: lookupCliDisplayName('pi') ?? 'CLI', noteDelivered },
);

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

const inputSubmitted = (input: string | undefined): boolean => input !== undefined && /[\r\n]$/.test(input);
const OPEN_TURN_ROWS = [
  { role: 'user', content: [{ type: 'text', text: 'review PR 2048' }] },
  { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-0', name: 'read', arguments: { path: 'src/a.ts' } }] },
];

function setup(name: string, opts: { recordTurns: boolean; history?: object[] }) {
  root = mkdtempSync(join(tmpdir(), `botmux-${name}-`));
  mkdirSync(join(root, '.botmux'), { mode: 0o700 });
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
  const holdReadyFlag = join(root, 'hold-ready');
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
// force ready past the busy simulation. The hold-ready flag withholds it from a
// generation the test kills before its prompt. The delay mirrors real Pi
// startup, where session_start fires only after UI mount, extension init and
// managed-tool setup.
if (!fs.existsSync(${JSON.stringify(busyFlag)}) && !fs.existsSync(${JSON.stringify(holdReadyFlag)})) {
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
  if (!${opts.recordTurns} || !/[\\r\\n]$/.test(typed)) return;
  // Both direct bracketed paste and tmux paste-buffer end with a real Enter.
  if (typed.includes('\\x1b[200~') && !typed.includes('\\x1b[201~')) return;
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
  /** Input the n-th CLI process (0-based) received; complete once Enter arrived. */
  const processInput = (n: number): string | undefined => {
    const processes = existsSync(inputLog) ? readFileSync(inputLog, 'utf8').split('--- start\n').slice(1) : [];
    return processes[n];
  };
  // Tmux keeps only the first eight session-id characters in its short name.
  // Put all entropy there so an orphaned pane can never join another case.
  const sid = `${randomBytes(4).toString('hex')}-${name}`;
  tmuxSession = `bmx-${sid.slice(0, 8)}`;
  const unsentJournal = join(dataDir, 'turn-marks', `${sid}.unsent.json`);
  return { dataDir, cliSessionId, transcript, crashFlag, busyFlag, holdReadyFlag, fakePi, processInput, sid, unsentJournal };
}

function startWorker(env: ReturnType<typeof setup>, init: Partial<Extract<DaemonToWorker, { type: 'init' }>> = {}) {
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...process.env, HOME: root!, SESSION_DATA_DIR: env.dataDir,
      BOTMUX_SESSION_ID: env.sid, LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only',
      // The CLI dies on purpose here: confirm the missing pane quickly.
      BOTMUX_TEST_LIFECYCLE_SETBACK_BASE_MS: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.send({
    type: 'init', sessionId: env.sid, chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: env.dataDir, cliId: 'pi', cliPathOverride: env.fakePi, cliSessionId: env.cliSessionId,
    backendType: 'tmux', prompt: '', larkAppId: 'app_test', larkAppSecret: 'test-only', locale: 'zh', ...init,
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

    await waitUntil(() => inputSubmitted(env.processInput(1)), w.logs);
    expect(env.processInput(1)).toContain(TURN_NOTE);
    expect(env.processInput(1)).not.toContain('review PR 1650');
    await waitUntil(() => w.notices().length === 1, w.logs);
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
    writeFileSync(env.holdReadyFlag, '1');
    await crashAndRestart(env, w);
    // The resumed CLI dies before reaching its prompt: the next restart is the
    // second in a row and starts a fresh session, which never saw the message.
    const spawns = () => (w.logs.join('').match(/Spawning fresh CLI/g) ?? []).length;
    const pidMarkers = () => (w.logs.join('').match(/CLI PID marker written/g) ?? []).length;
    // Do not exit inside tmux's pre-attach startup circuit: that is a fatal
    // launch error, not the post-spawn/pre-prompt crash this case exercises.
    await waitUntil(() => spawns() >= 2 && pidMarkers() >= 2 && env.processInput(1) !== undefined, w.logs);
    writeFileSync(env.crashFlag, '1');
    await waitUntil(() => w.messages.filter(msg => msg.type === 'claude_exit').length >= 2, w.logs);
    rmSync(env.holdReadyFlag);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('Resume fallback: dropping --resume'), w.logs);
    await waitUntil(() => inputSubmitted(env.processInput(2))
      && env.processInput(2)!.includes('review PR 1650'), w.logs);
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
    await waitUntil(() => promptReadies() >= 2 && inputSubmitted(env.processInput(1)), w.logs);
    await new Promise(done => setTimeout(done, 1_500));
    // …then dies twice in a row, the second time before its prompt: the
    // fallback starts a fresh session.
    const exits = () => w.messages.filter(msg => msg.type === 'claude_exit').length;
    writeFileSync(env.crashFlag, '1');
    await waitUntil(() => exits() >= 2, w.logs);
    writeFileSync(env.holdReadyFlag, '1');
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    const spawns = () => (w.logs.join('').match(/Spawning fresh CLI/g) ?? []).length;
    const pidMarkers = () => (w.logs.join('').match(/CLI PID marker written/g) ?? []).length;
    // Wait for the backend to finish attaching CLI#2 before crashing it; an
    // earlier exit is tmux's fatal startup circuit, not a resumable CLI crash.
    await waitUntil(() => spawns() >= 3 && pidMarkers() >= 3 && env.processInput(2) !== undefined, w.logs);
    writeFileSync(env.crashFlag, '1');
    await waitUntil(() => exits() >= 3, w.logs);
    rmSync(env.holdReadyFlag);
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
    await waitUntil(() => inputSubmitted(env.processInput(0)), w.logs);
    await crashAndRestart(env, w);

    await waitUntil(() => inputSubmitted(env.processInput(1)), w.logs);
    const resumed = env.processInput(1)!;
    // The in-flight carry-over re-delivers the input, led by the note.
    expect(resumed.indexOf(TURN_NOTE)).toBeGreaterThanOrEqual(0);
    expect(resumed.indexOf(TURN_NOTE)).toBeLessThan(resumed.indexOf('review PR 2072'));
    expect(resumed.split(TURN_NOTE)).toHaveLength(2);
    await waitUntil(() => w.notices().length === 2, w.logs);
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
    await waitUntil(() => inputSubmitted(env.processInput(0)) && readyCount() > before, w.logs);
    await crashAndRestart(env, w);

    await waitUntil(() => inputSubmitted(env.processInput(1)), w.logs);
    const resumed = env.processInput(1)!;
    expect(resumed).toContain(TURN_NOTE);
    expect(resumed).not.toContain('keep going');
    await waitUntil(() => w.notices().length === 2, w.logs);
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

    await waitUntil(() => inputSubmitted(env.processInput(1)), w.logs);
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

    // The old direct backend died with its worker. Tmux deliberately preserves
    // the pane, so remove that fixture's pane to request the same cold respawn.
    killWorkerTmuxSession(tmuxSession!);
    rmSync(env.busyFlag, { force: true });
    const second = startWorker(env, { resume: true });
    await waitUntil(() => inputSubmitted(env.processInput(1)), second.logs, STARTUP_MS);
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
    // A persistent pane outlives the first worker's SIGTERM; this case needs a
    // second CLI process to take the journaled input, so cold-respawn it.
    killWorkerTmuxSession(tmuxSession!);
    // The next worker takes them back but is killed outright before its CLI is
    // ready to receive them.
    const second = startWorker(env, { resume: true });
    await waitUntil(() => env.processInput(1) !== undefined
      && existsSync(`${env.unsentJournal}.taken`), second.logs, STARTUP_MS);
    exited = new Promise<void>(done => child!.once('exit', () => done()));
    child!.kill('SIGKILL');
    await exited;

    // SIGKILL cannot tear down a persistent pane. This scenario needs a new CLI
    // process, not a third worker reattached to the second worker's busy pane.
    killWorkerTmuxSession(tmuxSession!);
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
