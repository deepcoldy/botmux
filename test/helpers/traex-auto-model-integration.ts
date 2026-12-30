// Shared real-Worker/PTY fixture for the TraeX auto-model integration suites,
// kept in one place so each suite stays well inside the bun leg's per-file wall.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, unlinkSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeAll } from 'vitest';
import { cleanupPrivateTmuxRoot } from './private-tmux-cleanup.js';
import { nodeTsRunnerPrefix } from './ts-runner.js';
import { privateTmuxEnv } from './private-tmux-env.js';
import { workerTestModules, useWorkerTestModulesCleanup, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './worker-test-modules.js';
import type { DaemonToWorker, WorkerToDaemon } from '../../src/types.js';
import { resolveCodexRpcInput } from '../../src/services/codex-rpc-input-policy.js';
import { killWorkerTmuxSession } from './worker-tmux-session.js';
import { readJsonLines } from './read-json-lines.js';
import { observedCleanupOk, observedResourcesGone, type ObservedCleanupState } from './busy-input-cleanup.js';
import { t } from '../../src/i18n/index.js';
import { lookupCliDisplayName } from '../../src/adapters/cli/display-names.js';
import { traexAutoModelPolicyKey } from '../../src/services/traex-auto-model.js';
import { pruneSavedTraexModelPool } from '../../src/services/traex-model-pool-prune.js';
import { restartInterruptionNote, restartInterruptionNotice } from '../../src/services/restart-interruption.js';
import { SessionController } from '../../src/core/session-controller.js';
import { SessionContractStore } from '../../src/services/session-contract-store.js';
import { sameWorker } from '../../src/services/session-contract.js';
import { loadWorkerPoolClosure } from './worker-pool-function-harness.js';
import { retireWorkerIpc } from './worker-ipc-teardown.js';
import type { DaemonSession } from '../../src/core/types.js';
import { messages as zhMessages } from '../../src/i18n/zh.js';
const interruptedTurn = { turnOpen: true, tasks: [] };
export const interruptionNote = () => restartInterruptionNote(interruptedTurn);
export const interruptionNotices = (messages: WorkerToDaemon[]) => messages.filter(message =>
  message.type === 'user_notify' && [true, false].some(noteDelivered =>
    message.message === restartInterruptionNotice(interruptedTurn, {
      cliName: lookupCliDisplayName('traex') ?? 'CLI', noteDelivered,
    })));

// Structural match for both capacity-switch notices, with OR without load.
// Production legitimately falls back to the no-load template when a model-load
// reply loses the startup race. Derive the longest shared literal across all
// four templates (including substrings of literal runs, since their prefixes
// differ), rather than matching only the two `_with_load` variants. A copy edit
// moves the assertion and the worker-side hold hook together.
const capacityNoticeTemplates = [
  zhMessages['worker.traex_auto_model.capacity_switch'],
  zhMessages['worker.traex_auto_model.capacity_switch_with_load'],
  zhMessages['worker.traex_auto_model.queued_backup'],
  zhMessages['worker.traex_auto_model.queued_backup_with_load'],
] as const;

function longestSharedLiteral(templates: readonly string[]): string {
  const [source, ...others] = templates;
  let longest = '';
  for (const run of source!.split(/\{[^}]*\}/)) {
    for (let start = 0; start < run.length; start++) {
      for (let end = run.length; end > start + 3; end--) {
        const candidate = run.slice(start, end).trim();
        if (candidate.length <= longest.length) continue;
        if (others.every(template => template.includes(candidate))) longest = candidate;
      }
    }
  }
  return longest;
}

export const modelOrderNoticeFragment = longestSharedLiteral(capacityNoticeTemplates);
// Fail at module load if the four templates diverge so the hold hook cannot
// silently stop matching and turn the regression into a notice-count timeout.
if (!modelOrderNoticeFragment) {
  throw new Error('capacity switch templates (with and without load) share no >=4-char literal fragment');
}

export const children: ChildProcess[] = [];
const roots: string[] = [];
const panes: string[] = [];
const privateTmuxServers: Array<{ root: string; env: NodeJS.ProcessEnv }> = [];
const observedPanes: Array<{ socket: string; env: NodeJS.ProcessEnv; output: string; worker: ChildProcess; messages: WorkerToDaemon[] }> = [];
export const contractHandles: SessionContractStore[] = [];
export const contractEvents: Promise<unknown>[] = [];

interface FixtureCleanupScope {
  children: ChildProcess[];
  roots: string[];
  panes: string[];
  privateTmuxServers: Array<{ root: string; env: NodeJS.ProcessEnv }>;
  observedPanes: Array<{ socket: string; env: NodeJS.ProcessEnv; output: string; worker: ChildProcess; messages: WorkerToDaemon[] }>;
  contractHandles: SessionContractStore[];
  contractEvents: Promise<unknown>[];
}

