import { beforeEach, describe, expect, it, vi } from 'vitest';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const fake = vi.hoisted(() => ({
  navigateToMessenger: vi.fn(),
  openChat: vi.fn(),
  openGroupChat: vi.fn(),
  waitForReplyLine: vi.fn(),
  typeChatMessage: vi.fn(),
  sendAndAwaitReply: vi.fn(),
  holdLeaseForPage: vi.fn(),
  localTestDaemonEnabled: vi.fn(),
  readDmModeViaDaemon: vi.fn(),
  restoreDmModeViaDaemon: vi.fn(),
  testBotLarkAppIds: vi.fn(),
  cleanup: vi.fn(),
}));

vi.mock('./e2e-browser/helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/helpers.js')>()),
  navigateToMessenger: fake.navigateToMessenger,
  openChat: fake.openChat,
  openGroupChat: fake.openGroupChat,
  waitForReplyLine: fake.waitForReplyLine,
  typeChatMessage: fake.typeChatMessage,
  sendAndAwaitReply: fake.sendAndAwaitReply,
}));

vi.mock('./e2e-browser/chat-lease.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/chat-lease.js')>()),
  holdLeaseForPage: fake.holdLeaseForPage,
}));

vi.mock('./e2e-browser/feishu-test-daemon.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/feishu-test-daemon.js')>()),
  localTestDaemonEnabled: fake.localTestDaemonEnabled,
  readDmModeViaDaemon: fake.readDmModeViaDaemon,
  restoreDmModeViaDaemon: fake.restoreDmModeViaDaemon,
  testBotLarkAppIds: fake.testBotLarkAppIds,
}));

vi.mock('./e2e-browser/e2e-group-cleanup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/e2e-group-cleanup.js')>()),
  cleanupE2ESessionGroups: fake.cleanup,
}));

import { dmGroupMode } from './e2e-browser/feishu-chat-modes.e2e.js';

function rig() {
  let groupOpenFailed = false;
  const link = {
    isVisible: vi.fn(async () => !groupOpenFailed),
    click: vi.fn(async () => {
      if (groupOpenFailed) throw new Error('group card unavailable');
    }),
  };
  const confirm = {
    last: () => confirm,
    isVisible: vi.fn(async () => true),
    click: vi.fn(async () => {}),
  };
  const page = {
    getByRole: vi.fn(() => ({ count: async () => 1, nth: () => link })),
    getByText: vi.fn(() => confirm),
    waitForTimeout: vi.fn(async () => {}),
  };
  const agent = {
    aiWaitFor: vi.fn(async () => {
      if (groupOpenFailed) throw new Error('group still unavailable');
    }),
    aiAct: vi.fn(async () => {}),
    aiAssert: vi.fn(async () => {}),
  };
  return {
    session: { page, agent } as any,
    link,
    failGroupOpen: () => { groupOpenFailed = true; },
  };
}

beforeEach(() => {
  for (const mock of Object.values(fake)) mock.mockReset();
  fake.navigateToMessenger.mockResolvedValue(undefined);
  fake.openChat.mockResolvedValue(undefined);
  fake.openGroupChat.mockResolvedValue(undefined);
  fake.waitForReplyLine.mockResolvedValue(undefined);
  fake.typeChatMessage.mockResolvedValue(undefined);
  fake.sendAndAwaitReply.mockResolvedValue(['ok']);
  fake.holdLeaseForPage.mockResolvedValue(undefined);
  fake.localTestDaemonEnabled.mockReturnValue(true);
  fake.readDmModeViaDaemon.mockResolvedValue('chat');
  fake.restoreDmModeViaDaemon.mockResolvedValue(undefined);
  fake.testBotLarkAppIds.mockReturnValue([]);
  fake.cleanup.mockResolvedValue({
    matched: 1, disbanded: 1, left: 0, remaining: 0, failed: 0, listFailures: 0, errors: [],
  });
});

