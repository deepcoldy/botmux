import { randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import { preferredManagedTmuxSocket, tmuxSocketArgs } from '../src/adapters/backend/tmux-socket.js';
import { readScheduledTaskAnchors } from '../src/services/bridge-scheduled-anchors.js';
import { readAntigravityScheduledRecovery } from '../src/services/antigravity-scheduled-recovery.js';
import type { DaemonToWorker, PersistentBackendTarget, WorkerToDaemon } from '../src/types.js';

const tmuxAvailable = probeTmuxFunctional().ok;
const CONVERSATION_ID = '55555555-6666-7777-8888-999999999999';
const CRON_TASK_ID = `${CONVERSATION_ID}/task-8486`;
const WORKER_BOOT_TIMEOUT_MS = 60_000;
const EVENT_TIMEOUT_MS = 30_000;
// Detach recovery delivers the replayed terminal through the quiet viewport
// tick + footer accounting. On a saturated shared runner that chain can exceed
// the ordinary 30s event budget, so give the recovered-final assertion and the
// whole case extra headroom rather than forcing a production flush that could
// emit an interim content-only candidate.
const RECOVERY_FINAL_TIMEOUT_MS = 90_000;
const CASE_TIMEOUT_MS = 180_000;

const osc = (fields: string) => `\x1b]7501;${fields}\x07`;
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const screenWithFooter = (body: string, footer = '') =>
  `\x1b[2J\x1b[H\r\n${body}\r\n────────\r\n>\r\n────────\r\n? for shortcuts${footer ? `   ${footer}` : ''}\r\n`;

interface WorkerProcessHandle {
  child: ChildProcess;
  messages: WorkerToDaemon[];
  logs: () => string;
  send: (msg: DaemonToWorker) => void;
  waitFor: (condition: () => boolean, label: string, timeoutMs?: number) => Promise<void>;
  detach: () => Promise<void>;
}

function spawnWorkerProcess(
  workerEnv: NodeJS.ProcessEnv,
  initMsg: DaemonToWorker,
): WorkerProcessHandle {
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const spawnOptions: SpawnOptions = {
    cwd: resolve('.'),
    env: workerEnv,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  };
  const child = process.env.BOTMUX_TEST_WORKER_BINARY
    ? spawn(process.env.BOTMUX_TEST_WORKER_BINARY, ['__worker'], spawnOptions)
    : spawnNodeTsScript(resolve('src/worker.ts'), [], spawnOptions);
  child.on('message', m => {
    const message = m as WorkerToDaemon;
    messages.push(message);
    // Model the daemon's durable V2 receipt so already-acknowledged outputs do
    // not remain pending and obscure whether transcript recovery duplicated one.
    if (message.type === 'final_output' && message.handoff?.version === 2) {
      child.send({
        type: 'final_output_settled', id: message.handoff.id,
        fingerprint: message.handoff.fingerprint, token: message.handoff.token,
      });
    }
  });
  child.stdout?.on('data', b => logs.push(b.toString()));
  child.stderr?.on('data', b => logs.push(b.toString()));
  child.send(initMsg);

  const waitFor = async (condition: () => boolean, label: string, timeoutMs = EVENT_TIMEOUT_MS) => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() >= deadline || child.exitCode != null) {
        throw new Error(`${label}\nmessages=${JSON.stringify(messages)}\n${logs.join('').slice(-8000)}`);
      }
      await new Promise(r => setTimeout(r, 40));
    }
  };

  const detach = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(resolveExit => {
      const force = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* exited */ }
      }, 5_000);
      child.once('exit', () => {
        clearTimeout(force);
        resolveExit();
      });
      try { child.kill('SIGTERM'); } catch {
        clearTimeout(force);
        resolveExit();
      }
    });
  };

  return {
    child,
    messages,
    logs: () => logs.join(''),
    send: msg => child.send(msg),
    waitFor,
    detach,
  };
}

