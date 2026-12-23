import { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const children = new Set<ChildProcess>();
const cliPidFiles = new Set<string>();
const roots = new Set<string>();

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Default budget for worker-state propagation: on a loaded CI runner the worker
// child init, fake CLI spawn and background-task authority handoff have been
// measured to need the full 15s window (two CI failures at 15.3s, see #4021).
// The explicit 5s cleanup call below passes its own timeout and is unaffected.
async function waitFor(check: () => boolean, logs: string[], timeout = 30_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolveSleep => setTimeout(resolveSleep, 25));
  }
  throw new Error(`Worker condition timed out\n${logs.join('')}`);
}

async function stopChildren(): Promise<void> {
  await Promise.all([...children].map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolveExit, rejectExit) => {
      const forceKill = setTimeout(() => child.kill('SIGKILL'), 3_000);
      const deadline = setTimeout(() => {
        child.off('exit', onExit);
        rejectExit(new Error(`Worker ${child.pid} did not exit during fixture cleanup`));
      }, 8_000);
      const onExit = () => {
        clearTimeout(forceKill);
        clearTimeout(deadline);
        resolveExit();
      };
      child.once('exit', onExit);
      if (child.connected) child.send({ type: 'close' } satisfies DaemonToWorker, () => {});
      else child.kill('SIGTERM');
    });
  }));
  children.clear();
  const pids = [...cliPidFiles].filter(existsSync).map(file => Number(readFileSync(file, 'utf8')));
  for (const pid of pids) {
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    if (processAlive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
    }
  }
  await waitFor(() => pids.every(pid => !processAlive(pid)), ['Waiting for fake agy exit'], 5_000);
  cliPidFiles.clear();
}

afterEach(async () => {
  await stopChildren();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots.clear();
});

