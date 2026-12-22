import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readJsonLines } from './helpers/read-json-lines.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './helpers/worker-test-modules.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

/**
 * A native `/rename` whose Enter TRAE took as a pasted newline (recorded on
 * traecli 0.216.0 when the command text and its Enter reach the TUI in one
 * read): the command stays in the composer, and whatever is typed next is
 * appended to it — the following Enter renames the thread to
 * `<title>\n<message>` and the message never becomes a turn. The fake below
 * reproduces exactly that surface; the real worker must not write a queued
 * message into it, must not lose it, and must run the rename only once.
 */

let workerModules: ReturnType<typeof workerTestModules> | undefined;
useWorkerTestModulesCleanup();
beforeAll(() => {
  if (!process.env.BOTMUX_TEST_WORKER_BINARY) workerModules = workerTestModules();
}, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);

// Run at most 2 scenarios per batch behind a lifecycle hook barrier so bare
// `bun test` (default --max-concurrency=20) never starts later batches'
// timeouts while earlier scenarios are still running.
function concurrentBatch(name: string, register: () => void): void {
  describe(name, () => {
    afterAll(() => {});
    register();
  });
}

const liveChildren = new Set<ChildProcess>();
const liveTempDirs = new Set<string>();
const liveTmuxSessions = new Set<string>();

async function killChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(done => child.once('exit', () => done()));
  child.kill('SIGKILL');
  await Promise.race([exited, new Promise<void>(done => setTimeout(done, 2_000))]);
}

afterAll(async () => {
  for (const child of liveChildren) await killChild(child);
  liveChildren.clear();
  for (const name of liveTmuxSessions) killWorkerTmuxSession(`=${name}`);
  liveTmuxSessions.clear();
  for (const dir of liveTempDirs) rmSync(dir, { recursive: true, force: true });
  liveTempDirs.clear();
});

const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

async function waitFor(child: ChildProcess, predicate: () => boolean, logs: string[], what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`worker exited before ${what}\n${logs.join('')}`);
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}\n${logs.join('')}`);
}

const TITLE = '[BotMux·Lark] 修复登录页报错';
const FOLLOW_UP = '这是追问内容';

interface Harness {
  child: ChildProcess;
  messages: WorkerToDaemon[];
  logs: string[];
  submissions: () => string[];
  renames: () => string[];
  recordNativeRename: (id: string, title: string) => void;
  userPressesEnter: () => void;
  resumeReading: () => void;
  completeInitialTurn: () => void;
  renameAttempts: () => number;
  /** The TUI stops reading its input for `ms` (host load); bytes written
   *  meanwhile reach it in one read afterwards. Resolves once it stopped. */
  stallReading: (ms: number) => Promise<void>;
  /** SIGKILL this worker and attach a replacement to the same surviving tmux
   *  pane/session store. The fake CLI process itself stays alive. */
  restartWorker: () => Promise<void>;
  dispose: () => Promise<void>;
}

/** @param swallowedRenameEnters how many Enters the fake takes as a newline
 *  while `/rename …` sits in its composer (1 = the rename's own Enter).
 *  The automatic case pauses stdin after the opening task until resumeReading(). */
async function startWorker(
  swallowedRenameEnters: number,
  options: {
    unknownFooterAfterRename?: boolean;
    outputWhileStalled?: boolean;
    forceTmux?: boolean;
    unknownFooterWhileUnsubmitted?: boolean;
    rewriteRenameReceipt?: boolean;
    automaticRename?: 'fresh' | 'resume';
  } = {},
): Promise<Harness> {
  const {
    unknownFooterAfterRename, outputWhileStalled, forceTmux,
    unknownFooterWhileUnsubmitted, rewriteRenameReceipt, automaticRename,
  } = options;
  const sessionId = randomUUID();
  const root = mkdtempSync(join(tmpdir(), 'botmux-traex-rename-hold-'));
  liveTempDirs.add(root);
  const ownedChildren = new Set<ChildProcess>();
  let ownedTmuxSession: string | undefined;
  const dataDir = join(root, 'session');
  const traeHome = join(root, '.trae');
  const cliDir = join(traeHome, 'cli');
  const indexPath = join(cliDir, 'session_index.jsonl');
  const rolloutDir = join(cliDir, 'sessions', '2026', '11', '23');
  const nativeSessionId = '00000000-0000-7000-8000-000000000777';
  const rolloutPath = join(rolloutDir, `rollout-2026-11-23T00-00-00-${nativeSessionId}.jsonl`);
  const submissionsPath = join(root, 'submissions.jsonl');
  const renamesPath = join(root, 'renames.jsonl');
  const userEnterPath = join(root, 'user-enter');
  const resumeReadPath = join(root, 'resume-reading');
  const completeInitialTurnPath = join(root, 'complete-initial-turn');
  const stallPath = join(root, 'stall');
  const stalledPath = join(root, 'stalled');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(rolloutDir, { recursive: true });
  writeFileSync(rolloutPath, `${JSON.stringify({
    timestamp: '2026-11-23T00:00:00Z',
    type: 'session_meta',
    payload: { id: nativeSessionId, thread_source: 'user', timestamp: '2026-11-23T00:00:00Z' },
  })}\n`);
  writeFileSync(join(cliDir, 'history.jsonl'), '');
  writeFileSync(submissionsPath, '');
  writeFileSync(renamesPath, '');

  const fakeTraex = join(root, 'fake-traex');
  writeFileSync(fakeTraex, `#!/usr/bin/env node
