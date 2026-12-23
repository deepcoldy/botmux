import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { buildAntigravityTwoLogs, cutLikeCompactLog, jsonl } from './helpers/antigravity-two-logs.js';
import { ANTIGRAVITY_TRUNCATED_REPLY_NOTICE } from '../src/services/antigravity-transcript.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

// A real worker in zero-prompt mode against a fake `agy` that writes both brain
// logs the way agy 1.4.7 does (compact line first, full line right after).
// Cleanup only touches what this file spawned: the worker child handles and the
// fake CLI pids it records itself; session ids are random per test.

const children = new Set<ChildProcess>();
const cliPidFiles = new Set<string>();
const roots = new Set<string>();
const tmuxRoots = new Set<string>();

// Payload marker that makes the fake CLI answer with the short boundary turn.
const BOUNDARY_MARKER = 'BOUNDARY_HANDSHAKE_MARKER';

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitFor(check: () => boolean, logs: string[], timeout = 30_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Worker condition timed out\n${logs.join('').slice(-6000)}`);
}

async function stopChildren(): Promise<void> {
  await Promise.all([...children].map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((done, fail) => {
      const forceKill = setTimeout(() => child.kill('SIGKILL'), 3_000);
      const deadline = setTimeout(() => {
        child.off('exit', onExit);
        fail(new Error(`Worker ${child.pid} did not exit during fixture cleanup`));
      }, 8_000);
      const onExit = () => { clearTimeout(forceKill); clearTimeout(deadline); done(); };
      child.once('exit', onExit);
      if (child.connected) child.send({ type: 'close' } satisfies DaemonToWorker, () => {});
      else child.kill('SIGTERM');
    });
  }));
  children.clear();
  const pids = [...cliPidFiles].filter(existsSync).map(file => Number(readFileSync(file, 'utf8')));
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid fixture CLI PID: ${pid}`);
    if (processAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }
  await waitFor(() => pids.every(pid => !processAlive(pid)), ['Waiting for fixture CLI processes to exit'], 5_000);
  cliPidFiles.clear();
}

afterEach(async () => {
  try {
    await stopChildren();
  } finally {
    for (const root of tmuxRoots) {
      spawnSync('tmux', ['kill-server'], {
        env: { ...process.env, TMUX: '', TMUX_TMPDIR: root }, stdio: 'ignore',
      });
    }
    tmuxRoots.clear();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
    roots.clear();
  }
});

/** A second, different long reply for the follow-up turn (steps 26–27). */
function followupReply(): string {
  const lines = ['# 合成的第二条长回复', ''];
  for (let i = 1; i <= 40; i++) lines.push(`第二条回复的第 ${i} 段合成正文，内容和第一条完全不同，用来确认第二轮也取到全文。`);
  lines.splice(22, 0, 'SECOND-MIDDLE-ONLY 第二条回复中段才有的一行');
  return lines.join('\n');
}

