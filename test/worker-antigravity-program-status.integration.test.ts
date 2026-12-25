import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { spawnBunScript, spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { preferredManagedTmuxSocket, tmuxSocketArgs } from '../src/adapters/backend/tmux-socket.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const tmuxAvailable = probeTmuxFunctional().ok;
const realHc = process.env.BOTMUX_HC_TEST_BIN;
const backendCases: Array<'tmux' | 'hc'> = realHc ? ['tmux', 'hc'] : ['tmux'];
const CONVERSATION_ID = '44444444-5555-6666-7777-888888888888';
// Cold worker startup has its own budget: on a starved runner it must not
// consume the shorter deadlines for individual behavioural signals.
const WORKER_BOOT_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
const CASE_TIMEOUT_MS = 120_000;

const READY_SCREEN = '\x1b[2J\x1b[H\r\nAntigravity ready\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
const ARTIFACT_REVIEW_SCREEN = '\x1b[2J\x1b[H\r\nDesign proposal ready.\r\n1 artifact · /artifact to review\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
// Deliberately omit `esc to cancel` so screen-only heuristics would misread
// this static approval screen as idle after 2s without OSC 7501.
const APPROVAL_SCREEN = '\x1b[2J\x1b[H\r\nTool confirmation required\r\n────────\r\n  1. Allow once\r\n  2. Deny\r\n────────\r\n? for shortcuts\r\n';
const osc = (fields: string) => `\x1b]7501;${fields}\x07`;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

interface RunHandle {
  messages: WorkerToDaemon[];
  send: (msg: DaemonToWorker) => void;
  waitFor: (condition: () => boolean, label: string, timeoutMs?: number) => Promise<void>;
  logs: () => string;
  signal: () => void;
  capturedEnv: () => Record<string, string | null>;
  pastesAt: (label: string) => number | undefined;
  pastesTotal: () => number;
}

interface WorkerFixtureOptions {
  backendType: 'tmux' | 'hc';
  cliVersion: string;
  mode:
    | 'approval'
    | 'artifact-review'
    | 'artifact-review-with-child-block'
    | 'cold-start-delayed-transcript'
    | 'working-without-busy-marker'
    | 'working-without-busy-marker-cancel'
    | 'simple';
  delayedTranscriptMs?: number;
  promptInjection?: 'default' | 'none';
  botEnv?: Record<string, string>;
  hostEnv?: Record<string, string>;
}

async function withAntigravityWorker(
  opts: WorkerFixtureOptions,
  body: (h: RunHandle) => Promise<void>,
): Promise<void> {
  const sessionId = `agy-osc-${randomUUID()}`;
  // Short /tmp path keeps tmux's Unix domain socket path under UNIX_PATH_MAX (108 bytes).
  const root = mkdtempSync('/tmp/bmx-agy-osc7501-');
  const dataDir = join(root, 'data');
  const botmuxDir = join(root, '.botmux');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(botmuxDir, { recursive: true, mode: 0o700 });
  chmodSync(botmuxDir, 0o700);
  writeFileSync(join(root, '.zshrc'), '# isolated worker test\n');

  const cliHome = join(root, '.gemini', 'antigravity-cli');
  const transcriptDir = join(cliHome, 'brain', CONVERSATION_ID, '.system_generated', 'logs');
  const transcriptPath = join(transcriptDir, 'transcript.jsonl');
  const historyPath = join(cliHome, 'history.jsonl');
  mkdirSync(cliHome, { recursive: true });

  const cliPidFile = join(root, 'cli.pid');
  const envFile = join(root, 'captured-env.json');
  const drawsFile = join(root, 'draws.log');
  const signalFile = join(root, 'approve.signal');
  const inputFile = join(root, 'input.raw');

  const fakeCli = join(root, 'fake-agy');
  const oscConfig = {
    idle: osc('state=idle:app=antigravity'),
    working: osc('state=working:app=antigravity'),
    blockedPerm: osc(`state=blocked:kind=permission:app=antigravity:msg=${b64('Approve Bash')}`),
    blockedPlan: osc(`state=blocked:kind=permission:app=antigravity:msg=${b64('Approve plan')}`),
    childBlockedPerm: osc(`state=blocked:kind=permission:id=agent-1:app=antigravity:msg=${b64('Approve subagent command')}`),
    childWorking: osc('state=working:id=agent-1:app=antigravity'),
    childDone: osc('state=done:id=agent-1:app=antigravity'),
    done: osc(`state=done:app=antigravity:msg=${b64('Task complete')}`),
  };

  writeFileSync(fakeCli, `#!${tsRunnerPrefix().command}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log(${JSON.stringify(opts.cliVersion)}); process.exit(0); }
fs.writeFileSync(${JSON.stringify(cliPidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify({
  AGY_CLI_OSC7501: process.env.AGY_CLI_OSC7501 ?? null,
  AGY_CLI_OSC7501_MESSAGES: process.env.AGY_CLI_OSC7501_MESSAGES ?? null,
}));
const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
const logFile = logIdx >= 0 ? args[logIdx + 1] : null;
const emitOsc = (process.env.AGY_CLI_OSC7501 || '').trim().toLowerCase() === 'on';
const OSC = ${JSON.stringify(oscConfig)};
const READY = ${JSON.stringify(READY_SCREEN)};
const ARTIFACT_READY = ${JSON.stringify(ARTIFACT_REVIEW_SCREEN)};
const APPROVAL = ${JSON.stringify(APPROVAL_SCREEN)};
const mode = ${JSON.stringify(opts.mode)};
const delayedTranscriptMs = ${JSON.stringify(opts.delayedTranscriptMs ?? 0)};
const appDataIdx = args.indexOf('--app_data_dir');
const resolvedHome = appDataIdx >= 0
  ? path.join(${JSON.stringify(root)}, '.gemini', args[appDataIdx + 1])
  : ${JSON.stringify(cliHome)};
const historyPath = path.join(resolvedHome, 'history.jsonl');
const transcriptDir = path.join(resolvedHome, 'brain', ${JSON.stringify(CONVERSATION_ID)}, '.system_generated', 'logs');
const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
const signalFile = ${JSON.stringify(signalFile)};
const cid = ${JSON.stringify(CONVERSATION_ID)};
let input = '';
let handled = 0;
let stepIdx = 0;
const pastes = () => input.split('\\x1b[200~').length - 1;
function draw(label, bytes) {
  fs.appendFileSync(${JSON.stringify(drawsFile)}, label + ' ' + pastes() + '\\n');
  process.stdout.write(bytes);
}
function writeStreamLog() {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, 'I1127 12:00:00.000001 100 server.go:1] Streaming conversation ' + cid + '\\n');
}
function appendTranscript(record) {
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.appendFileSync(transcriptPath, JSON.stringify({ step_index: ++stepIdx, ...record }) + '\\n');
}
process.stdin.setRawMode?.(true);
setTimeout(() => draw('startup-ready', (emitOsc ? OSC.idle : '') + READY), 100);
process.stdin.on('data', chunk => {
  const text = chunk.toString();
  input += text;
  fs.appendFileSync(${JSON.stringify(inputFile)}, text);
  const frames = [...input.matchAll(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~\\r/g)];
  for (const m of frames.slice(handled)) {
    handled++;
    const turn = handled;
    const payload = m[1];
    fs.appendFileSync(historyPath, JSON.stringify({ display: payload, timestamp: Date.now(), workspace: process.cwd() }) + '\\n');
    if (mode === 'approval' && turn === 1) {
      writeStreamLog();
      // Keep working off the wire until approval. The worker logs authority
      // engagement only for the first accepted status, so making blocked that
      // first status gives the test an exact consumed-state barrier below.
      // Approval still exercises the blocked -> working -> done transitions.
      draw('turn-1-working', '\\r\\nesc to cancel\\r\\n');
      setTimeout(() => draw('turn-1-blocked', (emitOsc ? OSC.blockedPerm : '') + APPROVAL), 200);
      globalThis.finishFirst = () => {
        draw('turn-1-approved', emitOsc ? OSC.working : '\\r\\nesc to cancel\\r\\n');
        setTimeout(() => {
          appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
          appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'approved reply ' + turn });
          draw('turn-1-done', (emitOsc ? OSC.done : '') + READY);
        }, 250);
      };
    } else if (mode === 'cold-start-delayed-transcript' && turn === 1) {
      // Emit OSC working immediately, but delay creating brain transcript + USER_INPUT
      // past the 20s STRUCTURED_SUBMIT_START_GRACE_MS window (real cold-start lag).
      draw('turn-1-working', (emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
      setTimeout(() => {
        writeStreamLog();
        appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
        setTimeout(() => {
          appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'cold start ok' });
          draw('turn-1-done', (emitOsc ? OSC.done : '') + READY);
        }, 300);
      }, delayedTranscriptMs);
    } else if ((mode === 'working-without-busy-marker' || mode === 'working-without-busy-marker-cancel') && turn === 1) {
      // Mirrors a /clear or interim-step turn where agy emits OSC 7501 working
      // while the screen stays on READY (no 'esc to cancel') and transcript
      // holds no open step (e.g. interim text or delayed log). The 3.5s
      // post-submit idle probe must NOT declare prompt_ready or release turn
      // authority until the closing OSC done/idle report arrives.
      writeStreamLog();
      appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
      appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'interim working note' });
      draw('turn-1-working-no-marker', (emitOsc ? OSC.working : '') + READY);
      globalThis.finishFirst = () => {
        if (mode === 'working-without-busy-marker-cancel') {
          draw('turn-1-cancelled', (emitOsc ? OSC.idle : '') + '\\x1b[2J\\x1b[H\\r\\n⎿  Interrupted · What should Antigravity CLI do instead?\\r\\n────────\\r\\n>\\r\\n────────\\r\\n? for shortcuts\\r\\n');
        } else {
          appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'late final after working ' + turn });
          draw('turn-1-done', (emitOsc ? OSC.done : '') + READY);
        }
      };
    } else if (mode === 'artifact-review') {
      // Mirrors agy 1.5.x after creating an artifact with RequestFeedback: true:
      // emits OSC working, writes the final reply + idle composer with
      // "1 artifact · /artifact to review", then emits blocked/permission/"Approve plan"
      // instead of done/idle (and keeps emitting it on later turns while unreviewed).
      writeStreamLog();
      draw('turn-' + turn + '-working', (emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
      setTimeout(() => {
        appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
        if (turn === 1) {
          appendTranscript({
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            content: 'Starting design check.',
            tool_calls: [{ name: 'write_file', args: { Path: '/tmp/design.md', ArtifactMetadata: { RequestFeedback: true, UserFacing: true } } }],
          });
          appendTranscript({ source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created file.' });
        }
        appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: turn === 1 ? 'design proposal ready' : 'followup reply ' + turn });
        draw('turn-' + turn + '-artifact-review', ARTIFACT_READY + (emitOsc ? OSC.blockedPlan : ''));
      }, 300);
    } else if (mode === 'artifact-review-with-child-block') {
      writeStreamLog();
      draw('turn-' + turn + '-working', (emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
      if (turn === 1) {
        setTimeout(() => {
          appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
          appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'design proposal ready' });
          // Child permission block precedes root Approve plan; clearing root
          // must NOT wipe the child permission gate.
          draw('turn-1-child-blocked-and-plan', ARTIFACT_READY + (emitOsc ? OSC.childBlockedPerm + OSC.blockedPlan : ''));
          globalThis.finishFirst = () => {
            draw('turn-1-child-approved', emitOsc ? OSC.childWorking : '\\r\\nesc to cancel\\r\\n');
            setTimeout(() => {
              draw('turn-1-child-done', (emitOsc ? OSC.childDone : '') + ARTIFACT_READY);
            }, 200);
          };
        }, 300);
      } else {
        setTimeout(() => {
          appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
          appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'followup reply ' + turn });
          draw('turn-' + turn + '-done', (emitOsc ? OSC.done : '') + READY);
        }, 300);
      }
    } else {
      writeStreamLog();
      draw('turn-' + turn + '-working', (emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
      setTimeout(() => {
        appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
        appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'reply ' + turn });
        draw('turn-' + turn + '-done', (emitOsc ? OSC.done : '') + READY);
      }, 300);
    }
  }
});
setInterval(() => {
  if (globalThis.finishFirst && fs.existsSync(signalFile)) {
    const fn = globalThis.finishFirst;
    globalThis.finishFirst = undefined;
    fn();
  }
}, 50);
`);
  chmodSync(fakeCli, 0o755);

  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let child: ChildProcess | undefined;
  const workerEnv = privateTmuxEnv(root, {
    HOME: root,
    SESSION_DATA_DIR: dataDir,
    BOTMUX_SESSION_ID: sessionId,
    LARK_APP_ID: 'app_test',
    LARK_APP_SECRET: 'secret',
    ...opts.hostEnv,
  });
  if (!opts.hostEnv?.AGY_CLI_OSC7501) delete workerEnv.AGY_CLI_OSC7501;
  if (!opts.hostEnv?.AGY_CLI_OSC7501_MESSAGES) delete workerEnv.AGY_CLI_OSC7501_MESSAGES;

  const waitFor = async (condition: () => boolean, label: string, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() >= deadline || child?.exitCode != null) {
        throw new Error(`${label}\n${logs.join('').slice(-8000)}`);
      }
      await new Promise(r => setTimeout(r, 40));
    }
  };

  try {
    const spawnOptions: SpawnOptions = {
      cwd: resolve('.'),
      env: workerEnv,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    };
    child = process.env.BOTMUX_TEST_WORKER_BINARY
      ? spawn(process.env.BOTMUX_TEST_WORKER_BINARY, ['__worker'], spawnOptions)
      : opts.backendType === 'hc'
        ? spawnBunScript(resolve('src/worker.ts'), [], spawnOptions)
        : spawnNodeTsScript(resolve('src/worker.ts'), [], spawnOptions);
    child.on('message', m => messages.push(m as WorkerToDaemon));
    child.stdout?.on('data', b => logs.push(b.toString()));
    child.stderr?.on('data', b => logs.push(b.toString()));

    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'antigravity',
      cliPathOverride: fakeCli,
      backendType: opts.backendType,
      cliVersion: opts.cliVersion,
      prompt: 'first-prompt',
      turnId: 'om_first',
      promptInjection: opts.promptInjection ?? 'default',
      env: opts.botEnv,
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await body({
      messages,
      send: msg => child!.send(msg),
      waitFor,
      logs: () => logs.join(''),
      signal: () => appendFileSync(signalFile, 'ok'),
      capturedEnv: () => (existsSync(envFile) ? JSON.parse(readFileSync(envFile, 'utf8')) : {}),
      pastesAt: label => {
        if (!existsSync(drawsFile)) return undefined;
        const line = readFileSync(drawsFile, 'utf8').split('\n').find(l => l.startsWith(`${label} `));
        return line === undefined ? undefined : Number(line.split(' ')[1]);
      },
      pastesTotal: () => (existsSync(inputFile) ? readFileSync(inputFile, 'utf8').split('\x1b[200~').length - 1 : 0),
    });
  } finally {
    if (child) await killProcessTree(child);
    if (existsSync(cliPidFile)) {
      try { process.kill(Number(readFileSync(cliPidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    if (opts.backendType === 'tmux') {
      for (const socket of new Set([undefined, preferredManagedTmuxSocket(workerEnv)])) {
        try { execFileSync('tmux', [...tmuxSocketArgs(socket), 'kill-server'], { env: workerEnv, stdio: 'ignore' }); } catch { /* exited */ }
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

describe('Antigravity OSC 7501 worker integration', () => {
  for (const backendType of backendCases) {
    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
      `antigravity ${backendType}: injects OSC 7501 env on >=1.5.10, holds blocked permission dialog off queued input, and completes on done`,
      async () => {
        await withAntigravityWorker({ backendType, cliVersion: '1.5.18', mode: 'approval' }, async h => {
          await h.waitFor(
            () => h.pastesAt('turn-1-blocked') !== undefined,
            'approval screen reached',
            WORKER_BOOT_TIMEOUT_MS,
          );
          expect(h.capturedEnv()).toEqual({
            AGY_CLI_OSC7501: 'on',
            AGY_CLI_OSC7501_MESSAGES: 'brief',
          });
          await h.waitFor(
            () => h.logs().includes('[program-status] status received (state=blocked)'),
            'worker consumed the OSC 7501 blocked state',
            EVENT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.messages.some(m => m.type === 'prompt_ready'),
            'initial prompt-ready IPC observed',
            EVENT_TIMEOUT_MS,
          );

          const readyBefore = h.messages.filter(m => m.type === 'prompt_ready').length;
          expect(readyBefore).toBe(1);
          // Queue follow-up only after the worker (not merely the fake CLI) has
          // entered blocked. The negative window still crosses the real 2s
          // screen quiescence threshold; setTimeout cannot shorten it under load.
          h.send({ type: 'message', content: 'second-prompt', turnId: 'om_second' });
          await new Promise(r => setTimeout(r, 4_500));
          expect(h.messages.filter(m => m.type === 'prompt_ready').length).toBe(readyBefore);
          expect(h.pastesTotal()).toBe(1);

          // Approve -> working -> done -> second prompt delivered and completes
          h.signal();
          await h.waitFor(() => h.pastesAt('turn-1-done') !== undefined, 'first turn completed', EVENT_TIMEOUT_MS);
          await h.waitFor(() => h.pastesAt('turn-2-done') !== undefined, 'queued second turn delivered and completed', EVENT_TIMEOUT_MS);
          expect(h.pastesTotal()).toBe(2);
        });
      },
      CASE_TIMEOUT_MS,
    );
  }

  it('antigravity pty: OSC 7501 working refreshes pre-start lease across >20s cold-start transcript delay and delivers first-turn final_output', async () => {
    await withAntigravityWorker({
      backendType: 'tmux',
      cliVersion: '1.5.18',
      mode: 'cold-start-delayed-transcript',
      delayedTranscriptMs: 22_500,
      promptInjection: 'none',
    }, async h => {
      await h.waitFor(() => h.pastesAt('turn-1-working') !== undefined, 'first turn submitted and reported working', 15_000);
      await h.waitFor(() => h.logs().includes('[program-status] status received'), 'OSC 7501 authority engaged');

      // Wait for the delayed (>20s) transcript creation, USER_INPUT, PLANNER_RESPONSE, and OSC done
      await h.waitFor(
        () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first' && m.content.includes('cold start ok')),
        'first-turn final_output delivered after >20s cold start',
        35_000,
      );
      // Must NOT have pruned or warned about uncollected / structured_start_timeout at 20s
      expect(h.messages.filter(m => m.type === 'turn_terminal' && m.status === 'ambiguous')).toEqual([]);
      expect(h.messages.filter(m => m.type === 'user_notify' && m.turnId === 'om_first')).toEqual([]);
    });
  }, 55_000);

  it('antigravity pty: falls back cleanly below 1.5.10 and when AGY_CLI_OSC7501=off is configured', async () => {
    // Below minimum version (1.5.9): neither env var injected, screen fallback completes turn
    await withAntigravityWorker({ backendType: 'tmux', cliVersion: '1.5.9', mode: 'simple' }, async h => {
      await h.waitFor(() => h.pastesAt('turn-1-done') !== undefined, 'turn completed on 1.5.9', 15_000);
      expect(h.capturedEnv()).toEqual({
        AGY_CLI_OSC7501: null,
        AGY_CLI_OSC7501_MESSAGES: null,
      });
      expect(h.logs()).toContain('[program-status] antigravity reports not parsed');
      expect(h.logs()).not.toContain('[program-status] status received');
    });

    // Explicit AGY_CLI_OSC7501=off in bot env on 1.5.18: respects user env and disables parser
    await withAntigravityWorker({
      backendType: 'tmux',
      cliVersion: '1.5.18',
      mode: 'simple',
      botEnv: { AGY_CLI_OSC7501: 'off' },
    }, async h => {
      await h.waitFor(() => h.pastesAt('turn-1-done') !== undefined, 'turn completed with AGY_CLI_OSC7501=off', 15_000);
      expect(h.capturedEnv()).toEqual({
        AGY_CLI_OSC7501: 'off',
        AGY_CLI_OSC7501_MESSAGES: null,
      });
      expect(h.logs()).toContain('disabled by env');
      expect(h.logs()).not.toContain('[program-status] status received');
    });
  }, 45_000);

  for (const backendType of backendCases) {
    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
      `antigravity ${backendType}: normalizes non-modal Approve plan blocked status to clear so artifact-review turns deliver final_output and accept follow-up turns`,
      async () => {
        await withAntigravityWorker({
          backendType,
          cliVersion: '1.5.27',
          mode: 'artifact-review',
          promptInjection: 'none',
        }, async h => {
          await h.waitFor(
            () => h.pastesAt('turn-1-artifact-review') !== undefined,
            'artifact review screen reached',
            WORKER_BOOT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first' && m.content.includes('design proposal ready')),
            'first-turn final_output delivered despite OSC 7501 blocked(Approve plan)',
            EVENT_TIMEOUT_MS,
          );
          expect(h.logs()).toContain('[program-status] normalized non-modal blocked (Approve plan) to clear-root');
          expect(h.logs()).not.toContain('program status authoritatively reports blocked');

          // Follow-up user turn must NOT deadlock behind the unreviewed artifact hint.
          h.send({ type: 'message', content: 'second-prompt', turnId: 'om_second' });
          await h.waitFor(
            () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_second' && m.content.includes('followup reply 2')),
            'follow-up turn delivered and completed',
            EVENT_TIMEOUT_MS,
          );
          expect(h.pastesTotal()).toBe(2);
          expect(h.logs()).not.toContain('program status authoritatively reports blocked');
        });
      },
      CASE_TIMEOUT_MS,
    );

    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
      `antigravity ${backendType}: clearing root Approve plan preserves an active child blocked/permission gate until the child settles`,
      async () => {
        await withAntigravityWorker({
          backendType,
          cliVersion: '1.5.27',
          mode: 'artifact-review-with-child-block',
          promptInjection: 'none',
        }, async h => {
          await h.waitFor(
            () => h.pastesAt('turn-1-child-blocked-and-plan') !== undefined,
            'child blocked + root Approve plan reached',
            WORKER_BOOT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.logs().includes('[program-status] cleared non-modal root blocked (Approve plan); keeping authority for active child record(s)'),
            'worker kept authority for active child record',
            EVENT_TIMEOUT_MS,
          );

          // Queue follow-up while child permission gate is still live: must stay held!
          h.send({ type: 'message', content: 'second-prompt', turnId: 'om_second' });
          await new Promise(r => setTimeout(r, 4_500));
          expect(h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first')).toBe(false);
          expect(h.pastesTotal()).toBe(1);

          // Approve child -> child finishes -> Turn 1 delivers and Turn 2 runs to completion.
          h.signal();
          await h.waitFor(
            () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first' && m.content.includes('design proposal ready')),
            'first-turn final_output delivered once child settled',
            EVENT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_second' && m.content.includes('followup reply 2')),
            'follow-up turn delivered after child permission gate cleared',
            EVENT_TIMEOUT_MS,
          );
          expect(h.pastesTotal()).toBe(2);
        });
      },
      CASE_TIMEOUT_MS,
    );

    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
      `antigravity ${backendType}: holds post-submit idle probe and turn authority while OSC 7501 working is active without a busy marker, then finishes on done`,
      async () => {
        await withAntigravityWorker({
          backendType,
          cliVersion: '1.5.27',
          mode: 'working-without-busy-marker',
          promptInjection: 'none',
        }, async h => {
          await h.waitFor(
            () => h.pastesAt('turn-1-working-no-marker') !== undefined,
            'turn 1 emitted OSC working without busy marker',
            WORKER_BOOT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.logs().includes('[program-status] status received (state=working)'),
            'worker accepted OSC 7501 working',
            EVENT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.messages.some(m => m.type === 'prompt_ready'),
            'initial prompt-ready IPC observed',
            EVENT_TIMEOUT_MS,
          );
          const readyBefore = h.messages.filter(m => m.type === 'prompt_ready').length;
          expect(readyBefore).toBe(1);
          const logOffsetAfterSubmit = h.logs().length;

          // Wait across the real 3.5s post-submit probe without sending type-ahead
          // input: native OSC `working` must keep prompt_ready and turn authority held.
          await new Promise(r => setTimeout(r, 4_500));

          const postSubmitLogs = h.logs().slice(logOffsetAfterSubmit);
          expect(h.messages.filter(m => m.type === 'prompt_ready').length).toBe(readyBefore);
          expect(h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first')).toBe(false);
          expect(postSubmitLogs).toContain('Antigravity post-submit idle probe skipped: program status authoritatively reports working');
          expect(postSubmitLogs).not.toContain('Antigravity post-submit idle probe: busy marker absent, marking prompt ready');
          expect(postSubmitLogs).not.toContain('Released active turn authority om_first (prompt_ready)');

          // Emit OSC done -> Turn 1 releases readiness, delivers final_output, and accepts Turn 2.
          h.signal();
          await h.waitFor(
            () => h.messages.filter(m => m.type === 'prompt_ready').length > readyBefore,
            'turn 1 prompt_ready published on OSC done',
            EVENT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first' && m.content.includes('late final after working 1')),
            'turn 1 final_output delivered on OSC done',
            EVENT_TIMEOUT_MS,
          );
          h.send({ type: 'message', content: 'second-prompt', turnId: 'om_second' });
          await h.waitFor(
            () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_second' && m.content.includes('reply 2')),
            'turn 2 delivered and completed after turn 1 done',
            EVENT_TIMEOUT_MS,
          );
          expect(h.pastesTotal()).toBe(2);
        });
      },
      CASE_TIMEOUT_MS,
    );

    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(
      `antigravity ${backendType}: releases held working cleanly on cancel (OSC idle) and delivers the next turn`,
      async () => {
        await withAntigravityWorker({
          backendType,
          cliVersion: '1.5.27',
          mode: 'working-without-busy-marker-cancel',
          promptInjection: 'none',
        }, async h => {
          await h.waitFor(
            () => h.pastesAt('turn-1-working-no-marker') !== undefined,
            'turn 1 emitted OSC working without busy marker',
            WORKER_BOOT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.logs().includes('[program-status] status received (state=working)'),
            'worker accepted OSC 7501 working',
            EVENT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.messages.some(m => m.type === 'prompt_ready'),
            'initial prompt-ready IPC observed',
            EVENT_TIMEOUT_MS,
          );
          const readyBefore = h.messages.filter(m => m.type === 'prompt_ready').length;
          const logOffsetAfterSubmit = h.logs().length;

          await new Promise(r => setTimeout(r, 4_500));
          expect(h.messages.filter(m => m.type === 'prompt_ready').length).toBe(readyBefore);
          expect(h.logs().slice(logOffsetAfterSubmit)).toContain(
            'Antigravity post-submit idle probe skipped: program status authoritatively reports working',
          );

          // Cancel Turn 1 (OSC idle + interrupted screen) -> releases readiness and accepts Turn 2.
          h.signal();
          await h.waitFor(
            () => h.pastesAt('turn-1-cancelled') !== undefined,
            'turn 1 cancelled screen rendered',
            EVENT_TIMEOUT_MS,
          );
          await h.waitFor(
            () => h.messages.filter(m => m.type === 'prompt_ready').length > readyBefore,
            'turn 1 prompt_ready published on OSC idle cancel',
            EVENT_TIMEOUT_MS,
          );
          h.send({ type: 'message', content: 'second-prompt', turnId: 'om_second' });
          await h.waitFor(
            () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_second' && m.content.includes('reply 2')),
            'turn 2 delivered and completed after turn 1 cancel',
            EVENT_TIMEOUT_MS,
          );
          expect(h.pastesTotal()).toBe(2);
        });
      },
      CASE_TIMEOUT_MS,
    );
  }
});
