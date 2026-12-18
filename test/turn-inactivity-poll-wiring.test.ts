import { describe, expect, it, vi } from 'vitest';
import { TurnInactivityWatchdog, type TurnInactivityTimeoutEvent } from '../src/services/turn-inactivity-watchdog.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

// 结构护栏(K1)：poll/terminal 闭包在 worker.ts，无法直接 import；经 AST 抽取真实函数
// 注入作用域，守的是 readiness 归属与 watchdog episode 在异常路径上的生命周期。
describe('turn inactivity worker lifecycle wiring', () => {
  it('keeps a freshly armed episode alive on a stale ready latch, then settles after busy + ready', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_t1', undefined, Date.now(), 'submitting', true);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_t1', currentBotmuxDispatchAttempt: undefined,
      isPromptReady: true, lastPtyProgressAtMs: 0, lastObservedPtyForInactivity: 0,
      lastInitConfig: { locale: 'zh' }, turnInactivityWatchdogForConfig: () => watchdog,
      send: vi.fn(), t: (key: string) => key,
    };
    const poll = loadWorkerFunction<() => void>('pollTurnInactivityWatchdog', scope);

    poll();
    expect(watchdog.size()).toBe(1);
    expect(watchdog.snapshot('om_t1')?.seenBusy).toBe(false);
    scope.isPromptReady = false;
    poll();
    expect(watchdog.snapshot('om_t1')?.seenBusy).toBe(true);
    expect(watchdog.size()).toBe(1);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(0);
  });

  it('does not settle a new episode on the predecessor ready edge', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_typeahead', undefined, Date.now(), 'submitting', false);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_typeahead', currentBotmuxDispatchAttempt: undefined,
      isPromptReady: false, lastPtyProgressAtMs: 0, lastObservedPtyForInactivity: 0,
      lastInitConfig: { locale: 'zh' }, turnInactivityWatchdogForConfig: () => watchdog,
      send: vi.fn(), t: (key: string) => key,
    };
    const poll = loadWorkerFunction<() => void>('pollTurnInactivityWatchdog', scope);

    poll();
    expect(watchdog.snapshot('om_typeahead')?.seenBusy).toBe(false);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(1);
    expect(watchdog.snapshot('om_typeahead')?.seenBusy).toBe(false);
    scope.isPromptReady = false;
    poll();
    expect(watchdog.snapshot('om_typeahead')?.seenBusy).toBe(true);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(0);
  });

  it('does not let predecessor PTY output prove the successor busy', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_typeahead_pty', undefined, Date.now(), 'submitting', false);
    const scope: Record<string, unknown> = {
      currentBotmuxTurnId: 'om_typeahead_pty', currentBotmuxDispatchAttempt: undefined,
      isPromptReady: false, lastPtyProgressAtMs: 123, lastObservedPtyForInactivity: 0,
      lastInitConfig: { locale: 'zh' }, turnInactivityWatchdogForConfig: () => watchdog,
      send: vi.fn(), t: (key: string) => key,
    };
    const poll = loadWorkerFunction<() => void>('pollTurnInactivityWatchdog', scope);

    // The predecessor emits one more PTY frame before becoming ready.
    poll();
    expect(watchdog.snapshot('om_typeahead_pty')?.seenBusy).toBe(false);
    scope.isPromptReady = true;
    poll();
    poll();
    expect(watchdog.snapshot('om_typeahead_pty')?.seenBusy).toBe(false);
    expect(watchdog.size()).toBe(1);

    // A fresh busy edge belongs to the successor; only now may ready settle it.
    scope.isPromptReady = false;
    poll();
    expect(watchdog.snapshot('om_typeahead_pty')?.seenBusy).toBe(true);
    scope.isPromptReady = true;
    poll();
    expect(watchdog.size()).toBe(0);
  });

  it('does not let a rejected stale terminal clear a re-armed episode', () => {
    const watchdog = new TurnInactivityWatchdog(60_000);
    watchdog.start('om_stale_runtime', 2, 0);
    const emitTurnTerminal = loadWorkerFunction<(turnId: string, status: 'completed', errorCode?: string, dispatchAttempt?: number) => void>(
      'emitTurnTerminal',
      {
        sessionId: 'session_probe', turnInactivityWatchdog: watchdog,
        workerSessionEventScope: { ownsExecutionEvent: () => false },
      },
    );

    emitTurnTerminal('om_stale_runtime', 'completed', undefined, 2);
    expect(watchdog.size()).toBe(1);
  });

  it('attempts Ctrl-C and re-arms the episode when hard-timeout terminal publication fails', () => {
    const watchdog = new TurnInactivityWatchdog(1_000);
    watchdog.start('om_ipc_timeout', 3, 0);
    const event = watchdog.poll(1_000)[0] as TurnInactivityTimeoutEvent;
    expect(watchdog.size()).toBe(0);
    const handleTermAction = vi.fn(async () => {});
    const settle = loadWorkerFunction<(event: TurnInactivityTimeoutEvent) => void>('settleInactiveTurn', {
      log: vi.fn(), turnInactivityTerminalEvidence: undefined,
      turnInactivityWatchdogForConfig: () => watchdog,
      isPromptReady: false,
      emitTurnTerminal: () => { throw new Error('injected IPC send failure'); },
      handleTermAction,
    });

    settle(event);
    expect(handleTermAction).toHaveBeenCalledExactlyOnceWith('ctrlc');
    expect(watchdog.size()).toBe(1);
    expect(watchdog.snapshot('om_ipc_timeout', 3)?.lastStage).toBe(event.lastStage);
  });
});
