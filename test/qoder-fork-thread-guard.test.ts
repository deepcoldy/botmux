import { describe, expect, it, vi } from 'vitest';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

// 行为测试：worker 侧可信 `thread` 标记对一次性 fork 旗标的消费（PR #4356）。
// handleTrustedCodexAppMarker 是 src/worker.ts 闭包内函数，经 worker-function-harness
// 抽取【真实函数】执行并断言状态转移，不是读源码文本做断言。
// persistCliSessionId 用桩替换；daemon 侧 cli_session_id 对 pendingForkSession
// 的消费由 test/fork-session-id-ack.test.ts 覆盖，runner 侧标记发射由
// test/qodercli-resume-adopt-fork.test.ts 的真实子进程用例覆盖。
describe('qoder native fork: worker thread marker consumes the one-shot fork flag', () => {
  type MarkerHandler = (kind: string, payload: Record<string, unknown>) => Promise<boolean>;

  function loadHandler(
    initConfig: Record<string, unknown>,
    persistCliSessionId: ReturnType<typeof vi.fn>,
  ): MarkerHandler {
    const scope: Record<string, unknown> = {
      lastInitConfig: initConfig,
      cliAdapter: { id: 'qodercli', runnerFramedInput: true },
      persistCliSessionId,
    };
    return loadWorkerFunction<MarkerHandler>('handleTrustedCodexAppMarker', scope);
  }

  it('clears forkSession when the forked runner reports a new native thread id and persists it', async () => {
    const initConfig = { cliId: 'qodercli', cliSessionId: 'source-session', forkSession: true };
    const persist = vi.fn();
    const handle = loadHandler(initConfig, persist);

    expect(await handle('thread', { threadId: 'forked-session' })).toBe(true);
    expect(initConfig.forkSession).toBe(false);
    expect(persist).toHaveBeenCalledExactlyOnceWith('forked-session');
    // The guard runs before persistCliSessionId; the real publisher then mutates
    // initConfig.cliSessionId to the new id (see cli-session-id-publisher).
    expect(initConfig.cliSessionId).toBe('source-session');
  });

  it('keeps forkSession when the marker repeats the source id (early parent observation)', async () => {
    const initConfig = { cliId: 'qodercli', cliSessionId: 'source-session', forkSession: true };
    const persist = vi.fn();
    const handle = loadHandler(initConfig, persist);

    expect(await handle('thread', { threadId: 'source-session' })).toBe(true);
    expect(initConfig.forkSession).toBe(true);
    expect(persist).toHaveBeenCalledExactlyOnceWith('source-session');
  });

  it('leaves forkSession false for an ordinary resume marker', async () => {
    const initConfig = { cliId: 'qodercli', cliSessionId: 'same-session', forkSession: false };
    const persist = vi.fn();
    const handle = loadHandler(initConfig, persist);

    expect(await handle('thread', { threadId: 'same-session' })).toBe(true);
    expect(initConfig.forkSession).toBe(false);
    expect(persist).toHaveBeenCalledExactlyOnceWith('same-session');
  });

  it('clears forkSession when the frozen source id was already dropped by fresh fallback', async () => {
    const initConfig = { cliId: 'qodercli', cliSessionId: undefined, forkSession: true };
    const persist = vi.fn();
    const handle = loadHandler(initConfig, persist);

    expect(await handle('thread', { threadId: 'fresh-session' })).toBe(true);
    expect(initConfig.forkSession).toBe(false);
    expect(persist).toHaveBeenCalledExactlyOnceWith('fresh-session');
  });
});
