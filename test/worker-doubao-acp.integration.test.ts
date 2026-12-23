/** Full worker/runner regression without a real daemon, model account or shared terminal server. */
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

const workers: ChildProcess[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const child of workers.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      if (child.connected) child.send({ type: 'close' } satisfies DaemonToWorker, () => {});
      else child.kill('SIGTERM');
    });
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function start(content: string, mode = '', backendType: 'pty' | 'tmux' = 'pty') {
  const sessionId = randomUUID();
  const root = mkdtempSync(join(tmpdir(), 'botmux-worker-doubao-acp-')); roots.push(root);
  const dataDir = join(root, 'data'); mkdirSync(dataDir);
  const executable = join(root, 'doubao');
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  writeFileSync(executable, `#!/bin/sh\nexec ${[tsRunnerPrefix().command, resolve('test/fixtures/fake-doubao-acp.mjs')].map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
  const log = join(root, 'calls.jsonl'); writeFileSync(log, '');
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, NODE_ENV: 'test',
      BOTMUX_TEST_DOUBAO_RUNNER_PATH: resolve('dist/doubao-runner.js'),
      DOUBAO_TEST_LOG: log, DOUBAO_TEST_MODE: mode, BOTMUX_TIME_SCALE: '0.05',
      LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret',
    },
  });
  workers.push(child);
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.send({
    type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: root, cliId: 'doubao', cliPathOverride: executable, backendType,
    prompt: content, turnId: 'om_initial', env: { DOUBAO_BOTMUX_TRANSPORT: 'acp' },
    replyDelivery: 'transcript', larkAppId: 'app_test', larkAppSecret: 'secret',
  } satisfies DaemonToWorker);
  return {
    child, root, messages, logs, sessionId, backendType,
    calls: () => readJsonLines<Record<string, any>>(log),
  };
}

const WORKER_WAIT_TIMEOUT_MS = 45_000;

async function waitFor(worker: ReturnType<typeof start>, check: () => boolean): Promise<void> {
  const deadline = Date.now() + WORKER_WAIT_TIMEOUT_MS;
  while (!check()) {
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) {
      console.error(worker.logs.join(''));
      throw new Error(`Worker Doubao ACP exited early (code=${worker.child.exitCode}, signal=${worker.child.signalCode})`);
    }
    if (Date.now() > deadline) {
      console.error(worker.logs.join(''));
      throw new Error('Worker Doubao ACP condition timed out');
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

describe('worker Doubao ACP delivery', () => {
  it.each(['pty', 'tmux'] as const)('%s delivers runner finals and exact native resume without a disk bridge', async backendType => {
    const content = '<user_message>\n' + '中文 😀 transmission\n'.repeat(1_000) + '</user_message>';
    const worker = start(content, '', backendType);
    await waitFor(worker, () => worker.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_initial'));
    expect(worker.calls().filter(call => call.method === 'session/prompt')).toHaveLength(1);
    expect(worker.calls().find(call => call.method === 'session/prompt')?.params).toMatchObject({ prompt: [{ type: 'text', text: content }] });
    expect(worker.messages.some(message => message.type === 'final_output' && message.content === '中文 clean answer')).toBe(true);
    expect(worker.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_initial' && message.status === 'completed')).toBe(true);
    expect(worker.messages.some(message => message.type === 'cli_session_id' && message.cliSessionId === '38450922917357570')).toBe(true);
    expect(worker.messages.some(message => message.type === 'thinking_update')).toBe(true);
    expect(worker.messages.some(message => message.type === 'turn_progress' && message.stage === 'tool_started')).toBe(true);
    expect(worker.messages.some(message => message.type === 'turn_progress' && message.stage === 'tool_returned')).toBe(true);

    worker.child.send({ type: 'message', content: 'second prompt', turnId: 'om_followup' } satisfies DaemonToWorker);
    await waitFor(worker, () => worker.messages.some(message => message.type === 'final_output' && message.turnId === 'om_followup'));
    expect(worker.calls().filter(call => call.method === 'session/new')).toHaveLength(1);
    expect(worker.calls().filter(call => call.method === 'session/load')).toHaveLength(1);
    expect(worker.calls().filter(call => call.method === 'session/prompt')).toHaveLength(2);
    expect(worker.messages.some(message => message.type === 'user_notify')).toBe(false);
  }, 90_000);

  it('publishes a failed terminal when the ACP process exits without a response', async () => {
    const worker = start('do not retry this message', 'crash');
    await waitFor(worker, () => worker.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_initial'));
    expect(worker.messages.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_initial')).toMatchObject([
      { status: 'failed', errorCode: 'execution_failed' },
    ]);
    expect(worker.calls().filter(call => call.method === 'session/prompt')).toHaveLength(1);
  }, 60_000);

  it('fails waitFor immediately when the worker process has already exited', async () => {
    const worker = start('early exit probe');
    worker.child.send({ type: 'close' } satisfies DaemonToWorker, () => {});
    await new Promise<void>(resolve => worker.child.once('exit', () => resolve()));
    const started = Date.now();
    await expect(waitFor(worker, () => false)).rejects.toThrow(/exited early/);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 30_000);

  it('settles the card interrupt as cancelled and resumes the exact session for its successor', async () => {
    const worker = start('cancel this turn', 'hang-once');
    await waitFor(worker, () => worker.calls().some(call => call.method === 'session/prompt'));
    await waitFor(worker, () => worker.messages.some(message => message.type === 'cli_session_id' && message.cliSessionId === '38450922917357570'));
    worker.child.send({ type: 'term_action', key: 'ctrlc' } satisfies DaemonToWorker);
    await waitFor(worker, () => worker.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_initial'));
    expect(worker.messages.filter(message => message.type === 'turn_terminal' && message.turnId === 'om_initial')).toMatchObject([
      { status: 'cancelled', errorCode: 'cancelled' },
    ]);
    expect(worker.calls().some(call => call.method === 'session/cancel')).toBe(true);

    worker.child.send({ type: 'message', content: 'after cancel', turnId: 'om_after_cancel' } satisfies DaemonToWorker);
    await waitFor(worker, () => worker.messages.some(message => message.type === 'turn_terminal' && message.turnId === 'om_after_cancel'));
    expect(worker.messages.some(message => message.type === 'final_output' && message.turnId === 'om_after_cancel' && message.content === '中文 clean answer')).toBe(true);
    expect(worker.calls().filter(call => call.method === 'session/load'), JSON.stringify(worker.calls().map(call => call.method))).toHaveLength(1);
  }, 90_000);

  it('attests the actual ACP adapter capability with the correlated restart receipt', async () => {
    const worker = start('before restart');
    await waitFor(worker, () => worker.messages.some(message => message.type === 'final_output' && message.turnId === 'om_initial'));
    worker.child.send({
      type: 'restart', attemptId: 'restart-acp-capability', env: { DOUBAO_BOTMUX_TRANSPORT: 'acp' },
    } satisfies DaemonToWorker);
    await waitFor(worker, () => worker.messages.some(message =>
      message.type === 'restart_result'
      && message.attemptId === 'restart-acp-capability'
      && message.status === 'succeeded'));
    expect(worker.messages.find(message => message.type === 'restart_result')).toMatchObject({
      attemptId: 'restart-acp-capability', status: 'succeeded', reliableTurnTerminal: true,
    });
  }, 90_000);
});
