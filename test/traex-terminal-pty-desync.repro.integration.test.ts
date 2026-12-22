import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readJsonLines } from './helpers/read-json-lines.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { waitForWorkerMessage } from './helpers/worker-ipc-waiter.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';
import { createBracketedPasteCollector } from './helpers/bracketed-paste-collector.js';
import { WebSocket } from './helpers/node-ws.js';

const children = new Set<ChildProcess>();
const tempDirs = new Set<string>();
const tmuxSessions = new Set<string>();
const GENERATION_READY_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 150_000;

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolveExit => child.once('exit', () => resolveExit()));
  child.kill('SIGKILL');
  await Promise.race([
    exited,
    new Promise<void>(resolveExit => setTimeout(resolveExit, 2_000)),
  ]);
}

afterEach(async () => {
  await Promise.all([...children].map(stopChild));
  children.clear();
  for (const name of tmuxSessions) {
    killWorkerTmuxSession(`=${name}`);
  }
  tmuxSessions.clear();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

async function waitFor(
  child: ChildProcess,
  predicate: () => boolean,
  logs: string[],
  description: string,
  // These are IPC/rollout synchronization barriers, not the desync race
  // itself (the no-replay assertions are final-state). The 12s default was
  // exceeded by pure scheduler starvation on the saturated self-hosted pool
  // (issue #3745, PR #5560 run 50254785585, #5791, #5854: real PTY type-ahead
  // and restart convergence crossed 30s on saturated 12-shard Bun runners);
  // align the default with GENERATION_READY_TIMEOUT_MS (60s) while the 150s
  // per-test outer budget still bounds a real hang.
  timeoutMs = 60_000,
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited before ${description} after ${Date.now() - startedAt}ms\n${logs.join('')}`);
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error(`timed out waiting for ${description} after ${Date.now() - startedAt}ms\n${logs.join('')}`);
}

function rolloutLine(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function rolloutUser(text: string, turnId: string): string {
  return rolloutLine({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'user_message',
      message: text,
      images: [],
      local_images: [],
      text_elements: [],
      turn_id: turnId,
    },
  });
}

function rolloutTerminal(turnId: string): string {
  return rolloutLine({
    timestamp: new Date().toISOString(),
    type: 'event_msg',
    payload: {
      type: 'task_complete',
      turn_id: turnId,
      last_agent_message: 'first turn completed',
      completed_at: Math.floor(Date.now() / 1_000),
      duration_ms: 1_000,
    },
  });
}

function readSubmissions(path: string): Array<{ pid: number; text: string }> {
  return readJsonLines<{ pid: number; text: string }>(path);
}

describe('TraeX transcript-terminal / terminal-readiness desync reproduction', () => {
  it.each([
    { restartKind: 'intentional restart', autoReselect: undefined },
    { restartKind: 'CLI crash', autoReselect: undefined },
    { restartKind: 'intentional restart', autoReselect: false },
    { restartKind: 'intentional restart', autoReselect: true },
  ] as const)('accepts healthy type-ahead and never replays quarantined input after $restartKind (auto=$autoReselect)', async ({ restartKind, autoReselect }) => {
    const botmuxSessionId = randomUUID();
    const root = mkdtempSync(join(tmpdir(), 'botmux-traex-desync-repro-'));
    tempDirs.add(root);
    const dataDir = join(root, 'session');
    const traeHome = join(root, '.trae');
    const cliDir = join(traeHome, 'cli');
    const rolloutDir = join(cliDir, 'sessions', '2026', '10', '03');
    const nativeSessionId = '00000000-0000-7000-8000-000000000333';
    const rolloutPath = join(
      rolloutDir,
      `rollout-2026-10-03T00-00-00-${nativeSessionId}.jsonl`,
    );
    const historyPath = join(cliDir, 'history.jsonl');
    const submissionsPath = join(root, 'submissions.jsonl');
    const releasePath = join(root, 'release-composer');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(rolloutPath, '');
    writeFileSync(historyPath, '');
    writeFileSync(submissionsPath, '');

    const fakeTraex = join(root, 'fake-traex');
    writeFileSync(fakeTraex, `#!/usr/bin/env node
const fs = require('node:fs');
const historyPath = ${JSON.stringify(historyPath)};
const submissionsPath = ${JSON.stringify(submissionsPath)};
const releasePath = ${JSON.stringify(releasePath)};
const sessionId = ${JSON.stringify(nativeSessionId)};
process.stdin.setRawMode?.(true);
process.stdin.setEncoding('utf8');
process.stdout.write('\\x1b[?2004h');
function drawStartup() {
process.stdout.write(
  '\\x1b[2J\\x1b[H' +
  '╭──────────────────────────────────────────╮\\n' +
  '│ model: GPT-6-Astra xhigh /model to change │\\n' +
  '│ directory: ${dataDir.replaceAll('\\', '\\\\')} │\\n' +
  '╰──────────────────────────────────────────╯\\n' +
  '❯ Ask TraeCode CLI to do anything\\n' +
  '  GPT-6-Astra xhigh · Context 100% left\\n'
);
}
drawStartup();
let submitCount = 0;
let composerReleased = false;
// A tmux pipe attaches after spawn; real TUIs redraw during initialization.
// Keep a startup redraw available to that listener on cold restart as well.
for (const delay of [500, 1000]) {
  setTimeout(() => { if (submitCount === 0) drawStartup(); }, delay);
}
const collectPaste = (${createBracketedPasteCollector.toString()})(text => {
    submitCount += 1;
    fs.appendFileSync(submissionsPath, JSON.stringify({ pid: process.pid, text }) + '\\n');
    if (submitCount <= 4) {
      fs.appendFileSync(
        historyPath,
        JSON.stringify({ session_id: sessionId, ts: Date.now() / 1000, text }) + '\\n'
      );
      process.stdout.write(
        '\\x1b[2J\\x1b[H⠋ Any second now…\\nQueued for next turn\\nContext 65% left\\n'
      );
    } else if (composerReleased) {
      process.stdout.write(
        '\\x1b[2J\\x1b[H❯ Ask TraeCode CLI to do anything\\n' +
        'GPT-6-Astra xhigh · Context 64% left\\n'
      );
    } else {
      process.stdout.write(
        '\\x1b[2J\\x1b[H⠋ Any second now…\\nQueued for next turn\\nContext 64% left\\n'
      );
    }
});
process.stdin.on('data', collectPaste);
setInterval(() => {
  if (composerReleased || !fs.existsSync(releasePath)) return;
  composerReleased = true;
  process.stdout.write(
    '\\x1b[2J\\x1b[H❯ Ask TraeCode CLI to do anything\\n' +
    'GPT-6-Astra xhigh · Context 65% left\\n'
  );
}, 25);
`);
    chmodSync(fakeTraex, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const workerBinary = process.env.BOTMUX_TEST_WORKER_BINARY;
    tmuxSessions.add(`bmx-${botmuxSessionId.slice(0, 8)}`);
    const spawnOptions: SpawnOptions = {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: root,
        TRAE_HOME: traeHome,
        BOTMUX_TIME_SCALE: '0.01',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: botmuxSessionId,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    };
    const child = workerBinary
      ? spawn(workerBinary, ['__worker'], spawnOptions)
      : spawnNodeTsScript(resolve('src/worker.ts'), [], spawnOptions);
    children.add(child);
    child.on('message', raw => messages.push(raw as WorkerToDaemon));
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId: botmuxSessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'traex',
      ...(autoReselect !== undefined ? { traexAutoModel: { enabled: true,
        models: ['GPT-6-Astra', 'backup'], queueTimeoutMs: 5_000, reselectPerTurn: autoReselect } } : {}),
      cliPathOverride: fakeTraex,
      cliSessionId: nativeSessionId,
      resume: true,
      backendType: 'tmux',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    // Auto catalog preflight and runtime admission run before a cold spawn.
    // Give that startup its own budget; functional observations below keep
    // their original short deadlines.
    await waitForWorkerMessage(
      child, messages, 'prompt_ready', logs, GENERATION_READY_TIMEOUT_MS,
    );
    const initialReadyCount = messages.filter(message => message.type === 'prompt_ready').length;

    child.send({
      type: 'message',
      content: 'first prompt',
      turnId: 'om_first',
    } satisfies DaemonToWorker);
    await waitFor(
      child,
      () => readSubmissions(submissionsPath).some(item => item.text.startsWith('first prompt')),
      logs,
      'first terminal submission',
    );

    const firstSubmission = readSubmissions(submissionsPath)[0]!;
    const nativeTurnId = '00000000-0000-7000-8000-000000000334';
    appendFileSync(rolloutPath, rolloutUser(firstSubmission.text, nativeTurnId));

    // Both corrections arrive without a terminal or composer redraw. The
    // second may enter while writeInput is awaiting the first one's receipt;
    // a confirmed healthy batch must drain it instead of waiting for idle.
    child.send({
      type: 'message',
      content: 'healthy correction one',
      turnId: 'om_correction_one',
    } satisfies DaemonToWorker);
    child.send({
      type: 'message',
      content: 'healthy correction two',
      turnId: 'om_correction_two',
    } satisfies DaemonToWorker);
    await waitFor(
      child,
      () => readSubmissions(submissionsPath).length === 3,
      logs,
      'healthy corrections delivered before the active turn completes',
    );
    expect(messages.some(message =>
      message.type === 'turn_terminal' && message.turnId === 'om_first')).toBe(false);

    const correctionOneNativeId = '00000000-0000-7000-8000-000000000336';
    const correctionTwoNativeId = '00000000-0000-7000-8000-000000000337';
    appendFileSync(
      rolloutPath,
      rolloutTerminal(nativeTurnId)
        + rolloutUser('healthy correction one', correctionOneNativeId)
        + rolloutTerminal(correctionOneNativeId)
        + rolloutUser('healthy correction two', correctionTwoNativeId),
    );

    await waitFor(
      child,
      () => messages.some(message =>
        message.type === 'turn_terminal' && message.turnId === 'om_correction_one'),
      logs,
      'predecessor terminal while the native successor remains running',
    );
    child.send({
      type: 'message',
      content: 'correction after native successor starts',
      turnId: 'om_correction_three',
    } satisfies DaemonToWorker);
    await waitFor(
      child,
      () => readSubmissions(submissionsPath).length === 4,
      logs,
      'type-ahead into an already-started native successor',
    );

    appendFileSync(rolloutPath, rolloutTerminal(correctionTwoNativeId));
    await waitFor(
      child,
      () => messages.some(message =>
        message.type === 'turn_terminal' && message.turnId === 'om_correction_two'),
      logs,
      'structured terminal receipt',
    );

    child.send({
      type: 'message',
      content: 'successor must stay in BotMux',
      turnId: 'om_successor',
    } satisfies DaemonToWorker);
    await new Promise(resolveWait => setTimeout(resolveWait, 750));

    const submissions = readSubmissions(submissionsPath);
    expect(
      submissions,
      `successor leaked into the same PTY generation\n${logs.join('')}`,
    ).toHaveLength(4);
    expect(submissions[0]?.text).toMatch(/^first prompt/);

    expect(
      messages.filter(message => message.type === 'prompt_ready'),
      `structured terminal bypassed PTY readiness\n${logs.join('')}`,
    ).toHaveLength(initialReadyCount);

    writeFileSync(releasePath, 'ready');
    await waitFor(
      child,
      () => readSubmissions(submissionsPath)
        .some(item => item.text === 'successor must stay in BotMux'),
      logs,
      'successor submission after composer redraw',
    );

    const releasedSubmissions = readSubmissions(submissionsPath);
    expect(releasedSubmissions).toHaveLength(5);
    expect(releasedSubmissions[4]).toEqual({
      pid: releasedSubmissions[0]!.pid,
      text: 'successor must stay in BotMux',
    });

    child.send({
      type: 'message',
      content: 'third message waits behind quarantine',
      turnId: 'om_third',
    } satisfies DaemonToWorker);
    await waitFor(
      child,
      () => logs.join('').includes('Ignoring prompt-ready while input delivery is quarantined'),
      logs,
      'quarantined prompt-ready rejection',
      6_000,
    );

    expect(
      readSubmissions(submissionsPath),
      `unconfirmed submit did not quarantine its backend generation\n${logs.join('')}`,
    ).toHaveLength(5);
    expect(logs.join('')).toContain('Quarantined input delivery for backend generation');

    const successorSubmission = readSubmissions(submissionsPath)[4]!;
    const successorNativeTurnId = '00000000-0000-7000-8000-000000000335';
    const correctionThreeNativeId = '00000000-0000-7000-8000-000000000338';
    appendFileSync(
      rolloutPath,
      rolloutUser('correction after native successor starts', correctionThreeNativeId)
        + rolloutTerminal(correctionThreeNativeId)
        + rolloutUser(successorSubmission.text, successorNativeTurnId)
        + rolloutTerminal(successorNativeTurnId),
    );
    await waitFor(
      child,
      () => messages.some(message =>
        message.type === 'turn_terminal' && message.turnId === 'om_successor'),
      logs,
      'exact structured terminal for the quarantined submit',
    );
    await waitFor(
      child,
      () => readSubmissions(submissionsPath)
        .some(item => item.text === 'third message waits behind quarantine'),
      logs,
      'successor release after exact structured terminal',
    );

    const recoveredSubmissions = readSubmissions(submissionsPath);
    expect(recoveredSubmissions).toHaveLength(6);
    expect(recoveredSubmissions.filter(
      item => item.text === 'successor must stay in BotMux',
    )).toHaveLength(1);
    expect(recoveredSubmissions[5]).toEqual({
      pid: recoveredSubmissions[0]!.pid,
      text: 'third message waits behind quarantine',
    });
    await waitFor(
      child,
      () => logs.join('').includes('after unconfirmed submit turn=om_third'),
      logs,
      'third submit is quarantined before the restart',
    );
    const readyMessagesBeforeRestart = new Set(
      messages.filter(message => message.type === 'prompt_ready'),
    );
    if (restartKind === 'CLI crash') {
      // Emulate the daemon's automatic recovery only after the real CLI exit
      // callback has reconciled inflight carry-over. An intentional restart
      // bypasses that callback and cannot prove the no-replay contract.
      let crashReported = false;
      child.on('message', raw => {
        if ((raw as WorkerToDaemon).type !== 'claude_exit' || crashReported) return;
        crashReported = true;
        child.send({ type: 'restart' } satisfies DaemonToWorker);
      });
      const ready = messages.find((message): message is Extract<WorkerToDaemon, { type: 'ready' }> => message.type === 'ready');
      expect(ready, logs.join('')).toBeDefined();
      const web = new WebSocket(`ws://127.0.0.1:${ready!.port}/?token=${encodeURIComponent(ready!.token)}`);
      try {
        await new Promise<void>((resolveOpen, rejectOpen) => {
          web.once('open', resolveOpen);
          web.once('error', rejectOpen);
        });
        process.kill(recoveredSubmissions[5]!.pid, 'SIGKILL');
        // A real terminal write synchronously probes the dead pane (or converts
        // the failed send into onExit), avoiding the lifecycle watcher's 1/3/9s
        // debounce under scheduler load. Escape is not a paste or a submission.
        web.send(JSON.stringify({ type: 'input', data: '\x1b' }));
        await waitFor(child, () => crashReported, logs, 'natural CLI exit before automatic recovery', 12_000);
      } finally {
        web.terminate();
      }
      expect(logs.join('')).toContain('TRAE exited (code:');
    } else {
      child.send({ type: 'restart' } satisfies DaemonToWorker);
    }
    // Wait for a new IPC edge, not a prompt_ready collected before restart
    // or a fixed delay after restart.
    await waitForWorkerMessage(
      child,
      messages,
      'prompt_ready',
      logs,
      GENERATION_READY_TIMEOUT_MS,
      message => !readyMessagesBeforeRestart.has(message),
    );
    expect(readSubmissions(submissionsPath)).toHaveLength(6);
    expect(readSubmissions(submissionsPath).filter(
      item => item.text === 'third message waits behind quarantine',
    )).toHaveLength(1);
    child.send({ type: 'message', content: 'fresh input after recovery', turnId: 'om_after_restart' } satisfies DaemonToWorker);
    await waitFor(child, () => readSubmissions(submissionsPath).length >= 7, logs, 'fresh input on replacement generation');
    const afterRestart = readSubmissions(submissionsPath);
    expect(afterRestart).toHaveLength(7);
    // Auto exact resume keeps the delivered catalogue; ordinary TraeX retains
    // its existing first-message refresh behavior after a process restart.
    // With no skills configured the prompt channel may still append the
    // canonical EMPTY revocation block on a replacement resume; catalog
    // rendering is covered by dedicated unit tests, so normalize that suffix
    // here to keep this PTY desync/quarantine assertion focused on ordering.
    // tmux paste-buffer delivers line feeds as terminal carriage returns. Normalize
    // only that wire encoding before removing the already-normalized empty catalog;
    // prompt identity, ordering and duplicate-submit assertions remain unchanged.
    const stripEmptyCatalogRefresh = (text: string) => text.replace(/\r\n?/g, '\n').replace(
      /\n\n<botmux_skills_refresh>[\s\S]*?<botmux_skills mode="priority"><\/botmux_skills>[\s\S]*?<\/botmux_skills_refresh>/g,
      '',
    );
    const expectedRecovered = autoReselect !== undefined
      ? 'fresh input after recovery'
      : firstSubmission.text.replace(/^first prompt/, 'fresh input after recovery');
    expect(stripEmptyCatalogRefresh(afterRestart[6]!.text)).toBe(stripEmptyCatalogRefresh(expectedRecovered));
    expect(afterRestart[6]!.pid).not.toBe(recoveredSubmissions[5]!.pid);
  }, TEST_TIMEOUT_MS);
});
