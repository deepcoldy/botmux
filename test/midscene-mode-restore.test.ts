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
  waitForReplyLine: vi.fn(),
}));

vi.mock('./e2e-browser/helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/helpers.js')>()),
  openChat: vi.fn(async () => {}),
  openGroupChat: vi.fn(async () => {}),
  sendMentionMessage: vi.fn(async () => {}),
  clickDirectStartAfter: vi.fn(async () => true),
  openThreadForMessage: vi.fn(async () => {}),
  waitForReplyLine: fake.waitForReplyLine,
  typeThreadReply: vi.fn(async () => {}),
  sendAndAwaitReply: fake.sendAndAwaitReply,
}));

vi.mock('./e2e-browser/chat-lease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/chat-lease.js')>()),
  holdLeaseForPage: fake.holdLeaseForPage,
}));

vi.mock('./e2e-browser/feishu-session.js', () => ({
  runWithFeishuLane: (_lane: string, run: () => Promise<void>) => run(),
  openFeishuSession: vi.fn(async () => ({ page: {}, agent: {} })),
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
import { runFeishuScenario } from './e2e-browser/midscene-suite.js';

const session = { page: {}, agent: {} } as any;

beforeEach(() => {
  vi.clearAllMocks();
  fake.sendAndAwaitReply.mockReset().mockResolvedValue(['']);
  fake.readDmModeViaDaemon.mockResolvedValue('chat');
  fake.readGroupModeWithUiFallback.mockImplementation(async (_bot, _group, kind) =>
    kind === 'mention' ? 'always' : 'chat-topic');
  fake.restoreDmModeViaDaemon.mockResolvedValue(undefined);
  fake.restoreGroupModeWithUiFallback.mockResolvedValue(undefined);
});

describe('chat-mode baseline restoration', () => {
  it.each([
    ['reply', 'new-topic', 'mention', 'never'],
    ['mention', 'never', 'reply', 'new-topic'],
  ] as const)('keeps an aborted %s restore ahead of the next group setting', async (first, mode, next, nextMode) => {
    const signal = new AbortController();
    let started!: () => void;
    const restoring = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    fake.restoreGroupModeWithUiFallback.mockImplementationOnce(() => new Promise<void>(resolve => {
      release = resolve;
      started();
    }));

    const previous = runWithScenarioLifecycle(signal.signal, () =>
      withGroupSetting(session, 'Claude', first, mode, async () => {}));
    await restoring;
    signal.abort(new Error('old page closed'));
    await expect(previous).rejects.toThrow('old page closed');

    const run = vi.fn(async () => {});
    const following = withGroupSetting(session, 'Claude', next, nextMode, run);
    // The DM lane stays independent while the old group restore is pending.
    await withDmMode(session, 'Claude', 'chat', async () => {});
    const beforeRelease = fake.sendAndAwaitReply.mock.calls.map(call => call[2]);
    release();
    await following;
    expect(beforeRelease).toEqual([`/${first}-mode ${mode}`, '/reply-mode chat']);
    expect(run).toHaveBeenCalledOnce();
    expect(fake.restoreGroupModeWithUiFallback.mock.calls.map(call => call[2])).toEqual([first, next]);
  });

  it('expires a queued operation without letting another caller bypass the active restore', async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      let started!: () => void;
      const restoring = new Promise<void>(resolve => { started = resolve; });
      fake.restoreGroupModeWithUiFallback.mockImplementationOnce(() => new Promise<void>(resolve => {
        release = resolve;
        started();
      }));
      const first = withGroupSetting(session, 'Claude', 'reply', 'new-topic', async () => {});
      await restoring;
      const expired = vi.fn(async () => {});
      let failure: unknown;
      const waiting = withGroupSetting(session, 'Claude', 'reply', 'chat', expired)
        .catch(error => { failure = error; });
      await vi.advanceTimersByTimeAsync(1_000);
      const earlyFailure = failure;
      await vi.advanceTimersByTimeAsync(60 * 60_000 - 1_000);
      const errorWhileBlocked = failure;
      const next = withGroupSetting(session, 'Claude', 'reply', 'chat-topic', async () => {});
      await vi.advanceTimersByTimeAsync(0);
      const setsWhileBlocked = fake.sendAndAwaitReply.mock.calls.length;
      release();
      await Promise.all([first, waiting, next]);

      expect(earlyFailure).toBeUndefined();
      expect(errorWhileBlocked).toBeInstanceOf(Error);
      expect(String(errorWhileBlocked)).toMatch(/timed out/i);
      expect(expired).not.toHaveBeenCalled();
      expect(setsWhileBlocked).toBe(1);
      expect(fake.sendAndAwaitReply.mock.calls.map(call => call[2])).toEqual([
        '/reply-mode new-topic', '/reply-mode chat-topic',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('restores nested new-topic before mention even when the real topic probe fails', async () => {
    const failure = new Error('reply did not arrive');
    fake.waitForReplyLine.mockRejectedValueOnce(failure);
    await expect(runFeishuScenario('group-mention-topic-claude')).rejects.toBe(failure);
    expect(fake.sendAndAwaitReply.mock.calls.map(call => call[2])).toEqual([
      '/mention-mode topic', '/close', '/reply-mode new-topic',
    ]);
    expect(fake.restoreGroupModeWithUiFallback.mock.calls.map(call => call.slice(2, 4))).toEqual([
      ['reply', 'chat-topic'], ['mention', 'always'],
    ]);
  });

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
    await new Promise<void>(resolve => setImmediate(resolve));
    firstSignal.abort(new Error('first attempt cancelled'));
    await first;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(restore).toHaveBeenCalledOnce();

    // A second attempt queues behind the restore, then is itself cancelled.
    const secondSignal = new AbortController();
    let secondInner!: Promise<void>;
    let cancellation: unknown;
    const secondRun = vi.fn(async () => { events.push('skipped-run'); });
    const second = runWithScenarioLifecycle(secondSignal.signal, async () => {
      secondInner = withMode(skippedCommand.slice('/reply-mode '.length), secondRun);
      secondInner.catch(error => { cancellation = error; });
      await secondInner;
    }).catch((error) => error);
    await new Promise<void>(resolve => setImmediate(resolve));
    secondSignal.abort(new Error('queued attempt cancelled'));
    await second;
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(events).toEqual(['old-set']);

    // The inner waiter itself must reject promptly, without letting the next
    // attempt run past the restore. The lifecycle promise alone races abort.
    const cancelledWhileWaiting = cancellation;
    restore.mockImplementation(async () => { events.push('next-restored'); });
    const next = withMode(nextCommand.slice('/reply-mode '.length), async () => {
      events.push('next-run');
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    finishFirstRestore();
    await next;
    await expect(secondInner).rejects.toThrow('queued attempt cancelled');
    expect(cancelledWhileWaiting).toBe(secondSignal.signal.reason);
    expect(secondRun).not.toHaveBeenCalled();
    expect(events).toEqual(['old-set', 'old-restored', 'next-set', 'next-run', 'next-restored']);
  });
});
