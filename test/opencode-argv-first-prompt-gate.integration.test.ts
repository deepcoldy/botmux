import { type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { useWorkerTestModulesCleanup, workerTestModules, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS } from './helpers/worker-test-modules.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';
import { openDatabaseSyncNow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { publishCliSessionIdToDaemon } from '../src/core/cli-session-id-publisher.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

// Regression for the OpenCode argv-baked first-prompt false sequence observed
// in Midscene E2E runs (e.g. run 48549929948 session b2aa222b):
//   spawn opencode --prompt <msg>
//   ~2.4s later the durable store confirmation misses (cold start has not
//   consumed --prompt yet) -> deferred submit chain armed
//   ~6s   the TUI paints its composer and goes quiet -> FALSE screen idle,
//         prompt_ready released the turn authority and seeded working->idle
//   ~44s  the chain emits submit_unconfirmed even though OpenCode is alive
//
// The deterministic fix anchors the first idle to the OpenCode SQLite user row
// (the proof that --prompt was consumed) and keeps the argv confirmation chain
// silent while that start gate holds. This test drives the real worker + a fake
// opencode and a real (minimal-schema) opencode.db.

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();

beforeAll(() => {
  workerTestModules({ forceSource: true });
}, WORKER_TEST_MODULES_SETUP_TIMEOUT_MS);
useWorkerTestModulesCleanup();

const BOOT_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
const CASE_TIMEOUT_MS = 120_000;
const POLL_MS = 25;

function spawnWorker(env: NodeJS.ProcessEnv): ChildProcess {
  const modules = workerTestModules({ forceSource: true });
  const child = modules.spawn(modules.path('worker.ts'), [], {
    cwd: resolve('.'),
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.add(child);
  return child;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));
  child.kill('SIGKILL');
  await Promise.race([exited, new Promise((r) => setTimeout(r, 2_000))]);
}

afterEach(async () => {
  await Promise.all([...children].map(stopChild));
  children.clear();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

async function waitForLog(logs: string[], child: ChildProcess, needle: string, timeoutMs = EVENT_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (logs.join('').includes(needle)) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before log "${needle}"\n${logs.join('')}`);
    }
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`timed out waiting for log "${needle}"\n${logs.join('')}`);
}

// The deferred receipt normally finds the row ("found submit"). On a loaded
// slot the 150ms recheck can read before the test commits the row; the argv
// start gate then observes the same row and confirms submission through its
// designed fallback branch ("missed the receipt ... gate recorded the user
// row"). Both branches are the product's correct one-time confirmation; the
// test's invariant is the final state, not which observer won the race
// (issue #6145, run 51617615878 shard 10).
const RECEIPT_CONFIRMED_LOGS = [
  'Deferred recheck found submit',
  'Deferred recheck missed the receipt but the argv first-turn gate recorded the user row',
] as const;

async function waitForReceiptConfirmation(logs: string[], child: ChildProcess): Promise<'receipt' | 'gate'> {
  const deadline = Date.now() + EVENT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const joined = logs.join('');
    if (joined.includes(RECEIPT_CONFIRMED_LOGS[0])) return 'receipt';
    if (joined.includes(RECEIPT_CONFIRMED_LOGS[1])) return 'gate';
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before receipt confirmation\n${joined}`);
    }
    await delay(POLL_MS);
  }
  throw new Error(`timed out waiting for receipt confirmation (either branch)\n${logs.join('')}`);
}

async function delay(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

// Bun's test runner has no vitest `expect.poll` (the bun selector guard forbids
// it in any test file); poll with the same short cadence and assert afterwards.
async function waitFor<T>(read: () => T, predicate: (value: T) => boolean, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = read();
  while (!predicate(value)) {
    if (Date.now() >= deadline) {
      let snapshot = 'unserializable';
      try { snapshot = JSON.stringify(value); } catch { /* keep default */ }
      throw new Error(`timed out waiting for ${label}; last=${snapshot}`);
    }
    await delay(POLL_MS);
    value = read();
  }
  return value;
}

/** The worker polls this rollback-journal store, so a fixture write can meet its read lock: wait instead of failing with SQLITE_BUSY. */
function openFixtureDb(dbPath: string): DatabaseSyncLike {
  const db = openDatabaseSyncNow(dbPath);
  if (!db) throw new Error('sqlite engine unavailable in test runtime');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

// Minimal opencode v1 schema subset that detectNewSubmit / snapPartBaseline use.
function createOpenCodeDb(dbPath: string): void {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = openFixtureDb(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, time_created INTEGER, directory TEXT);
    CREATE TABLE message (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      time_created INTEGER,
      data TEXT
    );
    CREATE TABLE part (
      id TEXT PRIMARY KEY,
      message_id TEXT,
      session_id TEXT,
      time_created INTEGER,
      data TEXT
    );
  `);
  db.close();
}

function insertUserPart(dbPath: string, content: string, sessionId: string, directory: string): void {
  const db = openFixtureDb(dbPath);
  const now = Date.now();
  db.prepare('INSERT INTO session VALUES (?, NULL, ?, ?)').run(sessionId, now, directory);
  db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)')
    .run('msg-1', sessionId, now, JSON.stringify({ role: 'user' }));
  db.prepare('INSERT INTO part (id, message_id, session_id, time_created, data) VALUES (?, ?, ?, ?, ?)')
    .run('part-1', 'msg-1', sessionId, now, JSON.stringify({ type: 'text', text: content }));
  db.close();
}

// Fake OpenCode: a Bubble Tea TUI that paints the home composer once, then
// (after the phase flips) repaints a running frame. It never consumes --prompt
// itself; the test simulates the store write that proves consumption.
const FAKE_OPENCODE = `#!/usr/bin/env node
const fs = require('node:fs');
const phaseFile = process.env.FAKE_PHASE_FILE;
const inputFile = process.env.FAKE_INPUT_FILE;
const argvFile = process.env.FAKE_ARGV_FILE;
const argvTmp = argvFile + '.tmp.' + process.pid;
fs.writeFileSync(argvTmp, JSON.stringify(process.argv.slice(2)));
fs.renameSync(argvTmp, argvFile);
fs.writeFileSync(inputFile, '');
process.stdin.on('data', chunk => fs.appendFileSync(inputFile, chunk));
const startup = [
  '                 █▀▀█ █▀▀█ █▀▀█ █▀▀▄ █▀▀▀ █▀▀█ █▀▀█ █▀▀█',
  '',
  '   ┃',
  '   ┃  Ask anything…',
  '   ┃',
  '   ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
  '                                         tab agents  ctrl+p commands',
  '',
].join('\\n');
const running = [
  '   ┃  hello from argv',
  '   ⠋ thinking…',
  '',
].join('\\n');
let painted = '';
let phaseSeen = false;
process.on('SIGHUP', () => process.exit(0));
process.on('SIGINT', () => {
  // The managed CLI accepted interrupt but its process remains alive. A late
  // argv DB commit must not resurrect the interrupted opening turn.
  if (process.env.FAKE_SIGINT_FILE) fs.writeFileSync(process.env.FAKE_SIGINT_FILE, 'seen');
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {
  let phase = '';
  try { phase = fs.readFileSync(phaseFile, 'utf8'); phaseSeen = true; }
  catch {
    // Before the phase file exists the fake just waits; once the test temp dir
    // is removed (afterEach), exit so the fake never leaks as an orphan.
    if (phaseSeen) process.exit(0);
    return;
  }
  if (phase === painted) return;
  painted = phase;
  if (phase === 'startup') process.stdout.write(startup);
  if (phase === 'running') process.stdout.write('\\n' + running);
  if (process.env.FAKE_PAINT_ACK_FILE) fs.writeFileSync(process.env.FAKE_PAINT_ACK_FILE, phase);
}, 20);
`;

describe('OpenCode argv-baked first prompt start gate', () => {
  it.each(['durable', 'normal', 'slow', 'same-text', 'unmatched', 'interrupted', 'long', 'long-durable', 'gate-race', 'gate-race-interrupted', 'term-action-interrupted', 'stale-interrupt', 'receipt-first'])('attributes the --prompt reply once: %s', async scenario => {
    const dispatchAttempt = scenario === 'durable' || scenario === 'long-durable' || scenario.startsWith('gate-race')
      || scenario === 'term-action-interrupted' || scenario === 'stale-interrupt' || scenario === 'receipt-first' ? 1 : undefined;
    const root = mkdtempSync(join(tmpdir(), 'opencode-argv-gate-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    const xdg = join(root, 'xdg-data');
    const dbPath = join(xdg, 'opencode', 'opencode.db');
    const phaseFile = join(root, 'paint-phase');
    const argvFile = join(root, 'argv.json');
    const inputFile = join(root, 'stdin.txt');
    const fakeBin = join(root, 'fake-opencode');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(xdg, 'opencode'), { recursive: true });
    createOpenCodeDb(dbPath);
    writeFileSync(fakeBin, FAKE_OPENCODE);
    chmodSync(fakeBin, 0o755);

    const longOpening = scenario === 'long' || scenario === 'long-durable';
    const termActionInterrupted = scenario === 'term-action-interrupted';
    const staleInterrupt = scenario === 'stale-interrupt';
    const gateRace = scenario.startsWith('gate-race') || termActionInterrupted || staleInterrupt;
    const gateRaceInterrupted = scenario === 'gate-race-interrupted' || termActionInterrupted;
    const receiptFirst = scenario === 'receipt-first';
    const deferredGateBarrier = join(root, 'deferred-gate-barrier');
    const prompt = '<session_id>sid-opencode-argv-gate</session_id>\n\n'
      + (longOpening ? '长'.repeat(4_100) : 'hello from argv');
    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnWorker({
      ...process.env,
      HOME: root,
      XDG_DATA_HOME: xdg,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-opencode-argv-gate',
      LARK_APP_ID: 'app_test',
      LARK_APP_SECRET: 'secret',
      FAKE_PHASE_FILE: phaseFile,
      FAKE_ARGV_FILE: argvFile,
      FAKE_INPUT_FILE: inputFile,
      ...(gateRaceInterrupted ? {
        FAKE_SIGINT_FILE: join(root, 'sigint-seen'),
        FAKE_PAINT_ACK_FILE: join(root, 'paint-ack'),
      } : {}),
      ...(scenario === 'slow' || scenario === 'same-text' || scenario === 'unmatched' ? {
        BOTMUX_TEST_STRUCTURED_SUBMIT_START_GRACE_MS: '1800',
        BOTMUX_TEST_OPENCODE_OPENING_HOLD_MS: scenario === 'unmatched' ? '2500' : '12000',
      } : {}),
      ...(gateRace ? { BOTMUX_TEST_ARGV_DEFERRED_GATE_BARRIER: deferredGateBarrier } : {}),
      BOTMUX_TEST_SCREEN_UPDATE_INTERVAL_MS: '500',
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '700',
      BOTMUX_TEST_SUBMIT_DEFERRED_RECHECK_MS: '150',
      BOTMUX_TEST_SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS: '30000',
      BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '60000',
      BOTMUX_TEST_FIRST_PROMPT_HARD_TIMEOUT_MS: '120000',
      BOTMUX_TIME_SCALE: '0.01',
    });
    child.on('message', (raw) => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', (chunk) => logs.push(chunk.toString()));
    child.stderr?.on('data', (chunk) => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: 'sid-opencode-argv-gate',
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'opencode',
      cliPathOverride: fakeBin,
      backendType: 'tmux',
      prompt,
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
      turnId: 'om_turn',
      dispatchAttempt,
      apiOnly: scenario !== 'durable' && scenario !== 'long-durable',
      cliVersion: '1.19.3',
    } satisfies DaemonToWorker);

    // Let the fake paint the cold-start composer as soon as the CLI spawns.
    await waitForLog(logs, child, 'Spawning fresh CLI', BOOT_TIMEOUT_MS);
    // 原子 rename 已消除半截文件窗口；这里仍等到成功解析为数组，作为对任何
    // 读到瞬态内容的兜底（与同作者 #5884/#5589 的加固一致，预算对齐 30s）。
    const argv = await waitFor(
      () => {
        if (!existsSync(argvFile)) return null;
        try {
          const parsed = JSON.parse(readFileSync(argvFile, 'utf8'));
          return Array.isArray(parsed) ? parsed as string[] : null;
        } catch {
          return null;
        }
      },
      (parsed): parsed is string[] => parsed !== null,
      EVENT_TIMEOUT_MS,
      'fake opencode argv',
    );
    const promptArgIndex = argv.indexOf('--prompt');
    if (longOpening) {
      expect(promptArgIndex).toBe(-1);
      writeFileSync(phaseFile, 'startup');
      const queued = await waitFor(() => readFileSync(inputFile, 'utf8'),
        input => input.includes(prompt.slice(0, 1_000)), 15_000, 'deferred original prompt prefix');
      expect(queued).not.toContain('<botmux_opening_attempt>');
      return;
    }
    const submittedPrompt = argv[promptArgIndex + 1]!;
    expect(submittedPrompt.startsWith(`${prompt}\n\n<botmux_opening_attempt>`)).toBe(true);
    // Receipt-first keeps the TUI unpainted until the deferred receipt has
    // persisted the row, so no idle/start-gate evaluation can win the race.
    if (!receiptFirst) writeFileSync(phaseFile, 'startup');

    if (dispatchAttempt !== undefined) {
      if (receiptFirst) {
        await waitForLog(logs, child, 'deferred 150ms recheck queued', BOOT_TIMEOUT_MS);
        // Commit only after the deferred chain exists and before any TUI idle
        // edge. The receipt itself must be the first native-id observer.
        insertUserPart(dbPath, submittedPrompt, 'ses_test_opencode_1', dataDir);
        const confirmationBranch = await waitForReceiptConfirmation(logs, child);
        expect(messages.filter(m => m.type === 'cli_session_id').map(m => m.cliSessionId))
          .toEqual(['ses_test_opencode_1']);
        // The strict receipt-first ordering is only provable on the branch where
        // the deferred recheck itself found the row; under load the gate may be
        // the observer that records it (the designed fallback). Either way the
        // row is confirmed exactly once and the late gate must not republish.
        if (confirmationBranch === 'receipt') {
          expect(logs.join('')).not.toContain('argv first-turn gate recorded the user row');
        }
        writeFileSync(phaseFile, 'startup');
      } else if (gateRace) {
        // The deferred adapter receipt has now conclusively read "miss". Hold
        // the callback here until the test commits the row; the very next start
        // gate read must be the one that observes the new native identity.
        await waitFor(() => existsSync(`${deferredGateBarrier}.receipt-missed`), Boolean,
          10_000, 'deferred receipt miss barrier');
      } else {
        // The startup-window quiescence idle must be caught by the start gate.
        await waitForLog(logs, child, 'Argv-baked first prompt has not visibly started', 25_000);

        // Across several fast deferred rechecks the worker must NOT settle the turn
        // or emit the false submit_unconfirmed terminal while the row is absent.
        await delay(1_200);
      }
      if (!receiptFirst) expect(messages.some((m) => m.type === 'prompt_ready'), JSON.stringify(messages)).toBe(false);
      expect(
        messages.some((m) => m.type === 'turn_terminal' && (m as { errorCode?: string }).errorCode === 'submit_unconfirmed'),
        JSON.stringify(messages),
      ).toBe(false);
      expect(logs.join('').includes('Deferred recheck still missing — notifying user')).toBe(false);
      if (receiptFirst) {
        // The late idle gate must observe the already-published id without a
        // second native-id IPC, then release prompt_ready normally.
        await waitFor(() => messages.some(m => m.type === 'prompt_ready'), Boolean,
          10_000, 'receipt-first prompt_ready after late start gate');
        await waitForLog(logs, child, 'Argv-baked first prompt completed', EVENT_TIMEOUT_MS);
        expect(messages.filter(m => m.type === 'turn_execution_started' && m.turnId === 'om_turn')).toHaveLength(1);
        expect(messages.filter(m => m.type === 'cli_session_id').map(m => m.cliSessionId))
          .toEqual(['ses_test_opencode_1']);
      }
    }

    if (scenario === 'interrupted' || gateRaceInterrupted) {
      // The durable gate-race variants interrupt while the deferred callback is
      // suspended after its receipt miss; the fake survives the actual SIGINT.
      if (!gateRaceInterrupted) await delay(450);
      if (termActionInterrupted) {
        child.send({ type: 'term_action', key: 'ctrlc' } satisfies DaemonToWorker);
      } else {
        child.send({ type: 'interrupt_turn', turnId: 'om_turn', requestId: 'stop' } satisfies DaemonToWorker);
        const interruptResult = await waitFor(
          () => messages.find(m => m.type === 'turn_interrupt_result'),
          m => m?.type === 'turn_interrupt_result',
          5_000, 'turn_interrupt_result',
        );
        expect(interruptResult).toMatchObject({ delivered: true });
      }
      if (gateRaceInterrupted) {
        await waitFor(() => existsSync(join(root, 'sigint-seen')), Boolean, 5_000, 'fake CLI SIGINT');
      }
    }
    if (staleInterrupt) {
      child.send({ type: 'interrupt_turn', turnId: 'om_stale', requestId: 'stale-stop' } satisfies DaemonToWorker);
      const staleResult = await waitFor(
        () => messages.find(m => m.type === 'turn_interrupt_result' && m.requestId === 'stale-stop'),
        m => m?.type === 'turn_interrupt_result',
        EVENT_TIMEOUT_MS, 'stale turn_interrupt_result',
      );
      expect(staleResult).toMatchObject({ delivered: false, reason: 'stale_turn' });
    }
    if (scenario === 'slow' || scenario === 'same-text' || scenario === 'unmatched') {
      // Same-text models the old generation writing the same logical envelope
      // before this spawn's marked --prompt lands. It must never steal attach.
      const siblingText = scenario === 'same-text' ? prompt : 'hello';
      const sibling = openFixtureDb(dbPath);
      try {
        const now = Date.now();
        sibling.prepare('INSERT INTO session VALUES (?, NULL, ?, ?)').run('ses_other', now, dataDir);
        sibling.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('other', 'ses_other', now,
          JSON.stringify({ role: 'user' }));
        sibling.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('other-part', 'other', 'ses_other', now,
          JSON.stringify({ type: 'text', text: siblingText }));
      } finally {
        sibling.close();
      }
      if (scenario === 'slow' || scenario === 'same-text') {
        await delay(4_200);
        expect(messages.some(m => m.type === 'turn_input_superseded' || m.type === 'turn_terminal')).toBe(false);
      } else {
        const terminals = await waitFor(
          () => messages.filter(m => m.type === 'turn_terminal'),
          list => list.some(m => m.type === 'turn_terminal'
            && m.turnId === 'om_turn' && m.status === 'ambiguous'
            && m.errorCode === 'structured_start_timeout'),
          EVENT_TIMEOUT_MS, 'structured_start_timeout terminal',
        );
        expect(terminals).toMatchObject([{ turnId: 'om_turn', status: 'ambiguous', errorCode: 'structured_start_timeout' }]);
      }
      expect(messages.some(m => m.type === 'cli_session_id')).toBe(false);
    }

    // OpenCode finally consumes --prompt: the user row + session exist, and the
    // TUI redraws into the running frame.
    if (!receiptFirst) insertUserPart(dbPath, submittedPrompt, 'ses_test_opencode_1', dataDir);
    if (gateRace) writeFileSync(`${deferredGateBarrier}.release`, '');
    writeFileSync(phaseFile, 'running');

    if (scenario !== 'interrupted' && !gateRaceInterrupted) {
      // The next idle edge must now pass the gate and publish prompt_ready, and
      // the argv completion seed must run only AFTER the row landed.
      const deadline = Date.now() + EVENT_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (messages.some((m) => m.type === 'prompt_ready')) break;
        if (child.exitCode !== null) throw new Error(`worker exited early\n${logs.join('')}`);
        await delay(POLL_MS);
      }
      expect(messages.some((m) => m.type === 'prompt_ready'), JSON.stringify(messages)).toBe(true);
      await waitForLog(logs, child, 'Argv-baked first prompt completed', EVENT_TIMEOUT_MS);
    }
    // No further PTY output. The database alone must deliver the response.
    const db = openFixtureDb(dbPath);
    try {
      const now = Date.now();
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run('msg-2', 'ses_test_opencode_1', now,
        JSON.stringify({ role: 'assistant', parentID: 'msg-1', time: { completed: now }, finish: 'stop' }));
      db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run('part-2', 'msg-2', 'ses_test_opencode_1', now,
        JSON.stringify({ type: 'text', text: 'stored reply' }));
    } finally {
      db.close();
    }
    if (scenario === 'unmatched' || scenario === 'interrupted' || gateRaceInterrupted) {
      if (gateRaceInterrupted) {
        // Force a real post-interrupt busy→idle repaint. The late gate tick must
        // see the committed row but refuse to publish or attach the old turn.
        await waitFor(() => readFileSync(join(root, 'paint-ack'), 'utf8'), value => value === 'running',
          5_000, 'post-interrupt running paint');
        writeFileSync(phaseFile, 'startup');
        await waitFor(() => readFileSync(join(root, 'paint-ack'), 'utf8'), value => value === 'startup',
          5_000, 'post-interrupt idle paint');
      }
      // A late database write cannot re-bind or deliver an expired request.
      await delay(2_200);
      expect(messages.some(m => m.type === 'cli_session_id' || m.type === 'final_output'), JSON.stringify(messages)).toBe(false);
      expect(messages.some(m => m.type === 'turn_terminal' && m.status === 'completed'), JSON.stringify(messages)).toBe(false);
      if (scenario === 'unmatched') expect(messages.filter(m => m.type === 'turn_terminal')).toHaveLength(1);
      return;
    }
    const finals = await waitFor(
      () => messages.filter(m => m.type === 'final_output'),
      list => list.some(m => m.type === 'final_output'
        && m.turnId === 'om_turn' && m.content === 'stored reply'),
      EVENT_TIMEOUT_MS, 'final_output stored reply',
    );
    expect(finals).toMatchObject([{ turnId: 'om_turn', content: 'stored reply' }]);

    if (gateRace) {
      expect(logs.join('')).toContain('Deferred recheck missed the receipt but the argv first-turn gate recorded the user row');
      // The gate owns the first-id publication; finalization consumes that same
      // proof without publishing the native identity a second time.
      expect(messages.filter(m => m.type === 'cli_session_id').map(m => m.cliSessionId))
        .toEqual(['ses_test_opencode_1']);
    }

    if (gateRace || receiptFirst) {
      expect(messages.filter(m => m.type === 'turn_execution_started' && m.turnId === 'om_turn')).toHaveLength(1);
    }

    if (scenario === 'slow' || scenario === 'same-text' || gateRace || receiptFirst) {
      // Let subsequent bridge ticks and any duplicated receipt run to quiescence;
      // this is a post-delivery assertion, not the interleaving mechanism above.
      await delay(1_200);
      expect(messages.filter(m => m.type === 'final_output')).toHaveLength(1);
      expect(messages.filter(m => m.type === 'turn_terminal')).toMatchObject([{ turnId: 'om_turn', status: 'completed' }]);
    }

    // The confirmation chain must have found the row and cancelled silently
    // (no user-facing terminal for this attempt).
    expect(
      messages.some((m) => m.type === 'turn_terminal' && (m as { errorCode?: string }).errorCode === 'submit_unconfirmed'),
      JSON.stringify(messages),
    ).toBe(false);
  }, CASE_TIMEOUT_MS);
});

describe('argv start gate native identity publication', () => {
  it.each([
    { label: 'observed id only', observed: 'ses-partial', configured: undefined, expectedPublishes: 1 },
    { label: 'configured id only', observed: undefined, configured: 'ses-partial', expectedPublishes: 1 },
    { label: 'both sides already published', observed: 'ses-partial', configured: 'ses-partial', expectedPublishes: 0 },
  ])('repairs half-applied identity state before deduping: $label', ({ observed, configured, expectedPublishes }) => {
    const h = workerSubmitHarness();
    Object.assign(h.scope, {
      spawnArgvNeedsWorkingSeed: true,
      spawnArgvInitialPromptBusy: false,
      spawnArgvTurnStartEvidenceSeen: false,
      spawnArgvTurnStartRecordedCliSessionId: undefined,
      spawnArgvTurnStartPublishedCliSessionId: expectedPublishes === 0 ? 'ses-partial' : undefined,
      spawnArgvTurnStartCancelled: false,
      spawnArgvTurnStartEvidenceDeadlineMs: Date.now() + 90_000,
      lastSpawnArgvDurableInitialPrompt: true,
      lastSpawnArgvDurableInitialPromptSubmission: { baseline: 100, content: 'hello from argv' },
      lastPtyOutputAtMs: Date.now(),
      SPAWN_ARGV_DURABLE_QUIET_FAILOPEN_MS: 90_000,
      SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS: 90_000,
      spawnArgvSubmissionEvidence: undefined,
      inputDeliveryObservedCliSessionId: observed,
      lastInitConfig: { cliSessionId: configured },
      persistCliSessionId: vi.fn(),
    });
    h.scope.cliAdapter.findInitialPromptArgSubmission = () => ({ submitted: true, cliSessionId: 'ses-partial' });
    const evaluate = loadWorkerFunction<() => { holds: boolean }>('evaluateSpawnArgvTurnStartGate', h.scope);

    expect(evaluate().holds).toBe(false);
    expect(h.scope.persistCliSessionId).toHaveBeenCalledTimes(expectedPublishes);
    if (expectedPublishes === 1) expect(h.scope.persistCliSessionId).toHaveBeenCalledWith('ses-partial');
  });

  it('refuses a cancelled argv proof before probing or publishing its late row', () => {
    const h = workerSubmitHarness();
    const find = vi.fn(() => ({ submitted: true, cliSessionId: 'ses-late-after-interrupt' }));
    Object.assign(h.scope, {
      spawnArgvTurnStartCancelled: true,
      spawnArgvTurnStartEvidenceSeen: false,
      persistCliSessionId: vi.fn(),
    });
    h.scope.cliAdapter.findInitialPromptArgSubmission = find;
    const evaluate = loadWorkerFunction<() => { holds: boolean; confirmed?: unknown }>(
      'evaluateSpawnArgvTurnStartGate',
      h.scope,
    );

    expect(evaluate()).toEqual({ holds: false });
    expect(find).not.toHaveBeenCalled();
    expect(h.scope.persistCliSessionId).not.toHaveBeenCalled();
  });

  it('keeps the gate retryable when native-id IPC throws after local identity moved', () => {
    const h = workerSubmitHarness();
    const sent: WorkerToDaemon[] = [];
    let throwOnce = true;
    Object.assign(h.scope, {
      spawnArgvNeedsWorkingSeed: true,
      spawnArgvInitialPromptBusy: false,
      spawnArgvTurnStartEvidenceSeen: false,
      spawnArgvTurnStartRecordedCliSessionId: undefined,
      spawnArgvTurnStartPublishedCliSessionId: undefined,
      spawnArgvTurnStartCancelled: false,
      spawnArgvTurnStartEvidenceDeadlineMs: Date.now() + 90_000,
      lastSpawnArgvDurableInitialPrompt: true,
      lastSpawnArgvDurableInitialPromptSubmission: { baseline: 100, content: 'hello from argv' },
      lastPtyOutputAtMs: Date.now(),
      SPAWN_ARGV_DURABLE_QUIET_FAILOPEN_MS: 90_000,
      SPAWN_ARGV_TURN_START_EVIDENCE_GRACE_MS: 90_000,
      spawnArgvSubmissionEvidence: undefined,
      inputDeliveryObservedCliSessionId: undefined,
      promptCatalogNativeIdentityEpoch: 0,
      lastInitConfig: { cliId: 'opencode', cliSessionId: undefined },
      publishCliSessionIdToDaemon,
      publishDeliveredPromptCatalog: vi.fn(),
      send: vi.fn((message: WorkerToDaemon) => {
        if (message.type === 'cli_session_id' && throwOnce) {
          throwOnce = false;
          throw new Error('injected synchronous IPC failure');
        }
        sent.push(message);
      }),
    });
    h.scope.cliAdapter.findInitialPromptArgSubmission = () => ({ submitted: true, cliSessionId: 'ses-ipc-retry' });
    h.scope.persistCliSessionId = loadWorkerFunction('persistCliSessionId', h.scope);
    const evaluate = loadWorkerFunction<() => { holds: boolean; confirmed?: { cliSessionId?: string } }>(
      'evaluateSpawnArgvTurnStartGate',
      h.scope,
    );

    expect(evaluate()).toEqual({ holds: true });
    expect(h.scope.inputDeliveryObservedCliSessionId).toBe('ses-ipc-retry');
    expect(h.scope.lastInitConfig.cliSessionId).toBe('ses-ipc-retry');
    expect(h.scope.spawnArgvTurnStartEvidenceSeen).toBe(false);
    expect(h.scope.spawnArgvTurnStartProofCliSessionId).toBe('ses-ipc-retry');
    expect(h.scope.spawnArgvTurnStartPublishedCliSessionId).toBeUndefined();
    expect(sent).toEqual([]);

    expect(evaluate()).toEqual({ holds: false, confirmed: { cliSessionId: 'ses-ipc-retry' } });
    expect(h.scope.spawnArgvTurnStartEvidenceSeen).toBe(true);
    expect(h.scope.spawnArgvTurnStartPublishedCliSessionId).toBe('ses-ipc-retry');
    expect(sent.filter(message => message.type === 'cli_session_id')).toHaveLength(1);
  });
});

describe('argv native identity finalization fence', () => {
  interface FenceState {
    settled: boolean;
    proofCliSessionId?: string;
    executionStarted: boolean;
  }
  interface FenceInput {
    transportIsCurrent: boolean;
    writeEpoch: number;
    currentEpoch: number;
    willSettle: boolean;
    cliSessionId?: string;
    publishedCliSessionId?: string;
    gateProofCliSessionId?: string;
    observedCliSessionId?: string;
    configuredCliSessionId?: string;
  }

  function loadFence() {
    return loadWorkerFunction<(state: FenceState, input: FenceInput) => 'current' | 'same-proof' | 'stale'>(
      'authorizeArgvNativeIdentityFinalization',
      {},
    );
  }
  function newState(): FenceState { return { settled: false, executionStarted: false }; }

  const gateProof: FenceInput = {
    transportIsCurrent: true,
    writeEpoch: 7,
    currentEpoch: 8,
    willSettle: true,
    cliSessionId: 'ses-from-this-argv',
    publishedCliSessionId: 'ses-from-this-argv',
    observedCliSessionId: 'ses-from-this-argv',
    configuredCliSessionId: 'ses-from-this-argv',
  };

  it('consumes every complete settlement once, including the exact gate transition', () => {
    const authorize = loadFence();
    const state = newState();

    expect(authorize(state, gateProof)).toBe('same-proof');
    expect(state.settled).toBe(true);
    expect(authorize(state, gateProof)).toBe('stale');
  });

  it('does not settle on a foreign id, dead transport, later epoch, or missing proof id', () => {
    const authorize = loadFence();
    const state = newState();

    expect(authorize(state, { ...gateProof, cliSessionId: 'ses-abandoned-by-clear' })).toBe('stale');
    expect(authorize(state, { ...gateProof, transportIsCurrent: false })).toBe('stale');
    expect(authorize(state, { ...gateProof, currentEpoch: 9 })).toBe('stale');
    expect(authorize(state, { ...gateProof, cliSessionId: undefined })).toBe('stale');
    expect(state.settled).toBe(false);
    expect(authorize(state, gateProof)).toBe('same-proof');
  });

  it('consumes a direct same-epoch settlement before a late gate or replay', () => {
    const authorize = loadFence();
    const state = newState();
    const direct = { ...gateProof, currentEpoch: 7, publishedCliSessionId: undefined };

    expect(authorize(state, direct)).toBe('current');
    expect(state.settled).toBe(true);
    expect(authorize(state, { ...direct, currentEpoch: 8 })).toBe('stale');
  });

  it('accepts an exact gate proof that remains unpublished after IPC failure', () => {
    const authorize = loadFence();
    const state = newState();
    expect(authorize(state, {
      ...gateProof,
      publishedCliSessionId: undefined,
      gateProofCliSessionId: 'ses-from-this-argv',
    })).toBe('same-proof');
    expect(authorize(state, gateProof)).toBe('stale');
  });

  it('allows only the same proof to retry after a synchronous publication failure', () => {
    const authorize = loadFence();
    const state = newState();
    expect(authorize(state, { ...gateProof, currentEpoch: 7, publishedCliSessionId: undefined })).toBe('current');

    // Finalizer's catch rolls back only the settlement latch. The failed
    // publication retains its exact proof and the locally advanced identity.
    state.settled = false;
    state.proofCliSessionId = 'ses-from-this-argv';
    expect(authorize(state, { ...gateProof, publishedCliSessionId: undefined })).toBe('same-proof');
    state.settled = false;
    expect(authorize(state, { ...gateProof, cliSessionId: 'ses-foreign-retry' })).toBe('stale');
  });

  it('keeps a no-id watcher confirmation provisional and fences a later clear', () => {
    const authorize = loadFence();
    const state = newState();
    expect(authorize(state, { ...gateProof, currentEpoch: 7, willSettle: false, cliSessionId: undefined })).toBe('current');
    expect(state.settled).toBe(false);

    expect(authorize(state, {
      ...gateProof,
      currentEpoch: 9,
      cliSessionId: 'ses-old-argv',
      publishedCliSessionId: 'ses-old-argv',
      observedCliSessionId: 'ses-after-clear',
      configuredCliSessionId: 'ses-after-clear',
    })).toBe('stale');
  });
});
