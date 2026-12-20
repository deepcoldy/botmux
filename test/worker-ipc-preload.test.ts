import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  installWorkerIpcPreload,
  waitForWorkerIpcPreloadMessage,
  WORKER_IPC_HANDLER_READY_EVENT,
} from '../src/worker-ipc-preload.js';

class FakeIpcHost extends EventEmitter {
  send = vi.fn();
}

describe('worker IPC preload', () => {
  it('acknowledges and replays an ordinary cold-start init after the worker handler is ready', () => {
    const host = new FakeIpcHost();
    const handled = vi.fn();
    const init = {
      type: 'init',
      prompt: '排查问题',
      turnId: 'om_cold_start',
    };

    installWorkerIpcPreload(host);
    host.emit('message', init);
    expect(host.send).toHaveBeenCalledWith({
      type: 'turn_input_received',
      turnId: 'om_cold_start',
    });

    host.on('message', handled);
    host.emit(WORKER_IPC_HANDLER_READY_EVENT);
    expect(handled).toHaveBeenCalledTimes(1);
    expect(handled).toHaveBeenCalledWith(init);
  });

  it('acknowledges a board batch cold-start init (board: is part of the ordinary-turn family)', () => {
    const host = new FakeIpcHost();
    const init = { type: 'init', prompt: '【决策看板 · 批次 #3】', turnId: 'board:cli_s:3' };
    installWorkerIpcPreload(host);
    host.emit('message', init);
    expect(host.send).toHaveBeenCalledWith({ type: 'turn_input_received', turnId: 'board:cli_s:3' });
  });

  it('replays a contract-enabled init without publishing an unscoped receipt', () => {
    const host = new FakeIpcHost(); const handled = vi.fn();
    const init = { type: 'init', prompt: 'question', turnId: 'om_scoped',
      sessionContract: { session: { appId: 'cli_test', sessionId: 'session' }, worker: { workerId: 'worker', generation: 1 } } };
    installWorkerIpcPreload(host); host.emit('message', init);
    expect(host.send).not.toHaveBeenCalled();
    host.on('message', handled); host.emit(WORKER_IPC_HANDLER_READY_EVENT);
    expect(handled).toHaveBeenCalledExactlyOnceWith(init);
  });

  it('buffers non-ordinary init without forging a delivery receipt', () => {
    const host = new FakeIpcHost();
    const handled = vi.fn();
    const init = {
      type: 'init',
      prompt: '接管会话',
      turnId: 'om_adopt',
      adoptMode: true,
    };

    installWorkerIpcPreload(host);
    host.emit('message', init);
    host.on('message', handled);
    host.emit(WORKER_IPC_HANDLER_READY_EVENT);

    expect(host.send).not.toHaveBeenCalled();
    expect(handled).toHaveBeenCalledWith(init);
  });

  it('stops intercepting messages after the worker handler is ready', () => {
    const host = new FakeIpcHost();
    const handled = vi.fn();
    installWorkerIpcPreload(host);
    host.on('message', handled);
    host.emit(WORKER_IPC_HANDLER_READY_EVENT);

    const followUp = { type: 'message', content: '继续', turnId: 'om_follow_up' };
    host.emit('message', followUp);

    expect(host.send).not.toHaveBeenCalled();
    expect(handled).toHaveBeenCalledTimes(1);
    expect(handled).toHaveBeenCalledWith(followUp);
  });

  it('releases the standalone bootstrap wait when the preload buffers its first message', async () => {
    const host = new FakeIpcHost();
    installWorkerIpcPreload(host);
    const firstMessage = waitForWorkerIpcPreloadMessage(host, 1_000);

    host.emit('message', { type: 'init', prompt: 'first', turnId: 'om_first' });

    await expect(firstMessage).resolves.toBe(true);
  });

  it('acknowledges a bootstrap probe without replaying it to the full Worker handler', async () => {
    const host = new FakeIpcHost();
    const handled = vi.fn();
    installWorkerIpcPreload(host);
    const firstMessage = waitForWorkerIpcPreloadMessage(host, 1_000);

    host.emit('message', { type: 'worker_ipc_probe' });
    await expect(firstMessage).resolves.toBe(true);
    expect(host.send).toHaveBeenCalledWith({ type: 'worker_ipc_ready' });

    host.on('message', handled);
    host.emit(WORKER_IPC_HANDLER_READY_EVENT);
    expect(handled).not.toHaveBeenCalled();
  });

  it('bounds the standalone bootstrap wait when no parent message arrives', async () => {
    const host = new FakeIpcHost();

    await expect(waitForWorkerIpcPreloadMessage(host, 5)).resolves.toBe(false);
  });

  // 源码结构护栏(K1)：编译态单文件二进制里 worker 是 re-exec 自身 + `__worker`，入口是
  // standalone-entry；冷启动 init 必须先被预加载层接住并回执，再加载 worker。
  // 普通命令走另一条分支，不能把整张 CLI 模块图带进每个 worker。
  it('preloads IPC before entering the compiled worker directly', () => {
    const entry = readFileSync(resolve('src/standalone-entry.ts'), 'utf8');
    const build = readFileSync(resolve('scripts/build-bun-binary.mjs'), 'utf8');

    // A `__core-only` branch now precedes the worker branch, so isolate the
    // worker else-if by its condition instead of taking the first if-block.
    const workerCondition = entry.indexOf("process.argv[2] === '__worker'");
    expect(workerCondition).toBeGreaterThanOrEqual(0);
    const afterCondition = entry.slice(workerCondition);
    const nextBranch = afterCondition.search(/\} else (?:if|\{)/);
    const workerBranch = nextBranch >= 0 ? afterCondition.slice(0, nextBranch) : afterCondition;
    const preload = workerBranch.indexOf("import('./worker-ipc-preload.js')");
    const wait = workerBranch.indexOf('waitForWorkerIpcPreloadMessage(', preload);
    expect(preload).toBeGreaterThanOrEqual(0);
    expect(wait).toBeGreaterThan(preload);
    expect(workerBranch.indexOf("import('./worker.js')")).toBeGreaterThan(wait);
    expect(workerBranch).not.toContain("import('./cli.js')");
    expect(build).toContain('standalone-entry.js');
  });
});
