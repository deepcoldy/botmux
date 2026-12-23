import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

// Run the real worker and render its IPC through the real CoT pump. Only the
// provider executable and network transport are replaced; no paid model call.
interface CotRequest {
  method: string;
  url: string;
  data?: { events?: Array<{ event_type: string; content: string }> };
}
const request = vi.fn(async (req: CotRequest) =>
  req.method === 'POST'
    ? { code: 0, data: { cot_id: 'cot_pi', message_id: 'om_pi_bubble' } }
    : { code: 0, data: {} });
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { cotEnabled: true } }),
  getBotClient: () => ({ request }),
}));
import { finalizeCotMessage, handleCotThinkingUpdate, handleCotThinkingSuperseded } from '../src/im/lark/cot-message.js';
import type { DaemonSession } from '../src/core/types.js';
import { PI_TURN_BOUNDARY_CUSTOM_TYPE } from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';

let child: ChildProcess | undefined;
let root: string | undefined;
let tmuxSession: string | undefined;
// 自带私有 tmux 目录，不依赖全局 tmux 围栏。没有它时，TMUX_TMPDIR 为空的运行（例如绕过
// setupFiles 的全量）会让 worker 的 `-L botmux` 落到宿主 /tmp/tmux-<uid>/botmux，和线上
// fleet 共用同一个 server；2026-11-06 就有测试 worker 在宿主 socket 上起了 server，线上会话被
// 迁到它上面，测试结束 server 退出，又断了一次。目录必须预先存在（tmux 对不存在的
// TMUX_TMPDIR 会静默回落 /tmp），路径要短（unix socket 路径上限约 104 字节）。
const tmuxRoot = mkdtempSync('/tmp/bmx-pc-');
const tmuxEnv = privateTmuxEnv(tmuxRoot);
// socket 名由 BOTMUX_TMUX_SOCKET 决定，测试围栏不清这个变量；固定成默认的 botmux。
delete tmuxEnv.BOTMUX_TMUX_SOCKET;
const privateManagedSocket = join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`, 'botmux');
const tmuxAvailable = (() => {
  try { execFileSync('tmux', ['-V'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise<void>(done => child!.once('exit', () => done()));
    child.kill('SIGKILL');
    await Promise.race([stopped, new Promise<void>(done => setTimeout(done, 2_000))]);
  }
  child = undefined;
  if (tmuxSession) {
    killWorkerTmuxSession(tmuxSession, tmuxEnv);
  }
  tmuxSession = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
  request.mockClear();
});

afterAll(() => {
  // 只关本文件私有目录里的 server，再删目录。
  const uidDir = join(tmuxRoot, `tmux-${process.getuid?.() ?? 0}`);
  let sockets: string[] = [];
  try { sockets = readdirSync(uidDir); } catch { /* no server was ever started */ }
  for (const socket of sockets) {
    spawnSync('tmux', ['-S', join(uidDir, socket), 'kill-server'], { stdio: 'ignore', timeout: 3_000 });
  }
  rmSync(tmuxRoot, { recursive: true, force: true });
});

async function waitUntil(check: () => boolean, logs: string[]): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (check()) return;
    if (child?.exitCode !== null || child?.signalCode !== null) throw new Error(`Worker exited\n${logs.join('')}`);
    await new Promise(done => setTimeout(done, 20));
  }
  throw new Error(`Timed out\n${logs.join('')}`);
}

describe('Pi worker activity bubble', () => {
  for (const { backendType, singleBatch } of [
    { backendType: 'tmux', singleBatch: false },
    { backendType: 'tmux', singleBatch: false },
    { backendType: 'tmux', singleBatch: true },
  ] as const) {
    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(`streams tools before completion and settles the bubble (${backendType}, singleBatch=${singleBatch})`, async () => {
      root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-cot-'));
      const dataDir = join(root, 'data');
      mkdirSync(dataDir, { recursive: true });
      const cliSessionId = 'deadbeef-1234-4678-9abc-def012345679';
      const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
      mkdirSync(piSessionsDir, { recursive: true });
      const transcript = join(piSessionsDir, `20260929120000_${cliSessionId}.jsonl`);
      writeFileSync(transcript, '');
      const fakePi = join(root, 'fake-pi');
      const completeFlag = join(root, 'complete');
      writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
process.stdout.write('Working...\\n');
const submitReady = process.env.BOTMUX_PI_SUBMIT_READY_NONCE;
if (submitReady) process.stdout.write('\\x1b]7501;state=idle:kind=botmux-submit-ready:id=' + submitReady + '\\x07');
let completed = false;
setInterval(() => {
  if (!completed && fs.existsSync(${JSON.stringify(completeFlag)})) {
    completed = true;
    process.stdout.write('\\x1b[2J\\x1b[HDone\\n');
  }
}, 20);
`);
      chmodSync(fakePi, 0o755);
      const messages: WorkerToDaemon[] = [];
      const logs: string[] = [];
      const ds = {
        larkAppId: 'app_test', chatId: 'oc_test',
        session: { sessionId: 'sid-pi-cot', rootMessageId: 'om_root' },
      } as DaemonSession;
      child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...tmuxEnv, HOME: root, SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'sid-pi-cot', LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only',
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.on('message', raw => {
        const msg = raw as WorkerToDaemon;
        messages.push(msg);
        if (msg.type === 'thinking_update') handleCotThinkingUpdate(ds, msg);
        if (msg.type === 'thinking_superseded') handleCotThinkingSuperseded(ds, msg);
        if (msg.type === 'turn_terminal') finalizeCotMessage(ds, msg.turnId, msg.status);
      });
      child.stdout?.on('data', chunk => logs.push(chunk.toString()));
      child.stderr?.on('data', chunk => logs.push(chunk.toString()));
      // The worker names its pane after the session id; clean up that one.
      if (backendType === 'tmux') tmuxSession = `bmx-${'sid-pi-cot'.slice(0, 8)}`;
      child.send({
        type: 'init', sessionId: 'sid-pi-cot', chatId: 'oc_test', rootMessageId: 'om_root',
        workingDir: dataDir, cliId: 'pi', cliPathOverride: fakePi, cliSessionId,
        backendType,
        // Exercise Pi's tmux behavior, not the host's default shell startup files.
        ...(backendType === 'tmux' ? { launchShell: '/bin/bash' } : {}),
        prompt: 'inspect the entry point', larkAppId: 'app_test', larkAppSecret: 'test-only',
        turnId: 'om_pi_turn',
      } satisfies DaemonToWorker);
      await waitUntil(() => logs.some(line => line.includes('Codex bridge fresh-empty:')), logs);
      // worker 的 server 必须在本文件的私有目录里：全局围栏也会给一个私有 TMUX_TMPDIR，
      // 不查这里的话，上面的覆盖一旦失效，标准配置下仍会是绿的。
      if (backendType === 'tmux') await waitUntil(() => existsSync(privateManagedSocket), logs);
      const append = (...rows: object[]) => appendFileSync(transcript, rows.map(message => JSON.stringify({
        type: 'message', timestamp: new Date().toISOString(), message,
      })).join('\n') + '\n');
      const start = [
        { role: 'user', content: [{ type: 'text', text: 'inspect the entry point' }] },
        // Pi can recover from a provider error in the same turn. Neither that
        // transient failure nor a model stop carrying a tool call is an answer.
        { role: 'assistant', stopReason: 'error', errorMessage: 'temporary provider failure', content: [] },
        { role: 'assistant', stopReason: 'stop', content: [
          { type: 'text', text: 'Reading src/main.ts' },
          { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'src/main.ts' } },
        ] },
      ];
      const finish = [
        { role: 'toolResult', toolCallId: 'read-1', content: [{ type: 'text', text: 'export const ready = true;' }] },
        { role: 'assistant', stopReason: backendType === 'tmux' ? 'length' : 'stop', content: [{ type: 'text', text: 'Entry point inspected.' }] },
      ];
      if (singleBatch) {
        writeFileSync(completeFlag, 'done');
        append(...start, ...finish);
      } else {
        await waitUntil(() => messages.some(msg => msg.type === 'screen_update' && msg.content.includes('Working...')), logs);
        append(...start);
      }
      await waitUntil(() => messages.some(msg => msg.type === 'thinking_update'), logs);
      if (!singleBatch) {
        expect(messages.some(msg => msg.type === 'turn_terminal' || msg.type === 'final_output')).toBe(false);
      }
      const first = messages.find(msg => msg.type === 'thinking_update');
      expect(first?.turnId).toBe('om_pi_turn');
      expect(first?.entries.slice(0, 2)).toMatchObject([
          { kind: 'text', text: 'Reading src/main.ts' },
          { kind: 'tool_call', id: 'read-1', subject: 'src/main.ts' },
      ]);
      // Arrive within the throttle window: the final update must be flushed
      // before turn_terminal, otherwise RESULT is lost or a bubble stays open.
      // A Pi run can remain busy processing further work after this answer.
      // Only clear its busy viewport after the answer has reached the daemon.
      if (!singleBatch) append(...finish);
      await waitUntil(() => messages.some(msg => msg.type === 'turn_terminal'), logs);
      if (!singleBatch) {
        expect(messages.filter(msg => msg.type === 'final_output')).toMatchObject([
          { turnId: 'om_pi_turn', content: 'Entry point inspected.' },
        ]);
        expect(messages.some(msg => msg.type === 'prompt_ready')).toBe(false);
        writeFileSync(completeFlag, 'done');
        await waitUntil(() => messages.some(msg => msg.type === 'prompt_ready'), logs);
        expect(messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_pi_turn')).toHaveLength(1);
      }
      const updates = messages.filter(msg => msg.type === 'thinking_update');
      expect(updates.at(-1)?.entries.at(-1)).toEqual({
        kind: 'tool_result', id: 'read-1', result: 'export const ready = true;',
      });
      const terminalIndex = messages.findIndex(msg => msg.type === 'turn_terminal');
      expect(messages.indexOf(updates.at(-1)!)).toBeLessThan(terminalIndex);
      expect(messages.filter(msg => msg.type === 'final_output')).toMatchObject([
        { turnId: 'om_pi_turn', content: 'Entry point inspected.' },
      ]);
      const events = () => request.mock.calls.flatMap(([req]) => req.data?.events ?? []);
      await waitUntil(() => events().some(event => event.event_type === 'RUN_FINISHED'), logs);
      expect(request.mock.calls.filter(([req]) => req.method === 'POST')).toHaveLength(1);
      expect(events().filter(event => event.event_type === 'TOOL_CALL_START')).toHaveLength(1);
      expect(events().filter(event => event.event_type === 'TOOL_CALL_RESULT')).toHaveLength(1);
      expect(events().filter(event => event.event_type === 'RUN_FINISHED')).toHaveLength(1);
    }, 30_000);
  }

  for (const { backendType, stopReason, status, activity } of [
    { backendType: 'tmux', stopReason: 'stop', status: 'completed', activity: true },
    { backendType: 'tmux', stopReason: 'stop', status: 'completed', activity: true },
    { backendType: 'tmux', stopReason: 'error', status: 'failed', activity: true },
    { backendType: 'tmux', stopReason: 'aborted', status: 'ambiguous', activity: true },
    { backendType: 'tmux', stopReason: 'stop', status: 'completed', activity: false },
  ] as const) {
    it.skipIf(backendType === 'tmux' && !tmuxAvailable)(`closes a steered-away timeline even when the successor has no CoT (${backendType}, ${stopReason}, activity=${activity})`, async () => {
      root = mkdtempSync(join(tmpdir(), 'botmux-worker-pi-cot-steer-'));
      const dataDir = join(root, 'data');
      const cliSessionId = 'deadbeef-1234-4678-9abc-def012345679';
      const piSessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(piSessionsDir, { recursive: true });
      const transcript = join(piSessionsDir, `20260929_${cliSessionId}.jsonl`);
      writeFileSync(transcript, '');
      const fakePi = join(root, 'fake-pi');
      writeFileSync(fakePi, `#!/usr/bin/env node
const submitReady = process.env.BOTMUX_PI_SUBMIT_READY_NONCE;
if (submitReady) process.stdout.write('\\x1b]7501;state=idle:kind=botmux-submit-ready:id=' + submitReady + '\\x07');
process.stdout.write('Done\\n');
process.stdin.resume();
setInterval(() => {}, 1000);
`);
      chmodSync(fakePi, 0o755);
      const messages: WorkerToDaemon[] = [];
      const logs: string[] = [];
      const ds = {
        larkAppId: 'app_test', chatId: 'oc_test',
        session: { sessionId: 'sid-pi-steer', rootMessageId: 'om_root' },
      } as DaemonSession;
      child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: { ...tmuxEnv, HOME: root, SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: 'sid-pi-steer', LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.on('message', raw => {
        const msg = raw as WorkerToDaemon;
        messages.push(msg);
        if (msg.type === 'thinking_update') handleCotThinkingUpdate(ds, msg);
        if (msg.type === 'thinking_superseded') handleCotThinkingSuperseded(ds, msg);
        if (msg.type === 'turn_terminal') finalizeCotMessage(ds, msg.turnId, msg.status);
      });
      child.stdout?.on('data', chunk => logs.push(chunk.toString()));
      child.stderr?.on('data', chunk => logs.push(chunk.toString()));
      if (backendType === 'tmux') tmuxSession = `bmx-${'sid-pi-steer'.slice(0, 8)}`;
      child.send({
        type: 'init', sessionId: 'sid-pi-steer', chatId: 'oc_test', rootMessageId: 'om_root',
        workingDir: dataDir, cliId: 'pi', cliPathOverride: fakePi, cliSessionId, backendType,
        ...(backendType === 'tmux' ? { launchShell: '/bin/bash' } : {}),
        prompt: 'warmup', larkAppId: 'app_test', larkAppSecret: 'test-only', turnId: 'om_warmup',
      } satisfies DaemonToWorker);
      await waitUntil(() => logs.some(line => line.includes('Codex bridge fresh-empty:')), logs);
      // worker 的 server 必须在本文件的私有目录里：全局围栏也会给一个私有 TMUX_TMPDIR，
      // 不查这里的话，上面的覆盖一旦失效，标准配置下仍会是绿的。
      if (backendType === 'tmux') await waitUntil(() => existsSync(privateManagedSocket), logs);
      const append = (...rows: object[]) => appendFileSync(transcript, rows.map(message => JSON.stringify({
        type: 'message', timestamp: new Date().toISOString(), message,
      })).join('\n') + '\n');
      const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] });
      append(user('warmup'), { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ready' }] });
      await waitUntil(() => messages.some(msg => msg.type === 'prompt_ready')
        && messages.some(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_warmup'), logs);
      child.send({ type: 'message', content: 'first request', turnId: 'om_first' } satisfies DaemonToWorker);
      await waitUntil(() => logs.some(line => line.includes('Writing to PTY (flush): "first request')), logs);
      append(user('first request'));
      if (activity) {
        append({ role: 'assistant', stopReason: 'toolUse', content: [
          { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'src/main.ts' } },
        ] });
        await waitUntil(() => messages.some(msg => msg.type === 'thinking_update' && msg.turnId === 'om_first'), logs);
      }
      child.send({ type: 'message', content: 'steer request', turnId: 'om_steer' } satisfies DaemonToWorker);
      await waitUntil(() => logs.some(line => line.includes('Writing to PTY (flush): "steer request')), logs);
      if (activity) append({ role: 'toolResult', toolCallId: 'read-1', content: [{ type: 'text', text: 'result' }] });
      append(user('steer request'));

      // The old bubble must end at the confirmed steer, before B produces
      // anything at all. Closing the UI must not synthesize a task terminal.
      const events = () => request.mock.calls.flatMap(([req]) => req.data?.events ?? []);
      await waitUntil(() => messages.some(msg => msg.type === 'thinking_superseded'), logs);
      if (activity) await waitUntil(() => events().some(event => event.event_type === 'RUN_FINISHED'), logs);
      const updates = messages.filter((msg): msg is Extract<WorkerToDaemon, { type: 'thinking_update' }> =>
        msg.type === 'thinking_update' && msg.turnId === 'om_first');
      const superseded = messages.filter(msg => msg.type === 'thinking_superseded');
      expect(superseded).toMatchObject([{ turnId: 'om_first', sessionId: 'sid-pi-steer' }]);
      if (activity) {
        expect(updates.at(-1)?.entries.at(-1)).toEqual({ kind: 'tool_result', id: 'read-1', result: 'result' });
        expect(messages.indexOf(updates.at(-1)!)).toBeLessThan(messages.indexOf(superseded[0]));
      } else expect(updates).toEqual([]);
      expect(messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId !== 'om_warmup')).toEqual([]);

      append({ role: 'assistant', stopReason,
        content: stopReason === 'stop' ? [{ type: 'text', text: 'final answer' }] : [],
        ...(stopReason === 'error' ? { errorMessage: 'service unavailable' } : {}),
      });
      if (stopReason === 'error') appendFileSync(transcript, JSON.stringify({
        type: 'custom', timestamp: new Date().toISOString(), customType: PI_TURN_BOUNDARY_CUSTOM_TYPE,
        data: { lastStopReason: 'error' },
      }) + '\n');
      await waitUntil(() => messages.some(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_steer'), logs);
      // Let the old trailing throttle expire: no late update may reopen A.
      await new Promise(done => setTimeout(done, 1600));
      expect(messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_first')).toEqual([]);
      expect(messages.filter(msg => msg.type === 'turn_terminal' && msg.turnId === 'om_steer')).toMatchObject([{ status }]);
      expect(messages.filter(msg => msg.type === 'thinking_update' && msg.turnId === 'om_steer')).toEqual([]);
      expect(messages.filter(msg => msg.type === 'thinking_update' && msg.turnId === 'om_first')).toHaveLength(updates.length);
      const wireEvents = events();
      expect(wireEvents.filter(event => event.event_type === 'RUN_STARTED')).toHaveLength(activity ? 1 : 0);
      expect(wireEvents.filter(event => event.event_type === 'RUN_FINISHED')).toHaveLength(activity ? 1 : 0);
      if (activity) expect(wireEvents.findIndex(event => event.event_type === 'TOOL_CALL_RESULT'))
        .toBeLessThan(wireEvents.findIndex(event => event.event_type === 'RUN_FINISHED'));
    }, 30_000);
  }
});