describe('Antigravity native scheduled turn end-to-end worker integration', () => {
  const runCase = async (mode: 'entirely-detached' | 'started-before-detach') => {
      const sessionId = `agy-sched-${mode}-${randomUUID()}`;
      const root = mkdtempSync('/tmp/bmx-agy-sched-e2e-');
      const dataDir = join(root, 'data');
      const botmuxDir = join(root, '.botmux');
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(botmuxDir, { recursive: true, mode: 0o700 });
      chmodSync(botmuxDir, 0o700);
      writeFileSync(join(root, '.zshrc'), '# isolated scheduled-turn worker e2e\n');

      const cliHome = join(root, '.gemini', 'antigravity-cli');
      mkdirSync(cliHome, { recursive: true });
      const cliPidFile = join(root, 'cli.pid');
      const fire1Signal = join(root, 'fire-1.signal');
      const fire2Signal = join(root, 'fire-2.signal');
      const fire2DoneSignal = join(root, 'fire-2.done');
      const fire2ReleaseSignal = join(root, 'fire-2.release');

      const oscConfig = {
        idle: osc('state=idle:app=antigravity'),
        working: osc('state=working:app=antigravity'),
        done: osc(`state=done:app=antigravity:msg=${b64('Task complete')}`),
      };

      const fakeCli = join(root, 'fake-agy');
      writeFileSync(fakeCli, `#!${tsRunnerPrefix().command}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('1.5.27'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(cliPidFile)}, String(process.pid));
const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
const logFile = logIdx >= 0 ? args[logIdx + 1] : null;
const emitOsc = (process.env.AGY_CLI_OSC7501 || '').trim().toLowerCase() === 'on';
const OSC = ${JSON.stringify(oscConfig)};
const appDataIdx = args.indexOf('--app_data_dir');
const resolvedHome = appDataIdx >= 0
  ? path.join(${JSON.stringify(root)}, '.gemini', args[appDataIdx + 1])
  : ${JSON.stringify(cliHome)};
const historyPath = path.join(resolvedHome, 'history.jsonl');
const transcriptDir = path.join(resolvedHome, 'brain', ${JSON.stringify(CONVERSATION_ID)}, '.system_generated', 'logs');
const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
const cid = ${JSON.stringify(CONVERSATION_ID)};
const cronId = ${JSON.stringify(CRON_TASK_ID)};
const fire1Signal = ${JSON.stringify(fire1Signal)};
const fire2Signal = ${JSON.stringify(fire2Signal)};
const fire2DoneSignal = ${JSON.stringify(fire2DoneSignal)};
const fire2ReleaseSignal = ${JSON.stringify(fire2ReleaseSignal)};
const holdFire2UntilRelease = ${JSON.stringify(mode === 'started-before-detach')};

let input = '';
let handled = 0;
let stepIdx = 0;
let fire1Done = false;
let fire2Done = false;

const screen = (body, footer = '') =>
  '\\x1b[2J\\x1b[H\\r\\n' + body + '\\r\\n────────\\r\\n>\\r\\n────────\\r\\n? for shortcuts' + (footer ? '   ' + footer : '') + '\\r\\n';
function draw(bytes) { process.stdout.write(bytes); }
function writeStreamLog() {
  if (!logFile) return;
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, 'I1210 09:00:00.000001 100 server.go:1] Streaming conversation ' + cid + '\\n');
}
function appendTranscript(record) {
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.appendFileSync(transcriptPath, JSON.stringify({
    step_index: ++stepIdx,
    created_at: new Date().toISOString(),
    ...record,
  }) + '\\n');
}

process.stdin.setRawMode?.(true);
setTimeout(() => draw((emitOsc ? OSC.idle : '') + screen('Antigravity ready')), 100);

process.stdin.on('data', chunk => {
  input += chunk.toString();
  const pasted = [...input.matchAll(/\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~\\r/g)].map(m => m[1]);
  const plainTurn2 = handled === 1 && pasted.length <= 1 && input.includes('取消巡检') && input.endsWith('\\r')
    ? ['取消巡检']
    : [];
  const payloads = pasted.length > handled ? pasted.slice(handled) : plainTurn2;
  for (const payload of payloads) {
    handled++;
    fs.appendFileSync(historyPath, JSON.stringify({ display: payload, timestamp: Date.now(), workspace: process.cwd() }) + '\\n');
    if (handled === 1) {
      writeStreamLog();
      draw((emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
      setTimeout(() => {
        appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
        appendTranscript({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: '定时巡检' } }],
        });
        appendTranscript({
          source: 'MODEL',
          type: 'GENERIC',
          status: 'RUNNING',
          content: 'Tool is running as a background task with task id: ' + cronId + '\\nTask Description: Cron: */5 * * * *, Prompt: 定时巡检\\n',
        });
        appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已为你配置好定时巡检。' });
        draw((emitOsc ? OSC.done : '') + screen('已为你配置好定时巡检。', '1 background task'));
      }, 200);
    } else if (handled === 2) {
      draw((emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
      setTimeout(() => {
        appendTranscript({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\n' + payload + '\\n</USER_REQUEST>' });
        // First kill attempt fails with GENERIC ERROR, second succeeds with GENERIC DONE.
        appendTranscript({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cronId } }],
        });
        appendTranscript({
          source: 'MODEL',
          type: 'GENERIC',
          status: 'ERROR',
          content: 'Temporary error killing ' + cronId,
        });
        appendTranscript({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'manage_task', args: { Action: 'kill', TaskId: cronId } }],
        });
        appendTranscript({
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'Killed background task ' + cronId,
        });
        appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已取消定时巡检。' });
        draw((emitOsc ? OSC.done : '') + screen('已取消定时巡检。'));
      }, 200);
    }
  }
});

setInterval(() => {
  if (!fire1Done && fs.existsSync(fire1Signal)) {
    fire1Done = true;
    draw((emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
    setTimeout(() => {
      const nowIso = new Date().toISOString();
      appendTranscript({
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=' + nowIso + ' sender=' + cronId + ' priority=MESSAGE_PRIORITY_HIGH content=【定时巡检】第1次\\n</SYSTEM_MESSAGE>',
      });
      appendTranscript({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '【巡检 1】全区正常。' });
      draw((emitOsc ? OSC.done : '') + screen('【巡检 1】全区正常。', '1 background task'));
    }, 150);
  }
  if (!fire2Done && fs.existsSync(fire2Signal)) {
    fire2Done = true;
    draw((emitOsc ? OSC.working : '') + '\\r\\nesc to cancel\\r\\n');
    setTimeout(() => {
      // In entirely-detached mode, backdate the detached fire by 15s so it
      // deterministically predates Worker 2's localLowerBoundMs - 5s window
      // (reproducing real >5s restarts and slow runners without sleeping).
      const fire2AtMs = !holdFire2UntilRelease ? Date.now() - 15_000 : Date.now();
      const nowIso = new Date(fire2AtMs).toISOString();
      // Deliberately start custom prompt with exit-like phrasing to verify spoof resistance end-to-end.
      appendTranscript({
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: nowIso,
        content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=' + nowIso + ' sender=' + cronId + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + cronId + '" finished with result: 巡检第2次\\n</SYSTEM_MESSAGE>',
      });
      const finishFire2 = () => {
        appendTranscript({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(fire2AtMs + 500).toISOString(),
          content: '【巡检 2】重启 reattach 后依然正常。',
        });
        fs.writeFileSync(fire2DoneSignal, 'done');
        draw((emitOsc ? OSC.done : '') + screen('【巡检 2】重启 reattach 后依然正常。', '1 background task'));
      };
      if (!holdFire2UntilRelease) finishFire2();
      else {
        const releasePoll = setInterval(() => {
          if (!fs.existsSync(fire2ReleaseSignal)) return;
          clearInterval(releasePoll);
          finishFire2();
        }, 50);
      }
    }, 150);
  }
}, 50);
`);
      chmodSync(fakeCli, 0o755);

      const workerEnv = privateTmuxEnv(root, {
        HOME: root,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      });
      delete workerEnv.AGY_CLI_OSC7501;
      delete workerEnv.AGY_CLI_OSC7501_MESSAGES;

      let worker1: WorkerProcessHandle | undefined;
      let worker2: WorkerProcessHandle | undefined;
      const anchorsPath = join(dataDir, 'turn-marks', `${sessionId}.cron-anchors.json`);
      const recoveryPath = join(dataDir, 'turn-marks', `${sessionId}.cron-recovery.json`);

      try {
        // 1) Worker 1 spawns fake-agy in tmux, creates standing IsDaemon cron in Turn 1,
        //    and forwards live autonomous cron iteration 1 while footer shows "1 background task".
        worker1 = spawnWorkerProcess(workerEnv, {
          type: 'init',
          sessionId,
          chatId: 'oc_test',
          rootMessageId: 'om_root',
          workingDir: dataDir,
          cliId: 'antigravity',
          cliPathOverride: fakeCli,
          backendType: 'tmux',
          cliVersion: '1.5.27',
          prompt: '每 5 分钟巡检一次',
          turnId: 'om_origin_topic',
          promptInjection: 'none',
          larkAppId: 'app_test',
          larkAppSecret: 'secret',
          finalOutputHandoff: { version: 2, token: 'scheduled-recovery-test', frozenImOnly: true },
        });

        await worker1.waitFor(
          () => worker1!.messages.some(m => m.type === 'final_output' && m.turnId === 'om_origin_topic'),
          'Worker 1 Turn 1 final_output',
          WORKER_BOOT_TIMEOUT_MS,
        );
        const turn1Final = worker1.messages.find(m => m.type === 'final_output' && m.turnId === 'om_origin_topic');
        expect(turn1Final).toMatchObject({ content: '已为你配置好定时巡检。' });

        await worker1.waitFor(
          () => worker1!.messages.some(m => m.type === 'cron_task_anchors_sync'
            && m.anchors.some(a => a.taskId === CRON_TASK_ID && a.turnId === 'om_origin_topic')),
          'Worker 1 cron_task_anchors_sync',
        );
        expect(readScheduledTaskAnchors(anchorsPath).get(CRON_TASK_ID)).toBe('om_origin_topic');

        const backendTargetMsg = worker1.messages.find(
          (m): m is Extract<WorkerToDaemon, { type: 'persistent_backend_target' }> =>
            m.type === 'persistent_backend_target',
        );
        expect(backendTargetMsg?.target).toBeDefined();
        const persistentBackendTarget: PersistentBackendTarget = backendTargetMsg!.target;

        // Trigger autonomous cron iteration 1 while Worker 1 is attached.
        writeFileSync(fire1Signal, 'fire-1');
        await worker1.waitFor(
          () => worker1!.messages.some(m => m.type === 'final_output' && m.turnId.startsWith('scheduled-')),
          'Worker 1 autonomous scheduled iteration 1 final_output',
        );
        const sched1 = worker1.messages.find(
          (m): m is Extract<WorkerToDaemon, { type: 'final_output' }> =>
            m.type === 'final_output' && m.turnId.startsWith('scheduled-'),
        )!;
        expect(sched1).toMatchObject({
          replyTurnId: 'om_origin_topic',
          content: '【巡检 1】全区正常。',
        });
        expect(sched1.terminalLocal).toBeUndefined();
        expect(sched1.handoff?.version).toBe(2);

        // The last live scheduled final advanced a durable, pre-detach frontier.
        await worker1.waitFor(() => {
          const recovery = readAntigravityScheduledRecovery(recoveryPath);
          return !!recovery.frontier && recovery.frontier.offsetAtMark > 0 && recovery.openFires.length === 0;
        }, 'Worker 1 durable scheduled frontier');

        if (mode === 'started-before-detach') {
          // The worker observes and persists the wake, but the model final is held
          // until after the worker disappears.
          writeFileSync(fire2Signal, 'fire-2');
          await worker1.waitFor(() => readAntigravityScheduledRecovery(recoveryPath).openFires
            .some(fire => fire.scheduledFire.fireId.includes('@step-')
              && fire.scheduledFire.replyAnchorTurnId === 'om_origin_topic'),
          'Worker 1 persisted open scheduled fire before detach');
        }

        // Detach Worker 1 while tmux and the native CLI keep running.
        await worker1.detach();
        worker1 = undefined;
        if (mode === 'entirely-detached') writeFileSync(fire2Signal, 'fire-2');
        else writeFileSync(fire2ReleaseSignal, 'release-fire-2');
        const detachedDeadline = Date.now() + EVENT_TIMEOUT_MS;
        while (!existsSync(fire2DoneSignal)) {
          if (Date.now() >= detachedDeadline) throw new Error('Detached scheduled fire did not complete');
          await new Promise(r => setTimeout(r, 40));
        }

        worker2 = spawnWorkerProcess(workerEnv, {
          type: 'init',
          sessionId,
          chatId: 'oc_test',
          rootMessageId: 'om_root',
          workingDir: dataDir,
          cliId: 'antigravity',
          cliPathOverride: fakeCli,
          backendType: 'tmux',
          persistentBackendTarget,
          cliVersion: '1.5.27',
          resume: true,
          cliSessionId: CONVERSATION_ID,
          prompt: '',
          promptInjection: 'none',
          larkAppId: 'app_test',
          larkAppSecret: 'secret',
          finalOutputHandoff: { version: 2, token: 'scheduled-recovery-test', frozenImOnly: true },
        });

        await worker2.waitFor(
          () => worker2!.messages.some(m => m.type === 'cron_task_anchors_sync'
            && m.anchors.some(a => a.taskId === CRON_TASK_ID && a.turnId === 'om_origin_topic')),
          'Worker 2 restored cron_task_anchors_sync after reattach',
          WORKER_BOOT_TIMEOUT_MS,
        );
        // The detached fire must be recovered rather than skipped by EOF.
        await worker2.waitFor(
          () => worker2!.messages.some(m => m.type === 'final_output' && m.turnId.startsWith('scheduled-')),
          'Worker 2 post-reattach autonomous scheduled iteration 2 final_output',
          RECOVERY_FINAL_TIMEOUT_MS,
        );
        const sched2 = worker2.messages.find(
          (m): m is Extract<WorkerToDaemon, { type: 'final_output' }> =>
            m.type === 'final_output' && m.turnId.startsWith('scheduled-'),
        )!;
        expect(sched2).toMatchObject({
          replyTurnId: 'om_origin_topic',
          content: '【巡检 2】重启 reattach 后依然正常。',
        });
        expect(sched2.terminalLocal).toBeUndefined();
        expect(sched2.handoff?.version).toBe(2);
        expect(worker2.messages.filter(m => m.type === 'final_output'
          && 'content' in m && m.content.includes('【巡检 1】'))).toHaveLength(0);
        await worker2.waitFor(() => {
          const recovery = readAntigravityScheduledRecovery(recoveryPath);
          return !!recovery.frontier && recovery.openFires.length === 0;
        }, 'Worker 2 advanced frontier after recovered final was staged');
        await worker2.waitFor(
          () => worker2!.messages.some(m => m.type === 'prompt_ready'),
          'Worker 2 prompt_ready before cancel message',
        );
        worker2.send({
          type: 'message',
          content: '取消巡检',
          turnId: 'om_cancel_topic',
        });
        await worker2.waitFor(
          () => worker2!.messages.some(m => m.type === 'final_output' && m.turnId === 'om_cancel_topic'),
          'Worker 2 cancel turn final_output',
        );
        await worker2.waitFor(
          () => {
            const syncs = worker2!.messages.filter(
              (m): m is Extract<WorkerToDaemon, { type: 'cron_task_anchors_sync' }> =>
                m.type === 'cron_task_anchors_sync',
            );
            return syncs.length >= 2 && syncs[syncs.length - 1]!.anchors.length === 0;
          },
          'Worker 2 cleared cron_task_anchors_sync after confirmed kill',
        );
        expect(readScheduledTaskAnchors(anchorsPath).size).toBe(0);
        await worker2.waitFor(() => {
          const recovery = readAntigravityScheduledRecovery(recoveryPath);
          return !recovery.frontier && recovery.openFires.length === 0;
        }, 'Worker 2 cleared scheduled recovery after confirmed kill');
      } finally {
        if (worker1) await killProcessTree(worker1.child);
        if (worker2) await killProcessTree(worker2.child);
        if (existsSync(cliPidFile)) {
          try { process.kill(Number(readFileSync(cliPidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
        }
        for (const socket of new Set([undefined, preferredManagedTmuxSocket(workerEnv)])) {
          try { execFileSync('tmux', [...tmuxSocketArgs(socket), 'kill-server'], { env: workerEnv, stdio: 'ignore' }); } catch { /* exited */ }
        }
        rmSync(root, { recursive: true, force: true });
      }
  };

  it.skipIf(!tmuxAvailable)(
    'recovers a scheduled fire and final produced entirely while the worker is detached',
    async () => runCase('entirely-detached'),
    CASE_TIMEOUT_MS,
  );

  it.skipIf(!tmuxAvailable)(
    'recovers a scheduled wake persisted before detach whose final arrives after detach',
    async () => runCase('started-before-detach'),
    CASE_TIMEOUT_MS,
  );
});
