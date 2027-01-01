import { sessionReadyHookCommand } from '../src/adapters/hook-command.js';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { setDefaultLocale, t } from '../src/i18n/index.js';
import { lookupCliDisplayName } from '../src/adapters/cli/display-names.js';
import { restartInterruptionNote, restartInterruptionNotice } from '../src/services/restart-interruption.js';
import { config } from '../src/config.js';
import * as bots from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';

// The workers below run with locale zh; expectations come from the same
// i18n keys and builders, so they pin what a message says, not its wording.
setDefaultLocale('zh');
const TURN_NOTE = restartInterruptionNote({ turnOpen: true, tasks: [] });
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
  workerPool.setActiveSessionsRegistry(undefined);
  vi.restoreAllMocks();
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

function startClaudeWorker(rows: object[], opts: { recordTurns?: boolean; delayedPrompt?: boolean; readyHook?: boolean; unsupportedSubmitKey?: boolean } = {}) {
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
  if (opts.unsupportedSubmitKey) writeFileSync(join(root, '.claude', 'keybindings.json'), JSON.stringify({
    bindings: [{ context: 'Chat', bindings: { 'cmd+enter': 'chat:submit', enter: 'chat:newline' } }],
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
  return { sid, dataDir, transcript, messages, logs, notices, readies, crashAndResume, crashCli, softTimeouts, processInput, showPrompt, hidePrompt };
}
describe('worker restart interruption notice (real worker, fake Claude Code)', () => {
  it.each([false, true])('reports the interrupted task once at the first prompt timeout (queued=%s)', async queued => {
    const w = startClaudeWorker(claudeBackgroundTaskRows({ killedMinutesAgo: 1 }), { delayedPrompt: true });
    const marker = 'check pending tests';
    if (queued) child!.send({ type: 'message', content: marker, turnId: 'om_delayed' } satisfies DaemonToWorker);
    await waitUntil(() => w.logs.join('').includes('First prompt timeout — enabling screen updates and flushing queued messages'), w.logs, 40_000);
    // With an input queued, the notice waits until that input carries the note in.
    await waitUntil(() => queued ? w.logs.join('').includes('note queued for the resumed CLI') : w.notices().length > 0, w.logs, 2_000);
    expect(w.notices()).toHaveLength(queued ? 0 : 1);
    w.showPrompt();
    if (queued) {
      await waitUntil(() => !!w.processInput(0)?.includes(marker), w.logs, 12_000);
      const typed = w.processInput(0)!;
      expect(typed).toContain('bqcj23cgb');
      expect(typed.indexOf('bqcj23cgb')).toBeLessThan(typed.indexOf(marker));
      expect(typed.split(marker)).toHaveLength(2);
      await waitUntil(() => w.notices().length > 0, w.logs, 2_000);
      expect(w.notices()[0]).toMatchObject({ turnId: 'om_delayed', noteDelivered: true });
    } else {
      await waitUntil(() => w.readies() > 0, w.logs, 45_000);
      expect(w.processInput(0) ?? '').not.toContain('bqcj23cgb');
    }
    expect(w.notices()).toHaveLength(1);
    expect(w.notices()[0].message).toContain('bqcj23cgb');
    expect(!!w.notices()[0].noteDelivered).toBe(queued);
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
    // The input log write and the `user_notify` IPC are separate async steps;
    // under loaded shards the notice can land just after the input is visible
    // (#6714). Wait for the turn-scoped notice before asserting the exact list.
    await waitUntil(
      () => w.notices().some(notice => notice.turnId === 'om_gated'),
      w.logs,
      EVENT_MS,
    );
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
    const softTimeouts = w.softTimeouts();
    w.crashCli();
    await waitUntil(() => w.messages.some(message => message.type === 'claude_exit'), w.logs);
    child!.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await waitUntil(() => w.softTimeouts() > softTimeouts, w.logs, 30_000);
    await waitUntil(() => w.notices().length > 0, w.logs);
    expect(w.notices()[0]).toMatchObject({
      message: restartInterruptionNotice({ turnOpen: true, tasks: [] }, {
        cliName: lookupCliDisplayName('claude-code') ?? 'CLI', noteDelivered: false,
      }),
    });
    // The daemon refuses a notice naming a turn already submitted once.
    expect(w.notices()[0].turnId).toBeUndefined();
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

  it('tells the next CLI about the same task when this one dies after the note was typed but before it took the turn', async () => {
    const rows = claudeBackgroundTaskRows({ killedMinutesAgo: 1 });
    // The turn is still open: every later scan finds unfinished work too, so a second note replaces the first.
    const w = startClaudeWorker([...rows.slice(0, 3), rows.at(-1)!]);
    child!.send({ type: 'message', content: 'check pending tests', turnId: 'om_m1' } satisfies DaemonToWorker);
    await waitUntil(() => !!w.processInput(0)?.includes('check pending tests') && w.notices().length > 0, w.logs, STARTUP_MS);
    await w.crashAndResume();
    await waitUntil(() => !!w.processInput(1)?.includes('check pending tests'), w.logs, STARTUP_MS);
    for (const process of [0, 1]) expect(w.processInput(process)!.split('bqcj23cgb')).toHaveLength(2);
  }, 180_000);

  it('posts an undelivered restart notice through the daemon when Claude rejects before any bytes', async () => {
    const w = startClaudeWorker(claudeBackgroundTaskRows({ killedMinutesAgo: 1 }), { unsupportedSubmitKey: true });
    config.session.dataDir = w.dataDir;
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined);
    vi.spyOn(bots, 'getBot').mockReturnValue({
      config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
      resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
    } as any);
    const ds = {
      session: {
        currentReplyTarget: { rootMessageId: 'om_human', turnId: 'om_human', updatedAt: new Date().toISOString() },
        sessionId: w.sid, chatId: 'oc_test', chatType: 'group', status: 'active', cliId: 'claude-code',
        createdAt: new Date().toISOString(), workerGeneration: 1,
      },
      larkAppId: 'app_test', chatId: 'oc_test', chatType: 'group', scope: 'chat',
      workerGeneration: 1, workerPort: 0, workerToken: 'token',
      spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(),
    } as unknown as DaemonSession;
    const active = new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]);
    const topic: string[] = [];
    workerPool.initWorkerPool({
      sessionReply: vi.fn(async (...args: unknown[]) => { topic.push(String(args[1])); return `om_reply_${topic.length}`; }),
      getSessionWorkingDir: () => w.dataDir, getActiveCount: () => active.size, closeSession: vi.fn(),
    } as any);
    workerPool.setActiveSessionsRegistry(active);
    (ds as any).worker = child;
    workerPool.__testOnly_setupWorkerHandlers(ds, child as any, undefined, 1);

    child!.send({ type: 'message', content: 'continue the CI watch', turnId: 'om_unsupported_submit' } satisfies DaemonToWorker);
    await waitUntil(() => w.notices().some(message => message.kind === 'restart_interruption'), w.logs, STARTUP_MS);
    expect(w.processInput(0) ?? '').not.toContain('bqcj23cgb');
    const notices = w.notices().filter(message => message.kind === 'restart_interruption');
    expect(notices).toHaveLength(1);
    expect(notices[0].noteDelivered).not.toBe(true);
    expect(notices[0].turnId).toBeUndefined();
    expect(notices[0].interruptedTurnId).toBe('om_unsupported_submit');
    const expectedNotice = restartInterruptionNotice({
      turnOpen: false,
      tasks: [{ taskId: 'bqcj23cgb', kind: 'shell', description: 'Wait for CI run 1 to complete' }],
    }, { cliName: lookupCliDisplayName('claude-code') ?? 'CLI', noteDelivered: false });
    expect(notices[0].message).toBe(expectedNotice);
    // A known zero-byte refusal settles now; the five-second missing-write
    // timer is only a fallback for an input that vanished without a verdict.
    await waitUntil(() => w.notices().some(message => message.kind !== 'restart_interruption'), w.logs);
    const writeFailure = w.notices().find(message => message.kind !== 'restart_interruption')!;
    expect(w.messages.indexOf(notices[0])).toBeLessThan(w.messages.indexOf(writeFailure));
    const posted = () => topic.filter(text => text === expectedNotice);
    await waitUntil(() => posted().length === 1, w.logs);
    expect(posted()).toEqual([expectedNotice]);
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
