import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  registerScenarioResource,
  runScenarioStage,
  runWithScenarioLifecycle,
} from './e2e-browser/scenario-lifecycle.js';

const fake = vi.hoisted(() => ({
  sendAndAwaitReply: vi.fn(),
  holdLeaseForPage: vi.fn(),
  readDmModeViaDaemon: vi.fn(),
  readGroupModeWithUiFallback: vi.fn(),
  restoreDmModeViaDaemon: vi.fn(),
  restoreGroupModeWithUiFallback: vi.fn(),
}));

vi.mock('./e2e-browser/helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/helpers.js')>()),
  openChat: vi.fn(async () => {}),
  sendAndAwaitReply: fake.sendAndAwaitReply,
}));

vi.mock('./e2e-browser/chat-lease.js', () => ({
  dmLeaseKey: (bot: string) => `dm:${bot}`,
  holdLeaseForPage: fake.holdLeaseForPage,
}));

vi.mock('./e2e-browser/feishu-session.js', () => ({
  openFeishuSession: vi.fn(),
  releaseFeishuSession: vi.fn(),
}));

vi.mock('./e2e-browser/feishu-test-daemon.js', () => ({
  localTestDaemonEnabled: () => true,
  readDmModeViaDaemon: fake.readDmModeViaDaemon,
  readGroupModeWithUiFallback: fake.readGroupModeWithUiFallback,
  restoreDmModeViaDaemon: fake.restoreDmModeViaDaemon,
  restoreGroupModeWithUiFallback: fake.restoreGroupModeWithUiFallback,
  testBotLarkAppIds: () => [],
}));

import { withDmMode, withGroupSetting } from './e2e-browser/feishu-chat-modes.e2e.js';

const session = { page: {}, agent: {} } as any;

beforeEach(() => {
  vi.clearAllMocks();
  fake.readDmModeViaDaemon.mockResolvedValue('chat');
  fake.readGroupModeWithUiFallback.mockResolvedValue('chat-topic');
  fake.restoreDmModeViaDaemon.mockResolvedValue(undefined);
  fake.restoreGroupModeWithUiFallback.mockResolvedValue(undefined);
});

