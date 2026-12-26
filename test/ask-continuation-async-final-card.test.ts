/**
 * Regression: a host-attested Ask continuation is dispatched with
 * `asyncReturnSessionId`, so `deliverFinalOutput`'s async-HTTP branch used to
 * record the HTTP result and return before the unified reply card could take
 * the final answer. The card was admitted as `unified` (see
 * `isEligibleHumanTriggerReplyCardTurn`), yet stayed at `finalDelivered`
 * undefined forever.
 *
 * This drives the REAL `deliverFinalOutput` with the REAL turn-origin registry,
 * the durable async trigger store and the real `TurnReplyCardStore`, and asserts
 * both sides of the contract: the HTTP result is `completed`, AND the card has
 * `finalDelivered === true` with `finalText` set to the final answer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mockReplyMessage = vi.fn(async () => 'om_card_msg_1');
const mockUpdateMessage = vi.fn(async () => ({}));
const mockGetMessageDetail = vi.fn(async () => ({ items: [] }));

vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: (...args: any[]) => mockGetMessageDetail(...args),
  updateMessage: (...args: any[]) => mockUpdateMessage(...args),
  replyMessage: (...args: any[]) => mockReplyMessage(...args),
  sendMessage: vi.fn(async () => 'om_sent'),
  uploadFile: vi.fn(async () => 'file_key'),
  uploadImage: vi.fn(async () => 'img_key'),
  addReaction: vi.fn(async () => 'reaction_id'),
  removeReaction: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => true),
  getChatInfo: vi.fn(async () => ({})),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
  MessageUpdateExpiredError: class MessageUpdateExpiredError extends Error {},
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{}'),
  buildSessionCard: vi.fn(() => '{}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  buildTurnFailedCard: vi.fn(() => '{}'),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

vi.mock('../src/im/lark/doc-comment.js', () => ({
  replyToDocComment: vi.fn(async () => {}),
  chunkCommentText: vi.fn((content: string) => [content]),
  unsubscribeDocFile: vi.fn(async () => {}),
  removeCommentReaction: vi.fn(async () => {}),
}));

let tempDir: string;

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    dashboard: { externalHost: 'localhost', port: 7891 },
    session: { get dataDir() { return tempDir; } },
    daemon: { backendType: 'tmux', cliId: 'claude-code' },
  },
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionTokenUsage: vi.fn(() => null),
  getSessionUsageWithContext: vi.fn(() => ({ snapshot: { context: null, tokens: null, turnTokens: null } })),
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));

vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(() => undefined),
  getOwnedSession: vi.fn(() => undefined),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  updateSessionPid: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  deleteFrozenCards: vi.fn(),
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/services/session-lifecycle-hooks.js', () => ({
  emitSessionLifecycleHook: vi.fn(() => true),
  emitSessionStateTransitionHook: vi.fn(() => true),
  setSessionLifecycleShutdown: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

import { initWorkerPool, __testOnly_deliverFinalOutput as deliverFinalOutput } from '../src/core/worker-pool.js';
import {
  __testOnly_resetTriggerTurns,
  rememberHumanReplyCardTriggerTurn,
  rememberVerifiedAskContinuationReplyCardTurn,
} from '../src/core/turn-origin.js';
import { replyCardModeFor, updateTurnReplyCard, type ReplyCardSender } from '../src/core/turn-reply-card.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import * as asyncTriggerStore from '../src/services/async-trigger-store.js';
import { __testOnly_resetBotRegistry, registerBot, type BotConfig } from '../src/bot-registry.js';
import type { DaemonSession } from '../src/core/types.js';

const APP = 'cli_ask_async_card';
const CHAT = 'oc_ask_async_chat';
const ROOT = 'om_ask_async_root';
const SESSION_ID = 'sess_ask_async';
const FINAL_TEXT = 'Continued answer after the verified human reply.';

function registerTestBot(overrides: Partial<BotConfig> = {}): void {
  __testOnly_resetBotRegistry();
  const state = registerBot({
    larkAppId: APP,
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    workingDir: '/tmp',
    replyCardMode: 'unified',
    ownerOpenId: 'ou_owner',
    allowedUsers: ['ou_owner'],
    ...overrides,
  });
  state.botOpenId = 'ou_bot';
  state.botName = 'TestBot';
}

function makeDs(): DaemonSession {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn();
  worker.pid = 42424;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return {
    session: {
      sessionId: SESSION_ID,
      rootMessageId: ROOT,
      chatId: CHAT,
      title: 'ask continuation',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
      scope: 'thread',
      cliId: 'claude-code',
      backendType: 'tmux',
      workerGeneration: 1,
    } as any,
    larkAppId: APP,
    chatId: CHAT,
    chatType: 'group',
    scope: 'thread',
    workingDir: '/tmp/ws',
    worker,
    workerGeneration: 1,
  } as any as DaemonSession;
}

/** Registration the daemon performs at admission for a host-attested Ask
 *  continuation (`trigger-session.ts`), through the REAL turn-origin registry. */
function registerVerifiedAskContinuationTurn(turnId: string): void {
  rememberHumanReplyCardTriggerTurn(turnId);
  rememberVerifiedAskContinuationReplyCardTurn(turnId);
}

function cardKey(turnId: string) {
  return { larkAppId: APP, sessionId: SESSION_ID, turnId };
}