async function startWorker(opts: {
  fullDelayMs: number;
  adopt?: boolean;
  seedHistory?: boolean;
  fullLogExists?: boolean;
  holdReady?: boolean;
  // Write transcript_full.jsonl before transcript.jsonl for every turn. The
  // bridge prefers the full log at bind time, so this makes full-reply
  // delivery deterministic. The real agy order is compact-first; that order is
  // covered by the delayed-full compact-bind test and the adopted degradation
  // tests below.
  fullFirst?: boolean;
  // For this turn number, write only the compact record (plus the ready
  // screen) and hold the full record until the fake CLI receives the
  // `/release-full` pane command. This is an explicit handshake: the test
  // observes the compact-derived degraded terminal before releasing the full
  // log, so compact-first binding is guaranteed instead of relying on a fixed
  // delay that a stalled worker can defeat.
  gateFullForTurn?: number;
}) {
  const sessionId = `agy-full-${randomUUID()}`;
  const root = mkdtempSync(join(tmpdir(), 'botmux-agy-full-'));
  roots.add(root);
  const dataDir = join(root, 'session');
  const cliHome = join(root, '.gemini', 'antigravity-cli');
  const nativeId = randomUUID();
  const nextNativeId = randomUUID();
  const logsDir = join(cliHome, 'brain', nativeId, '.system_generated', 'logs');
  const conversationDb = join(cliHome, 'conversations', `${nativeId}.db`);
  const nextConversationDb = join(cliHome, 'conversations', `${nextNativeId}.db`);
  const nextLogsDir = join(cliHome, 'brain', nextNativeId, '.system_generated', 'logs');
  const presenceDir = join(cliHome, 'presence');
  for (const dir of [dataDir, logsDir, join(cliHome, 'conversations'), presenceDir]) mkdirSync(dir, { recursive: true });
  if (opts.fullLogExists) writeFileSync(join(logsDir, 'transcript_full.jsonl'), '');
  const history = join(cliHome, 'history.jsonl');
  const cliPidFile = join(root, 'fake-cli.pid');
  const switchReceipt = join(root, 'conversation-switched');
  cliPidFiles.add(cliPidFile);

  // Records after each turn's USER_INPUT, prepared up front; the fake CLI
  // writes the USER_INPUT itself from what botmux typed.
  const logs = buildAntigravityTwoLogs();
  const second = followupReply();
  const secondFull = {
    step_index: 27, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2026-10-24T14:10:00Z', content: second, model: 'gemini-4-carbon-low',
  };
  const secondCompact = { ...secondFull, content: cutLikeCompactLog(second), truncated_fields: ['content'] };
  // Boundary-turn replies stay short (never truncated) but differ between the
  // two logs. The full-only `BOUNDARY-ONLY` sentinel proves the boundary final
  // was harvested from the rebound full path; a bind that never moved off
  // compact can only serve `BOUNDARY-COMPACT-ONLY`, which does not contain the
  // `BOUNDARY-ONLY` substring.
  const boundaryFullRecord = {
    step_index: 28, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE',
    created_at: '2026-10-24T14:11:00Z',
    content: 'BOUNDARY-ONLY 握手释放 full 之后的下一轮边界回复。',
    model: 'gemini-4-carbon-low',
  };
  const boundaryCompactRecord = {
    ...boundaryFullRecord,
    content: 'BOUNDARY-COMPACT-ONLY 这条短回复只能来自 compact。',
  };
  const prep = join(root, 'prep');
  mkdirSync(prep);
  writeFileSync(join(prep, 'turn1.compact.jsonl'), jsonl(logs.compactRecords.slice(1)));
  writeFileSync(join(prep, 'turn1.full.jsonl'), jsonl(logs.fullRecords.slice(1)));
  writeFileSync(join(prep, 'turn2.compact.jsonl'), jsonl([secondCompact]));
  writeFileSync(join(prep, 'turn2.full.jsonl'), jsonl([secondFull]));
  writeFileSync(join(prep, 'turn-boundary.compact.jsonl'), jsonl([boundaryCompactRecord]));
  writeFileSync(join(prep, 'turn-boundary.full.jsonl'), jsonl([boundaryFullRecord]));

  const ready = '? for shortcuts';
  const fakeCli = join(root, 'fake-cli');
  writeFileSync(fakeCli, `#!${tsRunnerPrefix().command}
const fs = require('node:fs');
const path = require('node:path');
fs.writeFileSync(${JSON.stringify(cliPidFile + '.tmp')}, String(process.pid));
fs.renameSync(${JSON.stringify(cliPidFile + '.tmp')}, ${JSON.stringify(cliPidFile)});
const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
const logFile = logIdx >= 0 ? args[logIdx + 1] : undefined;
const appDataIdx = args.indexOf('--app_data_dir');
const cliHome = appDataIdx >= 0
  ? path.join(${JSON.stringify(root)}, '.gemini', args[appDataIdx + 1])
  : ${JSON.stringify(cliHome)};
const logsDir = path.join(cliHome, 'brain', ${JSON.stringify(nativeId)}, '.system_generated', 'logs');
const nextLogsDir = path.join(cliHome, 'brain', ${JSON.stringify(nextNativeId)}, '.system_generated', 'logs');
const presenceDir = path.join(cliHome, 'presence');
const conversationDb = path.join(cliHome, 'conversations', ${JSON.stringify(`${nativeId}.db`)});
const nextConversationDb = path.join(cliHome, 'conversations', ${JSON.stringify(`${nextNativeId}.db`)});
for (const dir of [logsDir, path.join(cliHome, 'conversations'), presenceDir]) fs.mkdirSync(dir, { recursive: true });
if (${opts.fullLogExists === true} && !fs.existsSync(path.join(logsDir, 'transcript_full.jsonl'))) {
  fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), '');
}
const emitStreamLog = id => {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, 'I1120 12:00:00.000000 100 conversation_manager.go:1044] Streaming conversation ' + id + '\\n');
};
// Keep the old database open across a native conversation switch.
const convFd = fs.openSync(conversationDb, 'a');
let presenceFd = fs.openSync(path.join(presenceDir, ${JSON.stringify(`${nativeId}.lock`)}), 'a');
let activeId = ${JSON.stringify(nativeId)};
let compact = path.join(logsDir, 'transcript.jsonl');
let full = path.join(logsDir, 'transcript_full.jsonl');
const prep = ${JSON.stringify(prep)};
const history = path.join(cliHome, 'history.jsonl');
const workspace = ${JSON.stringify(dataDir)};
const ready = ${JSON.stringify(ready)};
const fullDelayMs = ${opts.fullDelayMs};
process.stdin.setRawMode?.(true);
setTimeout(() => process.stdout.write('\\x1b[2J\\x1b[H' + ready + '\\n'), 150);
let buf = '';
let turn = 0;
let pendingFullWrite = null;
const emitReady = () => {
  if (!${opts.holdReady === true}) setTimeout(() => process.stdout.write('\\x1b[2J\\x1b[H' + ready + '\\n'), 300);
};
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  let at;
  while ((at = buf.indexOf('\\r')) >= 0) {
    const payload = buf.slice(0, at);
    buf = buf.slice(at + 1);
    if (payload === '/new') {
      fs.mkdirSync(nextLogsDir, { recursive: true });
      fs.openSync(nextConversationDb, 'a');
      fs.closeSync(presenceFd);
      presenceFd = fs.openSync(path.join(presenceDir, ${JSON.stringify(`${nextNativeId}.lock`)}), 'a');
      activeId = ${JSON.stringify(nextNativeId)};
      emitStreamLog(activeId);
      compact = path.join(nextLogsDir, 'transcript.jsonl');
      full = path.join(nextLogsDir, 'transcript_full.jsonl');
      fs.writeFileSync(${JSON.stringify(switchReceipt)}, '');
    } else if (payload === '/fixture-ready') {
      process.stdout.write('\\x1b[2J\\x1b[H' + ready + '\\n');
    } else if (payload === '/release-full') {
      if (pendingFullWrite) {
        fs.appendFileSync(pendingFullWrite.path, pendingFullWrite.content);
        pendingFullWrite = null;
        emitReady();
      }
    } else if (payload.trim()) submit(++turn, payload);
  }
});
function submit(n, payload) {
  emitStreamLog(activeId);
  fs.appendFileSync(history, JSON.stringify({ display: payload, workspace, timestamp: Date.now() }) + '\\n');
  process.stdout.write('\\x1b[2J\\x1b[H  Working…  esc to cancel\\n');
  const user = JSON.stringify({
    step_index: n === 1 ? 0 : 26, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE',
    created_at: new Date().toISOString(),
    content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>\\n<ADDITIONAL_METADATA>\\nsynthetic\\n</ADDITIONAL_METADATA>',
  }) + '\\n';
  setTimeout(() => {
    const turnKey = payload.includes(${JSON.stringify(BOUNDARY_MARKER)}) ? 'turn-boundary' : 'turn' + n;
    const compactRecord = user + fs.readFileSync(prep + '/' + turnKey + '.compact.jsonl', 'utf8');
    const fullRecord = user + fs.readFileSync(prep + '/' + turnKey + '.full.jsonl', 'utf8');
    const writeFullFirst = ${opts.fullFirst === true};
    const gateFull = ${opts.gateFullForTurn ?? 0} === n;
    if (gateFull && !writeFullFirst) {
      // Handshake degradation: compact is on disk and the ready screen is
      // restored so the quiet gate can release the compact-derived terminal.
      // The full record stays pending until the /release-full pane command is
      // received, so the bridge cannot bind full before compact in this window.
      fs.appendFileSync(compact, compactRecord);
      emitReady();
      pendingFullWrite = { path: full, content: fullRecord };
    } else if (writeFullFirst) {
      fs.appendFileSync(full, fullRecord);
      setTimeout(() => {
        fs.appendFileSync(compact, compactRecord);
        emitReady();
      }, n === 1 ? fullDelayMs : 3);
    } else {
      fs.appendFileSync(compact, compactRecord);
      setTimeout(() => {
        fs.appendFileSync(full, fullRecord);
        emitReady();
      }, n === 1 ? fullDelayMs : 3);
    }
  }, 300);
}
setInterval(() => { void convFd; }, 1_000);
`);
  chmodSync(fakeCli, 0o755);

  let adoptCliPid: number | undefined;
  const tmuxEnv = { ...process.env, HOME: root, TMUX: '', TMUX_TMPDIR: root };
  if (opts.adopt) {
    if (opts.seedHistory) {
      writeFileSync(join(logsDir, 'transcript_full.jsonl'), jsonl(logs.fullRecords));
    }
    tmuxRoots.add(root);
    execFileSync('tmux', ['-f', '/dev/null', 'new-session', '-d', '-s', 'agy-adopt', '-x', '120', '-y', '30', fakeCli], { env: tmuxEnv });
    await waitFor(() => existsSync(cliPidFile), ['Waiting for the tmux fixture process']);
    adoptCliPid = Number(readFileSync(cliPidFile, 'utf8'));
  }

  const spawnWorker = (restored = false) => {
    const messages: WorkerToDaemon[] = [];
    const output: string[] = [];
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        ...(opts.adopt ? tmuxEnv : {}),
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TIME_SCALE: '0.05',
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.add(child);
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => output.push(chunk.toString()));
    child.stderr?.on('data', chunk => output.push(chunk.toString()));
    child.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
      workingDir: dataDir, cliId: 'antigravity', cliPathOverride: fakeCli,
      ...(adoptCliPid !== undefined ? {
        backendType: 'tmux', adoptMode: true, adoptTmuxTarget: 'agy-adopt:0.0', adoptCliPid, prompt: '',
        adoptRestoredFromMetadata: restored,
      } : {
        backendType: 'tmux', promptInjection: 'none',
        prompt: 'ACTIVATION_UNIQUE_MARKER 请对比两种工具调用方式', turnId: 'om_initial',
      }),
      larkAppId: 'app_test', larkAppSecret: 'secret',
    } satisfies DaemonToWorker);
    const finals = () => messages.filter((m): m is Extract<WorkerToDaemon, { type: 'final_output' }> => m.type === 'final_output');
    return { child, messages, output, finals };
  };
  const worker = spawnWorker();
  const typeInPane = (command: string) => {
    execFileSync('tmux', ['send-keys', '-t', 'agy-adopt:0.0', command, 'Enter'], { env: tmuxEnv });
  };
  const paneIsReady = () => execFileSync('tmux', ['capture-pane', '-p', '-t', 'agy-adopt:0.0'], {
    env: tmuxEnv, encoding: 'utf8',
  }).includes(ready);
  const switchConversation = async () => {
    typeInPane('/new');
    await waitFor(() => existsSync(switchReceipt), worker.output);
  };
  return {
    ...worker, logs, second, adoptCliPid, switchConversation, spawnWorker, typeInPane, paneIsReady, history,
    transcript: join(logsDir, 'transcript_full.jsonl'),
    journal: join(dataDir, 'turn-marks', `${sessionId}.json.structured`),
  };
}