describe('chat-mode baseline restoration', () => {
  it('restores the group reply baseline when the set confirmation fails after the daemon accepted the mode', async () => {
    const confirmationMiss = new Error('mode reply did not render');
    fake.sendAndAwaitReply.mockRejectedValueOnce(confirmationMiss);
    const run = vi.fn();

    await expect(withGroupSetting(session, 'Claude', 'reply', 'new-topic', run))
      .rejects.toBe(confirmationMiss);

    expect(run).not.toHaveBeenCalled();
    expect(fake.restoreGroupModeWithUiFallback).toHaveBeenCalledOnce();
    expect(fake.restoreGroupModeWithUiFallback).toHaveBeenCalledWith(
      'Claude', '普通群聊', 'reply', 'chat-topic', expect.any(Function),
    );
  });

  it('restores the DM baseline when the initial mode-set wait rejects', async () => {
    const confirmationMiss = new Error('DM mode reply did not render');
    fake.sendAndAwaitReply.mockRejectedValueOnce(confirmationMiss);
    const run = vi.fn();

    await expect(withDmMode(session, 'Claude', 'group', run))
      .rejects.toBe(confirmationMiss);

    expect(run).not.toHaveBeenCalled();
    expect(fake.restoreDmModeViaDaemon).toHaveBeenCalledOnce();
    expect(fake.restoreDmModeViaDaemon).toHaveBeenCalledWith('Claude', 'chat');
  });

  it.each([
    {
      name: 'DM',
      initialCommand: '/reply-mode group',
      retryCommand: '/reply-mode topic',
      withMode: (mode: string, run: () => Promise<void>) =>
        withDmMode(session, 'Claude', mode as 'chat' | 'topic' | 'group', run),
      restore: fake.restoreDmModeViaDaemon,
    },
    {
      name: 'group reply',
      initialCommand: '/reply-mode new-topic',
      retryCommand: '/reply-mode chat',
      withMode: (mode: string, run: () => Promise<void>) =>
        withGroupSetting(session, 'Claude', 'reply', mode, run),
      restore: fake.restoreGroupModeWithUiFallback,
    },
  ])('keeps the aborted $name restore ahead of the retry set', async ({ initialCommand, retryCommand, withMode, restore }) => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let rejectFirstSet!: (error: Error) => void;
      let finishFirstRestore!: () => void;
      let finishRetryRun!: () => void;
      fake.sendAndAwaitReply.mockImplementation(async (_page, _send, command: string) => {
        if (command === initialCommand) {
          events.push('old-set');
          return new Promise((_resolve, reject) => { rejectFirstSet = reject; });
        }
        if (command === retryCommand) events.push('retry-set');
        return [''] as any;
      });
      restore.mockImplementationOnce(() => new Promise<void>((resolve) => {
        finishFirstRestore = () => { events.push('old-restored'); resolve(); };
      }));
      restore.mockImplementation(async () => { events.push('retry-restored'); });

      const first = runWithScenarioLifecycle(undefined, async () => {
        registerScenarioResource(async () => {
          rejectFirstSet(new Error('Target closed'));
        });
        await runScenarioStage('mode', 1_000, () => withMode(initialCommand.slice('/reply-mode '.length), async () => {}));
      }).catch((error) => error);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(1_001);
      expect(await first).toBeInstanceOf(Error);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(restore).toHaveBeenCalledOnce();

      const retryRun = new Promise<void>((resolve) => { finishRetryRun = resolve; });
      const retry = withMode(retryCommand.slice('/reply-mode '.length), async () => {
        events.push('retry-run');
        await retryRun;
      });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      const beforeOldRestore = [...events];

      finishFirstRestore();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      finishRetryRun();
      await retry;

      expect(beforeOldRestore).toEqual(['old-set']);
      expect(events).toEqual(['old-set', 'old-restored', 'retry-set', 'retry-run', 'retry-restored']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: 'DM',
      abortedCommand: '/reply-mode group',
      skippedCommand: '/reply-mode topic',
      nextCommand: '/reply-mode chat',
      withMode: (mode: string, run: () => Promise<void>) =>
        withDmMode(session, 'Claude', mode as 'chat' | 'topic' | 'group', run),
      restore: fake.restoreDmModeViaDaemon,
    },
    {
      name: 'group reply',
      abortedCommand: '/reply-mode new-topic',
      skippedCommand: '/reply-mode chat',
      nextCommand: '/reply-mode topic',
      withMode: (mode: string, run: () => Promise<void>) =>
        withGroupSetting(session, 'Claude', 'reply', mode, run),
      restore: fake.restoreGroupModeWithUiFallback,
    },
  ])('skips the set of a queued $name attempt aborted behind an in-flight restore', async ({ abortedCommand, skippedCommand, nextCommand, withMode, restore }) => {
    const events: string[] = [];
    let rejectFirstSet!: (error: Error) => void;
    let finishFirstRestore!: () => void;
    fake.sendAndAwaitReply.mockImplementation(async (_page, _send, command: string) => {
      if (command === abortedCommand) {
        events.push('old-set');
        return new Promise((_resolve, reject) => { rejectFirstSet = reject; });
      }
      if (command === skippedCommand) events.push('skipped-set');
      else events.push('next-set');
      return [''] as any;
    });
    restore.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishFirstRestore = () => { events.push('old-restored'); resolve(); };
    }));

    // First attempt aborts while its daemon-side restore is still in flight.
    const firstSignal = new AbortController();
    const first = runWithScenarioLifecycle(firstSignal.signal, async () => {
      registerScenarioResource(async () => {
        rejectFirstSet(new Error('Target closed'));
      });
      await withMode(abortedCommand.slice('/reply-mode '.length), async () => {});
    }).catch((error) => error);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    firstSignal.abort(new Error('first attempt cancelled'));
    await first;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(restore).toHaveBeenCalledOnce();

    // A second attempt queues behind the restore, then is itself cancelled.
    const secondSignal = new AbortController();
    let secondInner!: Promise<void>;
    const secondRun = vi.fn(async () => { events.push('skipped-run'); });
    const second = runWithScenarioLifecycle(secondSignal.signal, async () => {
      secondInner = withMode(skippedCommand.slice('/reply-mode '.length), secondRun);
      await secondInner;
    }).catch((error) => error);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    secondSignal.abort(new Error('queued attempt cancelled'));
    await second;
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(events).toEqual(['old-set']);

    // Let the old restore finish: the cancelled waiter must not perform its set.
    finishFirstRestore();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await expect(secondInner).rejects.toThrow('queued attempt cancelled');
    expect(secondRun).not.toHaveBeenCalled();
    expect(events).toEqual(['old-set', 'old-restored']);

    // The gate tail is removed, so a later attempt on the same key proceeds.
    restore.mockImplementation(async () => { events.push('next-restored'); });
    await withMode(nextCommand.slice('/reply-mode '.length), async () => {
      events.push('next-run');
    });
    expect(events).toEqual(['old-set', 'old-restored', 'next-set', 'next-run', 'next-restored']);
  });
});
