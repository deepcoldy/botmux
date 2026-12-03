/**
 * card-handler resume action receipt: distinguish "topic route reactivated"
 * from "CLI history restored".
 *
 * When the resumed session's adapter can only resume a precise cliSessionId
 * (copilot / kimi / cursor) and none was persisted, the receipt must say the
 * next message starts a FRESH session — not "会话已恢复", which would make the
 * user believe the old context is still there.
 *
 * Run: pnpm vitest run test/card-handler-resume-receipt.test.ts
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { activeSessionKey } from '../src/core/types.js';
import { t } from '../src/i18n/index.js';

const { continuePublishedStreamingCardPinChainMock, deleteMessageMock, scheduleCardPatchMock } = vi.hoisted(() => ({
  continuePublishedStreamingCardPinChainMock: vi.fn(),
  scheduleCardPatchMock: vi.fn((..._args: unknown[]) => true),
  deleteMessageMock: vi.fn(async () => {}),
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

// Only resumeSession is faked; the rest of session-manager stays real so the
// receipt path (locale, display name, delivery) exercises production code.
vi.mock('../src/core/session-manager.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/session-manager.js')>();
  return {
    ...actual,
    resumeSession: vi.fn(),
  };
});

vi.mock('../src/core/worker-pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/worker-pool.js')>();
  return {
    ...actual,
    continuePublishedStreamingCardPinChain: continuePublishedStreamingCardPinChainMock,
    scheduleCardPatch: scheduleCardPatchMock,
  };
});

vi.mock('../src/im/lark/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/im/lark/client.js')>();
  return { ...actual, deleteMessage: deleteMessageMock };
});

import { handleCardAction } from '../src/im/lark/card-handler.js';

const APP_ID = 'h1';
const ROOT_ID = 'om_root_resume';
const CHAT_ID = 'oc_1';
const OWNER = 'ou_owner';

function configureBot(overrides: Record<string, unknown> = {}): void {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-resume-receipt-'));
  const cfg = join(dir, 'bots.json');
  writeFileSync(cfg, JSON.stringify([{
    larkAppId: APP_ID,
    larkAppSecret: 's',
    cliId: 'copilot',
    lang: 'zh',
    allowedUsers: [OWNER],
    ...overrides,
  }], null, 2));
  process.env.BOTS_CONFIG = cfg;
  process.env.SESSION_DATA_DIR = dir;
}

function makeDs(cliId: string, cliSessionId?: string): DaemonSession {
  return {
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '',
    lastMessageAt: Date.now(),
    hasHistory: true,
    worker: null,
    workerPort: null,
    workerToken: null,
    workingDir: '/repo/real',
    session: {
      sessionId: 'sess-resume-1',
      cliId,
      ...(cliSessionId ? { cliSessionId } : {}),
      chatId: CHAT_ID,
      rootMessageId: ROOT_ID,
      title: 'task',
      status: 'active',
      createdAt: new Date().toISOString(),
      workingDir: '/repo/real',
    },
  } as DaemonSession;
}

function resumeAction(): any {
  return {
    operator: { open_id: OWNER },
    action: {
      value: { action: 'resume', root_id: ROOT_ID, session_id: 'sess-resume-1' },
    },
    context: { open_message_id: 'om_card' },
  };
}

async function fresh() {
  vi.resetModules();
  const sessionStore = await import('../src/services/session-store.js');
  sessionStore.init(APP_ID);
  const registry = await import('../src/bot-registry.js');
  const handler = await import('../src/im/lark/card-handler.js');
  const sessionManager = await import('../src/core/session-manager.js');
  const workerPool = await import('../src/core/worker-pool.js');
  registry.loadBotConfigs().forEach(c => registry.registerBot(c));
  return { handler, workerPool, resumeSession: sessionManager.resumeSession as unknown as ReturnType<typeof vi.fn> };
}

function activeDeps(ds: DaemonSession, sessionReply: ReturnType<typeof vi.fn>) {
  return {
    activeSessions: new Map([[activeSessionKey(ds), ds]]),
    sessionReply,
    lastRepoScan: new Map(),
  } as any;
}

beforeEach(() => {
  configureBot();
});

afterEach(() => {
  delete process.env.BOTS_CONFIG;
  vi.restoreAllMocks();
  continuePublishedStreamingCardPinChainMock.mockReset();
  scheduleCardPatchMock.mockClear();
  deleteMessageMock.mockClear();
});

describe('card-handler resume receipt', () => {
  // With streaming cards enabled, the resume flow reposts the live card FIRST (sessionReply with an
  // interactive card body) and then sends the "会话已恢复 / 新起干净会话" text
  // receipt from a background task. The tests use an exact receipt barrier,
  // rather than sleeping for a fire-and-forget task.
  function replyWithReceiptBarrier() {
    let receiptArrived!: () => void;
    const receipt = new Promise<void>(resolve => { receiptArrived = resolve; });
    const sessionReply = vi.fn(async (_rootId: string, content: string) => {
      if (!content.trimStart().startsWith('{')) receiptArrived();
      return 'om_reply';
    });
    return { sessionReply, receipt };
  }
  const textReceipt = (sessionReply: ReturnType<typeof vi.fn>): string => {
    const textCalls = sessionReply.mock.calls
      .map(c => String(c[1] ?? ''))
      .filter(body => !body.trimStart().startsWith('{')); // drop the card JSON repost
    return textCalls.join('\n');
  };
  const repostedCardCount = (sessionReply: ReturnType<typeof vi.fn>): number =>
    sessionReply.mock.calls.filter(c => String(c[1] ?? '').trimStart().startsWith('{')).length;

  const repostedCard = (sessionReply: ReturnType<typeof vi.fn>) => JSON.parse(
    String(sessionReply.mock.calls.find(c => String(c[1] ?? '').trimStart().startsWith('{'))?.[1]),
  );

  it.each(['traex', 'claude-code', 'copilot'])('%s resumes without claiming startup before the next message', async cliId => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs(cliId, 'native-resume-session');
    ds.currentTurnTitle = '/compact';
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCard(sessionReply).header.title.content).toContain(t('card.status.idle', undefined, 'zh'));
    expect(ds.worker).toBeNull();
    expect(ds.lastScreenStatus).toBeUndefined();
    for (const call of scheduleCardPatchMock.mock.calls) {
      expect(JSON.parse(String(call[1])).header.title.content).toContain(t('card.status.idle', undefined, 'zh'));
    }
  });

  it('does not resurrect a stale working state when the resumed worker is absent', async () => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('traex', 'native-resume-session');
    ds.lastScreenStatus = 'working';
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    const card = repostedCard(sessionReply);
    expect(card.header.title.content).toContain(t('card.status.idle', undefined, 'zh'));
    expect(JSON.stringify(card)).not.toContain('"action":"stop_turn"');
    expect(ds.lastScreenStatus).toBe('working');
  });

  it('preserves a persisted usage limit when the resumed worker is absent', async () => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('claude-code');
    ds.lastScreenStatus = 'limited';
    ds.usageLimit = { limited: true, kind: 'usage', retryAtMs: Date.now() + 3_600_000, retryReady: false };
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCard(sessionReply).header.title.content).toContain(t('card.status.limited', undefined, 'zh'));
  });

  it.each(['starting', 'working'] as const)('keeps a remote recovery worker at its live %s state', async status => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('remote-runner');
    ds.worker = { killed: false } as DaemonSession['worker'];
    ds.lastScreenStatus = status;
    mockedResume.mockResolvedValue({ ok: true, ds, recoveryPending: true });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCard(sessionReply).header.title.content).toContain(t(`card.status.${status}`, undefined, 'zh'));
  });

  it('copilot session without a cliSessionId: receipt says the next message starts a fresh session', async () => {
    configureBot({ suppressResumeSuccessNotice: true });
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('copilot');
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(mockedResume).toHaveBeenCalledWith('sess-resume-1', deps.activeSessions);
    // The live streaming card is reposted before the text receipt.
    expect(repostedCardCount(sessionReply)).toBe(1);
    const receiptText = textReceipt(sessionReply);
    expect(receiptText).toContain('话题路由已重新激活');
    expect(receiptText).toContain('新起干净会话');
    // Must NOT claim the history session is back.
    expect(receiptText).not.toContain('会话已恢复');
  });

  it('copilot session WITH a cliSessionId: normal "session resumed" receipt', async () => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('copilot', 'cli-sess-9');
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCardCount(sessionReply)).toBe(1);
    const receiptText = textReceipt(sessionReply);
    expect(receiptText).toContain('会话已恢复');
    expect(receiptText).not.toContain('新起干净会话');
  });

  it('claude-code session (always resumable via botmux sessionId): normal receipt', async () => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('claude-code');
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCardCount(sessionReply)).toBe(1);
    const receiptText = textReceipt(sessionReply);
    expect(receiptText).toContain('会话已恢复');
    expect(receiptText).not.toContain('新起干净会话');
  });

  it('commits, withdraws predecessor, and sends receipt without waiting for the detached Pin chain', async () => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('claude-code');
    ds.streamCardId = 'om_prior_stream';
    mockedResume.mockResolvedValue({ ok: true, ds });
    // A hung Pin API must not hold the resume publication boundary. The real
    // helper owns rejection handling and stale-Pin compensation; this seam
    // verifies card-handler never awaits that detached chain.
    continuePublishedStreamingCardPinChainMock.mockImplementation(() => new Promise<void>(() => {}));
    let releasePost!: (messageId: string) => void;
    let markReceipt!: () => void;
    let markPostStarted!: () => void;
    const postStarted = new Promise<void>(resolve => { markPostStarted = resolve; });
    const receiptDelivered = new Promise<void>(resolve => { markReceipt = resolve; });
    const sessionReply = vi.fn((_rootId: string, content: string) => {
      if (content.trimStart().startsWith('{')) {
        markPostStarted();
        return new Promise<string>(postResolve => { releasePost = postResolve; });
      }
      markReceipt();
      return Promise.resolve('om_receipt');
    });
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    const action = handler.handleCardAction(resumeAction(), deps, APP_ID);
    await postStarted;
    releasePost('om_fresh_stream');
    await action;
    await receiptDelivered;

    expect(continuePublishedStreamingCardPinChainMock).toHaveBeenCalledWith(ds, 'om_fresh_stream', ['om_prior_stream']);
    expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_card');
    expect(textReceipt(sessionReply)).toContain('会话已恢复');
  });

  it.each([
    ['registry absent', (pool: any, ds: DaemonSession) => pool.setActiveSessionsRegistry(undefined)],
    ['registry empty', (pool: any) => pool.setActiveSessionsRegistry(new Map())],
    ['registry displaced', (pool: any, ds: DaemonSession) => pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), { ...ds }]]))],
    ['route changed', (_pool: any, ds: DaemonSession) => { ds.session.rootMessageId = 'om_other_route'; }],
    ['retirement started', (_pool: any, ds: DaemonSession) => { ds.remoteCloseState = { phase: 'preparing', requestId: 'close-resume' } as any; }],
  ])('deletes a stale repost without Pin, predecessor delete, or receipt when %s', async (_name, invalidate) => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('claude-code');
    ds.streamCardId = 'om_prior_stream';
    mockedResume.mockResolvedValue({ ok: true, ds });
    let releasePost!: (messageId: string) => void;
    let markPostStarted!: () => void;
    let markStaleDelete!: () => void;
    const postStarted = new Promise<void>(resolve => { markPostStarted = resolve; });
    const staleDeleted = new Promise<void>(resolve => { markStaleDelete = resolve; });
    const sessionReply = vi.fn((_rootId: string, content: string) => {
      if (content.trimStart().startsWith('{')) {
        markPostStarted();
        return new Promise<string>(resolve => { releasePost = resolve; });
      }
      return Promise.resolve('om_receipt');
    });
    deleteMessageMock.mockImplementation(async (_appId, messageId) => {
      if (messageId === 'om_stale_repost') markStaleDelete();
    });
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await postStarted;
    invalidate(workerPool, ds);
    releasePost('om_stale_repost');
    await staleDeleted;

    expect(ds.streamCardId).toBe('om_prior_stream');
    expect(deleteMessageMock.mock.calls).toEqual([[APP_ID, 'om_stale_repost']]);
    expect(continuePublishedStreamingCardPinChainMock).not.toHaveBeenCalled();
    expect(textReceipt(sessionReply)).toBe('');
  });

  it('deletes a stale repost without follow-ups when Lark transport becomes disabled', async () => {
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('claude-code');
    ds.streamCardId = 'om_prior_stream';
    mockedResume.mockResolvedValue({ ok: true, ds });
    let releasePost!: (messageId: string) => void;
    let markPostStarted!: () => void;
    let markStaleDelete!: () => void;
    const postStarted = new Promise<void>(resolve => { markPostStarted = resolve; });
    const staleDeleted = new Promise<void>(resolve => { markStaleDelete = resolve; });
    const sessionReply = vi.fn((_rootId: string, content: string) => {
      if (content.trimStart().startsWith('{')) {
        markPostStarted();
        return new Promise<string>(resolve => { releasePost = resolve; });
      }
      return Promise.resolve('om_receipt');
    });
    deleteMessageMock.mockImplementation(async (_appId, messageId) => {
      if (messageId === 'om_stale_transport') markStaleDelete();
    });
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await postStarted;
    ds.chatId = 'http_async_resume_transport_lost';
    releasePost('om_stale_transport');
    await staleDeleted;

    expect(deleteMessageMock.mock.calls).toEqual([[APP_ID, 'om_stale_transport']]);
    expect(continuePublishedStreamingCardPinChainMock).not.toHaveBeenCalled();
    expect(textReceipt(sessionReply)).toBe('');
  });

  it('does not repost a live card when streaming cards are disabled for the bot', async () => {
    configureBot({ disableStreamingCard: true });
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('copilot', 'cli-sess-9');
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCardCount(sessionReply)).toBe(0);
    expect(textReceipt(sessionReply)).toContain('会话已恢复');
  });

  it('reports a remote provider start failure without reposting a live card', async () => {
    configureBot({ suppressResumeSuccessNotice: true });
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('remote-runner');
    mockedResume.mockResolvedValue({ ok: false, error: 'resume_start_failed' });
    const sessionReply = vi.fn(async () => 'om_reply');
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);

    expect(repostedCardCount(sessionReply)).toBe(0);
    expect(textReceipt(sessionReply)).toContain('恢复进程未能启动');
    expect(textReceipt(sessionReply)).toContain('仍保持关闭');
  });

  it('reports remote recovery as started until the provider becomes ready', async () => {
    configureBot({ disableStreamingCard: true, suppressResumeSuccessNotice: true });
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('remote-runner');
    mockedResume.mockResolvedValue({ ok: true, ds, recoveryPending: true });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCardCount(sessionReply)).toBe(0);
    expect(textReceipt(sessionReply)).toContain('远程恢复已启动');
    expect(textReceipt(sessionReply)).not.toContain('✅ 会话已恢复');
  });

  it('does not repost a live card when streaming cards are disabled for the chat', async () => {
    configureBot({ noCardChats: [CHAT_ID] });
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    const ds = makeDs('copilot', 'cli-sess-9');
    mockedResume.mockResolvedValue({ ok: true, ds });
    const { sessionReply, receipt: receiptDone } = replyWithReceiptBarrier();
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await receiptDone;

    expect(repostedCardCount(sessionReply)).toBe(0);
    expect(textReceipt(sessionReply)).toContain('会话已恢复');
  });

  it.each([false, true])('restores an opted-in session without text (cards disabled: %s)', async disableStreamingCard => {
    configureBot({ suppressResumeSuccessNotice: true, disableStreamingCard });
    const { handler, workerPool, resumeSession: mockedResume } = await fresh();
    // fresh() resets the module registry, so grab the same logger instance the
    // freshly imported card-handler uses; its terminal resume log marks the
    // fire-and-forget card-repost + receipt chain as settled.
    const { logger: testLogger } = await import('../src/utils/logger.js');
    const infoSpy = vi.spyOn(testLogger, 'info').mockImplementation(() => undefined);
    const ds = makeDs('copilot', 'native-session-id');
    mockedResume.mockResolvedValue({ ok: true, ds });
    const sessionReply = vi.fn(async () => 'om_reply');
    const deps = activeDeps(ds, sessionReply);
    workerPool.setActiveSessionsRegistry(deps.activeSessions);

    await handler.handleCardAction(resumeAction(), deps, APP_ID);
    await vi.waitFor(() => expect(deleteMessageMock).toHaveBeenCalledWith(APP_ID, 'om_card'));
    await vi.waitFor(() => expect(
      infoSpy.mock.calls.some(call => String(call[0] ?? '').includes('Resumed via card button')),
    ).toBe(true));

    // 静默路径没有文本回执，终态日志不得再带旧的「+ text」措辞（复审 R2 nit）。
    const resumeLogs = infoSpy.mock.calls
      .map(call => String(call[0] ?? ''))
      .filter(message => message.includes('Resumed via card button'));
    expect(resumeLogs.length).toBeGreaterThan(0);
    expect(resumeLogs.every(message => !message.includes('+ text'))).toBe(true);

    expect(repostedCardCount(sessionReply)).toBe(disableStreamingCard ? 0 : 1);
    expect(textReceipt(sessionReply)).toBe('');
  });
});
