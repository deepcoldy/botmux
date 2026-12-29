/**
 * Doubao input that reaches the CLI while it is still busy.
 *
 * Real worker (src/worker.ts) over daemon IPC, a private tmux server, and a
 * Doubao TUI double (test/helpers/fake-doubao-tui.ts) that follows Doubao
 * 2.37's composer/queue semantics: Enter while a turn runs parks the input in
 * Doubao's own send queue, and its native user record is written only when
 * that queue is pumped after the running work ends.
 */
import { execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach } from 'vitest';
import { spawnTsScript } from './ts-runner.js';
import { privateTmuxEnv } from './private-tmux-env.js';
import { cleanupPrivateTmuxRoot } from './private-tmux-cleanup.js';
import { killWorkerTmuxSession } from './worker-tmux-session.js';
import { writeFakeDoubaoTui } from './fake-doubao-tui.js';
import { TmuxBackend } from '../../src/adapters/backend/tmux-backend.js';
import type { DaemonToWorker, WorkerToDaemon } from '../../src/types.js';

export let child: ChildProcess | undefined;
export let root: string | undefined;
export let sessionName: string | undefined;
export let tmuxEnv: NodeJS.ProcessEnv | undefined;
let tmuxRoot: string | undefined;
export const tmuxAvailable = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = new Promise<void>(done => child!.once('exit', () => done()));
    child.kill('SIGKILL');
    await Promise.race([exited, new Promise<void>(done => setTimeout(done, 2_000))]);
  }
  child = undefined;
  if (sessionName) killWorkerTmuxSession(sessionName, tmuxEnv);
  sessionName = undefined;
  // Route the private tmux root through the PR's fail-closed settled cleanup
  // (pending-intent settle, three-state death probe, identity-checked reaping).
  // It proves every server on the `botmux`/`default` sockets is dead before
  // removing tmuxRoot; on any unproven state it keeps the root and returns
  // errors, which we surface as a failing teardown instead of swallowing them
  // with an empty catch and deleting a live server's socket directory.
  if (tmuxRoot && tmuxEnv) {
    let tmuxErrors = cleanupPrivateTmuxRoot(tmuxRoot, tmuxEnv, ['botmux', 'default']);
    // A timed-out kill client is inconclusive, not evidence of a live server.
    // Re-run the settled postcondition once: success still requires explicit
    // death proofs; every other failure remains fail-closed on the first pass.
    if (tmuxErrors.length > 0 && tmuxErrors.every(error => error.includes('spawn_error:ETIMEDOUT'))) {
      await pause(100);
      tmuxErrors = cleanupPrivateTmuxRoot(tmuxRoot, tmuxEnv, ['botmux', 'default']);
    }
    if (tmuxErrors.length) throw new Error(tmuxErrors.join('\n'));
  }
  tmuxRoot = undefined;
  tmuxEnv = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

export const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