async function cleanupFixtureScope(scope: FixtureCleanupScope): Promise<void> {
  const cleanupErrors: string[] = [];
  for (const child of scope.children.splice(0)) {
    // Host replies to messages the worker sent just before the kill may
    // still be in flight (contractEvents are awaited below).
    retireWorkerIpc(child);
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = new Promise(resolveExit => child.once('exit', resolveExit));
      child.kill('SIGKILL');
      await Promise.race([stopped, new Promise(resolveWait => setTimeout(resolveWait, 2_000))]);
    }
  }
  for (const pane of scope.panes.splice(0)) {
    killWorkerTmuxSession(`=${pane}`);
  }
  for (const server of scope.privateTmuxServers.splice(0)) {
    cleanupErrors.push(...cleanupPrivateTmuxRoot(server.root, server.env, ['default', 'botmux']));
  }
  for (const item of scope.observedPanes.splice(0)) {
    const receipts = item.messages.flatMap((message, index) => {
      if (!['turn_input_received', 'turn_input_committed', 'turn_input_rejected', 'turn_execution_started', 'native_input_consumed', 'turn_terminal'].includes(message.type)) return [];
      const value = message as any;
      return [{ observedSequence: index + 1, type: value.type, turnId: value.turnId, dispatchAttempt: value.dispatchAttempt, errorCode: value.errorCode }];
    });
    writeFileSync(join(item.output, 'worker-input-events.json'), JSON.stringify(receipts, null, 2));
    let serverPid: string | undefined;
    let panePid: string | undefined;
    try {
      const target = `bmx-${item.env.BOTMUX_SESSION_ID!.slice(0, 8)}`;
      serverPid = execFileSync('tmux', ['-L', item.socket, 'display-message', '-p', '#{pid}'], { env: item.env, timeout: 5_000 }).toString().trim();
      panePid = execFileSync('tmux', ['-L', item.socket, 'display-message', '-p', '-t', target, '#{pane_pid}'], { env: item.env, timeout: 5_000 }).toString().trim();
      writeFileSync(join(item.output, 'private-pane.txt'), execFileSync('tmux', ['-L', item.socket, 'capture-pane', '-p', '-t', target], { env: item.env, timeout: 5_000 }));
    } catch { /* startup may have failed before pane creation */ }
    const result: ObservedCleanupState & Record<string, unknown> = { workerPid: item.worker.pid, workerExitCode: item.worker.exitCode, workerSignal: item.worker.signalCode };
    const socket = join(item.env.TMUX_TMPDIR!, `tmux-${process.getuid!()}`, item.socket);
    result.socketPath = socket;
    const ready = readJsonLines(join(item.output, 'cli.jsonl')).find((event: any) => event.type === 'ready') as any;
    const processState = (pid?: string | number) => {
      if (!pid) return 'not_started';
      try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[0]; }
      catch { return 'absent'; }
    };
    const refresh = () => {
      result.serverState = processState(serverPid);
      result.paneState = processState(panePid);
      result.cliState = ready ? processState(ready.pid) : undefined;
      if (existsSync(socket) && ['absent', 'Z'].includes(result.serverState as string)) {
        try {
          const stat = lstatSync(socket);
          if (stat.isSocket() && stat.uid === process.getuid!()) unlinkSync(socket);
        } catch { /* another cleanup pass may already have removed it */ }
      }
      result.socketAbsent = !existsSync(socket);
    };
    // A busy private server can answer after the first 5s client timeout. Retry
    // once and poll actual process/socket state; never hide a surviving resource.
    for (let attempt = 0; attempt < 2; attempt++) {
      result.stopAttempts = attempt + 1;
      try {
        execFileSync('tmux', ['-L', item.socket, 'kill-server'], { env: item.env, stdio: 'pipe', timeout: 5_000 });
        result.serverStopped = true;
        delete result.error;
      } catch (error) {
        result.serverStopped = false;
        result.error = String((error as any).stderr || error);
      }
      for (let poll = 0; poll < 100; poll++) {
        refresh();
        if (observedResourcesGone(result)) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (observedResourcesGone(result)) {
        result.serverStopped = true;
        break;
      }
    }
    refresh();
    if (observedResourcesGone(result)) result.serverStopped = true;
    result.serverPid = serverPid;
    result.panePid = panePid;
    writeFileSync(join(item.output, 'cleanup.json'), JSON.stringify(result, null, 2));
    if (!observedCleanupOk(result)) cleanupErrors.push(`${item.socket}: ${JSON.stringify(result)}`);
  }
  await Promise.all(scope.contractEvents.splice(0));
  for (const store of scope.contractHandles.splice(0)) store.close();
  for (const root of scope.roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (cleanupErrors.length) throw new Error(`Observed fixture cleanup failed:\n${cleanupErrors.join('\n')}`);
}

const sharedScope: FixtureCleanupScope = {
  children, roots, panes, privateTmuxServers, observedPanes, contractHandles, contractEvents,
};

/** Each suite registers the shared worker/pane/contract cleanup once, and
 *  pre-warms the compiled worker snapshot in `beforeAll` so test #1's own
 *  timeout budget does not pay one-time compilation on loaded CI runners. */
export function useTraexAutoModelIntegrationCleanup(): void {
  beforeAll(() => {
    workerTestModules({ forceSource: !!process.env.BOTMUX_TEST_WORKER_BINARY });
  }, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);
  useWorkerTestModulesCleanup();
  afterEach(async () => {
    await cleanupFixtureScope(sharedScope);
  });
}

export function rows(path: string): any[] {
  return readJsonLines(path);
}

