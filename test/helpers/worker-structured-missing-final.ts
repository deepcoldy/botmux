/**
 * Real-worker regression for a transcript-delivery turn that has a native
 * input but no terminal assistant record. Uses only a private tmux server and
 * the existing Doubao TUI double; no Doubao installation/account is required.
 */
import { execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach } from 'vitest';
import { spawnTsScript } from './ts-runner.js';
import { privateTmuxEnv } from './private-tmux-env.js';
import { killWorkerTmuxSession } from './worker-tmux-session.js';
import { writeFakeDoubaoTui } from './fake-doubao-tui.js';
import { TmuxBackend } from '../../src/adapters/backend/tmux-backend.js';
import { doubaoDataRoot } from '../../src/adapters/cli/doubao.js';
import { SessionController } from '../../src/core/session-controller.js';
import { SessionContractStore } from '../../src/services/session-contract-store.js';
import type { DaemonSession } from '../../src/core/types.js';
import type { DaemonToWorker, WorkerToDaemon } from '../../src/types.js';

export let child: ChildProcess | undefined;
let root: string | undefined;
let sessionName: string | undefined;
let tmuxEnv: NodeJS.ProcessEnv | undefined;
let tmuxRoot: string | undefined;
let contractStore: SessionContractStore | undefined;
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
  if (tmuxEnv) {
    try { execFileSync('tmux', ['-L', 'botmux', 'kill-server'], { env: tmuxEnv, timeout: 3_000, stdio: 'ignore' }); }
    catch { /* This test may not have started its private server. */ }
  }
  sessionName = undefined;
  tmuxEnv = undefined;
  if (tmuxRoot) rmSync(tmuxRoot, { recursive: true, force: true });
  tmuxRoot = undefined;
  contractStore?.close();
  contractStore = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

export const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