const fs = require('node:fs');
// A live rollout fd proves this process owns the history SID.
const rolloutFd = fs.openSync(${JSON.stringify(rolloutPath)}, 'a');
const historyPath = ${JSON.stringify(join(cliDir, 'history.jsonl'))};
const indexPath = ${JSON.stringify(indexPath)};
const sessionId = ${JSON.stringify(nativeSessionId)};
let swallow = ${swallowedRenameEnters};
let footer = '  GPT-6-Astra xhigh · Context 90% left';
let draft = '';
let last = '◆ ready';
let pending = '';
let pendingCompletion;
let pasting = false;
let pastedCommand = false;
let renameEnters = 0;
const line = value => JSON.stringify(value) + '\\n';
function render() {
  const rows = [last, '─'.repeat(40)];
  if (!draft) rows.push('❯ Ask TraeCode CLI to do anything');
  else draft.split('\\n').forEach((text, i) => rows.push((i ? '  ' : '❯ ') + text));
  rows.push('─'.repeat(40), footer);
  process.stdout.write('\\x1b[2J\\x1b[H' + rows.join('\\r\\n') + '\\r\\n');
}
function enter(fromUser) {
  if (draft.startsWith('/rename ')) {
    renameEnters++;
    // In the delayed automatic-rename case, 0.209.1 treats only unframed
    // text plus Enter as a paste burst. The older fault cases independently
    // inject dropped Enters even when the transport uses an explicit frame.
    if (swallow > 0 && !fromUser && !(${!!automaticRename} && pastedCommand)) {
      swallow--;
      draft += '\\n';
      if (${unknownFooterWhileUnsubmitted}) footer = '  GPT-6-Astra xhigh · an unreadable status cell';
      render();
      return;
    }
    const requestedName = draft.slice(8).trim();
    const name = ${rewriteRenameReceipt} ? requestedName.replace('、', '/') : requestedName;
    draft = '';
    fs.appendFileSync(${JSON.stringify(renamesPath)}, line({ name, enters: renameEnters }));
    renameEnters = 0;
    fs.appendFileSync(indexPath, line({ id: sessionId, thread_name: name, updated_at: new Date().toISOString() }));
    last = '◆ Thread renamed to ' + name;
    if (${unknownFooterAfterRename}) footer = '  GPT-6-Astra xhigh · a status cell from a newer release';
    if (${unknownFooterWhileUnsubmitted}) footer = '  GPT-6-Astra xhigh · Context 90% left';
    render();
    return;
  }
  const text = draft.trim();
  draft = '';
  if (!text) { render(); return; }
  fs.appendFileSync(${JSON.stringify(submissionsPath)}, line({ text }));
  fs.appendFileSync(historyPath, line({ session_id: sessionId, ts: Date.now() / 1000, text }));
  const turnId = 'native-' + Date.now();
  fs.writeSync(rolloutFd, line({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'user_message', message: text, images: [], local_images: [], text_elements: [], turn_id: turnId } }));
  const complete = () => fs.writeSync(rolloutFd, line({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_complete', turn_id: turnId, last_agent_message: 'ok', completed_at: Math.floor(Date.now() / 1000), duration_ms: 10 } }));
  const automaticFirstTurn = ${!!automaticRename} && text.split('\\n')[0] === 'first question';
  // Do not let the terminal outrun post-submit confirmation on a loaded tmux
  // runner: this scenario targets the subsequent paste/Enter boundary. The test
  // opens this gate only after the worker logs the queued automatic rename.
  if (automaticFirstTurn) pendingCompletion = complete;
  else complete();
  if (automaticFirstTurn) process.stdin.pause();
  last = '◆ ok';
  render();
}
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\\x1b[?2004h');
render();
process.stdin.on('data', chunk => {
  pending += chunk;
  while (pending) {
    if (pasting) {
      const end = pending.indexOf('\\x1b[201~');
      if (end < 0) return;
      pastedCommand = pending.slice(0, end).startsWith('/rename ');
      // tmux paste-buffer maps pasted LF to CR before the TUI receives it.
      draft += pending.slice(0, end).replace(/\\r\\n?/g, '\\n');
      pending = pending.slice(end + 6);
      pasting = false;
      continue;
    }
    if (pending.startsWith('\\x1b[200~')) { pasting = true; pending = pending.slice(6); continue; }
    if (pending[0] === '\\x1b') {
      const seq = /^\\x1b\\[[0-9;?]*[ -\\/]*[@-~]/.exec(pending);
      if (!seq) { if (pending.length < 8) return; pending = pending.slice(1); continue; }
      pending = pending.slice(seq[0].length);
      continue;
    }
    const ch = pending[0];
    pending = pending.slice(1);
    if (ch === '\\r' || ch === '\\n') enter(false);
    else draft += ch;
  }
  render();
});
// The user finishing the rename in the Web terminal.
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(userEnterPath)})) { fs.rmSync(${JSON.stringify(userEnterPath)}); enter(true); }
  if (pendingCompletion && fs.existsSync(${JSON.stringify(completeInitialTurnPath)})) {
    fs.rmSync(${JSON.stringify(completeInitialTurnPath)});
    const complete = pendingCompletion;
    pendingCompletion = undefined;
    complete();
  }
  if (fs.existsSync(${JSON.stringify(resumeReadPath)})) {
    fs.rmSync(${JSON.stringify(resumeReadPath)});
    process.stdin.resume();
  }
  if (fs.existsSync(${JSON.stringify(stallPath)})) {
    const ms = Number(fs.readFileSync(${JSON.stringify(stallPath)}, 'utf8'));
    fs.rmSync(${JSON.stringify(stallPath)});
    process.stdin.pause();
    fs.writeFileSync(${JSON.stringify(stalledPath)}, '');
    const noise = ${outputWhileStalled}
      ? setInterval(() => process.stdout.write('\\x1b[?25l\\x1b[?25h'), 25)
      : undefined;
    setTimeout(() => {
      if (noise) clearInterval(noise);
      process.stdin.resume();
    }, ms);
  }
}, 25);
`);
  chmodSync(fakeTraex, 0o755);

  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const workerBinary = process.env.BOTMUX_TEST_WORKER_BINARY;
  const backendType = workerBinary || forceTmux || !process.env.BOTMUX_HC_TEST_BIN ? 'tmux' : 'hc';
  if (backendType === 'tmux') {
    ownedTmuxSession = `bmx-${sessionId.slice(0, 8)}`;
    liveTmuxSessions.add(ownedTmuxSession);
  }
  const spawnOptions: SpawnOptions = {
    cwd: resolve('.'),
    env: {
      ...process.env,
      HOME: root,
      TRAE_HOME: traeHome,
      BOTMUX_TIME_SCALE: '0.01',
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: sessionId,
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  };
  let child!: ChildProcess;
  const launchWorker = () => {
    child = workerBinary
      ? spawn(workerBinary, ['__worker'], spawnOptions)
      : (workerModules ??= workerTestModules()).spawn(workerModules.path('worker.ts'), [], spawnOptions);
    ownedChildren.add(child);
    liveChildren.add(child);
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'traex',
      cliPathOverride: fakeTraex,
      ...(automaticRename === 'fresh' ? {} : { resume: true, cliSessionId: nativeSessionId }),
      nativeSessionTitle: TITLE,
      backendType,
      prompt: automaticRename ? 'first question' : '',
      ...(automaticRename ? { turnId: 'om_first' } : {}),
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);
  };
  const dispose = async () => {
    for (const c of ownedChildren) {
      await killChild(c);
      liveChildren.delete(c);
    }
    ownedChildren.clear();
    if (ownedTmuxSession) {
      killWorkerTmuxSession(`=${ownedTmuxSession}`);
      liveTmuxSessions.delete(ownedTmuxSession);
      ownedTmuxSession = undefined;
    }
    liveTempDirs.delete(root);
    rmSync(root, { recursive: true, force: true });
  };
  try {
    launchWorker();
    await waitFor(child, () => messages.some(m => m.type === 'prompt_ready'), logs, 'TRAE prompt', 30_000);
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    get child() { return child; },
    messages,
    logs,
    // The worker may append its own context block (e.g. a refreshed Skill
    // catalog) below the user's text; the user's text is the first line.
    submissions: () => readJsonLines<{ text: string }>(submissionsPath).map(s => s.text.split('\n')[0]!),
    renames: () => readJsonLines<{ name: string }>(renamesPath).map(r => r.name),
    resumeReading: () => writeFileSync(resumeReadPath, ''),
    completeInitialTurn: () => writeFileSync(completeInitialTurnPath, ''),
    renameAttempts: () => readJsonLines<{ enters: number }>(renamesPath)[0]?.enters ?? 0,
    recordNativeRename: (id, title) => appendFileSync(indexPath, `${JSON.stringify({ id, thread_name: title })}\n`),
    userPressesEnter: () => writeFileSync(userEnterPath, ''),
    stallReading: async (ms: number) => {
      writeFileSync(stallPath, String(ms));
      await waitFor(child, () => existsSync(stalledPath), logs, 'TUI input stall');
    },
    restartWorker: async () => {
      const previous = child;
      const exited = new Promise<void>(done => previous.once('exit', () => done()));
      previous.kill('SIGKILL');
      await Promise.race([exited, new Promise<void>(done => setTimeout(done, 2_000))]);
      const prompts = messages.filter(message => message.type === 'prompt_ready').length;
      launchWorker();
      await waitFor(child, () => messages.filter(message => message.type === 'prompt_ready').length > prompts, logs, 'warm reattach prompt', 30_000);
    },
    dispose,
  };
}

async function withWorker(
  swallowedRenameEnters: number,
  options: Parameters<typeof startWorker>[1],
  body: (h: Harness) => Promise<void>,
): Promise<void> {
  const h = await startWorker(swallowedRenameEnters, options);
  try { await body(h); }
  finally { await h.dispose(); }
}

function send(child: ChildProcess, message: DaemonToWorker): Promise<void> {
  return new Promise((done, fail) => child.send(message, error => error ? fail(error) : done()));
}

describe('TRAE native rename left in the composer', () => {
  concurrentBatch('batch 1', () => {
    it.concurrent('accepts a rewritten same-thread receipt immediately and delivers held input without restarting', () =>
      withWorker(0, { rewriteRenameReceipt: true }, async h => {
        await send(h.child, { type: 'rename_session', title: 'A、B、C' });
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        await waitFor(h.child, () => h.messages.some(message =>
          message.type === 'cli_input_backlog' && message.pending), h.logs, 'queued-input backlog report', 10_000);
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'held input after rewritten receipt', 30_000);
        expect(h.renames()).toEqual(['A/B、C']);
        expect(h.submissions()).toEqual([FOLLOW_UP]);
        expect(h.logs.filter(line => line.includes('Restart requested (native session rename receipt timeout)'))).toHaveLength(0);
        expect(h.logs.filter(line => line.includes('Native session rename not confirmed'))).toHaveLength(0);
        await waitFor(h.child, () => {
          const reports = h.messages.filter(message => message.type === 'cli_input_backlog');
          const latest = reports.at(-1);
          return latest?.type === 'cli_input_backlog' && latest.pending === false;
        }, h.logs, 'drained-input backlog report', 10_000);
      }), 60_000);

    it.concurrent('ignores unrelated output and another thread\'s same-title receipt while the TUI has not read the rename', () =>
      withWorker(1, { outputWhileStalled: true }, async h => {
        // The screen stays at the pre-rename empty composer while cursor-only
        // frames keep advancing the worker's global PTY output generation.
        await h.stallReading(6_500);
        await send(h.child, { type: 'rename_session', title: TITLE });
        await waitFor(h.child, () => h.logs.some(line => line.includes('Native session rename command sent')), h.logs, 'rename write');
        h.recordNativeRename('another-thread', TITLE);
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up turn', 40_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual([FOLLOW_UP]);
      }), 90_000);
  });

  concurrentBatch('batch 2', () => {
    it.concurrent.each(['fresh', 'resume'] as const)('delivers one follow-up after a slow automatic rename on %s startup', automaticRename =>
      withWorker(1, { automaticRename, forceTmux: automaticRename === 'resume' }, async h => {
        await waitFor(h.child, () => h.submissions().includes('first question'), h.logs, 'initial task');
        await waitFor(h.child, () => h.logs.some(line => line.includes('Queued automatic native session rename after first user input')),
          h.logs, 'automatic rename queued from the initial receipt');
        h.completeInitialTurn();
        // The fake stopped reading after accepting the initial task. The rename
        // and its Enter will reach the CLI together when we release it.
        await waitFor(h.child, () => h.logs.some(line => line.includes('Native session rename command sent')), h.logs, 'automatic rename write');
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        await waitFor(h.child, () => h.messages.some(m => m.type === 'user_notify' && m.turnId === 'om_follow'), h.logs, 'rename hold after the bounded wait', 30_000);
        expect(h.renames()).toEqual([]);
        expect(h.submissions()).toEqual(['first question']);
        h.resumeReading();
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up task', 30_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual(['first question', FOLLOW_UP]);
        expect(h.renameAttempts()).toBe(1);
      }), 90_000);
  });

  concurrentBatch('batch 3', () => {
    it.concurrent('holds a follow-up arriving after the rename wait, completes the rename once, then delivers it as its own turn', () =>
      withWorker(1, {}, async h => {
        await send(h.child, { type: 'message', content: 'first question', turnId: 'om_first' });
        await waitFor(h.child, () => h.submissions().includes('first question'), h.logs, 'first turn');
        await send(h.child, { type: 'rename_session', title: TITLE });
        // Past the 5s bounded wait that used to release input into the composer.
        await sleep(5_500);
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up turn', 30_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual(['first question', FOLLOW_UP]);
      }), 90_000);

    it.concurrent('after resume, holds a follow-up sent right behind the rename until the rename completes', () =>
      withWorker(1, {}, async h => {
        await send(h.child, { type: 'rename_session', title: TITLE });
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up turn', 30_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual([FOLLOW_UP]);
      }), 90_000);
  });

  concurrentBatch('batch 4', () => {
    it.concurrent('accepts this thread\'s valid rename receipt after a persistent worker replacement', () =>
      withWorker(0, { forceTmux: true }, async h => {
        await h.restartWorker();
        await send(h.child, { type: 'rename_session', title: TITLE });
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up after warm reattach', 40_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual([FOLLOW_UP]);
      }), 90_000);

    it.concurrent('completes a surviving unsubmitted rename before restored input after worker replacement', () =>
      withWorker(2, { forceTmux: true }, async h => {
        await send(h.child, { type: 'rename_session', title: TITLE });
        await waitFor(h.child, () => h.logs.some(line => line.includes('pressed Enter once')), h.logs, 'recovery Enter before replacement');
        expect(h.renames()).toEqual([]);
        await h.restartWorker();
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'restored follow-up after surviving rename', 40_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual([FOLLOW_UP]);
      }), 90_000);
  });

  concurrentBatch('batch 5', () => {
    it.concurrent('holds restored input on unknown surviving evidence and recovers after the user completes the rename', () =>
      withWorker(1, { forceTmux: true, unknownFooterWhileUnsubmitted: true }, async h => {
        await send(h.child, { type: 'rename_session', title: TITLE });
        await waitFor(h.child, () => h.logs.some(line => line.includes('Native session rename not confirmed (unknown)')), h.logs, 'unknown surviving surface');
        await h.restartWorker();
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        const notices = () => h.messages.filter(message => message.type === 'user_notify' && message.turnId === 'om_follow');
        await waitFor(h.child, () => notices().length > 0, h.logs, 'held-input notice after unknown surface', 30_000);
        await sleep(3_500);
        expect(h.renames()).toEqual([]);
        expect(h.submissions()).toEqual([]);
        expect(notices()).toHaveLength(1);
        h.userPressesEnter();
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up after unknown surface settles', 40_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual([FOLLOW_UP]);
        expect(notices()).toHaveLength(1);
      }), 90_000);

    it.concurrent('keeps holding with one notice when the extra Enter does not land either, and resumes once the user finishes the rename', () =>
      withWorker(2, {}, async h => {
        await send(h.child, { type: 'rename_session', title: TITLE });
        await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
        const notices = () => h.messages.filter(m => m.type === 'user_notify' && m.turnId === 'om_follow');
        await waitFor(h.child, () => notices().length > 0, h.logs, 'held-input notice', 30_000);
        // Several re-reads later the message is still queued, not typed anywhere.
        await sleep(3_500);
        expect(h.submissions()).toEqual([]);
        expect(h.renames()).toEqual([]);
        expect(notices()).toHaveLength(1);
        h.userPressesEnter();
        await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up after the user finished the rename', 30_000);
        expect(h.renames()).toEqual([TITLE]);
        expect(h.submissions()).toEqual([FOLLOW_UP]);
        expect(notices()).toHaveLength(1);
      }), 90_000);
  });

  it('releases on the CLI\'s own record of the rename when its screen layout is not recognised', () =>
    withWorker(0, { unknownFooterAfterRename: true }, async h => {
      await send(h.child, { type: 'rename_session', title: TITLE });
      await send(h.child, { type: 'message', content: FOLLOW_UP, turnId: 'om_follow' });
      await waitFor(h.child, () => h.submissions().includes(FOLLOW_UP), h.logs, 'follow-up turn', 30_000);
      expect(h.renames()).toEqual([TITLE]);
      expect(h.submissions()).toEqual([FOLLOW_UP]);
      expect(h.messages.filter(m => m.type === 'user_notify' && m.turnId === 'om_follow')).toEqual([]);
    }), 90_000);
});