export async function fixture(enabled: boolean, loadData: false | 'busy' | 'ordered' = false, reselectPerTurn = false,
  rpcPolicy?: { override?: boolean; global: boolean }, restoreWithoutBanner = false, startupExtraArgs?: string,
  freshStart = false, activityMode?: 'working' | 'queue-after-second' | 'delayed-first-queue' | 'gated-first-queue' | 'delayed-first-rollout', terminalDelayMs = 0,
  holdSecondModelOrderNotice = false, exitFirstReplacement = false, holdPreferredSuccessor = false,
  quota?: { code: string; message?: string; trigger?: 'quota' | 'capacity'; queueModels?: string[];
    modelErrors?: Record<string, { codex_error_info: string; message?: string }>;
    exhaustLast?: boolean; initial?: boolean; blocked?: boolean; effort?: 'high' },
  delayedHistoryReceipt?: { submission: number; ms: number },
  preflight?: { enabled: boolean; initialPrompt?: string; dispatchAttempt?: number;
    probe?: 'success' | 'timeout' | 'failure'; timeoutMs?: number; catalogModels?: string[];
    catalogAfterStart?: string[] },
  restoreInterruptedStructuredTurn = false, restoreExhaustedOnLast = false, withContract = false,
  resumeRolloutDelayMs = 0, observation?: { runId: string; output: string; socket: string },
  nativeStatus: 'normal' | 'legacy' | 'off' | 'delayed' | 'missing' | 'early' = 'normal',
  continuationGrantHold = false) {
  const scope = sharedScope;
  const root = mkdtempSync(join(tmpdir(), 'botmux-auto-model-'));
  // Private tmux starts the user's shell in this empty HOME. Suppress zsh's
  // first-run wizard so it cannot consume the managed CLI launch command.
  writeFileSync(join(root, '.zshrc'), '# isolated test shell\n');
  scope.roots.push(root);
  if (observation) writeFileSync(join(root, '.zshrc'), '# Isolated test HOME: suppress first-run shell wizard.\n');
  const dataDir = join(root, 'session');
  const traeHome = join(root, '.trae');
  const cliDir = join(traeHome, 'cli');
  const nativeId = observation ? randomUUID() : '00000000-0000-7000-8000-000000000555';
  const rollouts = join(cliDir, 'sessions', '2026', '10', '21');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(rollouts, { recursive: true });
  const rolloutPath = join(rollouts, `rollout-2026-10-21T00-00-00-${nativeId}.jsonl`);
  const historyPath = join(cliDir, 'history.jsonl');
  const submissions = join(root, 'submissions.jsonl');
  const launches = join(root, 'launches.jsonl');
  const rpcRequests = join(root, 'catalog-requests.jsonl');
  const poolConfigPath = join(root, 'pool-config.json');
  const release = join(root, 'release');
  const secondModelOrderNoticeRelease = join(root, 'second-model-order-notice.release');
  const terminalFenceRelease = join(root, 'terminal-fence-release');
  const continuationGrantHoldFile = join(root, 'continuation-grant-hold');
  if (continuationGrantHold) writeFileSync(continuationGrantHoldFile, 'hold');
  const capacityPaint = join(root, 'capacity-paint');
  const dequeued = join(root, 'dequeued.jsonl');
  const crash = join(root, 'crash');
  const replacementExit = join(root, 'replacement-exit');
  const removeCliAfterCatalog = join(root, 'remove-cli-after-catalog');
  if (exitFirstReplacement) writeFileSync(replacementExit, '1');
  writeFileSync(rolloutPath, '');
  writeFileSync(historyPath, '');
  const fake = join(root, 'fake-traex');
  writeFileSync(fake, `#!${nodeTsRunnerPrefix().command}
const fs = require('node:fs');
if (process.argv[2] === 'debug') {
  fs.appendFileSync(${JSON.stringify(rpcRequests)}, JSON.stringify({ method: 'debug/models' }) + '\\n');
  process.stdout.write(JSON.stringify({ models: [] })); process.exit(0);
}
if (process.argv[2] === 'app-server') {
  let pending = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\\n')) >= 0) {
      const request = JSON.parse(pending.slice(0, end)); pending = pending.slice(end + 1);
      fs.appendFileSync(${JSON.stringify(rpcRequests)}, JSON.stringify({ method: request.method }) + '\\n');
      if (request.method === 'initialize') process.stdout.write(JSON.stringify({ id: 1, result: {} }) + '\\n');
      if (request.method === 'model/list' && ${JSON.stringify(preflight?.probe)} === 'timeout') continue;
      if (request.method === 'model/list' && ${JSON.stringify(preflight?.probe)} === 'failure') process.exit(1);
      if (request.method === 'model/list') {
        // This helper is already running and can still return a valid catalog.
        // Remove only the future launch target BEFORE writing the response:
        // the reader may terminate its helper as soon as that response arrives.
        if (fs.existsSync(${JSON.stringify(removeCliAfterCatalog)})) {
          fs.unlinkSync(${JSON.stringify(removeCliAfterCatalog)});
          fs.unlinkSync(__filename);
        }
        process.stdout.write(JSON.stringify({ id: request.id, result: {
        data: fs.existsSync(${JSON.stringify(launches)}) && ${JSON.stringify(preflight?.catalogAfterStart)} !== undefined
          ? ${JSON.stringify(preflight?.catalogAfterStart?.map(id => ({ id })))}
          : ${JSON.stringify(preflight?.catalogModels ? preflight.catalogModels.map(id => ({ id })) : loadData ? [
          { id: 'core', businessMetadata: { load: { load_percent: 180 } }, supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }] },
          { id: 'backup', businessMetadata: { load: { load_percent: loadData === 'ordered' ? 100 : 160 } }, supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }] },
          { id: 'last', businessMetadata: { load: { load_percent: loadData === 'ordered' ? 50 : 120 } }, supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }, { reasoningEffort: 'max' }] },
          { id: 'outside', businessMetadata: { load: { load_percent: 0 } } },
        ] : [{ id: 'core' }, { id: 'backup' }, { id: 'last' }])}, nextCursor: null } }) + '\\n');
      }
    }
  });
} else {
const model = process.argv[process.argv.indexOf('--model') + 1];
const nativeId = ${JSON.stringify(nativeId)};
const release = ${JSON.stringify(release)};
const rollout = ${JSON.stringify(rolloutPath)};
// Fresh-session discovery follows the native CLI's open rollout descriptor.
// Real TraeX 0.214 opens a resumed rollout up to about a second after it
// starts; a delay models that window without changing other fixtures.
let rolloutFd = process.argv.includes('resume') && ${JSON.stringify(resumeRolloutDelayMs)} > 0 ? undefined : fs.openSync(rollout, 'a');
if (rolloutFd === undefined) setTimeout(() => { rolloutFd ??= fs.openSync(rollout, 'a'); }, ${JSON.stringify(resumeRolloutDelayMs)});
const rolloutWriter = () => rolloutFd ??= fs.openSync(rollout, 'a');
if (!process.argv.includes('resume')) fs.writeSync(rolloutFd, JSON.stringify({
  type: 'session_meta', payload: { id: nativeId, cwd: process.cwd() },
}) + '\\n');
fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ model, args: process.argv.slice(2) }) + '\\n');
const exitBeforePrompt = model !== 'core' && fs.existsSync(${JSON.stringify(replacementExit)});
if (exitBeforePrompt) {
  fs.unlinkSync(${JSON.stringify(replacementExit)});
  // Let persistent backends establish their pane/pipe before the process
  // exits, while still preceding the worker's first-prompt readiness edge.
  setTimeout(() => process.exit(1), 500);
}
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\\x1b[?2004h');
let input = '', pasted = '', submitted = false, completed = false, submissionCount = 0;
let turnId;
let delayedFirstInput;
const startedAt = Date.now();
function line(payload) { fs.writeSync(rolloutWriter(), JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\\n'); }
function idle() {
  if (exitBeforePrompt) {
    process.stdout.write('\\x1b[2J\\x1b[H│ model: loading /model to change │\\n❯ Ask anything\\n');
    return;
  }
  if (${JSON.stringify(restoreWithoutBanner)} && model !== 'core') {
    if (Date.now() - startedAt < 250) {
      process.stdout.write('\\x1b[2J\\x1b[H│ model: loading /model to change │\\n│ directory: ${dataDir} │\\n❯ Explain this codebase\\n');
    } else {
      process.stdout.write('\\x1b[2J\\x1b[H■ Conversation interrupted - use /feedback if something went wrong\\n⚠ This session was recorded with model core but is resuming with backup. Consider switching back as it may affect TRAE CLI performance.\\n──────── Configure botmux environment ─\\n❯ Explain this codebase\\n───────────────────────────────────────\\n  ' + model + ' xhigh · ~ · Context 89% left\\n  ☢ Full Access · ? for shortcuts\\n');
    }
    return;
  }
  if (${activityMode === 'delayed-first-rollout'}) {
    process.stdout.write('\\x1b[2J\\x1b[H❯ Ask TraeCode CLI to do anything\\n  GPT-6-Astra xhigh · Context 99% left\\n');
    if (!submitted && ${nativeStatus !== 'off'}) process.stdout.write('\\x1b]7501;state=idle:app=traecli\\x07');
    return;
  }
  process.stdout.write('\\x1b[2J\\x1b[H╭──────────────────────────────────────────╮\\n│ model: ' + model + ' /model to change │\\n│ directory: ${dataDir} │\\n╰──────────────────────────────────────────╯\\n❯ Ask TraeCode CLI to do anything\\nContext 99% left\\n');
}
function queued(ticked = false) {
  const rank = model === 'core' ? 1590 : model === 'backup' ? 1000 : 10;
  // Leading newline keeps the queue banner off row 0 so a 50-row tmux capture
  // with trailing newline cannot scroll the banner line above the viewport.
  process.stdout.write('\\x1b[2J\\x1b[H\\n◆ Queued for capacity (20s • esc to interrupt)\\n  └ Too many requests right now. You\\'re in the queue at position ' + rank + '.\\nContext 99% left\\n');
  // Real TraeX ticks its queue elapsed timer every second; one follow-up frame
  // ensures the async headless xterm renderer commits the queue view even if a
  // screen_update tick sampled PTY activity mid-parse.
  if (!ticked) setTimeout(() => { if (submitted && !completed && !fs.existsSync(release)) queued(true); }, 250);
}
idle();
for (const delay of [100, 250, 450]) setTimeout(() => { if (!submitted) idle(); }, delay);
// queue-after-second models native capacity separately from PTY receipt. The
// worker may legally type ahead several inputs while the capacity repaint is
// delayed; only this fixture's native dequeue records execution, not the
// submissions receipt log or the worker's literal-write IPC events.
const capacityTurns = [];
const pendingCapacitySubmissions = [];
let capacityActive, capacityBlocked = false, capacityPainted = false;
function paintCapacityQueue() {
  if (capacityPainted || !fs.existsSync(${JSON.stringify(capacityPaint)})) return;
  capacityPainted = true;
  queued();
}
function dequeueCapacityTurn(turn) {
  turn.state = 'dequeued';
  capacityActive = turn;
  fs.appendFileSync(${JSON.stringify(dequeued)}, JSON.stringify({ model, text: turn.text, turnId: turn.turnId }) + '\\n');
  line({ type: 'task_started', turn_id: turn.turnId });
  line({ type: 'user_message', message: turn.text, images: [], local_images: [], text_elements: [], turn_id: turn.turnId });
  fs.writeSync(rolloutWriter(), JSON.stringify({ timestamp: new Date().toISOString(), type: 'history_mutation',
    payload: { version: 1, commit_id: turn.turnId, turn_id: turn.turnId, operation: 'append',
      items: [{ type: 'function_call', name: 'read_file', call_id: turn.turnId, arguments: '{"path":"src/a.ts"}' }] },
  }) + '\\n');
  process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (2s • esc to interrupt)\\nContext 99% left\\n');
}
function acceptCapacityTurn(turnId, text, first) {
  const turn = { turnId, text, state: 'queued' };
  capacityTurns.push(turn);
  if (!first) capacityBlocked = true;
  if (!capacityActive && !capacityBlocked) dequeueCapacityTurn(turn);
  else paintCapacityQueue();
}
function settleCapacityTurns() {
  paintCapacityQueue();
  if (!fs.existsSync(release)) return;
  capacityBlocked = false;
  let completedAny = false;
  if (capacityActive) {
    const finished = capacityActive;
    capacityActive = undefined;
    finished.state = 'completed';
    completedAny = true;
    line({ type: 'task_complete', turn_id: finished.turnId, last_agent_message: 'done', duration_ms: 1000 });
  }
  const next = capacityTurns.find(turn => turn.state === 'queued');
  if (next) dequeueCapacityTurn(next);
  else if (completedAny) idle();
}
process.stdin.on('data', chunk => {
  input += chunk;
  const start = input.indexOf('\\x1b[200~');
  const end = input.indexOf('\\x1b[201~', start + 6);
  if (start >= 0 && end >= 0) { pasted = input.slice(start + 6, end); input = input.slice(end + 6); }
  if (pasted && /[\\r\\n]/.test(input)) {
    const text = pasted; pasted = ''; input = '';
    if (text.startsWith('/rename ')) {
      const name = text.slice(8).trim();
      fs.appendFileSync(${JSON.stringify(join(cliDir, 'session_index.jsonl'))}, JSON.stringify({
        id: nativeId, thread_name: name, updated_at: new Date().toISOString(),
      }) + '\\n');
      idle();
      return;
    }
    submitted = true; completed = false;
    turnId = require('node:crypto').randomUUID();
    const submissionRow = JSON.stringify({ model, text }) + '\\n';
    if (${JSON.stringify(activityMode === 'queue-after-second')} && submissionCount > 0 && !fs.existsSync(release)) {
      // Both rows are produced by real PTY input. Appending them together makes
      // the test observe the CI 1 -> 3 window deterministically rather than
      // depending on whether its 50ms poll happens to sample the intermediate 2.
      pendingCapacitySubmissions.push(submissionRow);
      if (pendingCapacitySubmissions.length === 2) {
        fs.appendFileSync(${JSON.stringify(submissions)}, pendingCapacitySubmissions.join(''));
        pendingCapacitySubmissions.length = 0;
      }
    } else {
      pendingCapacitySubmissions.push(submissionRow);
      fs.appendFileSync(${JSON.stringify(submissions)}, pendingCapacitySubmissions.join(''));
      pendingCapacitySubmissions.length = 0;
    }
    // delayedHistoryReceipt: the Nth submit's history receipt lands after
    // writeInput's (time-scaled) in-band confirmation budget — the
    // loaded-runner timing that leaves that submit unconfirmed.
    const appendHistory = () => fs.appendFileSync(${JSON.stringify(historyPath)}, JSON.stringify({ session_id: nativeId, ts: Date.now() / 1000, text }) + '\\n');
    if (submissionCount + 1 === ${delayedHistoryReceipt?.submission ?? 0}) setTimeout(appendHistory, ${delayedHistoryReceipt?.ms ?? 0});
    else appendHistory();
    if (${activityMode === 'delayed-first-rollout'} && submissionCount === 0) {
      submissionCount++;
      delayedFirstInput = { text, turnId };
      // TraeX can still show a composer while it reports working and has yet
      // to write its first rollout record.
      if (${nativeStatus === 'normal'}) process.stdout.write('\\x1b]7501;state=working:app=traecli\\x07');
      if (${nativeStatus === 'delayed'}) setTimeout(() => {
        if (!completed) process.stdout.write('\\x1b]7501;state=working:app=traecli\\x07');
      }, 3_500);
      if (${nativeStatus === 'early'}) {
        // Native completion is real but its user row cannot be linked to the
        // pending Botmux mark. It arrives BEFORE the pre-start lease expires.
        delayedFirstInput = undefined;
        completed = true;
        line({ type: 'user_message', message: 'unlinked native input', images: [], local_images: [], text_elements: [], turn_id: turnId });
        line({ type: 'task_complete', turn_id: turnId, last_agent_message: 'done', duration_ms: 10 });
        fs.writeFileSync(release, 'allow the successor to complete');
        idle();
        process.stdout.write('\\x1b]7501;state=done:app=traecli\\x07');
        return;
      }
      idle();
      return;
    }
    if (${JSON.stringify(activityMode === 'queue-after-second')}) {
      submissionCount++;
      acceptCapacityTurn(turnId, text, submissionCount === 1);
      return;
    }
    line({ type: 'task_started', turn_id: turnId });
    line({ type: 'user_message', message: text, images: [], local_images: [], text_elements: [], turn_id: turnId });
    // Real interrupted work leaves model/tool history beyond the user receipt.
    // This also exercises the restart scan after that receipt was already read.
    fs.writeSync(rolloutWriter(), JSON.stringify({ timestamp: new Date().toISOString(), type: 'history_mutation',
      payload: { version: 1, commit_id: turnId, turn_id: turnId, operation: 'append',
        items: [{ type: 'function_call', name: 'read_file', call_id: turnId, arguments: '{"path":"src/a.ts"}' }] },
    }) + '\\n');
    submissionCount++;
    // The preferred-model successor starts on core only AFTER the pool walk
    // already reached 'last' (a prior launch row exists). Its turn is open
    // work — the release file was removed by the last model — not a capacity
    // queue. Painting Queued here would start a second pool walk for the
    // successor turn and race the later crash (observed under the tmux
    // backend, whose slower restart window let the walk fire first).
    const successorAfterReset = ${JSON.stringify(holdPreferredSuccessor)} && model === 'core'
      && fs.existsSync(${JSON.stringify(launches)})
      && fs.readFileSync(${JSON.stringify(launches)}, 'utf8').includes('"model":"last"');
    if (${JSON.stringify(!!quota)}) {
      if (${JSON.stringify(quota?.queueModels ?? [])}.includes(model)) { queued(); return; }
      process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (2s • esc to interrupt)\\nContext 99% left\\n');
      setTimeout(() => {
        completed = true;
        const failed = model !== 'last' || ${JSON.stringify(quota?.exhaustLast === true)};
        const error = ${JSON.stringify(quota?.modelErrors ?? {})}[model]
          ?? { codex_error_info: ${JSON.stringify(quota?.code ?? '')}, message: ${JSON.stringify(quota?.message)} };
        line({ type: 'task_complete', turn_id: turnId, last_agent_message: failed ? '' : 'done',
          ...(failed ? { error } : {}) });
        idle();
      }, 350);
    } else if (successorAfterReset || (${JSON.stringify(withContract || restoreWithoutBanner)} && model !== 'core')) {
      // A recovered composer in the startup-recovery scenario proceeds to
      // healthy work. A second capacity queue belongs to separate pool tests.
      process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (2s • esc to interrupt)\\nContext 99% left\\n');
    } else if (${JSON.stringify(activityMode === 'delayed-first-queue' || activityMode === 'gated-first-queue')} && model === 'core') {
      // Native submission is acknowledged before its first activity repaint.
      // Keep the previous composer visible while follow-up IPC is received. The
      // gated variant stays here until the test observes that exact queue entry.
      idle();
      if (${JSON.stringify(activityMode === 'delayed-first-queue')}) setTimeout(queued, 600);
    } else if (${JSON.stringify(activityMode !== undefined && activityMode !== 'gated-first-queue')} && (${JSON.stringify(activityMode === 'working' || activityMode === 'delayed-first-queue')} || submissionCount === 1)) {
      process.stdout.write('\\x1b[2J\\x1b[H◆ Working… (2s • esc to interrupt)\\nContext 99% left\\n');
    } else queued();
  }
});
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(crash)})) { fs.unlinkSync(${JSON.stringify(crash)}); process.exit(1); }
  if (${JSON.stringify(activityMode === 'gated-first-queue')} && model === 'core') paintCapacityQueue();
  if (${JSON.stringify(activityMode === 'queue-after-second')}) { settleCapacityTurns(); return; }
  if (submitted && !completed && fs.existsSync(release)) {
    completed = true;
    if (delayedFirstInput) {
      line({ type: 'task_started', turn_id: delayedFirstInput.turnId, root_turn_id: delayedFirstInput.turnId });
      line({ type: 'user_message', message: delayedFirstInput.text, images: [], local_images: [], text_elements: [], turn_id: delayedFirstInput.turnId });
      delayedFirstInput = undefined;
    }
    // Keep the preferred successor open so its later crash exercises the
    // ordinary interruption scan after a resumeCurrentTurn=false reset.
    if (${JSON.stringify(holdPreferredSuccessor)} && model === 'last') fs.unlinkSync(release);
    const complete = () => line({ type: 'task_complete', turn_id: turnId, last_agent_message: 'done', duration_ms: 1000 });
    // terminalDelayMs paints the composer BEFORE the authoritative terminal:
    // the exact window where a capacity-held follow-up must not be type-ahead
    // written into the still-running degraded pane.
    if (${terminalDelayMs} > 0) { idle(); setTimeout(complete, ${terminalDelayMs}); }
    else {
      complete();
      idle();
      if (${activityMode === 'delayed-first-rollout' && nativeStatus !== 'off'}) process.stdout.write('\\x1b]7501;state=done:app=traecli\\x07');
    }
  }
}, 50);
}
`);
  if (observation) {
    const helper = fileURLToPath(new URL('./busy-input-cli.cjs', import.meta.url));
    const launcher = `#!${nodeTsRunnerPrefix().command}\ntry { require(${JSON.stringify(helper)}).start(${JSON.stringify({ root, output: observation.output, runId: observation.runId, nativeId, dataDir, rollout: rolloutPath, history: historyPath, submissions })}); } catch (error) { require('node:fs').writeFileSync(${JSON.stringify(join(observation.output, 'cli-start-error.json'))}, JSON.stringify({ code:error.code, message:error.message })); throw error; }\n`;
    writeFileSync(fake, launcher);
    writeFileSync(join(observation.output, 'generated-fake-launcher.cjs'), launcher);
  }
  chmodSync(fake, 0o755);
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const sessionId = randomUUID();
  if (restoreInterruptedStructuredTurn) {
    const markTimeMs = Date.now() - 1_000;
    const timestamp = new Date(markTimeMs).toISOString();
    const interruptedPrompt = 'interrupted cold resume ask';
    writeFileSync(rolloutPath, [
      { type: 'session_meta', payload: { id: nativeId, cwd: dataDir } },
      { timestamp, type: 'event_msg', payload: { type: 'task_started', turn_id: 'native_interrupted' } },
      { timestamp, type: 'event_msg', payload: { type: 'user_message', message: interruptedPrompt, turn_id: 'native_interrupted' } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const marksDir = join(dataDir, 'turn-marks');
    mkdirSync(marksDir, { recursive: true });
    writeFileSync(join(marksDir, `${sessionId}.json.structured`), `${JSON.stringify({
      version: 1,
      pending: [{
        turnId: 'om_interrupted',
        markTimeMs,
        fingerprint: interruptedPrompt,
        jsonlPath: rolloutPath,
        offsetAtMark: 0,
      }],
    })}\n`);
  }
  const binary = process.env.BOTMUX_TEST_WORKER_BINARY;
  if (observation && binary) throw new Error('busy-input observation requires the source worker bootstrap; compiled-worker mode cannot install its loader');
  const backendType = withContract || binary || process.env.BOTMUX_TEST_WORKER_BACKEND !== 'hc' || !process.env.BOTMUX_HC_TEST_BIN
    ? 'tmux' : 'hc';
  const modules = workerTestModules({ forceSource: !!binary, runtime: backendType === 'hc' ? 'bun' : 'node' });
  let baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (backendType === 'tmux' && !observation) {
    const tmuxRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'bmx-am-'));
    baseEnv = privateTmuxEnv(tmuxRoot);
    delete baseEnv.BOTMUX_TMUX_SOCKET;
    scope.privateTmuxServers.push({ root: tmuxRoot, env: baseEnv });
  }
  const fastTimingEnv: NodeJS.ProcessEnv = observation ? {} : {
    BOTMUX_TEST_IDLE_QUIESCENCE_MS: '500',
    BOTMUX_TEST_IDLE_SPINNER_GUARD_MS: '700',
    BOTMUX_TEST_TRAEX_FIRST_PROMPT_FAST_POLL_MS: '250',
    // Moderate coprime cadence avoids starving 2-core CI runners with tmux
    // capture-pane forks while preventing phase-lock against admission retries.
    BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '670',
    BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '700',
    BOTMUX_TEST_TRAEX_QUEUE_TIMEOUT_MS: '1200',
    BOTMUX_TEST_TRAEX_BACKUP_CONFIRM_MS: '500',
    BOTMUX_TEST_TRAEX_SWITCH_COOLDOWN_MS: '1200',
    BOTMUX_TEST_TRAEX_ADMISSION_RETRY_MS: '500',
    BOTMUX_TEST_TRAEX_CATALOG_RETRY_WAIT_MS: '1000',
    BOTMUX_TEST_TRAEX_CONTINUATION_GRANT_TIMEOUT_MS: '4000',
    BOTMUX_TEST_SUBMIT_DEFERRED_RECHECK_MS: '2000',
  };
  const options = {
    cwd: resolve('.'),
    env: { ...baseEnv, ...fastTimingEnv, HOME: root, TRAE_HOME: traeHome,
      // This scenario delays the rollout, not submit confirmation. At 0.01x
      // the three 800 ms receipt polls take only 24 ms in total. On a loaded
      // PTY the history line can arrive later, when the still-unowned draft
      // must remain quarantined until the very rollout the test holds back.
      BOTMUX_TIME_SCALE: activityMode === 'delayed-first-rollout' ? '0.25' : '0.01',
      ...(activityMode === 'delayed-first-rollout' ? { BOTMUX_TEST_STRUCTURED_SUBMIT_START_GRACE_MS: nativeStatus === 'early' ? '4000' : '1500' } : {}),
      CLI_EXTRA_ARGS: startupExtraArgs ?? '', SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId, LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret',
      ...(continuationGrantHold ? { BOTMUX_TEST_TRAEX_CONTINUATION_GRANT_HOLD_FILE: continuationGrantHoldFile } : {}) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'] as any,
  };
  let entry = modules.path('worker.ts');
  if (!binary && (activityMode || holdSecondModelOrderNotice)) {
    // Test-only worker bootstrap, generated into the fixture's cleaned root.
    // - activityMode: heartbeats + capture timing for admission measurements;
    // - holdSecondModelOrderNotice: hold the worker-side send of the 2nd
    //   capacity-switch notice until the test releases it after observing the
    //   third PTY submission. This proves cross-channel ordering with an
    //   explicit barrier rather than a scheduler-dependent fixed delay.
    const tmuxImport = JSON.stringify(pathToFileURL(modules.path('adapters/backend/tmux-pipe-backend.ts')).href);
    const workerImport = JSON.stringify(pathToFileURL(modules.path('worker.ts')).href);
    const heartbeatProbe = activityMode ? `
let previous = performance.now();
setInterval(() => {
  const now = performance.now();
  if (process.connected) process.send?.({ type: 'admission_heartbeat', atMs: Date.now(), gapMs: now - previous });
  previous = now;
}, 5).unref();
const { TmuxPipeBackend } = await import(${tmuxImport});
const capture = TmuxPipeBackend.prototype.captureViewportAsync;
TmuxPipeBackend.prototype.captureViewportAsync = async function () {
  const started = performance.now();
  try { return await capture.call(this); }
  finally { if (process.connected) process.send?.({ type: 'admission_capture', elapsedMs: performance.now() - started }); }
};
` : '';
    const terminalFenceBackend = backendType === 'hc' ? 'HcBackend' : 'TmuxPipeBackend';
    const terminalFenceImport = JSON.stringify(pathToFileURL(modules.path(backendType === 'hc'
      ? 'adapters/backend/hc-backend.ts' : 'adapters/backend/tmux-pipe-backend.ts')).href);
    const terminalFenceProbe = activityMode === 'gated-first-queue' ? `
const { ${terminalFenceBackend}: TerminalFenceBackend } = await import(${terminalFenceImport});
const { existsSync: terminalFenceReleased } = await import('node:fs');
let terminalFenceTerminalSeen = false;
const terminalFenceSend = process.send?.bind(process);
if (terminalFenceSend) process.send = function (message, ...args) {
  if (message?.type === 'turn_terminal' && message.turnId === 'om_first') terminalFenceTerminalSeen = true;
  return terminalFenceSend(message, ...args);
};
const terminalFenceCapture = TerminalFenceBackend.prototype.captureViewport;
TerminalFenceBackend.prototype.captureViewport = function () {
  // Model a stale terminal read after task_complete without producing another
  // PTY edge. Only the test's explicit release lets the real composer answer.
  if (terminalFenceTerminalSeen && !terminalFenceReleased(${JSON.stringify(terminalFenceRelease)})) {
    return '\\n◆ Queued for capacity (20s • esc to interrupt)\\n  └ Too many requests right now. You\\'re in the queue at position 10.\\nContext 99% left\\n';
  }
  return terminalFenceCapture.call(this);
};
` : '';
    const delayedNoticeSend = holdSecondModelOrderNotice ? `
const { existsSync: __secondNoticeReleaseExists } = await import('node:fs');
const __modelOrderNoticeFragment = ${JSON.stringify(modelOrderNoticeFragment)};
const __secondNoticeReleasePath = ${JSON.stringify(secondModelOrderNoticeRelease)};
let __modelOrderNotices = 0;
const __realSend = process.send?.bind(process);
if (__realSend) process.send = function (msg, callback) {
  if (msg && msg.type === 'user_notify' && typeof msg.message === 'string'
    && msg.message.includes(__modelOrderNoticeFragment)) {
    __modelOrderNotices++;
    if (__modelOrderNotices === 2) {
      const releaseTimer = setInterval(() => {
        if (!__secondNoticeReleaseExists(__secondNoticeReleasePath)) return;
        clearInterval(releaseTimer);
        __realSend(msg, callback);
      }, 10);
      return true;
    }
  }
  return __realSend(msg, callback);
};
` : '';
    entry = join(root, `${activityMode ? 'observed-worker' : 'delayed-notice-worker'}.${modules.scriptExtension}`);
    writeFileSync(entry, `${delayedNoticeSend}${heartbeatProbe}${terminalFenceProbe}await import(${workerImport});
`);
  }
  if (observation) {
    options.env = { ...options.env, BOTMUX_TMUX_SOCKET: observation.socket, BOTMUX_WORKER_HTTP_HOST: '127.0.0.1' } as any;
    const backend = pathToFileURL(modules.path('adapters/backend/tmux-pipe-backend.ts')).href;
    const observer = new URL('./busy-input-worker-observer.cjs', import.meta.url).href;
    const network = new URL('./busy-input-network.cjs', import.meta.url).href;
    const loader = new URL('./busy-input-loader.mjs', import.meta.url).href;
    const observerPath = fileURLToPath(new URL('./busy-input-worker-observer.cjs', import.meta.url));
    entry = join(root, `busy-observed-worker.${modules.scriptExtension}`);
    writeFileSync(entry, `const {default:network}=await import(${JSON.stringify(network)});network.install(${JSON.stringify(root)},${JSON.stringify(observation.output)});const {register}=await import('node:module');register(${JSON.stringify(loader)},import.meta.url,{data:${JSON.stringify({ output: observation.output, observer: observerPath })}});const {TmuxPipeBackend}=await import(${JSON.stringify(backend)});const {default:observer}=await import(${JSON.stringify(observer)});observer.install(${JSON.stringify({ root, output: observation.output, runId: observation.runId })},TmuxPipeBackend);await import(${JSON.stringify(pathToFileURL(modules.path('worker.ts')).href)});\n`);
  }
  const spawnWorker = () => binary ? spawn(binary, ['__worker'], options) : modules.spawn(entry, [], options);
  const child = spawnWorker();
  scope.children.push(child);
  if (observation) scope.observedPanes.push({ socket: observation.socket, env: options.env, output: observation.output, worker: child, messages });
  const measurements: any[] = [];
  const hostErrors: unknown[] = [];
  const terminalDeliveries: WorkerToDaemon[] = [];
  const noticeDeliveries: WorkerToDaemon[] = [];
  const ds = { larkAppId: 'app_test', chatId: 'oc_test', worker: child, workerGeneration: 1,
    session: { sessionId, larkAppId: 'app_test', status: 'active' }, cliReadyGeneration: 0 } as unknown as DaemonSession;
  const store = withContract ? new SessionContractStore(dataDir, 'app_test') : undefined;
  if (store) scope.contractHandles.push(store);
  const controller = store ? new SessionController(ds, store) : undefined;
  const bootstrap = controller?.bindWorker(1);
  const host = controller && bootstrap ? loadWorkerPoolClosure<(message: any) => Promise<void>>('handleWorkerMessage', {
    sessionController: controller, contractWorker: bootstrap.worker, ds, worker: child, sameWorker,
    logger: { warn: (line: string) => logs.push(`HOST ${line}\n`), debug: () => {}, error: () => {} }, t,
    cb: { onTurnTerminal: async (_session: unknown, message: WorkerToDaemon) => { terminalDeliveries.push(message); } },
    enqueueContinuationFailureNotice: (_session: unknown, failure: import('../../src/services/session-contract.js').RuntimeExecutionContinuationFailure) => {
      if (failure.notice) noticeDeliveries.push({ type: 'user_notify', message: failure.notice, turnId: failure.continuation.execution.turnId });
    },
    handleLegacyWorkerMessage: async (message: WorkerToDaemon) => {
      if (message.type === 'turn_terminal') terminalDeliveries.push(message);
      if (message.type === 'user_notify') noticeDeliveries.push(message);
    },
  }) : undefined;
  child.on('message', (raw: any) => {
    if (raw.type === 'admission_heartbeat' || raw.type === 'admission_capture') measurements.push(raw);
    else messages.push(raw as WorkerToDaemon);
    if (raw.type === 'traex_model_pool_prune') {
      scope.contractEvents.push(pruneSavedTraexModelPool({
        larkAppId: 'app_test', expectedPolicyKey: raw.expectedPolicyKey,
        availableModels: raw.availableModels, path: poolConfigPath,
        isCurrent: () => child.exitCode === null && child.signalCode === null,
        notify: async models => { noticeDeliveries.push({
          type: 'user_notify', message: 'synthetic cleanup: ' + models.join(', '), turnId: raw.turnId,
        }); },
      }).then(result => {
        if (child.connected) child.send({ type: 'traex_model_pool_prune_result', requestId: raw.requestId, result });
      }));
    }
    if (host) scope.contractEvents.push(host(raw).catch(error => { hostErrors.push(error); }));
  });
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  async function wait(predicate: () => boolean, description: string, timeout = 35_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (predicate()) return;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`worker exited: ${description}\n${logs.join('')}`);
      await new Promise(resolveWait => setTimeout(resolveWait, 50));
    }
    const state = {
      executions: controller?.store.executions(controller.ref).map(execution => ({
        turnId: execution.ref.turnId, phase: execution.phase, runtime: execution.runtime,
      })),
      recent: messages.filter(message => ['turn_terminal', 'cli_input_backlog', 'turn_input_rejected', 'runtime_binding', 'prompt_ready'].includes(message.type)).slice(-12),
      lastScreens: messages.filter((message): message is Extract<WorkerToDaemon, { type: 'screen_update' }> => message.type === 'screen_update')
        .slice(-3).map(message => ({ status: message.status, turnId: message.turnId, content: message.content.slice(0, 160) })),
      hostErrors: hostErrors.map(String),
      notices: messages.filter(message => message.type === 'user_notify'),
      submissions: rows(submissions),
    };
    throw new Error(`timeout: ${description}\n${JSON.stringify(state)}\n${logs.join('')}`);
  }
  const init = { type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: dataDir, cliId: 'traex', cliPathOverride: fake, cliSessionId: freshStart ? undefined : nativeId,
    ...(activityMode === 'delayed-first-rollout' ? { cliVersion: nativeStatus === 'legacy' ? '0.213.1' : '0.221.0' } : {}),
    resume: !freshStart, model: 'core', backendType,
    prompt: preflight?.initialPrompt ?? (quota?.initial ? 'initial quota task' : ''),
    ...((preflight?.initialPrompt || quota?.initial) ? { turnId: preflight?.initialPrompt ? 'om_initial_preflight' : 'om_initial_quota' } : {}),
    ...(preflight?.initialPrompt && preflight.dispatchAttempt !== undefined
      ? { dispatchAttempt: preflight.dispatchAttempt } : {}),
    ...(quota?.blocked ? { traexAutoModelRuntime: {
      model: 'last', nativeSessionId: nativeId, waitingOnFinalModel: false,
      policyKey: traexAutoModelPolicyKey({ enabled: true, trigger: 'quota', models: ['core', 'backup', 'last'],
        queueTimeoutMs: 5000, switchCooldownMs: 5000 }),
      quotaBlocks: ['core', 'backup', 'last'].map(model => ({ model })),
    } } : {}),
    ...(restoreExhaustedOnLast ? { traexAutoModelRuntime: {
      model: 'last', nativeSessionId: nativeId, waitingOnFinalModel: true,
      policyKey: traexAutoModelPolicyKey({ enabled: true, models: ['core', 'backup', 'last'],
        queueTimeoutMs: 5000, switchCooldownMs: 5000, reselectPerTurn }),
    } } : {}),
    ...(rpcPolicy ? { codexRpcInput: resolveCodexRpcInput('traex', rpcPolicy.override, rpcPolicy.global) } : {}),
    ...(enabled ? { traexAutoModel: { enabled: true, models: ['core', 'backup', 'last'], queueTimeoutMs: 5_000, switchCooldownMs: 5_000,
      ...(quota ? { trigger: quota.trigger ?? 'quota' } : {}),
      ...(preflight?.enabled ? {
        preflightLoadCheck: true,
        overloadThresholdPercent: 100,
        preflightTimeoutMs: preflight.timeoutMs ?? 1_000,
        unknownLoadPolicy: 'skip' as const,
        allOverloadedPolicy: 'lowest_load' as const,
      } : {}),
      reselectPerTurn,
      ...(loadData ? { modelSettings: {
        core: { reasoningEffort: 'high', modelBackendVariant: 'standard' },
        backup: { reasoningEffort: quota?.effort ?? 'xhigh', modelBackendVariant: 'standard' },
        last: { reasoningEffort: quota?.effort ?? 'xhigh', modelBackendVariant: 'max' },
      } } : {}),
    } } : {}),
    ...(bootstrap ? { sessionContract: bootstrap } : {}),
    larkAppId: 'app_test', larkAppSecret: 'secret' } satisfies DaemonToWorker;
  ds.initConfig = init;
  if (init.traexAutoModel) writeFileSync(poolConfigPath, JSON.stringify([{
    larkAppId: 'app_test', larkAppSecret: 'fixture', cliId: 'traex', model: 'auto',
    traexAutoModel: init.traexAutoModel, apiOnly: true,
  }]));
  child.send(init);
  if (startupExtraArgs) await wait(() => messages.some(message => message.type === 'error' && message.message.includes('cannot be overridden')), 'rejected external model argv');
  else await wait(() => messages.some(message => message.type === 'prompt_ready'), 'startup prompt');
  const sendInput = (content: string, turnId: string): void => {
    const execution = controller?.admitInput(turnId);
    const message = { type: 'message' as const, content, turnId,
      trustedCaller: { requestLarkAppId: 'app_test', requestUserOpenId: 'ou_test', senderType: 'user' as const },
      ...(controller ? { sessionCommand: controller.command({ type: 'message', turnId,
        sessionCommand: { version: 2, execution } }) } : {}) };
    child.send(message);
  };
  return { child, spawnWorker, messages, wait, submissions, launches, release, terminalFenceRelease, capacityPaint, dequeued, nativeId, logs, rpcRequests, init, measurements, crash, fake, removeCliAfterCatalog,
    releaseContinuationGrantHold: () => { try { unlinkSync(continuationGrantHoldFile); } catch { /* already released */ } },
    releaseSecondModelOrderNotice: () => writeFileSync(secondModelOrderNoticeRelease, 'go'),
    sendInput, controller, hostErrors, terminalDeliveries, noticeDeliveries, options, entry, ds, poolConfigPath, dataDir, root };
}