describe('Antigravity worker background task turn authority (default send mode)', () => {
  it.each(['none', 'default'] as const)('keeps authority during background work and releases it after completion (prompt injection: %s)', async promptInjection => {
    const sessionId = `agy-bg-auth-${randomUUID()}`;
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-bg-auth-'));
    roots.add(root);
    const dataDir = join(root, 'session');
    const cliHome = join(root, '.gemini', 'antigravity-cli');
    const nativeId = '33333333-4444-5555-6666-777777777777';
    const transcriptDir = join(cliHome, 'brain', nativeId, '.system_generated', 'logs');
    const transcriptPath = join(transcriptDir, 'transcript.jsonl');
    const historyPath = join(cliHome, 'history.jsonl');
    const cliPidFile = join(root, 'fake-cli.pid');
    const finishGate = join(root, 'finish-bg-task');
    const mixedFinishGate = join(root, 'finish-mixed-bg-task');
    const preemptedTimerFinishGate = join(root, 'finish-preempted-timer-task');
    cliPidFiles.add(cliPidFile);
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(transcriptDir, { recursive: true });

    const fakeCli = join(root, 'fake-agy');
    writeFileSync(fakeCli, `#!${tsRunnerPrefix().command}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('1.5.15'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(cliPidFile + '.tmp')}, String(process.pid));
fs.renameSync(${JSON.stringify(cliPidFile + '.tmp')}, ${JSON.stringify(cliPidFile)});
const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
if (logIdx >= 0) {
  const logFile = args[logIdx + 1];
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, 'I1124 03:14:51.000001 100 server.go:1] Streaming conversation ${nativeId}\\n');
}
const appDataIdx = args.indexOf('--app_data_dir');
const resolvedHome = appDataIdx >= 0
  ? path.join(${JSON.stringify(root)}, '.gemini', args[appDataIdx + 1])
  : ${JSON.stringify(cliHome)};
const historyPath = path.join(resolvedHome, 'history.jsonl');
const transcriptDir = path.join(resolvedHome, 'brain', ${JSON.stringify(nativeId)}, '.system_generated', 'logs');
fs.mkdirSync(transcriptDir, { recursive: true });
const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
const finishGate = ${JSON.stringify(finishGate)};
const mixedFinishGate = ${JSON.stringify(mixedFinishGate)};
const preemptedTimerFinishGate = ${JSON.stringify(preemptedTimerFinishGate)};
const nativeId = ${JSON.stringify(nativeId)};
const taskId = nativeId + '/task-178';
const extraTurns = {
  QUEUED_AFTER_BG_TURN_MARKER: {
    body: '排队的下一轮已完成。',
    records: [
      { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nQUEUED_AFTER_BG_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '排队的下一轮已完成。' },
    ],
  },
  MULTI_RECOVERY_TURN_MARKER: {
    body: '两个后台任务仍在运行，read_file 不应释放。',
    records: [
      { step_index: 20, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nMULTI_RECOVERY_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 21, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-foreground-1\\nTask Description: cmd-1\\n' },
      { step_index: 22, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-foreground-2\\nTask Description: cmd-2\\n' },
      { step_index: 46, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { path: 'README.md' } }] },
      { step_index: 47, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '两个后台任务仍在运行，read_file 不应释放。' },
    ],
  },
  LATE_DAEMON_TURN_MARKER: {
    body: '乱序普通任务仍在运行，all-daemon 不应吞掉它。',
    records: [
      { step_index: 50, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nLATE_DAEMON_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 51, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }] },
      { step_index: 53, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test', IsDaemon: true } }] },
      { step_index: 52, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-late-ordinary\\nTask Description: npm test\\n' },
      { step_index: 54, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-late-daemon\\nTask Description: npm test\\n' },
      { step_index: 55, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '乱序普通任务仍在运行，all-daemon 不应吞掉它。' },
    ],
  },
  ANON_DAEMON_TURN_MARKER: {
    body: 'daemon 通知已到达，匿名普通任务仍在运行。',
    records: [
      { step_index: 70, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nANON_DAEMON_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 71, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task\\nTask Description: anonymous-command\\n' },
      { step_index: 72, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *', IsDaemon: true, Prompt: '巡检' } }] },
      { step_index: 73, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-anon-daemon\\nTask Description: Cron: */5 * * * *\\n' },
      { step_index: 74, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待匿名普通任务。' },
      { step_index: 75, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=' + nativeId + '/task-anon-daemon content=Task id "' + nativeId + '/task-anon-daemon" finished with result: code 0\\n</SYSTEM_MESSAGE>' },
      { step_index: 76, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'daemon 通知已到达，匿名普通任务仍在运行。' },
    ],
  },
  MULTI_TOOL_BATCH_TURN_MARKER: {
    body: '并行多工具批处理中的后台任务仍在运行。',
    records: [
      { step_index: 80, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nMULTI_TOOL_BATCH_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 81, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'update_steps', args: {} },
        { name: 'run_command', args: { CommandLine: 'tools/check-ppe-status' } },
        { name: 'run_command', args: { CommandLine: 'bytedcli codebase mr checks' } },
      ] },
      { step_index: 82, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'OK' },
      { step_index: 83, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-batch-bg\\nTask Description: tools/check-ppe-status\\n' },
      { step_index: 84, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Command exited with code 0.\\n' },
      { step_index: 85, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { path: 'README.md' } }] },
      { step_index: 86, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' },
      { step_index: 87, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '并行多工具批处理中的后台任务仍在运行。' },
    ],
  },
  HELD_CONCLUSION_TURN_MARKER: {
    body: '收尾附言：任务结束了。',
    records: [
      { step_index: 90, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nHELD_CONCLUSION_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 91, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 100' } }] },
      { step_index: 92, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-held-conclusion\\nTask Description: sleep 100\\n' },
      { step_index: 93, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '完整结论 HELD_CONCLUSION_5232：目标群 ID 与全部校验证据均已确认。' },
      { step_index: 94, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=' + nativeId + '/task-held-conclusion content=Task id "' + nativeId + '/task-held-conclusion" finished with result: code 0\\n</SYSTEM_MESSAGE>' },
      { step_index: 95, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '收尾附言：任务结束了。' },
    ],
  },
  EXPLICIT_FINAL_SEND_BG_TURN_MARKER: {
    body: 'BOTMUX_NOTHING_TO_SEND',
    records: [
      { step_index: 96, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nEXPLICIT_FINAL_SEND_BG_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 97, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'query-doorgod' } }] },
      { step_index: 98, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-explicit-70\\nTask Description: query-doorgod\\n' },
      { step_index: 99, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for query-doorgod (task-70) to complete.' },
      { step_index: 100, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=' + nativeId + '/task-explicit-70 content=Task id "' + nativeId + '/task-explicit-70" finished with result: code 0\\n</SYSTEM_MESSAGE>' },
      { step_index: 101, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'grant-perm' } }] },
      { step_index: 102, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Tool is running as a background task with task id: ' + nativeId + '/task-explicit-80\\nTask Description: grant-perm\\n' },
      { step_index: 103, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Waiting for grant-perm (task-80) to complete.' },
      { step_index: 104, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] sender=' + nativeId + '/task-explicit-80 content=Task id "' + nativeId + '/task-explicit-80" finished with result: code 0\\n</SYSTEM_MESSAGE>' },
      { step_index: 105, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'BOTMUX_NOTHING_TO_SEND' },
    ],
  },
  TIMER_FIRED_FIRST_TURN_MARKER: {
    body: '定时器先到期，真实后台命令仍在运行。',
    records: [
      { step_index: 280, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nTIMER_FIRED_FIRST_TURN_MARKER\\n</USER_REQUEST>' },
      { step_index: 281, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'bun run build:all' } }] },
      { step_index: 282, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-24T03:20:01Z\\nTool is running as a background task with task id: ' + nativeId + '/task-282\\nTask Description: bun run build:all\\n' },
      { step_index: 283, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: 20, Prompt: 'Check build', TimerCondition: 'any' } }] },
      { step_index: 284, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-24T03:20:02Z\\nTool is running as a background task with task id: ' + nativeId + '/task-284\\nTask Description: Timer: 20s, Prompt: Check build\\n' },
      { step_index: 285, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-24T03:20:22Z sender=' + nativeId + '/task-284 priority=MESSAGE_PRIORITY_HIGH content=Check build\\n</SYSTEM_MESSAGE>' },
      { step_index: 286, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '定时器先到期，真实后台命令仍在运行。' },
    ],
  },
};
const handledExtraTurns = new Set();
process.stdin.setRawMode?.(true);
const drawIdle = (body) => process.stdout.write('\\x1b[2J\\x1b[H' + body + '\\r\\n────────\\r\\n>\\r\\n────────\\r\\n? for shortcuts\\r\\n');
setTimeout(() => drawIdle('Antigravity ready'), 100);
let handled = false;
let mixedHandled = false;
let preemptedTimerHandled = false;
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  if (!handled && buf.includes('BG_TASK_TURN_MARKER')) {
    handled = true;
    fs.appendFileSync(historyPath, JSON.stringify({
      display: 'BG_TASK_TURN_MARKER', workspace: ${JSON.stringify(dataDir)}, timestamp: Date.now(),
    }) + '\\n');
    // Simulate a run_command moving to background + model emitting waiting narration,
    // then TUI returning to an idle composer without "esc to cancel".
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nBG_TASK_TURN_MARKER\\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"bytedcli env service upgrade-tce"' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-24T03:15:07Z\\nTool is running as a background task with task id: ' + taskId + '\\nTask Description: bytedcli env service upgrade-tce\\n' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待 BOE 与 PPE 升级工单下发返回结果。' }),
    ].join('\\n') + '\\n');
    drawIdle('等待 BOE 与 PPE 升级工单下发返回结果。');
    const pollFinish = () => {
      if (!fs.existsSync(finishGate)) { setTimeout(pollFinish, 30); return; }
      fs.appendFileSync(transcriptPath, [
        JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-24T03:15:50Z sender=' + taskId + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + taskId + '" finished with result: code 0\\n</SYSTEM_MESSAGE>' }),
        JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'BOE 与 PPE 升级均已成功。' }),
      ].join('\\n') + '\\n');
      drawIdle('BOE 与 PPE 升级均已成功。');
    };
    pollFinish();
  }
  if (!mixedHandled && buf.includes('MIXED_DAEMON_TURN_MARKER')) {
    mixedHandled = true;
    fs.appendFileSync(historyPath, JSON.stringify({
      display: 'MIXED_DAEMON_TURN_MARKER', workspace: ${JSON.stringify(dataDir)}, timestamp: Date.now(),
    }) + '\\n');
    // A compact/truncated description must not make the ordinary sibling look
    // like the daemon. Both RUNNING records are deliberately ambiguous.
    fs.appendFileSync(transcriptPath, [
      JSON.stringify({ step_index: 10, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nMIXED_DAEMON_TURN_MARKER\\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [
        { name: 'run_command', args: { CommandLine: 'npm test', IsDaemon: true } },
        { name: 'run_command', args: { CommandLine: 'npm test -- --watch' } },
      ] }),
      JSON.stringify({ step_index: 12, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-24T03:16:07Z\\nTool is running as a background task with task id: ' + nativeId + '/task-daemon\\nTask Description: npm test\\n' }),
      JSON.stringify({ step_index: 13, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-24T03:16:08Z\\nTool is running as a background task with task id: ' + nativeId + '/task-ordinary\\nTask Description: npm test -- --watch\\n' }),
      JSON.stringify({ step_index: 14, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待普通后台任务完成。' }),
    ].join('\\n') + '\\n');
    drawIdle('等待普通后台任务完成。');
    const pollMixedFinish = () => {
      if (!fs.existsSync(mixedFinishGate)) { setTimeout(pollMixedFinish, 30); return; }
      const ordinaryTaskId = nativeId + '/task-ordinary';
      fs.appendFileSync(transcriptPath, [
        JSON.stringify({ step_index: 15, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-24T03:16:50Z sender=' + ordinaryTaskId + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + ordinaryTaskId + '" finished with result: code 0\\n</SYSTEM_MESSAGE>' }),
        JSON.stringify({ step_index: 16, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '普通任务已完成，常驻任务继续运行。' }),
      ].join('\\n') + '\\n');
      drawIdle('普通任务已完成，常驻任务继续运行。');
    };
    pollMixedFinish();
  }
  if (!preemptedTimerHandled && buf.includes('PREEMPTED_ANY_TIMER_TURN_MARKER')) {
    preemptedTimerHandled = true;
    fs.appendFileSync(historyPath, JSON.stringify({
      display: 'PREEMPTED_ANY_TIMER_TURN_MARKER', workspace: ${JSON.stringify(dataDir)}, timestamp: Date.now(),
    }) + '\\n');
    const cmdTaskId = nativeId + '/task-184';
    const timerTaskId = nativeId + '/task-196';
    fs.appendFileSync(transcriptPath, [
      JSON.stringify({ step_index: 182, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nPREEMPTED_ANY_TIMER_TURN_MARKER\\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 183, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'bun run build' } }] }),
      JSON.stringify({ step_index: 184, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-24T03:18:01Z\\nTool is running as a background task with task id: ' + cmdTaskId + '\\nTask Description: bun run build\\n' }),
      JSON.stringify({ step_index: 195, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'schedule', args: { DurationSeconds: '20', Prompt: '"Check build"', TimerCondition: '"any"' } }] }),
      JSON.stringify({ step_index: 196, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'Created At: 2026-11-24T03:18:02Z\\nTool is running as a background task with task id: ' + timerTaskId + '\\nTask Description: Timer: 20s, Prompt: Check build\\n' }),
      JSON.stringify({ step_index: 197, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '等待构建任务与一次性定时器。' }),
    ].join('\\n') + '\\n');
    drawIdle('等待构建任务与一次性定时器。');
    const pollPreemptedTimerFinish = () => {
      if (!fs.existsSync(preemptedTimerFinishGate)) { setTimeout(pollPreemptedTimerFinish, 30); return; }
      fs.appendFileSync(transcriptPath, [
        JSON.stringify({ step_index: 198, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-11-24T03:18:10Z sender=' + cmdTaskId + ' priority=MESSAGE_PRIORITY_HIGH content=Task id "' + cmdTaskId + '" finished with result: code 0\\n</SYSTEM_MESSAGE>' }),
        JSON.stringify({ step_index: 199, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '后台构建已完成，定时器已静默取消。' }),
      ].join('\\n') + '\\n');
      drawIdle('后台构建已完成，定时器已静默取消。');
    };
    pollPreemptedTimerFinish();
  }
  for (const [marker, scenario] of Object.entries(extraTurns)) {
    if (handledExtraTurns.has(marker) || !buf.includes(marker)) continue;
    handledExtraTurns.add(marker);
    fs.appendFileSync(historyPath, JSON.stringify({
      display: marker, workspace: ${JSON.stringify(dataDir)}, timestamp: Date.now(),
    }) + '\\n');
    fs.appendFileSync(transcriptPath, scenario.records.map(record => JSON.stringify(record)).join('\\n') + '\\n');
    drawIdle(scenario.body);
  }
});
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeCli, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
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
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    // 覆盖 zero-prompt 与默认 send 模式的原生 transcript 回退路径。
    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'antigravity',
      cliPathOverride: fakeCli,
      backendType: 'tmux',
      sandbox: false,
      promptInjection,
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitFor(
      () => messages.some(m => m.type === 'prompt_ready')
        && messages.some(m => m.type === 'screen_update' && m.status === 'idle'),
      logs,
    );

    const turnId = 'om_bg_turn_1';
    const messageStartIndex = messages.length;
    child.send({
      type: 'message',
      content: 'BG_TASK_TURN_MARKER',
      turnId,
      caller: {
        requestUserOpenId: 'ou_tester',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    } satisfies DaemonToWorker);

    // Wait for the post-submit idle probe / ready check to observe the pending background task
    // and explicitly keep the session working rather than releasing turn authority.
    await waitFor(
      () => logs.join('').includes('Idle prompt while Antigravity background task(s)/subagent(s) pending'),
      logs,
    );

    const logTextWhileRunning = logs.join('');
    expect(logTextWhileRunning).not.toContain(`Released active turn authority ${turnId.slice(0, 12)}`);
    const postTurnMessages = messages.slice(messageStartIndex);
    const firstOriginIdx = postTurnMessages.findIndex(m => m.type === 'managed_turn_origin' && m.turnId === turnId);
    expect(firstOriginIdx, `Expected managed_turn_origin for ${turnId}`).toBeGreaterThanOrEqual(0);
    const originMessagesWhileRunning = postTurnMessages.filter(m => m.type === 'managed_turn_origin');
    expect(originMessagesWhileRunning[originMessagesWhileRunning.length - 1]).toMatchObject({
      type: 'managed_turn_origin',
      turnId,
    });
    const idleUpdatesAfterTurnStarted = postTurnMessages
      .slice(firstOriginIdx + 1)
      .filter(m => m.type === 'screen_update' && m.status === 'idle');
    expect(idleUpdatesAfterTurnStarted, `Unexpected idle screen_updates after turn started:\n${JSON.stringify(postTurnMessages, null, 2)}\nLogs:\n${logTextWhileRunning}`).toEqual([]);

    // 零注入模式正文先送达，默认 send 模式在 followUpReply 关闭时不泄露中途等待占位文本；
    // 两种模式下仍在等待的任务都不能被当作成功终态。
    if (promptInjection === 'none') {
      await waitFor(() => messages.some(m => m.type === 'absorbed_reply' && m.turnId === turnId), logs);
      expect(messages.filter(m => m.type === 'absorbed_reply' && m.turnId === turnId)).toMatchObject([
        { answer: '等待 BOE 与 PPE 升级工单下发返回结果。', progress: true, backgroundProgress: true },
      ]);
    } else {
      await new Promise(resolveSleep => setTimeout(resolveSleep, 250));
      expect(messages.filter(m => m.type === 'absorbed_reply' && m.turnId === turnId)).toEqual([]);
    }
    expect(messages.some(m => m.type === 'final_output' && m.turnId === turnId)).toBe(false);

    // Reproduce an IM Queue arrival while the old command is still RUNNING.
    // A composer-idle probe must not hand the old tool's send origin to B.
    const queuedTurnId = 'om_bg_serial_successor';
    const queuedLogStart = logs.join('').length;
    child.send({
      type: 'message', content: 'QUEUED_AFTER_BG_TURN_MARKER', turnId: queuedTurnId,
      queueAfterActiveTurn: true, foreignBotInput: true,
      trustedCaller: { requestUserOpenId: 'ou_peer_bot', requestLarkAppId: 'app_test', senderType: 'bot' },
    } satisfies DaemonToWorker);
    await waitFor(() => logs.join('').slice(queuedLogStart).includes('Antigravity queued-message idle probe'), logs);
    expect(messages.slice(messageStartIndex).some(m => m.type === 'managed_turn_origin' && m.turnId === queuedTurnId)).toBe(false);
    expect(logs.join('').slice(queuedLogStart)).not.toContain(`Released active turn authority ${turnId.slice(0, 12)}`);

    // Now complete the background task and emit the final planner response.
    writeFileSync(finishGate, 'done');

    await waitFor(
      () => logs.join('').includes(`Released active turn authority ${turnId.slice(0, 12)} (turn_terminal)`),
      logs,
    );
    await waitFor(
      () => messages.slice(messageStartIndex).some(m => m.type === 'screen_update' && m.status === 'idle')
        && messages.slice(messageStartIndex).some(m => m.type === 'final_output' && m.turnId === turnId),
      logs,
    );
    expect(messages.slice(messageStartIndex).filter(m => m.type === 'final_output' && m.turnId === turnId))
      .toMatchObject([{ content: 'BOE 与 PPE 升级均已成功。' }]);
    if (promptInjection === 'default') {
      // The optional quiet preview stayed off, but the wakeup must still deliver
      // the held text once before the final planner response replaces it.
      expect(messages.slice(messageStartIndex).filter(m => m.type === 'absorbed_reply' && m.turnId === turnId))
        .toMatchObject([{
          answer: '等待 BOE 与 PPE 升级工单下发返回结果。',
          backgroundProgress: true,
          antigravityPreservedFinal: true,
        }]);
    }
    await waitFor(() => messages.some(m => m.type === 'final_output' && m.turnId === queuedTurnId), logs);
    const firstFinal = messages.findIndex(m => m.type === 'final_output' && m.turnId === turnId);
    const successorOrigin = messages.findIndex(m => m.type === 'managed_turn_origin' && m.turnId === queuedTurnId);
    expect(successorOrigin).toBeGreaterThan(firstFinal);
    expect(messages.filter(m => m.type === 'final_output' && m.turnId === queuedTurnId))
      .toMatchObject([{ content: '排队的下一轮已完成。' }]);

    // Reverse order regression: the substantive conclusion precedes the wakeup,
    // and the post-wakeup planner emits only a short cleanup note. It must reach
    // an actual reply carrier rather than surviving only in screen/thinking IPC.
    const heldConclusionTurnId = 'om_held_conclusion_before_wakeup';
    const heldConclusionStart = messages.length;
    child.send({
      type: 'message',
      content: 'HELD_CONCLUSION_TURN_MARKER',
      turnId: heldConclusionTurnId,
      caller: {
        requestUserOpenId: 'ou_tester',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    } satisfies DaemonToWorker);
    await waitFor(
      () => messages.slice(heldConclusionStart).some(m => m.type === 'final_output' && m.turnId === heldConclusionTurnId),
      logs,
    );
    const heldConclusionMessages = messages.slice(heldConclusionStart);
    expect(heldConclusionMessages.filter(m => m.type === 'absorbed_reply' && m.turnId === heldConclusionTurnId))
      .toMatchObject([{
        answer: '完整结论 HELD_CONCLUSION_5232：目标群 ID 与全部校验证据均已确认。',
        backgroundProgress: true,
        antigravityPreservedFinal: true,
      }]);
    expect(heldConclusionMessages.filter(m => m.type === 'final_output' && m.turnId === heldConclusionTurnId))
      .toMatchObject([{ content: '收尾附言：任务结束了。' }]);

    // Explicit `botmux send --response-kind final` regression (default send mode):
    // multiple background wakeups (`Waiting for ... (task-70/80)`) followed by an
    // authoritative final send receipt and `BOTMUX_NOTHING_TO_SEND` must emit ZERO
    // `absorbed_reply` waiting cards and ZERO fallback `final_output` messages.
    if (promptInjection === 'default') {
      const explicitFinalTurnId = 'om_explicit_final_send_after_wakeups';
      const explicitFinalStart = messages.length;
      const explicitFinalLogStart = logs.join('').length;
      const markerDir = join(dataDir, 'turn-sends');
      mkdirSync(markerDir, { recursive: true });
      writeFileSync(join(markerDir, `${sessionId}.jsonl`), JSON.stringify({
        sessionId,
        turnId: explicitFinalTurnId,
        responseKind: 'final',
        messageId: 'om_explicit_final_msg',
        sentAtMs: Date.now() + 50,
        deliveryKind: 'current_session_send',
        targetChatId: 'oc_test',
        targetRootMessageId: 'om_root',
      }) + '\n');
      child.send({
        type: 'message',
        content: 'EXPLICIT_FINAL_SEND_BG_TURN_MARKER',
        turnId: explicitFinalTurnId,
        caller: {
          requestUserOpenId: 'ou_tester',
          requestLarkAppId: 'app_test',
          senderType: 'user',
        },
      } satisfies DaemonToWorker);
      await waitFor(
        () => logs.join('').slice(explicitFinalLogStart).includes(`Released active turn authority ${explicitFinalTurnId.slice(0, 12)} (turn_terminal)`),
        logs,
      );
      const explicitFinalMessages = messages.slice(explicitFinalStart);
      expect(explicitFinalMessages.filter(m => m.type === 'absorbed_reply' && m.turnId === explicitFinalTurnId)).toEqual([]);
      expect(explicitFinalMessages.filter(m => m.type === 'final_output' && m.turnId === explicitFinalTurnId)).toEqual([]);
      expect(explicitFinalMessages.filter(m => m.type === 'turn_terminal' && m.turnId === explicitFinalTurnId))
        .toMatchObject([{ status: 'completed' }]);
    }

    // A second live turn exercises the mixed-batch collision in the same real
    // worker. The ordinary sibling remains RUNNING: no authority release,
    // origin revocation, or idle projection is allowed before its completion.
    const mixedTurnId = 'om_bg_turn_mixed_daemon';
    const mixedMessageStartIndex = messages.length;
    const mixedLogStart = logs.join('').length;
    child.send({
      type: 'message',
      content: 'MIXED_DAEMON_TURN_MARKER',
      turnId: mixedTurnId,
      caller: {
        requestUserOpenId: 'ou_tester',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    } satisfies DaemonToWorker);

    await waitFor(
      () => logs.join('').slice(mixedLogStart).includes('Idle prompt while Antigravity background task(s)/subagent(s) pending')
        && messages.slice(mixedMessageStartIndex).some(m => m.type === 'managed_turn_origin' && m.turnId === mixedTurnId),
      logs,
    );
    const mixedLogs = logs.join('').slice(mixedLogStart);
    expect(mixedLogs).not.toContain(`Released active turn authority ${mixedTurnId.slice(0, 12)}`);
    const mixedMessages = messages.slice(mixedMessageStartIndex);
    const mixedOriginIdx = mixedMessages.findIndex(m => m.type === 'managed_turn_origin' && m.turnId === mixedTurnId);
    expect(mixedOriginIdx).toBeGreaterThanOrEqual(0);
    expect(mixedMessages.filter(m => m.type === 'managed_turn_origin_revoked' && m.turnId === mixedTurnId)).toEqual([]);
    expect(mixedMessages.slice(mixedOriginIdx + 1).filter(m => m.type === 'screen_update' && m.status === 'idle')).toEqual([]);

    // Once the ordinary sibling completes, the standing daemon must not keep
    // the finished turn latched: authority and origin are released and the
    // final planner response projects idle.
    writeFileSync(mixedFinishGate, 'done');
    await waitFor(
      () => logs.join('').slice(mixedLogStart).includes(`Released active turn authority ${mixedTurnId.slice(0, 12)} (turn_terminal)`),
      logs,
    );
    await waitFor(
      () => messages.slice(mixedMessageStartIndex).some(m => m.type === 'managed_turn_origin_revoked' && m.turnId === mixedTurnId)
        && messages.slice(mixedMessageStartIndex).some(m => m.type === 'screen_update' && m.status === 'idle'),
      logs,
    );

    // A live turn with run_command + schedule(TimerCondition="any"): once the
    // real command completes before the timer expires, agy silently cancels the
    // timer with no cancel record; the worker must release working state and
    // deliver the provisionalFinal fallback reply.
    const preemptedTurnId = 'om_bg_turn_preempted_any_timer';
    const preemptedMessageStartIndex = messages.length;
    const preemptedLogStart = logs.join('').length;
    child.send({
      type: 'message',
      content: 'PREEMPTED_ANY_TIMER_TURN_MARKER',
      turnId: preemptedTurnId,
      caller: {
        requestUserOpenId: 'ou_tester',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    } satisfies DaemonToWorker);

    await waitFor(
      () => logs.join('').slice(preemptedLogStart).includes('Idle prompt while Antigravity background task(s)/subagent(s) pending')
        && messages.slice(preemptedMessageStartIndex).some(m => m.type === 'managed_turn_origin' && m.turnId === preemptedTurnId),
      logs,
    );
    expect(logs.join('').slice(preemptedLogStart)).not.toContain(`Released active turn authority ${preemptedTurnId.slice(0, 12)}`);
    const preemptedRunningMsgs = messages.slice(preemptedMessageStartIndex);
    const preemptedOriginIdx = preemptedRunningMsgs.findIndex(m => m.type === 'managed_turn_origin' && m.turnId === preemptedTurnId);
    expect(preemptedOriginIdx).toBeGreaterThanOrEqual(0);
    expect(preemptedRunningMsgs.slice(preemptedOriginIdx + 1).filter(m => m.type === 'screen_update' && m.status === 'idle')).toEqual([]);

    writeFileSync(preemptedTimerFinishGate, 'done');
    await waitFor(
      () => logs.join('').slice(preemptedLogStart).includes(`Released active turn authority ${preemptedTurnId.slice(0, 12)} (turn_terminal)`),
      logs,
    );
    await waitFor(
      () => messages.slice(preemptedMessageStartIndex).some(m => m.type === 'screen_update' && m.status === 'idle')
        && messages.slice(preemptedMessageStartIndex).some(m => m.type === 'final_output' && m.turnId === preemptedTurnId),
      logs,
    );
    expect(messages.slice(preemptedMessageStartIndex).filter(m => m.type === 'final_output' && m.turnId === preemptedTurnId))
      .toMatchObject([{ content: '后台构建已完成，定时器已静默取消。' }]);

    const assertTurnHeld = async (turnId: string, marker: string) => {
      const messageStart = messages.length;
      const logStart = logs.join('').length;
      child.send({
        type: 'message',
        content: marker,
        turnId,
        caller: {
          requestUserOpenId: 'ou_tester',
          requestLarkAppId: 'app_test',
          senderType: 'user',
        },
      } satisfies DaemonToWorker);
      await waitFor(
        () => logs.join('').slice(logStart).includes('Idle prompt while Antigravity background task(s)/subagent(s) pending')
          && messages.slice(messageStart).some(m => m.type === 'managed_turn_origin' && m.turnId === turnId),
        logs,
      );
      expect(logs.join('').slice(logStart)).not.toContain(`Released active turn authority ${turnId.slice(0, 12)}`);
      const current = messages.slice(messageStart);
      const originIndex = current.findIndex(m => m.type === 'managed_turn_origin' && m.turnId === turnId);
      expect(originIndex).toBeGreaterThanOrEqual(0);
      expect(current.filter(m => m.type === 'managed_turn_origin_revoked' && m.turnId === turnId)).toEqual([]);
      expect(current.slice(originIndex + 1).filter(m => m.type === 'screen_update' && m.status === 'idle')).toEqual([]);
    };

    await assertTurnHeld('om_bg_turn_multi_recovery', 'MULTI_RECOVERY_TURN_MARKER');
    await assertTurnHeld('om_bg_turn_late_daemon', 'LATE_DAEMON_TURN_MARKER');
    await assertTurnHeld('om_bg_turn_anon_daemon', 'ANON_DAEMON_TURN_MARKER');
    await assertTurnHeld('om_bg_turn_multi_tool_batch', 'MULTI_TOOL_BATCH_TURN_MARKER');
    await assertTurnHeld('om_bg_turn_timer_fired_first', 'TIMER_FIRED_FIRST_TURN_MARKER');
  }, 90_000);

  it('holds authority and working status for a send_message-reused subagent shown in the live footer, and settles when the subagent exits silently', async () => {
    const sessionId = `agy-subagent-footer-${randomUUID()}`;
    const root = mkdtempSync(join(tmpdir(), 'botmux-agy-subagent-footer-'));
    roots.add(root);
    const dataDir = join(root, 'session');
    const cliHome = join(root, '.gemini', 'antigravity-cli');
    const nativeId = '44444444-5555-6666-7777-888888888888';
    const transcriptDir = join(cliHome, 'brain', nativeId, '.system_generated', 'logs');
    const transcriptPath = join(transcriptDir, 'transcript.jsonl');
    const historyPath = join(cliHome, 'history.jsonl');
    const cliPidFile = join(root, 'fake-cli.pid');
    const subagentDoneGate = join(root, 'subagent-done');
    cliPidFiles.add(cliPidFile);
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(transcriptDir, { recursive: true });

    const fakeCli = join(root, 'fake-agy');
    writeFileSync(fakeCli, `#!${tsRunnerPrefix().command}
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('1.5.18'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(cliPidFile + '.tmp')}, String(process.pid));
fs.renameSync(${JSON.stringify(cliPidFile + '.tmp')}, ${JSON.stringify(cliPidFile)});
const args = process.argv.slice(2);
const logIdx = args.indexOf('--log-file');
if (logIdx >= 0) {
  const logFile = args[logIdx + 1];
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.appendFileSync(logFile, 'I1126 18:40:28.000001 100 server.go:1] Streaming conversation ${nativeId}\\n');
}
const appDataIdx = args.indexOf('--app_data_dir');
const resolvedHome = appDataIdx >= 0
  ? path.join(${JSON.stringify(root)}, '.gemini', args[appDataIdx + 1])
  : ${JSON.stringify(cliHome)};
const historyPath = path.join(resolvedHome, 'history.jsonl');
const transcriptDir = path.join(resolvedHome, 'brain', ${JSON.stringify(nativeId)}, '.system_generated', 'logs');
fs.mkdirSync(transcriptDir, { recursive: true });
const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
const subagentDoneGate = ${JSON.stringify(subagentDoneGate)};
process.stdin.setRawMode?.(true);
const drawIdle = (body) => process.stdout.write(
  '\\x1b[2J\\x1b[H' + body
  + '\\r\\n────────\\r\\n>\\r\\n────────\\r\\n? for shortcuts   auto · Gemini 4 Neon · xhigh\\r\\n',
);
const drawSubagentWaiting = (body) => process.stdout.write(
  '\\x1b[2J\\x1b[H' + body
  + '\\r\\n────────\\r\\n>\\r\\n────────\\r\\n● Agent(research: Reviewer) · Gemini 4 Neon  Checking ... · 12s\\r\\n────────\\r\\n? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)\\r\\n',
);
setTimeout(() => drawIdle('Antigravity ready'), 100);
let handled = false;
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  if (!handled && buf.includes('REUSED_SUBAGENT_TURN_MARKER')) {
    handled = true;
    fs.appendFileSync(historyPath, JSON.stringify({
      display: 'REUSED_SUBAGENT_TURN_MARKER', workspace: ${JSON.stringify(dataDir)}, timestamp: Date.now(),
    }) + '\\n');
    fs.writeFileSync(transcriptPath, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\\nREUSED_SUBAGENT_TURN_MARKER\\n</USER_REQUEST>' }),
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'send_message', args: { Recipient: '"reused-sub-1"', Message: '"请开始审查"' } }] }),
      JSON.stringify({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Message sent to "reused-sub-1".' }),
      JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已交由审查 subagent，等待反馈。' }),
    ].join('\\n') + '\\n');
    drawSubagentWaiting('已交由审查 subagent，等待反馈。');
    const pollDone = () => {
      if (!fs.existsSync(subagentDoneGate)) { setTimeout(pollDone, 30); return; }
      // Simulate BubbleTea differential ANSI redraw on silent subagent exit:
      // erase ONLY the \`● Agent(...)\` strip and the \` · 1 subagent(s)\` suffix via cursor
      // positioning WITHOUT re-emitting \`? for shortcuts\`, so IdleDetector cannot fire on
      // its own and recovery MUST come from the worker's \`subagent-idle\` probe.
      // Screen layout from drawSubagentWaiting (1-based rows):
      //   row 1: body
      //   row 2: ────────
      //   row 3: >
      //   row 4: ────────
      //   row 5: ● Agent(...)
      //   row 6: ────────
      //   row 7: ? for shortcuts   auto · Gemini 4 Neon · xhigh · 1 subagent(s)
      process.stdout.write('\\x1b[5;1H\\x1b[2K\\x1b[7;55H\\x1b[K');
    };
    pollDone();
  }
});
setInterval(() => {}, 1_000);
`);
    chmodSync(fakeCli, 0o755);

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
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
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));

    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: dataDir,
      cliId: 'antigravity',
      cliPathOverride: fakeCli,
      backendType: 'tmux',
      sandbox: false,
      promptInjection: 'none',
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitFor(
      () => messages.some(m => m.type === 'prompt_ready')
        && messages.some(m => m.type === 'screen_update' && m.status === 'idle'),
      logs,
    );

    const turnId = 'om_reused_subagent_turn_1';
    const messageStart = messages.length;
    child.send({
      type: 'message',
      content: 'REUSED_SUBAGENT_TURN_MARKER',
      turnId,
      caller: {
        requestUserOpenId: 'ou_tester',
        requestLarkAppId: 'app_test',
        senderType: 'user',
      },
    } satisfies DaemonToWorker);

    await waitFor(
      () => logs.join('').includes('Idle prompt while Antigravity background task(s)/subagent(s) pending')
        && messages.slice(messageStart).some(m => m.type === 'screen_update' && m.status === 'working' && m.backgroundTasks === 1),
      logs,
    );

    const postTurnMessages = messages.slice(messageStart);
    const originIdx = postTurnMessages.findIndex(m => m.type === 'managed_turn_origin' && m.turnId === turnId);
    expect(originIdx).toBeGreaterThanOrEqual(0);
    expect(logs.join('')).not.toContain(`Released active turn authority ${turnId.slice(0, 12)}`);
    expect(postTurnMessages.filter(m => m.type === 'managed_turn_origin_revoked' && m.turnId === turnId)).toEqual([]);
    expect(postTurnMessages.slice(originIdx + 1).filter(m => m.type === 'screen_update' && m.status === 'idle')).toEqual([]);

    // No transcript launch is pending for this reused agent. Its footer still
    // holds lifecycle, but the completed narration must reach IM immediately.
    await waitFor(() => messages.some(m => m.type === 'absorbed_reply' && m.turnId === turnId), logs);
    const preview = messages.find(m => m.type === 'absorbed_reply' && m.turnId === turnId)!;
    expect(preview).toMatchObject({ answer: '已交由审查 subagent，等待反馈。', backgroundProgress: true, progress: true });
    if (preview.type !== 'absorbed_reply') throw new Error('missing background preview');
    child.send({ type: 'absorbed_reply_delivered', turnId, replyUuid: preview.replyUuid } satisfies DaemonToWorker);
    expect(messages.some(m => m.type === 'final_output' && m.turnId === turnId)).toBe(false);

    // Now the subagent finishes silently (differential ANSI clear without re-emitting \`? for shortcuts\`).
    writeFileSync(subagentDoneGate, 'done');
    await waitFor(
      () => logs.join('').includes('Antigravity subagent-idle idle probe')
        && new RegExp(`Released active turn authority ${turnId.slice(0, 12)} \\((?:prompt_ready|turn_terminal)\\)`).test(logs.join('')),
      logs,
    );
    await waitFor(
      () => messages.slice(messageStart).some(m => m.type === 'screen_update' && m.status === 'idle' && !m.backgroundTasks),
      logs,
    );
    expect(messages.some(m => m.type === 'final_output' && m.turnId === turnId)).toBe(false);
  }, 60_000);
});