describe('worker harvests Antigravity replies from transcript_full.jsonl', () => {
  it('delivers the complete long reply when agy writes both logs', async () => {
    const worker = await startWorker({ fullDelayMs: 3, fullLogExists: true });
    await waitFor(() => worker.finals().length > 0, worker.output, 45_000);
    const [final] = worker.finals();
    expect(final.turnId).toBe('om_initial');
    expect(final.content).toContain(worker.logs.middleSentinel);
    expect(final.content).not.toContain('<truncated ');
    expect(final.content).not.toContain(ANTIGRAVITY_TRUNCATED_REPLY_NOTICE);
  }, 60_000);

  it('a compact bind made before the full log existed says the first reply was cut, then moves to the full log', async () => {
    // The full log appears seconds after the compact one: the bridge can only
    // bind the compact log for the first turn.
    const worker = await startWorker({ fullDelayMs: 3_000 });
    await waitFor(() => worker.finals().length > 0, worker.output, 45_000);
    const [first] = worker.finals();
    expect(first.content).toContain('<truncated ');
    expect(first.content).toContain(ANTIGRAVITY_TRUNCATED_REPLY_NOTICE);
    expect(first.content).not.toContain(worker.logs.middleSentinel);

    await waitFor(() => worker.messages.some(m => m.type === 'prompt_ready' || m.type === 'ready'), worker.output, 20_000);
    worker.child.send({ type: 'message', content: 'FOLLOWUP_UNIQUE_MARKER 再给一条长回复', turnId: 'om_followup' } satisfies DaemonToWorker);
    await waitFor(() => worker.finals().length > 1, worker.output, 45_000);
    const second = worker.finals()[1];
    expect(second.turnId).toBe('om_followup');
    expect(second.content).toContain('SECOND-MIDDLE-ONLY');
    expect(second.content).not.toContain(ANTIGRAVITY_TRUNCATED_REPLY_NOTICE);
    expect(worker.output.join('')).toContain('Antigravity bridge moved to the full transcript');
  }, 120_000);

  const hasTmux = spawnSync('tmux', ['-V'], { stdio: 'ignore' }).status === 0;
  it.skipIf(!hasTmux).each([
    { seedHistory: true, rotate: false },
    { seedHistory: false, rotate: false },
    { seedHistory: true, rotate: true },
  ])('delivers complete adopted replies once when the full log is bound first (existing transcript: $seedHistory, switch: $rotate)', async ({ seedHistory, rotate }) => {
    // Deterministic full-delivery contract: the fixture writes the FULL record
    // first, so the bridge binds the untruncated log instead of racing the
    // compact->full gap. The real compact-first order is pinned separately by
    // the adopted degradation test below.
    const worker = await startWorker({ fullDelayMs: 3, adopt: true, seedHistory, fullFirst: true });
    await waitFor(() => worker.messages.some(m => m.type === 'ready'), worker.output, 15_000);
    expect(worker.finals()).toHaveLength(0);
    const content = 'First message from Lark';
    worker.child.send({ type: 'message', content, turnId: 'om_adopted' } satisfies DaemonToWorker);
    await waitFor(() => worker.finals().length > 0, worker.output, 20_000);
    expect(worker.finals()).toEqual([expect.objectContaining({
      turnId: 'om_adopted', content: expect.stringContaining(worker.logs.middleSentinel), replyModel: 'gemini-4-carbon-high',
    })]);
    if (rotate) await worker.switchConversation();
    worker.child.send({
      type: 'message', content: 'Second message from Lark', turnId: 'om_adopted_followup',
    } satisfies DaemonToWorker);
    await waitFor(
      () => worker.finals().slice(1).some(f => f.content.includes('SECOND-MIDDLE-ONLY')),
      worker.output,
      25_000,
    );
    expect(worker.finals().slice(1)).toEqual([expect.objectContaining({
      turnId: 'om_adopted_followup', content: expect.stringContaining('SECOND-MIDDLE-ONLY'), replyModel: 'gemini-4-carbon-low',
    })]);
    expect(worker.messages.some(m => m.type === 'adopt_preamble')).toBe(false);
    // The adopt write path must still start the session-long thinking reader.
    await waitFor(
      () => worker.messages.some(m => m.type === 'thinking_update'),
      worker.output, 10_000,
    );
    expect(worker.adoptCliPid && processAlive(worker.adoptCliPid)).toBe(true);
  }, 45_000);

  // Real agy writes compact first and the full record a few ms later. Under
  // scheduler congestion the compact-only bind can win and the compact
  // truncated candidate is released as a terminal; that final is terminal for
  // the turn (the later full log never produces a corrective final). These
  // tests pin that degradation contract with an explicit handshake: the full
  // record is held in the fake CLI until the test has observed the
  // compact-derived degraded final, so compact-first binding is structurally
  // guaranteed (a fixed delay could be defeated by a stopped worker that
  // resumes after the full write). After releasing full, wait for the
  // compact->full upgrade log — an observable post-full read/boundary — before
  // asserting exactly-once. Both compact-first entry points are covered:
  // no-history first adopt, and a fresh directory after /new. A production
  // wait/upgrade that promotes the compact candidate to full text (tracked in
  // #5677) will make these pins fail and should replace them with upgrade
  // assertions.
  it.skipIf(!hasTmux).each([
    { entry: 'first-adopt-no-history', seedHistory: false, gateTurn: 1, turnId: 'om_adopted', model: 'gemini-4-carbon-high', sentinel: 'middle' },
    { entry: 'after-new-rotation', seedHistory: true, gateTurn: 2, turnId: 'om_adopted_followup', model: 'gemini-4-carbon-low', sentinel: 'second' },
  ])('handshakes compact-first degradation and exactly-once for $entry', async (mode) => {
    const worker = await startWorker({
      fullDelayMs: 3, adopt: true, seedHistory: mode.seedHistory, gateFullForTurn: mode.gateTurn,
    });
    await waitFor(() => worker.messages.some(m => m.type === 'ready'), worker.output, 15_000);
    expect(worker.finals()).toHaveLength(0);

    if (mode.entry === 'first-adopt-no-history') {
      worker.child.send({ type: 'message', content: 'First message from Lark', turnId: 'om_adopted' } satisfies DaemonToWorker);
    } else {
      // The /new entry first completes a normal full turn on the seeded
      // conversation, then rotates to a fresh directory for the gated turn.
      worker.child.send({ type: 'message', content: 'First message from Lark', turnId: 'om_adopted' } satisfies DaemonToWorker);
      await waitFor(() => worker.finals().length > 0, worker.output, 20_000);
      expect(worker.finals()[0]).toEqual(expect.objectContaining({
        turnId: 'om_adopted', content: expect.stringContaining(worker.logs.middleSentinel),
      }));
      await worker.switchConversation();
      worker.child.send({
        type: 'message', content: 'Second message from Lark', turnId: 'om_adopted_followup',
      } satisfies DaemonToWorker);
    }

    const degradedIndex = mode.gateTurn - 1;
    await waitFor(() => worker.finals().length > degradedIndex, worker.output, 40_000);
    const degraded = worker.finals()[degradedIndex]!;
    const absentSentinel = mode.sentinel === 'second'
      ? 'SECOND-MIDDLE-ONLY'
      : worker.logs.middleSentinel;
    expect(degraded.turnId).toBe(mode.turnId);
    expect(degraded.replyModel).toBe(mode.model);
    expect(degraded.content).toContain(ANTIGRAVITY_TRUNCATED_REPLY_NOTICE);
    expect(degraded.content).not.toContain(absentSentinel);

    // Compact bind + degraded terminal are now observed; release the held full
    // record. Wait for a NEW compact->full upgrade log emitted after the
    // release: it is produced by a bridge tick that has stat-mapped and read the
    // full sibling, so it is an observable post-full boundary (not a wall-clock
    // settle). Counting occurrences before/after avoids matching an earlier
    // move from a previous turn.
    const moveMarker = 'Antigravity bridge moved to the full transcript';
    const movesBeforeRelease = worker.output.join('').split(moveMarker).length - 1;
    worker.typeInPane('/release-full');
    await waitFor(
      () => worker.output.join('').split(moveMarker).length - 1 > movesBeforeRelease,
      worker.output,
      20_000,
    );
    // The upgrade log is emitted just before the rebind and the post-rebind
    // ingest in the same tick, so it is not itself a post-ingest boundary.
    // Drive a real NEXT turn and wait for its FULL-only sentinel
    // `BOUNDARY-ONLY` (the compact boundary reply carries a distinct
    // `BOUNDARY-COMPACT-ONLY`). That final can only be produced after the
    // rebound full path has ingested the released full record and advanced past
    // the degraded turn; a log-only/no-rebind upgrade would keep serving the
    // compact sentinel and time out. This is a deterministic next-turn
    // boundary, not a wall-clock settle or a deduped ready IPC.
    worker.child.send({
      type: 'message', content: `${BOUNDARY_MARKER} 下一轮边界`, turnId: 'om_boundary',
    } satisfies DaemonToWorker);
    await waitFor(
      () => worker.finals().some(f => f.turnId === 'om_boundary' && f.content.includes('BOUNDARY-ONLY')),
      worker.output,
      30_000,
    );

    // The post-full ingest boundary has been observed; the degraded turn stays
    // the only final for its turn and no extra final is appended for it.
    expect(worker.finals().filter(f => f.turnId === mode.turnId)).toHaveLength(1);
    expect(worker.finals()).toHaveLength(degradedIndex + 2);
  }, 120_000);

  it.skipIf(!hasTmux)('keeps a local terminal turn out of the active Lark thinking bubble', async () => {
    const worker = await startWorker({ fullDelayMs: 3, adopt: true, holdReady: true });
    await waitFor(() => worker.messages.some(m => m.type === 'ready'), worker.output, 15_000);
    worker.child.send({ type: 'message', content: 'Lark turn still running', turnId: 'om_active_lark' });
    await waitFor(() => existsSync(worker.transcript)
      && readFileSync(worker.transcript, 'utf8').includes(worker.logs.middleSentinel), worker.output);
    // Positive control: the Lark turn's own thinking still reaches its bubble.
    await waitFor(() => worker.messages.some((m: any) => m.type === 'thinking_update'
      && m.turnId === 'om_active_lark'
      && m.entries.some((e: any) => (e.text ?? '').includes('合成思考'))), worker.output, 10_000);
    // holdReady keeps the Lark turn active (no ready screen). A local request
    // starts a second, terminal-only turn in the same transcript.
    worker.typeInPane('Terminal-only local request');
    await waitFor(() => readFileSync(worker.transcript, 'utf8').includes('SECOND-MIDDLE-ONLY'), worker.output);
    await new Promise(r => setTimeout(r, 2_500));
    const larkThinking = worker.messages
      .filter((m): m is any => m.type === 'thinking_update' && m.turnId === 'om_active_lark')
      .flatMap(m => m.entries.map((e: any) => e.text ?? ''));
    expect(larkThinking.some(t => t.includes('SECOND-MIDDLE-ONLY'))).toBe(false);
  }, 45_000);

  it.skipIf(!hasTmux)('recovers a written reply after the worker restarts while the pane stays open', async () => {
    const worker = await startWorker({ fullDelayMs: 3, adopt: true, fullLogExists: true, holdReady: true });
    await waitFor(() => worker.messages.some(m => m.type === 'ready'), worker.output, 15_000);
    const content = 'Recover the pending Lark reply';
    worker.child.send({ type: 'message', content, turnId: 'om_before_restart' } satisfies DaemonToWorker);
    await waitFor(() => readFileSync(worker.transcript, 'utf8').includes(worker.logs.middleSentinel), worker.output);
    expect(readFileSync(worker.journal, 'utf8')).toContain('om_before_restart');
    expect(worker.finals()).toHaveLength(0);
    const exited = new Promise<void>(resolveExit => worker.child.once('exit', () => resolveExit()));
    worker.child.kill('SIGKILL');
    await exited;

    worker.typeInPane('/fixture-ready');
    await waitFor(worker.paneIsReady, worker.output);
    const replacement = worker.spawnWorker(true);
    await waitFor(() => replacement.finals().length > 0, replacement.output, 15_000);
    expect(replacement.finals()).toEqual([expect.objectContaining({
      turnId: 'om_before_restart', content: expect.stringContaining(worker.logs.middleSentinel), replyModel: 'gemini-4-carbon-high',
    })]);
    expect(readFileSync(worker.history, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(worker.adoptCliPid && processAlive(worker.adoptCliPid)).toBe(true);
  }, 50_000);
});