export function startScenario(opts: { submitDelayMs?: number; pasteDelayMs?: number; fresh?: boolean; exportOnly?: boolean; backend?: 'tmux' | 'pty'; handoff?: boolean; localSync?: boolean; exportDeadlineMs?: number } = {}) {
  root = mkdtempSync(join(tmpdir(), 'doubao-late-start-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const sessionId = randomUUID();
  const nativeId = '38451111111111111';
  const systemDir = join(root, ...(process.platform === 'darwin' ? ['Library', 'Application Support'] : ['.local', 'share']),
    'doubao_cli', 'agent_mode', '100', 'workspace',
    '.sessions', nativeId, 'agents', 'main', 'system');
  mkdirSync(systemDir, { recursive: true });
  const assignment = join(systemDir, 'assignment.md');
  writeFileSync(assignment, opts.fresh ? '' : '## [2026-01-01T00:00:00Z] 需求\nOld prompt\n\n');
  const trajectory = join(systemDir, 'trajectory.jsonl');
  writeFileSync(trajectory, opts.fresh ? '' : JSON.stringify({ role: 'assistant', content: 'Old answer' }) + '\n');
  const ctlDir = join(root, 'ctl');
  const inputLog = join(root, 'input.jsonl');
  const fakeCli = writeFakeDoubaoTui(root, { systemDir, ctlDir, inputLog });
  writeFileSync(join(ctlDir, 'export.json'), JSON.stringify(opts.fresh ? [] : [{ query: 'Old prompt', response: 'Old answer' }]));
  if (opts.exportOnly) writeFileSync(join(ctlDir, 'export-only'), '');
  if (opts.submitDelayMs) writeFileSync(join(ctlDir, 'submit-delay'), String(opts.submitDelayMs));
  if (opts.pasteDelayMs) writeFileSync(join(ctlDir, 'paste-delay'), String(opts.pasteDelayMs));
  // Unix socket paths are bounded; keep the private tmux dir short.
  tmuxRoot = mkdtempSync('/tmp/bmx-dl-');
  tmuxEnv = privateTmuxEnv(tmuxRoot);
  delete tmuxEnv.BOTMUX_TMUX_SOCKET;
  execFileSync('tmux', ['-L', 'botmux', 'new-session', '-d', '-s', 'anchor', 'sleep', '300'],
    { env: tmuxEnv, timeout: 5_000 });
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const workerEnv = {
    ...tmuxEnv, HOME: root, USERPROFILE: root, XDG_DATA_HOME: join(root, '.local', 'share'),
    SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId, BOTMUX_NO_CLAIM: '1',
    LARK_APP_ID: 'app_doubao', LARK_APP_SECRET: 'test-only',
    // Held input is released by this re-check; the scenarios wait for it, not for its length.
    BOTMUX_TEST_SUBMIT_DEFERRED_RECHECK_MS: '3000',
    ...(opts.exportDeadlineMs ? { BOTMUX_TEST_DOUBAO_EXPORT_DEADLINE_MS: String(opts.exportDeadlineMs) } : {}),
  };
  const init = {
    type: 'init', sessionId, daemonBootId: 'doubao-late-start-boot', chatId: 'oc_test', chatType: 'group',
    rootMessageId: 'om_root', workingDir: dataDir, cliId: 'doubao', cliPathOverride: fakeCli,
    ...(opts.fresh ? {} : { cliSessionId: nativeId, resume: true }),
    backendType: opts.backend ?? 'tmux', launchShell: '/bin/bash', replyDelivery: 'transcript',
    prompt: opts.fresh
      ? `<session_id>${sessionId}</session_id>\n<user_message>first task: inspect the build</user_message>`
      : 'first task: inspect the build', turnId: 'om_turn_1',
    larkAppId: 'app_doubao', larkAppSecret: 'test-only', apiOnly: !opts.localSync,
    ...(opts.localSync ? { promptInjection: 'none' as const } : {}),
    ...(opts.handoff ? { finalOutputHandoff: { version: 2, token: 'fixture-token', admitNew: true } } : {}),
  } satisfies DaemonToWorker;
  const spawnObserver = (message: DaemonToWorker) => {
    child = spawnTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'), env: workerEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', raw => {
      const event = raw as WorkerToDaemon;
      messages.push(event);
      if (opts.handoff && event.type === 'final_output' && event.handoff) {
        child!.send({ type: 'final_output_settled', ...event.handoff });
      }
    });
    child.stdout?.on('data', data => logs.push(data.toString()));
    child.stderr?.on('data', data => logs.push(data.toString()));
    child.send(message);
  };
  sessionName = TmuxBackend.sessionName(sessionId);
  spawnObserver(init);
  const waitUntil = async (check: () => boolean, what: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() >= deadline || child?.exitCode != null || child?.signalCode != null) {
        throw new Error(`timed out: ${what}\n${logs.join('').slice(-8000)}`);
      }
      await pause(50);
    }
  };
  // Write control files atomically via tmp+rename so the fake TUI's poller
  // never observes an empty newly-truncated `finish-<n>` file and falls back
  // to the default `ANSWER_<n>` content (#5756).
  let controlSeq = 0;
  const control = (name: string, content = '') => {
    const target = join(ctlDir, name);
    const tmp = join(ctlDir, `.${name}.tmp.${process.pid}.${++controlSeq}`);
    writeFileSync(tmp, content);
    renameSync(tmp, target);
  };
  const clear = (name: string) => { try { unlinkSync(join(ctlDir, name)); } catch { /* absent */ } };
  const assignmentText = () => readFileSync(assignment, 'utf8');
  const pastes = (needle: string) => (existsSync(inputLog) ? readFileSync(inputLog, 'utf8') : '')
    .split('\n').filter(Boolean).map(line => JSON.parse(line).data as string)
    .join('').split(needle).length - 1;
  const finals = (turnId: string) => messages.filter(msg => msg.type === 'final_output' && msg.turnId === turnId);
  const uncollected = (turnId: string) => messages.filter(msg => msg.type === 'user_notify'
    && (msg as { kind?: string }).kind === 'structured_turn_not_collected' && msg.turnId === turnId);
  const sendMessage = (turnId: string, content: string, dispatchAttempt?: number) => child!.send({
    type: 'message', turnId, content, ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
  } satisfies DaemonToWorker);
  /** A person pressing keys in the Web terminal. */
  const pressInTerminal = (...keys: string[]) => execFileSync('tmux', ['-L', 'botmux', 'send-keys', '-t', sessionName!, ...keys],
    { env: tmuxEnv, timeout: 5_000 });
  const pressEnterInTerminal = () => pressInTerminal('Enter');
  const pane = () => execFileSync('tmux', ['-L', 'botmux', 'capture-pane', '-p', '-t', sessionName!],
    { env: tmuxEnv, timeout: 5_000 }).toString();
  const notices = (turnId: string) => messages.filter(msg => msg.type === 'user_notify' && msg.turnId === turnId);
  const restartObserver = async () => {
    const previous = child!;
    previous.kill('SIGTERM');
    await waitUntil(() => previous.exitCode !== null || previous.signalCode !== null, 'observer detached');
    spawnObserver({ ...init, cliSessionId: nativeId, resume: true, prompt: '', turnId: undefined });
  };
  return {
    messages, logs, waitUntil, control, clear, assignmentText, pastes, finals, uncollected, sendMessage,
    pressEnterInTerminal, pressInTerminal, pane, notices,
    trajectory, ctlDir, dataDir, sessionId, restartObserver,
  };
}

export async function finishFirstTurn(s: ReturnType<typeof startScenario>): Promise<void> {
  await s.waitUntil(() => s.messages.some(msg => msg.type === 'ready'), 'worker ready');
  await s.waitUntil(() => s.assignmentText().includes('first task'), 'turn 1 native start', 30_000);
  s.control('finish-1', 'FIRST_ANSWER');
  await s.waitUntil(() => s.finals('om_turn_1').length > 0, 'turn 1 reply forwarded');
  await s.waitUntil(() => s.messages.filter(msg => msg.type === 'prompt_ready').length >= 2, 'idle after turn 1');
}
