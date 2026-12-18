import { describe, expect, it, vi } from 'vitest';
import { TurnInactivityWatchdog } from '../src/services/turn-inactivity-watchdog.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

// 结构护栏(K1)：pollTurnInactivityWatchdog 闭包在 worker.ts，无法直接 import；
// 经 AST 抽取真实函数注入作用域，守的是「arm 时遗留的 prompt-ready 锁存不得
// 提前 settle 掉新 episode」这一行为不变量。
describe('pollTurnInactivityWatchdog prompt-ready gate', () => {
  it('keeps a freshly armed episode alive on a stale ready latch, then settles after busy + ready', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_t1', undefined, Date.now());
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_t1',
      currentBotmuxDispatchAttempt: undefined,
      isPromptReady: true,
      lastPtyProgressAtMs: 0,
      lastObservedPtyForInactivity: 0,
      lastInitConfig: { locale: 'zh' },
      turnInactivityWatchdogForConfig: () => watchdog,
      send: vi.fn(),
      t: (key: string) => key,
    };
    const poll = loadWorkerFunction<() => void>('pollTurnInactivityWatchdog', scope);

    // Arm happened while the previous idle prompt was still latched ready (raw
    // passthrough revokes readiness only after the write transaction).
    poll();
    expect(watchdog.size()).toBe(1);
    expect(watchdog.hasSeenBusy('om_t1')).toBe(false);

    // The CLI leaves the prompt: a poll while not ready records busy evidence.
    scope.isPromptReady = false;
    poll();
    expect(watchdog.hasSeenBusy('om_t1')).toBe(true);
    expect(watchdog.size()).toBe(1);

    // The turn ends and the prompt returns: ready after busy settles normally.
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(0);
  });
});