/** The admission placeholder the daemon posts before the worker starts. */
async function publishStartCard(ds: DaemonSession, turnId: string): Promise<void> {
  const sender: ReplyCardSender = async (content, msgType, uuid, beforeWrite) => {
    await beforeWrite?.();
    return mockReplyMessage(ds.larkAppId, ROOT, content, msgType, true, uuid);
  };
  await updateTurnReplyCard(ds, turnId, { kind: 'start' }, sender);
  mockReplyMessage.mockClear();
}

function armAsyncTurn(ds: DaemonSession, turnId: string): void {
  asyncTriggerStore.recordPending(SESSION_ID, turnId, 1, APP);
  (ds as any).asyncTriggerResults = new Map([[turnId, { status: 'pending', createdAt: 1 }]]);
}

function finalMsg(turnId: string, content = FINAL_TEXT) {
  return {
    type: 'final_output',
    sessionId: SESSION_ID,
    turnId,
    lastUuid: `lu-${turnId}`,
    content,
  } as any;
}

/** Poll the real card store: HTTP persistence, card publication and the final
 *  ACK are separate observable edges of the shared final-delivery path. */
async function waitForCardFinal(turnId: string, timeoutMs = 3_000) {
  const store = new TurnReplyCardStore(tempDir);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const record = store.read(cardKey(turnId));
    if (record?.finalDelivered === true) return record;
    if (Date.now() > deadline) return record;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('verified Ask continuation async turn publishes its unified final card (#6266 review P2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tempDir = mkdtempSync(join(tmpdir(), 'ask-continuation-card-'));
    __testOnly_resetTriggerTurns();
    registerTestBot();
    mockReplyMessage.mockResolvedValue('om_card_msg_1');
    mockUpdateMessage.mockResolvedValue({});
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_card_msg_1'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
  });

  afterEach(() => {
    __testOnly_resetTriggerTurns();
    __testOnly_resetBotRegistry();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('settles the HTTP result as completed AND writes finalDelivered/finalText on the card', async () => {
    const turnId = 'trg_verified_ask_1';
    const ds = makeDs();
    registerVerifiedAskContinuationTurn(turnId);
    armAsyncTurn(ds, turnId);

    // The unified card is admitted for exactly this class of async turn.
    expect(replyCardModeFor(ds, turnId)).toBe('unified');
    await publishStartCard(ds, turnId);
    expect(new TurnReplyCardStore(tempDir).read(cardKey(turnId))?.mode).toBe('unified');

    const onComplete = vi.fn();
    deliverFinalOutput(ds, finalMsg(turnId), 'ask-card-test', 0, onComplete);

    // The shared final publisher ACKs after BOTH the durable HTTP result and
    // the unified card have settled, with the published card message id.
    const record = await waitForCardFinal(turnId);
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalledWith(true, 'om_card_msg_1'));
    expect((ds as any).asyncTriggerResults.get(turnId)).toMatchObject({
      status: 'completed', content: FINAL_TEXT,
    });
    expect(asyncTriggerStore.lookup(SESSION_ID, turnId)?.result).toMatchObject({
      status: 'completed', content: FINAL_TEXT,
    });

    // ...and the final answer really reaches the admitted unified card.
    expect(record?.finalDelivered).toBe(true);
    expect(record?.finalText).toBe(FINAL_TEXT);
    expect(record?.messageId).toBe('om_card_msg_1');
  });

  it('leaves an unverified ask-continuation async turn untouched (HTTP completed, no card write)', async () => {
    const turnId = 'trg_unverified_ask_1';
    const ds = makeDs();
    // Host-attested marker absent: only the human-trigger flag is present.
    rememberHumanReplyCardTriggerTurn(turnId);
    armAsyncTurn(ds, turnId);
    expect(replyCardModeFor(ds, turnId)).toBe('legacy');

    const onComplete = vi.fn();
    deliverFinalOutput(ds, finalMsg(turnId), 'ask-card-test', 0, onComplete);

    expect(onComplete).toHaveBeenCalledWith(true);
    expect((ds as any).asyncTriggerResults.get(turnId)).toMatchObject({
      status: 'completed', content: FINAL_TEXT,
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(new TurnReplyCardStore(tempDir).read(cardKey(turnId))).toBeUndefined();
    expect(mockReplyMessage).not.toHaveBeenCalled();
    expect(mockUpdateMessage).not.toHaveBeenCalled();
  });

  it('leaves an ordinary async HTTP turn untouched (HTTP completed, no card write)', async () => {
    const turnId = 'trg_ordinary_async_http_1';
    const ds = makeDs();
    armAsyncTurn(ds, turnId);

    const onComplete = vi.fn();
    deliverFinalOutput(ds, finalMsg(turnId), 'ask-card-test', 0, onComplete);

    expect(onComplete).toHaveBeenCalledWith(true);
    expect((ds as any).asyncTriggerResults.get(turnId)).toMatchObject({
      status: 'completed', content: FINAL_TEXT,
    });
    expect(asyncTriggerStore.lookup(SESSION_ID, turnId)?.result).toMatchObject({
      status: 'completed', content: FINAL_TEXT,
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(new TurnReplyCardStore(tempDir).read(cardKey(turnId))).toBeUndefined();
    expect(mockReplyMessage).not.toHaveBeenCalled();
    expect(mockUpdateMessage).not.toHaveBeenCalled();
  });
});
