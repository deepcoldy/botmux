import { randomUUID } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { preferredManagedTmuxSocket, tmuxSocketArgs } from '../src/adapters/backend/tmux-socket.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const tmuxAvailable = probeTmuxFunctional().ok;
const CONVERSATION_ID = '44444444-5555-6666-7777-888888888888';
// Cold worker startup has its own budget: on a starved runner it must not
// consume the shorter deadlines for individual behavioural signals.
const WORKER_BOOT_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
const CASE_TIMEOUT_MS = 120_000;

const READY_SCREEN = '\x1b[2J\x1b[H\r\nAntigravity ready\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
const INTERRUPTED_SCREEN = '\x1b[2J\x1b[H\r\n⎿  Interrupted · What should Antigravity CLI do instead?\r\n────────\r\n>\r\n────────\r\n? for shortcuts\r\n';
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
  backendType: 'pty' | 'tmux';
  cliVersion: string;
  mode: 'approval' | 'artifact-review' | 'artifact-review-with-child-block' | 'cold-start-delayed-transcript' | 'post-submit-quiet-working' | 'post-submit-cancel-without-idle' | 'post-submit-clear-without-terminal' | 'simple';
  delayedTranscriptMs?: number;
  startEmpty?: boolean;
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
const INTERRUPTED = ${JSON.stringify(INTERRUPTED_SCREEN)};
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
    } else if (mode === 'post-submit-clear-without-terminal' && turn === 1) {
      draw('turn-1-working', emitOsc ? OSC.working : '');
    } else if (mode === 'post-submit-cancel-without-idle' && turn === 1) {
      draw('turn-1-working', emitOsc ? OSC.working : '');
      globalThis.finishFirst = () => {
        // The explicit empty interrupted composer renders, but the closing OSC
        // idle and every transcript byte are deliberately absent.
        draw('turn-1-interrupted', INTERRUPTED);
      };
    } else if (mode === 'post-submit-quiet-working' && turn === 1) {
      // The model has accepted the turn and reported native working, but the
      // first-token/footer redraw and the transcript's first byte are both
      // still pending. The previous READY composer remains on screen.
      draw('turn-1-working', emitOsc ? OSC.working : '');
      globalThis.finishFirst = () => {
        writeStreamLog();
        appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
        appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'quiet working completed' });
        draw('turn-1-done', (emitOsc ? OSC.done : '') + READY);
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
  if (mode === 'post-submit-clear-without-terminal' && input.endsWith('/clear\\r')) {
    // Accepted clear redraws a fresh ready composer but deliberately emits no
    // closing OSC terminal and creates no transcript for the interrupted turn.
    draw('clear-ready', READY);
    input = '';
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
      prompt: opts.startEmpty ? '' : 'first-prompt',
      turnId: opts.startEmpty ? undefined : 'om_first',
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
  for (const backendType of process.env.BOTMUX_TEST_WORKER_BINARY ? ['tmux'] as const : ['pty', 'tmux'] as const) {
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

  it('antigravity pty: post-submit working without a busy footer or transcript growth keeps turn authority until done', async () => {
    await withAntigravityWorker({
      backendType: 'pty',
      cliVersion: '1.5.18',
      mode: 'post-submit-quiet-working',
      startEmpty: true,
      promptInjection: 'none',
      hostEnv: {
        // Expire the adapter's independent post-write confirmation grace before
        // the first probe, matching a cleared session whose old submit evidence
        // no longer applies; OSC working is then the only busy evidence.
        BOTMUX_TIME_SCALE: '0.05',
        // Make the second probe cross the bounded stale-marker fallback too;
        // neither that fallback nor the ordinary absent-marker probe may win.
        BOTMUX_TEST_BUSY_READY_FALLBACK_MS: '1000',
        BOTMUX_TEST_BUSY_STABLE_SCREEN_MS: '500',
      },
    }, async h => {
      await h.waitFor(() => h.messages.some(m => m.type === 'prompt_ready'), 'empty startup became ready', WORKER_BOOT_TIMEOUT_MS);
      const messageStart = h.messages.length;
      h.send({
        type: 'message',
        content: 'cold-thinking-turn',
        turnId: 'om_first',
        trustedCaller: {
          requestUserOpenId: 'ou_turn_owner',
          requestLarkAppId: 'app_test',
          senderType: 'user',
        },
      });
      await h.waitFor(() => h.pastesAt('turn-1-working') !== undefined, 'quiet working turn submitted', EVENT_TIMEOUT_MS);
      await h.waitFor(
        () => h.messages.some(m => m.type === 'managed_turn_origin' && m.turnId === 'om_first'),
        'turn user authority engaged',
        EVENT_TIMEOUT_MS,
      );
      await h.waitFor(() => h.logs().includes('[program-status] status received (state=working)'), 'native working consumed');

      // Two production 3.5s probes elapse. The second is beyond the compressed
      // bounded-fallback budget, while the CLI still has written no transcript.
      await new Promise(r => setTimeout(r, 8_000));
      const duringTurn = h.messages.slice(messageStart);
      expect(duringTurn.filter(m => m.type === 'prompt_ready'), `premature prompt_ready\n${h.logs()}`).toEqual([]);
      expect(duringTurn.filter(m => m.type === 'managed_turn_origin_revoked' && m.turnId === 'om_first'),
        'the running turn must retain its user origin for lark-cli --as user').toEqual([]);
      expect(h.logs()).not.toContain('Released active turn authority om_first (prompt_ready)');

      h.signal();
      await h.waitFor(
        () => h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first' && m.content.includes('quiet working completed')),
        'done completed the quiet working turn',
        EVENT_TIMEOUT_MS,
      );
      await h.waitFor(
        () => h.messages.slice(messageStart).some(m => m.type === 'managed_turn_origin_revoked' && m.turnId === 'om_first'),
        'terminal released turn authority',
        EVENT_TIMEOUT_MS,
      );
    });
  }, 120_000);

  it('antigravity pty: accepted /clear retires the old root working cycle and requires fresh screen idle without an OSC terminal', async () => {
    await withAntigravityWorker({
      backendType: 'pty',
      cliVersion: '1.5.18',
      mode: 'post-submit-clear-without-terminal',
      startEmpty: true,
      promptInjection: 'none',
      hostEnv: { BOTMUX_TIME_SCALE: '0.05' },
    }, async h => {
      await h.waitFor(() => h.messages.some(m => m.type === 'prompt_ready'), 'empty startup became ready', WORKER_BOOT_TIMEOUT_MS);
      const messageStart = h.messages.length;
      h.send({ type: 'message', content: 'work-before-clear', turnId: 'om_first' });
      await h.waitFor(() => h.pastesAt('turn-1-working') !== undefined, 'working before clear', EVENT_TIMEOUT_MS);
      await new Promise(r => setTimeout(r, 4_500));
      expect(h.messages.slice(messageStart).some(m => m.type === 'prompt_ready')).toBe(false);

      const clearStart = h.messages.length;
      h.send({ type: 'raw_input', content: '/clear', turnId: 'om_clear' });
      await h.waitFor(() => h.pastesAt('clear-ready') !== undefined, 'clear accepted and fresh composer redrawn', EVENT_TIMEOUT_MS);
      await h.waitFor(
        () => h.messages.slice(clearStart).some(m => m.type === 'prompt_ready'),
        'fresh screen quiescence recovered the cleared root cycle without a native terminal',
        EVENT_TIMEOUT_MS,
      );
    });
  }, 120_000);

  it('antigravity pty: a fresh pre-transcript interrupted composer releases working and user authority even if OSC idle is lost', async () => {
    await withAntigravityWorker({
      backendType: 'pty',
      cliVersion: '1.5.18',
      mode: 'post-submit-cancel-without-idle',
      startEmpty: true,
      promptInjection: 'none',
      hostEnv: { BOTMUX_TIME_SCALE: '0.05' },
    }, async h => {
      await h.waitFor(() => h.messages.some(m => m.type === 'prompt_ready'), 'empty startup became ready', WORKER_BOOT_TIMEOUT_MS);
      const messageStart = h.messages.length;
      h.send({
        type: 'message', content: 'cancel-before-transcript', turnId: 'om_first',
        trustedCaller: { requestUserOpenId: 'ou_turn_owner', requestLarkAppId: 'app_test', senderType: 'user' },
      });
      await h.waitFor(() => h.pastesAt('turn-1-working') !== undefined, 'turn submitted', EVENT_TIMEOUT_MS);
      await h.waitFor(() => h.logs().includes('[program-status] status received (state=working)'), 'native working consumed');
      await new Promise(r => setTimeout(r, 4_500));
      expect(h.messages.slice(messageStart).some(m => m.type === 'prompt_ready')).toBe(false);
      expect(h.messages.slice(messageStart).some(m => m.type === 'managed_turn_origin_revoked')).toBe(false);

      h.signal();
      await h.waitFor(() => h.pastesAt('turn-1-interrupted') !== undefined, 'fresh interrupted composer rendered');
      await h.waitFor(
        () => h.messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_first'
          && m.status === 'ambiguous' && m.errorCode === 'antigravity_interrupted'),
        'unstarted owner settled as interrupted without inventing a transcript start',
        EVENT_TIMEOUT_MS,
      );
      await h.waitFor(
        () => h.messages.slice(messageStart).some(m => m.type === 'managed_turn_origin_revoked' && m.turnId === 'om_first'),
        'interrupted terminal released user authority',
        EVENT_TIMEOUT_MS,
      );
      await h.waitFor(
        () => h.messages.slice(messageStart).some(m => m.type === 'prompt_ready'),
        'lost OSC idle was superseded by the exact interrupted terminal',
        EVENT_TIMEOUT_MS,
      );
      expect(h.messages.some(m => m.type === 'final_output' && m.turnId === 'om_first')).toBe(false);
    });
  }, 120_000);

  it('antigravity pty: OSC 7501 working refreshes pre-start lease across >20s cold-start transcript delay and delivers first-turn final_output', async () => {
    await withAntigravityWorker({
      backendType: 'pty',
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
    await withAntigravityWorker({ backendType: 'pty', cliVersion: '1.5.9', mode: 'simple' }, async h => {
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
      backendType: 'pty',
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

  for (const backendType of process.env.BOTMUX_TEST_WORKER_BINARY ? ['tmux'] as const : ['pty', 'tmux'] as const) {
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
  }
});