export function startScenario(options: { autoAck?: boolean } = {}) {
  root = mkdtempSync(join(tmpdir(), 'structured-missing-final-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const sessionId = randomUUID();
  const nativeId = '38452222222222222';
  const env = { HOME: root, USERPROFILE: root, XDG_DATA_HOME: join(root, '.local', 'share'), LOCALAPPDATA: root };
  const systemDir = join(doubaoDataRoot(env)!, 'agent_mode', '100', 'workspace',
    '.sessions', nativeId, 'agents', 'main', 'system');
  mkdirSync(systemDir, { recursive: true });
  const assignment = join(systemDir, 'assignment.md');
  const trajectory = join(systemDir, 'trajectory.jsonl');
  writeFileSync(assignment, '## [2026-01-01T00:00:00Z] 需求\nOld prompt\n\n');
  writeFileSync(trajectory, '');
  const ctlDir = join(root, 'ctl');
  mkdirSync(ctlDir);
  writeFileSync(join(ctlDir, 'no-trajectory'), '');
  // Neither collection source is available until this scenario releases it.
  writeFileSync(join(ctlDir, 'export-error'), '');
  writeFileSync(join(ctlDir, 'export.json'), JSON.stringify([{ query: 'Old prompt', response: 'Old answer' }]));
  const fakeCli = writeFakeDoubaoTui(root, { systemDir, ctlDir, inputLog: join(root, 'input.jsonl') });

  tmuxRoot = mkdtempSync('/tmp/bmx-mf-');
  tmuxEnv = privateTmuxEnv(tmuxRoot);
  delete tmuxEnv.BOTMUX_TMUX_SOCKET;
  execFileSync('tmux', ['-L', 'botmux', 'new-session', '-d', '-s', 'anchor', 'sleep', '300'],
    { env: tmuxEnv, timeout: 5_000 });
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const runtime = { runtimeId: `runtime-${sessionId}`, epoch: 1 };
  child = spawnTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: {
      ...tmuxEnv, ...env,
      SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId, BOTMUX_NO_CLAIM: '1',
      LARK_APP_ID: 'app_doubao', LARK_APP_SECRET: 'test-only',
      BOTMUX_TEST_DOUBAO_EXPORT_DEADLINE_MS: String(MISSING_FINAL_DEADLINE_MS),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const ackNotice = (msg: { turnId?: string; noticeId?: string }) => {
    if (!msg.turnId || !msg.noticeId) throw new Error('notice ACK requires exact turn and notice IDs');
    child?.send({ type: 'structured_turn_not_collected_ack', turnId: msg.turnId, noticeId: msg.noticeId });
  };
  child.on('message', raw => {
    const msg = raw as WorkerToDaemon;
    messages.push(msg);
    if (msg.type === 'runtime_binding_started') {
      child?.send({ type: 'runtime_contract_reserved', bindingId: msg.bindingId, mayStart: true, runtime } satisfies DaemonToWorker);
    } else if (msg.type === 'runtime_binding') {
      child?.send({ type: 'runtime_contract_assigned', bindingId: msg.bindingId, runtime, mayExecute: true } satisfies DaemonToWorker);
    }
    if (options.autoAck === false) return;
    if (msg.type === 'user_notify' && msg.kind === 'structured_turn_not_collected' && msg.noticeId && msg.turnId) {
      ackNotice(msg);
    } else if (msg.type === 'turn_display_retired' && msg.noticeId) {
      ackNotice(msg);
    }
  });
  child.stdout?.on('data', data => logs.push(data.toString()));
  child.stderr?.on('data', data => logs.push(data.toString()));
  sessionName = TmuxBackend.sessionName(sessionId);
  contractStore = new SessionContractStore(dataDir, 'app_doubao');
  const daemon = {
    larkAppId: 'app_doubao', chatId: 'oc_test',
    session: { sessionId, status: 'active' },
  } as DaemonSession;
  const contractController = new SessionController(daemon, contractStore);
  const sessionContract = contractController.bindWorker(1);
  const restartAttemptId = contractController.prepareWorkerStart();
  child.send({
    type: 'init', sessionId, daemonBootId: 'structured-missing-final-boot', chatId: 'oc_test', chatType: 'group',
    rootMessageId: 'om_root', workingDir: dataDir, cliId: 'doubao', cliPathOverride: fakeCli,
    cliSessionId: nativeId, resume: true, backendType: 'tmux', launchShell: '/bin/bash',
    prompt: 'first pure-text question', turnId: 'om_turn_1', replyDelivery: 'transcript',
    restartAttemptId, sessionContract,
    sessionCommand: { version: 2, runtime, execution: contractController.admitInput('om_turn_1') },
    larkAppId: 'app_doubao', larkAppSecret: 'test-only', apiOnly: true, structuredNoticeAck: true,
  } satisfies DaemonToWorker);

  const waitUntil = async (check: () => boolean, what: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!check()) {
      if (Date.now() >= deadline || child?.exitCode != null || child?.signalCode != null) {
        throw new Error(`timed out: ${what}\n${logs.join('').slice(-10_000)}`);
      }
      await pause(50);
    }
  };
  // Write control files atomically via tmp+rename so the shared fake TUI's
  // poller never observes an empty newly-truncated `finish-<n>` file and
  // falls back to the default `ANSWER_<n>` content (#5756).
  let controlSeq = 0;
  const control = (name: string, content = '') => {
    const target = join(ctlDir, name);
    const tmp = join(ctlDir, `.${name}.tmp.${process.pid}.${++controlSeq}`);
    writeFileSync(tmp, content);
    renameSync(tmp, target);
  };
  const clear = (name: string) => { try { unlinkSync(join(ctlDir, name)); } catch { /* absent */ } };
  const finals = (turnId: string) => messages.filter(msg => msg.type === 'final_output' && msg.turnId === turnId);
  const notices = (turnId: string) => messages.filter(msg => msg.type === 'user_notify'
    && msg.turnId === turnId && (msg as { kind?: string }).kind === 'structured_turn_not_collected');
  const sendMessage = (turnId: string, content: string) => child!.send({
    type: 'message', turnId, content,
    sessionCommand: { version: 2, runtime, execution: contractController.admitInput(turnId) },
  } satisfies DaemonToWorker);
  return { messages, logs, assignment, trajectory, waitUntil, control, clear, finals, notices, sendMessage, ackNotice, dataDir, sessionId, runtime };
}

/** How long the worker waits for a final that never comes; 60s in production.
 *  Longer than one failed export attempt (5s grace), so the retry path still runs. */
const MISSING_FINAL_DEADLINE_MS = 12_000;

export async function startFirstTurn(s: ReturnType<typeof startScenario>) {
  await s.waitUntil(() => s.messages.some(msg => msg.type === 'ready'), 'worker ready');
  await s.waitUntil(() => readFileSync(s.assignment, 'utf8').includes('first pure-text question'), 'first native input');
  const readyBeforeFinish = s.messages.filter(msg => msg.type === 'prompt_ready').length;
  s.control('finish-1', 'VISIBLE_IN_THE_TERMINAL');
  await s.waitUntil(() => s.messages.filter(msg => msg.type === 'prompt_ready').length > readyBeforeFinish,
    'prompt_ready after the first native input');
}