describe('DM session-group reply recovery', () => {
  it('does not navigate when both ACK waits succeed immediately', async () => {
    const { session } = rig();
    await dmGroupMode(session, 'Codex');

    expect(fake.waitForReplyLine).toHaveBeenCalledTimes(2);
    expect(fake.navigateToMessenger).not.toHaveBeenCalled();
    expect(fake.typeChatMessage.mock.calls.map((call) => call[2])).toContain('/dismiss');
  });

  it('executes the default DM-then-original-group recovery at both ACK waits', async () => {
    const { session, link } = rig();
    const recoveries: Array<() => Promise<void>> = [];
    fake.waitForReplyLine.mockImplementation(async (_page: unknown, _line: unknown, opts: any) => {
      expect(opts.reopen).toBeTypeOf('function');
      recoveries.push(opts.reopen);
      await opts.reopen();
    });

    await dmGroupMode(session, 'Claude');

    expect(recoveries).toHaveLength(2);
    expect(fake.navigateToMessenger).toHaveBeenCalledTimes(2);
    // Initial group open plus one original-group link click per recovery.
    expect(link.click).toHaveBeenCalledTimes(3);
    expect(fake.openChat).toHaveBeenCalledTimes(3);

    const groupName = session.page.getByRole.mock.calls[0][1].name as string;
    expect(groupName).toMatch(/^e2e-sg-\d{13}$/);
    expect(session.page.getByRole.mock.calls.map((call) => call[1].name)).toEqual([
      groupName,
      groupName,
      groupName,
    ]);
    expect(fake.openGroupChat).toHaveBeenNthCalledWith(
      1,
      session.page,
      session.agent,
      groupName,
      { lease: false, timeoutMs: 90_000 },
    );

    const dmOrders = fake.navigateToMessenger.mock.invocationCallOrder;
    const groupOrders = link.click.mock.invocationCallOrder;
    expect(dmOrders[0]).toBeLessThan(groupOrders[1]);
    expect(groupOrders[1]).toBeLessThan(dmOrders[1]);
    expect(dmOrders[1]).toBeLessThan(groupOrders[2]);
  });

  it('waits for DM reopen to finish before opening the original group', async () => {
    const { session, link } = rig();
    const dmReopen = deferred();
    let openChatCalls = 0;
    fake.openChat.mockImplementation(() => {
      if (openChatCalls++ === 0) return Promise.resolve();
      return dmReopen.promise;
    });
    fake.waitForReplyLine.mockImplementation(async (_page: unknown, _line: unknown, opts: any) => {
      await opts.reopen();
    });

    const run = dmGroupMode(session, 'Claude');
    await vi.waitFor(() => expect(fake.openChat).toHaveBeenCalledTimes(2));
    // The initial group open is the only click before DM reopen completes.
    expect(link.click).toHaveBeenCalledTimes(1);

    dmReopen.resolve();
    await run;

    expect(fake.navigateToMessenger).toHaveBeenCalledTimes(2);
    expect(link.click).toHaveBeenCalledTimes(3);
  });

  it('skips typing /dismiss in the DM after recovery fails and uses exact-name OpenAPI cleanup', async () => {
    const { session, failGroupOpen } = rig();
    fake.navigateToMessenger.mockImplementation(async () => { failGroupOpen(); });
    fake.openGroupChat.mockImplementation(async () => {
      if (fake.navigateToMessenger.mock.calls.length > 0) throw new Error('cannot reopen original group');
    });
    fake.testBotLarkAppIds.mockReturnValue(['app-codex']);
    fake.waitForReplyLine.mockImplementation(async (_page: unknown, _line: unknown, opts: any) => {
      try {
        await opts.reopen();
      } catch {
        throw new Error('ACK missing after recovery');
      }
    });

    await expect(dmGroupMode(session, 'Codex')).rejects.toThrow('ACK missing after recovery');

    const groupName = session.page.getByRole.mock.calls[0][1].name as string;
    expect(groupName).toMatch(/^e2e-sg-\d{13}$/);
    expect(session.page.getByRole.mock.calls.map((call) => call[1].name)).toEqual([
      groupName,
      groupName,
    ]);
    expect(fake.openGroupChat.mock.calls.map((call) => call[2])).toEqual([groupName, groupName]);
    expect(fake.typeChatMessage.mock.calls.map((call) => call[2])).not.toContain('/dismiss');
    expect(fake.cleanup).toHaveBeenCalledWith(['app-codex'], expect.objectContaining({ exactName: groupName }));
  });
});
