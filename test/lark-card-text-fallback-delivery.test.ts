import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { config } from '../src/config.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';
import { __testOnly_resetLarkGate, executeWithLarkGate } from '../src/im/lark/api-gate.js';
import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';
import { TurnReplyCardStore, ReplyCardWithdrawnError } from '../src/services/turn-reply-card.js';
import { OncallGroupStore } from '../src/services/oncall-group-store.js';
import { FinalOutputHandoffStore } from '../src/services/final-output-handoff-store.js';
import { FinalOutputHandoffHost, FinalOutputRejectedError } from '../src/services/final-output-handoff-host.js';
import { finalOutputSnapshot } from '../src/services/final-output-handoff.js';
import { OutputDeliveryJournal, nativeFinalPublicationContent } from '../src/services/output-delivery-journal.js';
import { OutputDeliveryCoordinator } from '../src/services/output-delivery-coordinator.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { __testOnly_closeSkillFeedbackStores, getSkillFeedbackStore } from '../src/services/skill-feedback-store.js';

const updateMessageMock = vi.fn(async () => {});
const uploadFileMock = vi.fn(async () => 'file_overflow_key');
const uploadImageMock = vi.fn(async () => 'img_v3_uploaded');
const replyToDocCommentMock = vi.fn(async () => {});

vi.mock('../src/im/lark/client.js', () => ({
  getMessageDetail: vi.fn(async () => ({ items: [{ message_id: 'om_root', deleted: false }] })),
  updateMessage: (...args: any[]) => updateMessageMock(...args),
  uploadFile: (...args: any[]) => uploadFileMock(...args),
  uploadImage: (...args: any[]) => uploadImageMock(...args),
  addReaction: vi.fn(async () => 'reaction_id'),
  resolveAllowedUsersWithMap: vi.fn(async (_appId: string, entries: string[]) => ({
    resolved: entries,
    map: new Map(entries.map(e => [e, e])),
    entryStatus: new Map(entries.map(e => [e, 'resolved' as const])),
  })),
  removeReaction: vi.fn(async () => {}),
  sendUserMessage: vi.fn(async () => {}),
  deleteMessage: vi.fn(async () => {}),
  getChatInfo: vi.fn(),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  },
  MessageUpdateExpiredError: class MessageUpdateExpiredError extends Error {
    constructor(id: string) { super(`expired: ${id}`); this.name = 'MessageUpdateExpiredError'; }
  },
}));

vi.mock('../src/im/lark/doc-comment.js', () => ({
  replyToDocComment: (...args: any[]) => replyToDocCommentMock(...args),
  chunkCommentText: vi.fn((content: string) => [content]),
  unsubscribeDocFile: vi.fn(async () => {}),
  addCommentReactionChecked: vi.fn(async () => ({ ok: true, identity: 'tenant' as const })),
  removeCommentReaction: vi.fn(async () => {}),
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{}'),
  buildSessionCard: vi.fn(() => '{}'),
  buildTuiPromptCard: vi.fn(() => '{}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{}'),
  buildTurnFailedCard: vi.fn(() => '{}'),
  getCliDisplayName: vi.fn(() => 'Claude'),
}));

const botConfigState = vi.hoisted(() => ({
  replyCardMode: 'legacy' as 'legacy' | 'unified',
  hideLocalAddresses: false,
  promptInjection: undefined as 'none' | undefined,
  oncallGroup: undefined as any,
}));

vi.mock('../src/bot-registry.js', () => ({
  normalizeCostDisplay: () => 'off',
  resolveCostDisplay: () => 'off',
  DEFAULT_COST_DISPLAY: 'off',
  getBot: vi.fn((appId?: string) => ({
    config: {
      larkAppId: appId ?? 'cli_test',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      replyCardMode: botConfigState.replyCardMode,
      oncallGroup: (botConfigState as any).oncallGroup,
      hideLocalAddresses: botConfigState.hideLocalAddresses,
      ...(botConfigState.promptInjection ? { promptInjection: botConfigState.promptInjection } : {}),
    },
    resolvedAllowedUsers: [],
    botOpenId: 'ou_self_bot_000001',
    botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => undefined),
  resolveBrandLabel: vi.fn(() => undefined),
  getOwnerOpenId: vi.fn(() => undefined),
  resolveUsageDisplay: vi.fn(() => 'footer'),
  normalizeUsageDisplay: vi.fn(() => 'footer'),
  resolveShowUsageQuota: vi.fn(() => true),
  resolveReplyDelivery: vi.fn(() => 'send'),
}));

vi.mock('../src/config.js', async () => {
  const { mkdtempSync: mkTmp } = await import('node:fs');
  const { tmpdir: osTmp } = await import('node:os');
  const { join: pathJoin } = await import('node:path');
  return {
    config: {
      web: { externalHost: 'localhost' },
      dashboard: { externalHost: 'localhost', port: 7891 },
      session: { dataDir: mkTmp(pathJoin(osTmp(), 'card-text-fallback-delivery-')) },
      daemon: { backendType: 'tmux', cliId: 'claude-code' },
    },
  };
});

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionTokenUsage: vi.fn(() => null),
  getSessionUsageWithContext: vi.fn(() => ({ snapshot: { context: null, tokens: null, turnTokens: null } })),
  getSessionUsageSnapshot: vi.fn(() => ({
    context: { usedTokens: 1_000, windowTokens: 100_000, percentUsed: 1 },
    tokens: { in: 500, out: 100 },
  })),
}));

vi.mock('../src/services/session-store.js', () => ({
  getSession: vi.fn(() => undefined),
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

import {
  initWorkerPool,
  __testOnly_resetOrdinaryImDeliveries,
  __testOnly_deliverFinalOutput as deliverFinalOutput,
  __testOnly_deliverFinalOutputWithOutputControl as deliverFinalOutputWithOutputControl,
  __testOnly_deliverDirectFinalOutputWithJournal as deliverDirectFinalOutputWithJournal,
  __testOnly_deliverReadonlyTaskContinuationPending as deliverReadonlyTaskContinuationPending,
} from '../src/core/worker-pool.js';
import { updateTurnReplyCard } from '../src/core/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import type { DaemonSession } from '../src/core/types.js';
import type { WorkerToDaemon } from '../src/types.js';

let turnCounter = 0;

/** Yield both JS microtasks and real libuv I/O turns (never faked by Vitest or
 *  Bun fake timers) so async `withFileLock` / `fsp` calls settle before the
 *  next fake-clock tick. */
async function flushAsyncWork(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    await fsp.access(config.session.dataDir).catch(() => {});
    await Promise.resolve();
  }
}

async function pumpUntilSettled<T>(
  promise: Promise<T>,
  options: { stepMs?: number; maxSteps?: number } = {},
): Promise<T> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  const stepMs = options.stepMs ?? 1_000;
  const getTimerCount = typeof (vi as { getTimerCount?: () => number }).getTimerCount === 'function'
    ? () => (vi as { getTimerCount: () => number }).getTimerCount()
    : undefined;
  let virtualSteps = 0;
  for (let iter = 0; iter < 5_000 && !done; iter++) {
    await Promise.race([promise, flushAsyncWork(6)]);
    if (done) break;
    if (!getTimerCount || getTimerCount() > 0) {
      await vi.advanceTimersByTimeAsync(stepMs);
      virtualSteps += 1;
    }
  }
  if (!done) {
    throw new Error(`pumpUntilSettled did not settle (virtualSteps=${virtualSteps}, timers=${getTimerCount?.() ?? 'unknown'})`);
  }
  return promise;
}

function makeDs(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<DaemonSession['session']> } = {}): DaemonSession {
  const fakeWorker = new EventEmitter() as any;
  fakeWorker.killed = false;
  fakeWorker.send = vi.fn();
  fakeWorker.kill = vi.fn();
  fakeWorker.pid = 42424;
  fakeWorker.stdout = new EventEmitter();
  fakeWorker.stderr = new EventEmitter();
  const { sessionOverrides, ...rest } = overrides;
  return {
    session: {
      sessionId: 'sid-fallback-1',
      rootMessageId: 'om_root_topic',
      chatId: 'oc_group_chat',
      title: 'fixture',
      status: 'active',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      pid: null,
      chatType: 'group',
      scope: 'thread',
      cliId: 'claude-code',
      ...sessionOverrides,
    } as any,
    larkAppId: 'cli_test',
    chatId: 'oc_group_chat',
    chatType: 'group',
    scope: 'thread',
    workingDir: '/custom/workspace',
    worker: fakeWorker,
    ...rest,
  } as DaemonSession;
}

function makeFinalMsg(overrides: Partial<Extract<WorkerToDaemon, { type: 'final_output' }>> = {}): Extract<WorkerToDaemon, { type: 'final_output' }> {
  const n = ++turnCounter;
  return {
    type: 'final_output',
    sessionId: 'sid-fallback-1',
    turnId: `om_turn_${n}`,
    lastUuid: `lu-${n}`,
    content: 'All checks passed.',
    ...overrides,
  };
}

/** Drive fake timers until `deliverFinalOutput` invokes its completion callback,
 *  flushing real libuv I/O + microtasks between fake timer steps. */
async function deliverAndWait(
  invoke: (onComplete: (owned: boolean, messageId?: string) => void) => void,
  options: { stepMs?: number; maxSteps?: number } = {},
): Promise<{ owned: boolean; messageId?: string }> {
  const settled = new Promise<{ owned: boolean; messageId?: string }>(resolve => {
    invoke((owned, messageId) => resolve({ owned, messageId }));
  });
  return pumpUntilSettled(settled, options);
}

async function drivePromise<T>(promise: Promise<T>, maxSteps = 120): Promise<T> {
  let done = false;
  void promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < maxSteps && !done; i++) {
    await vi.advanceTimersByTimeAsync(1_000);
    await flushAsyncWork(1_000);
  }
  return promise;
}

describe('deliverFinalOutput: 230099 card rejection -> in-place safe plain-text fallback', () => {
  const rootDataDir = config.session.dataDir;
  let restoreHideLocalAddresses: (() => void) | undefined;

  beforeAll(() => {
    restoreHideLocalAddresses = setHideLocalAddressesResolver(() => botConfigState.hideLocalAddresses);
  });

  beforeEach(async () => {
    await __testOnly_closeSkillFeedbackStores();
    vi.useFakeTimers();
    botConfigState.replyCardMode = 'legacy';
    botConfigState.hideLocalAddresses = false;
    botConfigState.promptInjection = undefined;
    (botConfigState as any).oncallGroup = undefined;
    updateMessageMock.mockReset().mockResolvedValue(undefined);
    uploadFileMock.mockReset().mockResolvedValue('file_overflow_key');
    uploadImageMock.mockReset().mockResolvedValue('img_v3_uploaded');
    replyToDocCommentMock.mockReset().mockResolvedValue(undefined);
    __testOnly_resetLarkGate();
    rmSync(rootDataDir, { recursive: true, force: true });
    mkdirSync(rootDataDir, { recursive: true, mode: 0o700 });
    await getSkillFeedbackStore(rootDataDir);
  });

  afterEach(async () => {
    __testOnly_resetOrdinaryImDeliveries();
    vi.useRealTimers();
    __testOnly_resetLarkGate();
    await __testOnly_closeSkillFeedbackStores();
  });

  afterAll(async () => {
    restoreHideLocalAddresses?.();
    await __testOnly_closeSkillFeedbackStores();
    rmSync(rootDataDir, { recursive: true, force: true });
  });

  it.each([
    { label: 'thread target', target: { mode: 'thread' as const, rootMessageId: 'om_orig_thread' } },
    { label: 'quote target', target: { mode: 'quote' as const, rootMessageId: 'om_orig_quote' } },
    { label: 'plain chat target', target: { mode: 'plain' as const, chatId: 'oc_group_chat' } },
  ])('preserves $label and delivers answer as plain text with stable distinct UUID on 230099', async ({ target }) => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'Failed to create card content, ErrCode: 11310' } } })
      .mockResolvedValueOnce('om_plain_ok');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const turnId = `om_target_${++turnCounter}`;
    const ds = makeDs({
      scope: target.mode === 'plain' ? 'chat' : 'thread',
      sessionOverrides: {
        scope: target.mode === 'plain' ? 'chat' : 'thread',
        ownerOpenId: 'ou_human_owner_001',
        turnReplyContexts: {
          [turnId]: {
            target,
            requesterOpenId: 'ou_human_owner_001',
            requesterIsBot: false,
            replyTargetSenderOpenId: 'ou_human_owner_001',
            replyTargetSenderIsBot: false,
          } as any,
        },
      },
    });
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(
        ds,
        makeFinalMsg({ turnId, content: 'Result ready: <at user_id="all">所有人</at> and <at user_id="ou_outsider_9999">Outsider</at>' }),
        't',
        0,
        onComplete,
        () => true,
        target,
      );
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_plain_ok' });
    expect(sessionReply).toHaveBeenCalledTimes(2);
    const [cardCall, textCall] = sessionReply.mock.calls;
    expect(cardCall[2]).toBe('interactive');
    expect(textCall[2]).toBe('text');
    expect(textCall[5].replyTarget).toEqual(target);
    expect(textCall[5].uuid).toMatch(/^cf_[0-9a-f]{46}$/);
    expect(textCall[5].uuid).not.toBe(cardCall[5].uuid);
    // Trusted host requester is mentioned; model-authored <at> tags are neutralized.
    expect(String(textCall[1]).startsWith('<at user_id="ou_human_owner_001"></at> ')).toBe(true);
    const body = String(textCall[1]).slice(String(textCall[1]).indexOf('Result ready:'));
    expect(body).not.toMatch(/<at\b/i);
    expect(body).toContain('所有人');
    expect(ds.agentAttention).not.toMatchObject({ kind: 'blocked' });
  });

  it('keeps image-free interactive card when 230099/200570 succeeds after image strip (no unnecessary plain-text downgrade)', async () => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce(new Error('Failed to reply message: ErrCode: 200570; card contains invalid image keys (code: 230099)'))
      .mockResolvedValueOnce('om_image_free_card');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs();
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ content: 'Report ![Diagram](img_v3_bad_key)' }), 't', 0, onComplete);
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_image_free_card' });
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[0][2]).toBe('interactive');
    expect(sessionReply.mock.calls[1][2]).toBe('interactive');
    expect(sessionReply.mock.calls[1][1]).toContain('[Image omitted]');
    expect(sessionReply.mock.calls[1][1]).not.toContain('![Diagram]');
  });

  it('omits mentions on 230099/100290 invalid user resource and preserves zero-prompt HTTP report fallback', async () => {
    const onZeroPromptFinal = vi.fn(async () => {});
    const sessionReply = vi.fn()
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'ErrCode: 100290; invalid user resource' } } })
      .mockResolvedValueOnce('om_mentionless_plain');
    initWorkerPool({ sessionReply, onZeroPromptFinal, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const turnId = `om_zp_${++turnCounter}`;
    const ds = makeDs({
      sessionOverrides: {
        promptInjection: 'none',
        turnReplyContexts: {
          [turnId]: {
            target: { mode: 'thread', rootMessageId: 'om_root_topic' },
            requesterOpenId: 'ou_invalid_bot_12345',
            requesterIsBot: true,
          } as any,
        },
      },
    });
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(
        ds,
        makeFinalMsg({ turnId, content: 'Dispatch result ready.' }),
        't',
        0,
        onComplete,
        () => true,
        { mode: 'thread', rootMessageId: 'om_root_topic' },
        undefined,
        { openId: 'ou_invalid_bot_12345', isBot: true },
      );
    });
    await flushAsyncWork();

    expect(outcome).toEqual({ owned: true, messageId: 'om_mentionless_plain' });
    expect(sessionReply).toHaveBeenCalledTimes(2);
    const textCall = sessionReply.mock.calls[1];
    expect(textCall[2]).toBe('text');
    expect(textCall[1]).toBe('Dispatch result ready.');
    expect(textCall[1]).not.toContain('<at');
    expect(textCall[5].uuid).toMatch(/^cm_[0-9a-f]{46}$/);
    // Because the bot wake @ was omitted, HTTP report still fires to return the result.
    expect(onZeroPromptFinal).toHaveBeenCalledTimes(1);
  });

  it('retries once without mentions using cm_ UUID when unlabelled 230099 text fallback hits 99992361', async () => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card build failed' } } })
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 99992361, msg: 'open_id cross app' } } })
      .mockResolvedValueOnce('om_mentionless_ok');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const turnId = `om_xapp_${++turnCounter}`;
    const ds = makeDs({
      sessionOverrides: {
        ownerOpenId: 'ou_cross_app_human_1',
        turnReplyContexts: {
          [turnId]: {
            target: { mode: 'thread', rootMessageId: 'om_root_topic' },
            requesterOpenId: 'ou_cross_app_human_1',
            requesterIsBot: false,
          } as any,
        },
      },
    });
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ turnId, content: 'Cross-app mention answer.' }), 't', 0, onComplete);
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_mentionless_ok' });
    expect(sessionReply).toHaveBeenCalledTimes(3);
    expect(sessionReply.mock.calls[1][2]).toBe('text');
    expect(sessionReply.mock.calls[1][1]).toContain('<at user_id="ou_cross_app_human_1"></at>');
    expect(sessionReply.mock.calls[1][5].uuid).toMatch(/^cf_/);
    expect(sessionReply.mock.calls[2][2]).toBe('text');
    expect(sessionReply.mock.calls[2][1]).toBe('Cross-app mention answer.');
    expect(sessionReply.mock.calls[2][5].uuid).toMatch(/^cm_/);
    expect(sessionReply.mock.calls[2][5].uuid).not.toBe(sessionReply.mock.calls[1][5].uuid);
  });

  it('preserves local-address scrubbing and content-audit redaction on the plain-text fallback', async () => {
    botConfigState.hideLocalAddresses = true;
    const sessionReply = vi.fn()
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card rejected' } } })
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230028, msg: 'contain sensitive data: EMAIL_ADDRESS' } } })
      .mockResolvedValueOnce('om_redacted_plain');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/custom/workspace', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs({ workingDir: '/custom/workspace' });
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(
        ds,
        makeFinalMsg({ content: 'See /custom/workspace/src/app.ts and http://localhost:3000/debug contact alice@example.com' }),
        't',
        0,
        onComplete,
      );
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_redacted_plain' });
    expect(sessionReply).toHaveBeenCalledTimes(3);
    const firstText = String(sessionReply.mock.calls[1][1]);
    expect(firstText).not.toContain('/custom/workspace/');
    expect(firstText).not.toContain('localhost:3000');
    expect(firstText).toContain('src/app.ts');
    const redactedText = String(sessionReply.mock.calls[2][1]);
    expect(redactedText).not.toContain('alice@example.com');
    expect(redactedText).toContain('example.com');
    expect(sessionReply.mock.calls[2][5].uuid).toBe(sessionReply.mock.calls[1][5].uuid);
  });

  it.each([
    ['timeout', { isAxiosError: true, code: 'ETIMEDOUT', message: 'timeout' }],
    ['rate limit 429', { isAxiosError: true, response: { status: 429, data: { code: 99991400, msg: 'rate limit' } } }],
    ['permission 99991672', { response: { status: 400, data: { code: 99991672, msg: 'Access denied' } } }],
    ['server 503', { isAxiosError: true, response: { status: 503, data: { msg: 'unavailable' } } }],
  ])('never downgrades %s to plain text — retries card with original card UUID', async (_label, err) => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce(err)
      .mockResolvedValueOnce('om_card_retry_ok');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs();
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ content: 'Keep card format.' }), 't', 0, onComplete);
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_card_retry_ok' });
    expect(sessionReply).toHaveBeenCalledTimes(2);
    expect(sessionReply.mock.calls[0][2]).toBe('interactive');
    expect(sessionReply.mock.calls[1][2]).toBe('interactive');
    expect(sessionReply.mock.calls[1][5].uuid).toBe(sessionReply.mock.calls[0][5].uuid);
  });

  it('does NOT fall back to plain text when 230099 followed a prior uncertain gate attempt', async () => {
    let gateAttempt = 0;
    const sessionReply = vi.fn(async () => {
      return executeWithLarkGate('cli_prior_gate_test', 'replyMessage', async () => {
        gateAttempt += 1;
        if (gateAttempt === 1) {
          throw { isAxiosError: true, response: { status: 500, data: { code: 2200, msg: 'internal' } } };
        }
        throw new LarkApiError('Failed to reply: card rejected (code: 230099)', 230099, 'card rejected');
      }, { retryMaxAttempts: 1 });
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs();
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ content: 'Uncertain prior attempt.' }), 't', 0, onComplete);
    }, { stepMs: 5_000, maxSteps: 16 });

    expect(outcome.owned).toBe(false);
    // Every attempt stayed interactive (no plain-text fallback or false rejection notice).
    expect(sessionReply.mock.calls.every(call => call[2] === 'interactive')).toBe(true);
  });

  it('still allows plain-text fallback when a definite 429 rate limit is followed by a clean 230099', async () => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 429, data: { code: 99991400, msg: 'rate limited' } } })
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card rejected' } } })
      .mockResolvedValueOnce('om_after_429_plain');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs();
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ content: 'Recovered after 429.' }), 't', 0, onComplete);
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_after_429_plain' });
    expect(sessionReply.mock.calls.map(c => c[2])).toEqual(['interactive', 'interactive', 'text']);
    expect(sessionReply.mock.calls[2][1]).toContain('Recovered after 429.');
  });

  it('never downgrades or permanently rejects HTTP 500 carrying 230099 under zero-retry gate', async () => {
    let call = 0;
    const sessionReply = vi.fn(async () => {
      call += 1;
      return executeWithLarkGate('cli_zero_retry_500_delivery', 'replyMessage', async () => {
        if (call === 1) {
          throw { isAxiosError: true, response: { status: 500, data: { code: 230099, msg: 'internal' } } };
        }
        // Even if a later retry gets a clean 400/230099, the earlier 500 may already have committed.
        throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
      }, { retryMaxAttempts: 0 });
    });
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs();
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ content: 'Must not duplicate after 500+230099.' }), 't', 0, onComplete);
    }, { stepMs: 5_000, maxSteps: 16 });

    expect(outcome.owned).toBe(false);
    expect(sessionReply.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(sessionReply.mock.calls.every(c => c[2] === 'interactive')).toBe(true);
    const firstUuid = sessionReply.mock.calls[0][5].uuid;
    expect(sessionReply.mock.calls.every(c => c[5].uuid === firstUuid)).toBe(true);
    expect(ds.agentAttention).toBeUndefined();
  });

  it('treats HTTP 429 carrying 230099 as a retryable throttle (not immediate fallback or permanent rejection) and still falls back on a later clean 400/230099', async () => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 429, data: { code: 230099, msg: 'rate limited' } } })
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card rejected' } } })
      .mockResolvedValueOnce('om_after_429_230099_plain');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs();
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ content: 'Recovered cleanly after 429+230099.' }), 't', 0, onComplete);
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_after_429_230099_plain' });
    expect(sessionReply.mock.calls.map(c => c[2])).toEqual(['interactive', 'interactive', 'text']);
    expect(sessionReply.mock.calls[1][5].uuid).toBe(sessionReply.mock.calls[0][5].uuid);
    expect(sessionReply.mock.calls[2][1]).toContain('Recovered cleanly after 429+230099.');
  });

  it('records plain-text fallback delivery without attaching interactive feedback controls or effort target', async () => {
    const sessionReply = vi.fn()
      .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card rejected' } } })
      .mockResolvedValueOnce('om_plain_no_feedback');
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

    const ds = makeDs();
    const outcome = await deliverAndWait(onComplete => {
      deliverFinalOutput(ds, makeFinalMsg({ content: 'Plain answer without card buttons.' }), 't', 0, onComplete);
    });

    expect(outcome).toEqual({ owned: true, messageId: 'om_plain_no_feedback' });
    expect(ds.replyEffortTarget).toBeUndefined();
    const feedbackStore = await getSkillFeedbackStore(config.session.dataDir);
    const saved = await feedbackStore.findDeliveryByPlatformMessage('lark', 'cli_test', 'om_plain_no_feedback');
    expect(saved).toBeDefined();
    expect(saved?.feedbackPolicy).toBeUndefined();
    expect(saved?.baseCard).toBeUndefined();
  });

  describe('unified reply-card mode', () => {
    beforeEach(() => {
      botConfigState.replyCardMode = 'unified';
    });

    it('fails fast on initial card 230099 (1 card try, not 3), delivers plain text, and suppresses empty terminal card', async () => {
      const sessionReply = vi.fn()
        .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card rejected' } } })
        .mockResolvedValueOnce('om_unified_plain');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs({ sessionOverrides: { sessionId: 'sid-uni-new' } });
      const outcome = await deliverAndWait(onComplete => {
        deliverFinalOutput(ds, makeFinalMsg({ sessionId: 'sid-uni-new', turnId: 'om_uni_1', content: 'Unified new answer.' }), 't', 0, onComplete);
      });

      expect(outcome).toEqual({ owned: true, messageId: 'om_unified_plain' });
      // Only 1 interactive attempt + 1 plain-text fallback (no 3x unified retry delay).
      expect(sessionReply).toHaveBeenCalledTimes(2);
      expect(sessionReply.mock.calls[0][2]).toBe('interactive');
      expect(sessionReply.mock.calls[1][2]).toBe('text');
      expect(sessionReply.mock.calls[1][1]).toContain('Unified new answer.');

      const store = new TurnReplyCardStore(config.session.dataDir);
      const key = { larkAppId: 'cli_test', sessionId: 'sid-uni-new', turnId: 'om_uni_1' };
      expect(store.read(key)).toMatchObject({ externalFinal: true });
      expect(store.read(key)?.pendingCreate).toBeUndefined();
      expect(store.read(key)?.finalCard).toBeUndefined();

      // Trailing turn_terminal must NOT create a stray empty card.
      const terminalSender = vi.fn(async () => 'om_stray');
      const terminal = await updateTurnReplyCard(ds, 'om_uni_1', { kind: 'terminal', phase: 'completed', durationMs: 400 }, terminalSender);
      expect(terminal?.delivered).toBe(false);
      expect(terminalSender).not.toHaveBeenCalled();
    });

    it('handles final PATCH 230099 on an existing working card: delivers plain text and lets terminal settle working card cleanly', async () => {
      const sessionReply = vi.fn(async (_root: string, _body: string, kind: string) =>
        kind === 'text' ? 'om_unified_patch_plain' : 'om_existing_working_card');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs({ sessionOverrides: { sessionId: 'sid-uni-patch' } });
      const started = await updateTurnReplyCard(ds, 'om_uni_2', { kind: 'start' }, (body, type, uuid) =>
        sessionReply('om_root_topic', body, type, 'cli_test', 'om_uni_2', { uuid }));
      expect(started?.messageId).toBe('om_existing_working_card');

      // Final PATCH is rejected by Lark with 230099.
      updateMessageMock.mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card component limit' } } });
      const outcome = await deliverAndWait(onComplete => {
        deliverFinalOutput(ds, makeFinalMsg({ sessionId: 'sid-uni-patch', turnId: 'om_uni_2', content: 'Final prose after working card.' }), 't', 0, onComplete);
      });

      expect(outcome).toEqual({ owned: true, messageId: 'om_unified_patch_plain' });
      // Only 1 failed PATCH (fail-fast, no 3x retry).
      expect(updateMessageMock).toHaveBeenCalledTimes(1);
      const textCall = sessionReply.mock.calls.at(-1)!;
      expect(textCall[2]).toBe('text');
      expect(textCall[1]).toContain('Final prose after working card.');

      // Now terminal PATCH succeeds on the existing working card without the rejected finalCard.
      updateMessageMock.mockResolvedValueOnce(undefined);
      const settled = await updateTurnReplyCard(ds, 'om_uni_2', { kind: 'terminal', phase: 'completed', durationMs: 900 },
        (body, type, uuid) => sessionReply('om_root_topic', body, type, 'cli_test', 'om_uni_2', { uuid }));
      expect(settled?.delivered).toBe(true);
      expect(settled?.messageId).toBe('om_existing_working_card');
      expect(updateMessageMock).toHaveBeenCalledTimes(2);
      const terminalCardBody = String((updateMessageMock.mock.calls[1] as any)[2]);
      expect(terminalCardBody).not.toContain('Final prose after working card.');
      expect(terminalCardBody).not.toContain('未生成最终回复');
    });

    it('sends a concise reply.md notice when unified overflow attachment already shipped before summary card 230099', async () => {
      const sessionReply = vi.fn(async (_root: string, _body: string, kind: string) => {
        if (kind === 'file') return 'om_overflow_file';
        if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'summary card rejected' } } };
        return 'om_overflow_notice_text';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs({ sessionOverrides: { sessionId: 'sid-uni-overflow' } });
      const longAnswer = 'Long section content.\n'.repeat(2_000);
      const outcome = await deliverAndWait(onComplete => {
        deliverFinalOutput(ds, makeFinalMsg({ sessionId: 'sid-uni-overflow', turnId: 'om_uni_overflow', content: longAnswer }), 't', 0, onComplete);
      });

      expect(outcome).toEqual({ owned: true, messageId: 'om_overflow_notice_text' });
      const kinds = sessionReply.mock.calls.map(c => c[2]);
      expect(kinds).toEqual(['file', 'interactive', 'text']);
      const textBody = String(sessionReply.mock.calls[2][1]);
      expect(textBody).toContain('reply.md');
      expect(textBody.length).toBeLessThan(300);
    });

    it('clears unified pending state and sets blocked attention when both card and fallback fail with 230099', async () => {
      const sessionReply = vi.fn(async (_root: string, body: string, kind: string) => {
        if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
        if (body.includes('Unrecoverable unified answer')) throw { response: { status: 400, data: { code: 230099, msg: 'text also rejected' } } };
        return 'om_unified_notice';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs({ sessionOverrides: { sessionId: 'sid-uni-unrec' } });
      const outcome = await deliverAndWait(onComplete => {
        deliverFinalOutput(ds, makeFinalMsg({ sessionId: 'sid-uni-unrec', turnId: 'om_uni_unrec', content: 'Unrecoverable unified answer.' }), 't', 0, onComplete);
      });

      expect(outcome).toEqual({ owned: true, messageId: undefined });
      expect(ds.agentAttention).toMatchObject({ kind: 'blocked' });
      expect(ds.agentAttention?.reason).toContain('230099');
      const store = new TurnReplyCardStore(config.session.dataDir);
      const saved = store.read({ larkAppId: 'cli_test', sessionId: 'sid-uni-unrec', turnId: 'om_uni_unrec' });
      expect(saved?.pendingCreate).toBeUndefined();
      expect(saved?.finalCard).toBeUndefined();
      expect(saved?.externalFinal).toBeFalsy();
    });

    it('preserves uncertainty when unified internal retry sees timeout followed by clean 230099 (default config)', async () => {
      let call = 0;
      const sessionReply = vi.fn(async () => {
        call += 1;
        if (call === 1) {
          throw { isAxiosError: true, code: 'ETIMEDOUT', message: 'timeout of 10000ms exceeded' };
        }
        throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs({ sessionOverrides: { sessionId: 'sid-uni-timeout-230099' } });
      const outcome = await deliverAndWait(onComplete => {
        deliverFinalOutput(ds, makeFinalMsg({ sessionId: 'sid-uni-timeout-230099', turnId: 'om_uni_to', content: 'Must not downgrade after unified timeout.' }), 't', 0, onComplete);
      }, { stepMs: 2_500, maxSteps: 30 });

      expect(outcome.owned).toBe(false);
      expect(sessionReply.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(sessionReply.mock.calls.every(c => c[2] === 'interactive')).toBe(true);
      const firstUuid = sessionReply.mock.calls[0][5].uuid;
      expect(sessionReply.mock.calls.every(c => c[5].uuid === firstUuid)).toBe(true);
      expect(ds.agentAttention).toBeUndefined();
    });

    it('still allows unified plain-text fallback when internal retry sees pure 429 followed by clean 230099', async () => {
      const sessionReply = vi.fn()
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 429, data: { code: 99991400, msg: 'rate limited' } } })
        .mockRejectedValueOnce({ response: { status: 400, data: { code: 230099, msg: 'card rejected' } } })
        .mockResolvedValueOnce('om_uni_after_429_plain');
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs({ sessionOverrides: { sessionId: 'sid-uni-429-230099' } });
      const outcome = await deliverAndWait(onComplete => {
        deliverFinalOutput(ds, makeFinalMsg({ sessionId: 'sid-uni-429-230099', turnId: 'om_uni_429', content: 'Unified answer after 429.' }), 't', 0, onComplete);
      }, { stepMs: 1_000, maxSteps: 12 });

      expect(outcome).toEqual({ owned: true, messageId: 'om_uni_after_429_plain' });
      expect(sessionReply.mock.calls.map(c => c[2])).toEqual(['interactive', 'interactive', 'text']);
      expect(sessionReply.mock.calls[2][1]).toContain('Unified answer after 429.');
    });

    it('does NOT send automatic bridge prose B as plain text when authoritative explicit final A was rejected with 230099', async () => {
      const store = new TurnReplyCardStore(config.session.dataDir);
      const key = { larkAppId: 'cli_test', sessionId: 'sid-uni-explicit', turnId: 'om_uni_exp' };
      await store.prepare(key, { mode: 'unified', chatId: 'oc_group_chat', rootId: 'om_root_topic' });
      await expect(store.update(key, {
        kind: 'final',
        text: 'Authoritative explicit final A.',
        card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'Authoritative explicit final A.' }] } }),
        source: 'explicit',
      }, {
        render: record => buildTurnReplyCard(record, { locale: 'zh', showProcess: true, canStop: false }),
        send: async () => { throw { response: { status: 400, data: { code: 230099, msg: 'explicit card rejected' } } }; },
        patch: async () => {},
        beforeEffect: () => {},
        isWithdrawn: () => false,
      })).rejects.toMatchObject({ response: { data: { code: 230099 } } });

      const sessionReply = vi.fn(async (_root: string, _body: string, kind: string) => {
        if (kind === 'interactive') {
          throw { response: { status: 400, data: { code: 230099, msg: 'explicit card still rejected' } } };
        }
        return 'om_notice_only';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs({ sessionOverrides: { sessionId: 'sid-uni-explicit' } });
      await deliverAndWait(onComplete => {
        deliverFinalOutput(
          ds,
          makeFinalMsg({ sessionId: 'sid-uni-explicit', turnId: 'om_uni_exp', content: 'Automatic bridge B must not replace A.' }),
          't',
          0,
          onComplete,
        );
      });

      const sentTexts = sessionReply.mock.calls.filter(c => c[2] === 'text').map(c => String(c[1]));
      expect(sentTexts.every(body => !body.includes('Automatic bridge B must not replace A.'))).toBe(true);
      const saved = store.read(key);
      expect(saved?.finalSource).toBe('explicit');
      expect(saved?.finalText).toBe('Authoritative explicit final A.');
    });
  });

  describe('adversarial probes: lost ACK, mid-flight intervention, crash recovery', () => {
    it('Probe 1 (lost ACK): retries ONLY plain text with the exact same UUID and never re-attempts card', async () => {
      let call = 0;
      const sessionReply = vi.fn(async (_root: string, _body: string, kind: string) => {
        call += 1;
        if (call === 1) {
          expect(kind).toBe('interactive');
          throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
        }
        if (call === 2) {
          expect(kind).toBe('text');
          throw { isAxiosError: true, code: 'ECONNRESET', message: 'socket hang up' };
        }
        // Even if Lark would now accept interactive cards, retry must send ONLY text with the same UUID.
        expect(kind).toBe('text');
        return 'om_deduped_text_1';
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs();
      const outcome = await deliverAndWait(onComplete => {
        deliverFinalOutput(ds, makeFinalMsg({ content: 'Answer surviving lost ACK.' }), 't', 0, onComplete);
      });

      expect(outcome).toEqual({ owned: true, messageId: 'om_deduped_text_1' });
      expect(sessionReply).toHaveBeenCalledTimes(3);
      expect(sessionReply.mock.calls.map(c => c[2])).toEqual(['interactive', 'text', 'text']);
      expect(sessionReply.mock.calls[2][5].uuid).toBe(sessionReply.mock.calls[1][5].uuid);
      expect(sessionReply.mock.calls[2][1]).toBe(sessionReply.mock.calls[1][1]);
    });

    it('Probe 2 (mid-flight human close / ownership loss): aborts plain-text fallback when closed during card 230099', async () => {
      let rejectCard!: (err: unknown) => void;
      const sessionReply = vi.fn((_root: string, _body: string, kind: string) => {
        if (kind === 'interactive') {
          return new Promise<string>((_res, rej) => { rejectCard = rej; });
        }
        return Promise.resolve('om_forbidden_text');
      });
      initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });

      const ds = makeDs();
      const settled = new Promise<boolean>(resolve => {
        deliverFinalOutput(ds, makeFinalMsg({ content: 'Must not send after close.' }), 't', 0, owned => resolve(owned));
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(sessionReply).toHaveBeenCalledTimes(1);

      // User closes session while the card request is in flight.
      ds.session.status = 'closed' as any;
      rejectCard({ response: { status: 400, data: { code: 230099, msg: 'card rejected' } } });
      await vi.advanceTimersByTimeAsync(100);
      await settled;

      // Zero plain-text fallback or notice messages sent after close, and no blocked attention on a closed session.
      expect(sessionReply).toHaveBeenCalledTimes(1);
      expect(ds.agentAttention).toBeUndefined();
    });

    it('Probe 3 (handoff crash recovery): replays frozen plain-text transport directly without re-trying card', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'handoff-fallback-crash-'));
      const prevDir = config.session.dataDir;
      (config.session as any).dataDir = dir;
      await getSkillFeedbackStore(dir);
      const store = new FinalOutputHandoffStore(dir, 'cli_test');
      try {
        const ds = makeDs({ sessionOverrides: { sessionId: 'sid-handoff-crash' } });
        const output = { sessionId: 'sid-handoff-crash', turnId: 'om_turn_hc', lastUuid: 'lu_hc', content: 'Handoff answer.' };
        const snap = finalOutputSnapshot('cli_test', output);
        store.accept(snap, { mode: 'thread', rootMessageId: 'om_root_topic' }, 'ou_actor_00001');

        const recordedCalls: Array<{ kind: string; uuid: string }> = [];
        const firstClaim = store.claim(snap.intentId)!;
        let alive = true;
        const crashDelivery = new Promise<void>(resolve => {
          const onFail = async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            recordedCalls.push({ kind, uuid: opts.uuid });
            if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
            alive = false;
            throw { isAxiosError: true, code: 'ECONNRESET', message: 'crash right after text post' };
          };
          initWorkerPool({ sessionReply: onFail, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
          deliverFinalOutput(
            ds,
            { type: 'final_output', ...output },
            'handoff-crash',
            0,
            () => resolve(),
            () => alive,
            firstClaim.target,
            undefined,
            undefined,
            { omitImages: true },
            {
              record: firstClaim,
              store,
              control: { owns: () => alive, beforeEffect: () => store.attempting(snap.intentId, firstClaim.claim!) },
              suppressed: false,
            },
          );
        });
        await vi.advanceTimersByTimeAsync(100);
        await crashDelivery;

        // Frozen transport on disk is now 'text' with cf_/cm_ UUID.
        const persisted = store.read(snap.intentId)!;
        expect(persisted.transport?.msgType).toBe('text');
        const frozenUuid = persisted.transport!.providerUuid;
        store.release(snap.intentId, firstClaim.claim!, Date.now());

        // Recovery run after restart: must replay ONLY 'text' with frozenUuid, never retry 'interactive'.
        recordedCalls.length = 0;
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            recordedCalls.push({ kind, uuid: opts.uuid });
            return 'om_handoff_recovered_text';
          },
          getSessionWorkingDir: () => '/tmp',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
        });
        const ledger = new TurnSendLedger(dir);
        const host = new FinalOutputHandoffHost(store, {
          available: () => 'ready',
          error: vi.fn(),
          knownReceipt: () => {
            const final = ledger.read({ larkAppId: 'cli_test', sessionId: output.sessionId, turnId: output.turnId })?.final;
            return final ? { messageId: final.messageId } : undefined;
          },
          deliver: (record, control) => {
            const context: any = { record, store, control, suppressed: false };
            return new Promise((resolve, reject) => deliverFinalOutput(
              ds,
              { type: 'final_output', ...output },
              'handoff-crash',
              0,
              (ok, id) => context.rejectedReason
                ? reject(new FinalOutputRejectedError(context.rejectedReason))
                : ok && id ? resolve({ messageId: id }) : reject(new Error('unconfirmed')),
              control.owns,
              record.target,
              undefined,
              undefined,
              { omitImages: true },
              context,
            ));
          },
        });
        await pumpUntilSettled(host.pump(), { stepMs: 100, maxSteps: 16 });

        expect(recordedCalls).toEqual([{ kind: 'text', uuid: frozenUuid }]);
        expect(store.read(snap.intentId)).toMatchObject({ state: 'delivered', messageId: 'om_handoff_recovered_text' });
        const recoveredFeedback = await (await getSkillFeedbackStore(dir))
          .findDeliveryByPlatformMessage('lark', 'cli_test', 'om_handoff_recovered_text');
        expect(recoveredFeedback?.feedbackPolicy).toBeUndefined();
        expect(recoveredFeedback?.baseCard).toBeUndefined();
      } finally {
        await __testOnly_closeSkillFeedbackStores();
        store.close();
        (config.session as any).dataDir = prevDir;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('Probe 4 (OutputDeliveryJournal crash recovery): replays frozen text transport without retrying card', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'output-journal-fallback-crash-'));
      const prevDir = config.session.dataDir;
      (config.session as any).dataDir = dir;
      await getSkillFeedbackStore(dir);
      const journal = new OutputDeliveryJournal(dir, 'cli_test');
      try {
        const ds = makeDs({ sessionOverrides: { sessionId: 'sid-journal-crash' } });
        const output = { sessionId: 'sid-journal-crash', turnId: 'om_turn_jc', lastUuid: 'lu_jc', content: 'Journal answer.' };
        const snap = outputSnapshot('cli_test', output);
        const record = journal.accept(snap, {
          kind: 'im',
          chatId: 'oc_group_chat',
          chatType: 'group',
          context: { target: { mode: 'thread', rootMessageId: 'om_root_topic' } },
        });
        const calls: Array<{ kind: string; uuid: string }> = [];
        const coordinator = new OutputDeliveryCoordinator(journal);

        // Run 1: card -> 230099, freezes text transport in journal, text throws lost ACK, process dies (owns=false).
        let run1Alive = true;
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            calls.push({ kind, uuid: opts.uuid });
            if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
            run1Alive = false;
            throw { isAxiosError: true, code: 'ECONNRESET', message: 'lost ack' };
          },
          getSessionWorkingDir: () => '/tmp',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
        });
        const run1 = coordinator.deliver(record, {
          owns: () => run1Alive,
          process: (rec, control) => {
            control.publicationUuid = 'bf_journal_primary_01';
            return new Promise(resolve => {
              deliverFinalOutput(
                ds,
                { type: 'final_output', ...output },
                'jc-1',
                0,
                (ok, messageId) => resolve(ok && messageId ? { status: 'delivered', messageId } : undefined),
                control.owns,
                rec.sink.kind === 'im' ? rec.sink.context.target : undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                control,
              );
            });
          },
          settled: vi.fn(),
          error: vi.fn(),
        });
        await vi.advanceTimersByTimeAsync(100);
        await run1;

        expect(calls.map(c => c.kind)).toEqual(['interactive', 'text']);
        const frozenTextUuid = calls[1].uuid;
        expect(journal.read(record.id)?.state).toBe('blocked');

        // Advance past the 5s block lease to simulate restart recovery.
        await vi.advanceTimersByTimeAsync(6_000);
        calls.length = 0;
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            calls.push({ kind, uuid: opts.uuid });
            return 'om_journal_recovered';
          },
          getSessionWorkingDir: () => '/tmp',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
        });
        const settled = vi.fn();
        const run2 = coordinator.deliver(journal.read(record.id)!, {
          owns: () => true,
          process: (rec, control) => {
            control.publicationUuid = 'bf_journal_primary_01';
            return new Promise(resolve => {
              deliverFinalOutput(
                ds,
                { type: 'final_output', ...output },
                'jc-2',
                0,
                (ok, messageId) => resolve(ok && messageId ? { status: 'delivered', messageId } : undefined),
                control.owns,
                rec.sink.kind === 'im' ? rec.sink.context.target : undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                control,
              );
            });
          },
          settled,
          error: vi.fn(),
        });
        await pumpUntilSettled(run2, { stepMs: 100, maxSteps: 16 });

        // Recovery MUST replay ONLY the frozen plain text with the exact UUID — never retry interactive card!
        expect(calls).toEqual([{ kind: 'text', uuid: frozenTextUuid }]);
        expect(settled).toHaveBeenCalledTimes(1);
        expect(journal.read(record.id)).toMatchObject({
          state: 'settled',
          receipt: { status: 'delivered', messageId: 'om_journal_recovered' },
        });
      } finally {
        await __testOnly_closeSkillFeedbackStores();
        journal.close();
        (config.session as any).dataDir = prevDir;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('Probe 5 (crash recovery reusing TurnSendLedger publication): forbids switching to plain text after prior interactive timeout', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'ledger-publication-reused-crash-'));
      const prevDir = config.session.dataDir;
      (config.session as any).dataDir = dir;
      const journal = new OutputDeliveryJournal(dir, 'cli_test');
      const ledger = new TurnSendLedger(dir);
      try {
        const ds = makeDs({ sessionOverrides: { sessionId: 'sid-ledger-crash' } });
        const output = { sessionId: 'sid-ledger-crash', turnId: 'om_turn_lc', lastUuid: 'lu_lc', content: 'Uncertain card before crash.' };
        const snap = outputSnapshot('cli_test', output);
        const record = journal.accept(snap, {
          kind: 'im',
          chatId: 'oc_group_chat',
          chatType: 'group',
          context: { target: { mode: 'thread', rootMessageId: 'om_root_topic' } },
        });
        const ledgerKey = { larkAppId: 'cli_test', sessionId: output.sessionId, turnId: output.turnId };
        const coordinator = new OutputDeliveryCoordinator(journal);

        // Run 1: interactive card times out and process dies; TurnSendLedger publication stays on disk.
        let run1Alive = true;
        const run1Calls: Array<{ kind: string; uuid: string }> = [];
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            run1Calls.push({ kind, uuid: opts.uuid });
            run1Alive = false;
            throw { isAxiosError: true, code: 'ETIMEDOUT', message: 'timeout before crash' };
          },
          getSessionWorkingDir: () => '/tmp',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
        });
        const run1 = coordinator.deliver(record, {
          owns: () => run1Alive,
          process: (rec, control) => deliverFinalOutputWithOutputControl(
            ds,
            { type: 'final_output', ...output },
            'lc-1',
            control,
            rec.sink.kind === 'im' ? rec.sink.context.target : undefined,
          ),
          settled: vi.fn(),
          error: vi.fn(),
        });
        await pumpUntilSettled(run1, { stepMs: 100, maxSteps: 16 });

        expect(run1Calls.map(c => c.kind)).toEqual(['interactive']);
        const persistedPub = ledger.read(ledgerKey)?.publication;
        expect(persistedPub).toBeDefined();
        expect(journal.read(record.id)?.state).toBe('blocked');

        // Advance past the block lease; Run 2 reuses the persisted publication and gets a clean 230099.
        await vi.advanceTimersByTimeAsync(6_000);
        const run2Calls: Array<{ kind: string; uuid: string }> = [];
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            run2Calls.push({ kind, uuid: opts.uuid });
            throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
          },
          getSessionWorkingDir: () => '/tmp',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
        });
        const settled = vi.fn();
        const run2 = coordinator.deliver(journal.read(record.id)!, {
          owns: () => true,
          process: (rec, control) => deliverFinalOutputWithOutputControl(
            ds,
            { type: 'final_output', ...output },
            'lc-2',
            control,
            rec.sink.kind === 'im' ? rec.sink.context.target : undefined,
          ),
          settled,
          error: vi.fn(),
        });
        await pumpUntilSettled(run2, { stepMs: 5_000, maxSteps: 16 });

        // Run 2 must NEVER switch to plain text or settle a different UUID while the prior card outcome is unknown.
        expect(run2Calls.length).toBeGreaterThanOrEqual(2);
        expect(run2Calls.every(c => c.kind === 'interactive')).toBe(true);
        expect(run2Calls.every(c => c.uuid === persistedPub!.providerUuid)).toBe(true);
        expect(settled).not.toHaveBeenCalled();
        expect(journal.read(record.id)?.state).toBe('blocked');
        expect(ledger.read(ledgerKey)?.final).toBeUndefined();
        expect(ledger.read(ledgerKey)?.publication?.providerUuid).toBe(persistedPub!.providerUuid);
      } finally {
        await __testOnly_closeSkillFeedbackStores();
        ledger.close();
        journal.close();
        (config.session as any).dataDir = prevDir;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('Probe 6 (deliverFinalOutputWithOutputControl crash recovery AFTER freezing text fallback): still replays frozen text and settles', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'ledger-frozen-text-crash-'));
      const prevDir = config.session.dataDir;
      (config.session as any).dataDir = dir;
      await getSkillFeedbackStore(dir);
      const journal = new OutputDeliveryJournal(dir, 'cli_test');
      const ledger = new TurnSendLedger(dir);
      try {
        const ds = makeDs({ sessionOverrides: { sessionId: 'sid-ledger-ft' } });
        const output = { sessionId: 'sid-ledger-ft', turnId: 'om_turn_lft', lastUuid: 'lu_lft', content: 'Frozen text surviving full control crash.' };
        const snap = outputSnapshot('cli_test', output);
        const record = journal.accept(snap, {
          kind: 'im',
          chatId: 'oc_group_chat',
          chatType: 'group',
          context: { target: { mode: 'thread', rootMessageId: 'om_root_topic' } },
        });
        const ledgerKey = { larkAppId: 'cli_test', sessionId: output.sessionId, turnId: output.turnId };
        const coordinator = new OutputDeliveryCoordinator(journal);

        // Run 1: interactive card gets clean 230099 -> freezes text fallback in journal -> text loses ACK & process crashes.
        let run1Alive = true;
        const calls: Array<{ kind: string; uuid: string }> = [];
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            calls.push({ kind, uuid: opts.uuid });
            if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
            run1Alive = false;
            throw { isAxiosError: true, code: 'ECONNRESET', message: 'lost ack on text' };
          },
          getSessionWorkingDir: () => '/tmp',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
        });
        const run1 = coordinator.deliver(record, {
          owns: () => run1Alive,
          process: (rec, control) => deliverFinalOutputWithOutputControl(
            ds,
            { type: 'final_output', ...output },
            'lft-1',
            control,
            rec.sink.kind === 'im' ? rec.sink.context.target : undefined,
          ),
          settled: vi.fn(),
          error: vi.fn(),
        });
        await pumpUntilSettled(run1, { stepMs: 100, maxSteps: 16 });

        expect(calls.map(c => c.kind)).toEqual(['interactive', 'text']);
        const frozenTextUuid = calls[1].uuid;
        expect(ledger.read(ledgerKey)?.publication).toBeDefined();

        // Run 2: recovers via deliverFinalOutputWithOutputControl; even with reusedPublication=true,
        // the already-frozen text transport is replayed directly with the exact same UUID and settles.
        await vi.advanceTimersByTimeAsync(6_000);
        calls.length = 0;
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            calls.push({ kind, uuid: opts.uuid });
            return 'om_lft_recovered';
          },
          getSessionWorkingDir: () => '/tmp',
          getActiveCount: () => 1,
          closeSession: vi.fn(),
        });
        const settled = vi.fn();
        const run2 = coordinator.deliver(journal.read(record.id)!, {
          owns: () => true,
          process: (rec, control) => deliverFinalOutputWithOutputControl(
            ds,
            { type: 'final_output', ...output },
            'lft-2',
            control,
            rec.sink.kind === 'im' ? rec.sink.context.target : undefined,
          ),
          settled,
          error: vi.fn(),
        });
        await pumpUntilSettled(run2, { stepMs: 100, maxSteps: 16 });

        expect(calls).toEqual([{ kind: 'text', uuid: frozenTextUuid }]);
        expect(settled).toHaveBeenCalledTimes(1);
        expect(ledger.read(ledgerKey)?.final?.messageId).toBe('om_lft_recovered');
        expect(journal.read(record.id)).toMatchObject({
          state: 'settled',
          receipt: { status: 'delivered', messageId: 'om_lft_recovered' },
        });
      } finally {
        await __testOnly_closeSkillFeedbackStores();
        ledger.close();
        journal.close();
        (config.session as any).dataDir = prevDir;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each(['legacy', 'unified'] as const)('direct %s restart keeps an earlier uncertain card out of text fallback', async mode => {
      botConfigState.replyCardMode = mode;
      const output = { sessionId: `sid-direct-restart-${mode}`, turnId: `om_direct_restart_${mode}`, lastUuid: `lu_direct_restart_${mode}`, content: 'Direct restart answer.' };
      const snapshot = outputSnapshot('cli_test', output);
      const sink = { kind: 'im' as const, chatId: 'oc_group_chat', chatType: 'group' as const, context: { target: { mode: 'thread' as const, rootMessageId: 'om_root_topic' } } };
      const committed: string[] = [];
      const firstJournal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
      let recoveryJournal: OutputDeliveryJournal | undefined;
      try {
        let alive = true;
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string) => {
            expect(kind).toBe('interactive');
            committed.push('om_card_committed_before_timeout');
            alive = false;
            throw { isAxiosError: true, code: 'ETIMEDOUT', message: 'crash after possible card commit' };
          },
          getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
        });
        const first = await drivePromise(deliverDirectFinalOutputWithJournal(
          makeDs({ sessionOverrides: { sessionId: output.sessionId } }),
          { type: 'final_output', ...output }, 'direct-restart-1', firstJournal, sink, () => alive,
        ));
        expect(first.owned).toBe(false);
        firstJournal.close();
        await vi.advanceTimersByTimeAsync(6_000);
        await flushAsyncWork(1_000);

        const run2Kinds: string[] = [];
        recoveryJournal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string) => {
            run2Kinds.push(kind);
            if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'clean rejection after restart' } } };
            committed.push('om_forbidden_direct_restart_text');
            return 'om_forbidden_direct_restart_text';
          },
          getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
        });
        const second = await drivePromise(deliverDirectFinalOutputWithJournal(
          makeDs({ sessionOverrides: { sessionId: output.sessionId } }),
          { type: 'final_output', ...output }, 'direct-restart-2', recoveryJournal, sink, () => true,
        ));
        expect(second.owned).toBe(false);
        expect(run2Kinds).toHaveLength(3);
        expect(run2Kinds.every(kind => kind === 'interactive')).toBe(true);
        expect(committed).toEqual(['om_card_committed_before_timeout']);
        expect(recoveryJournal.read(snapshot.id)?.state).toBe('blocked');
      } finally {
        firstJournal.close();
        recoveryJournal?.close();
      }
    });

    it.each(['legacy', 'unified'] as const)('direct %s restart replays frozen text instead of issuing a new card', async mode => {
      botConfigState.replyCardMode = mode;
      const output = { sessionId: `sid-direct-text-${mode}`, turnId: `om_direct_text_${mode}`, lastUuid: `lu_direct_text_${mode}`, content: 'Direct frozen text answer.' };
      const sink = { kind: 'im' as const, chatId: 'oc_group_chat', chatType: 'group' as const, context: { target: { mode: 'thread' as const, rootMessageId: 'om_root_topic' } } };
      const committed: string[] = [];
      const firstJournal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
      let recoveryJournal: OutputDeliveryJournal | undefined;
      let frozenTextUuid = '';
      try {
        let alive = true;
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'card rejected before text' } } };
            committed.push('om_text_committed_before_lost_ack');
            frozenTextUuid = opts.uuid;
            alive = false;
            throw { isAxiosError: true, code: 'ECONNRESET', message: 'text committed, ACK lost' };
          },
          getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
        });
        const first = await drivePromise(deliverDirectFinalOutputWithJournal(
          makeDs({ sessionOverrides: { sessionId: output.sessionId } }),
          { type: 'final_output', ...output }, 'direct-text-1', firstJournal, sink, () => alive,
        ));
        expect(first.owned).toBe(false);
        expect(frozenTextUuid).not.toBe('');
        firstJournal.close();
        await vi.advanceTimersByTimeAsync(6_000);
        await flushAsyncWork(1_000);

        const run2Kinds: string[] = [];
        const run2Uuids: string[] = [];
        recoveryJournal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
        initWorkerPool({
          sessionReply: async (_root: string, _body: string, kind: string, _app: string, _turn: string, opts: any) => {
            run2Kinds.push(kind);
            run2Uuids.push(opts.uuid);
            if (kind === 'interactive') {
              committed.push('om_forbidden_card_after_restart');
              return 'om_forbidden_card_after_restart';
            }
            committed.push('om_text_replayed_after_restart');
            return 'om_text_replayed_after_restart';
          },
          getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
        });
        const second = await drivePromise(deliverDirectFinalOutputWithJournal(
          makeDs({ sessionOverrides: { sessionId: output.sessionId } }),
          { type: 'final_output', ...output }, 'direct-text-2', recoveryJournal, sink, () => true,
        ));
        expect(second).toEqual({ owned: true, messageId: 'om_text_replayed_after_restart' });
        expect(run2Kinds).toEqual(['text']);
        expect(run2Uuids).toEqual([frozenTextUuid]);
        expect(committed).toEqual(['om_text_committed_before_lost_ack', 'om_text_replayed_after_restart']);
      } finally {
        firstJournal.close();
        recoveryJournal?.close();
      }
    });

    it('serializes an in-flight direct text fallback with an explicit ledger retry', async () => {
      botConfigState.replyCardMode = 'unified';
      const output = { sessionId: 'sid-direct-race', turnId: 'om_direct_race', lastUuid: 'lu_direct_race', content: 'Automatic bridge B' };
      const explicitText = 'Explicit authoritative A';
      const ds = makeDs({ sessionOverrides: { sessionId: output.sessionId } });
      await expect(updateTurnReplyCard(ds, output.turnId, {
        kind: 'final', text: explicitText,
        card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: explicitText }] } }),
        source: 'explicit',
      }, async () => { throw { response: { status: 400, data: { code: 230099, msg: 'explicit card rejected' } } }; })).rejects.toBeDefined();

      const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
      const ledger = new TurnSendLedger(config.session.dataDir);
      const sink = { kind: 'im' as const, chatId: 'oc_group_chat', chatType: 'group' as const, context: { target: { mode: 'thread' as const, rootMessageId: 'om_root_topic' } } };
      const committed: string[] = [];
      let releaseText!: (messageId: string) => void;
      let textStarted = false;
      let sentTextBody = '';
      try {
        initWorkerPool({
          sessionReply: async (_root: string, body: string, kind: string) => {
            if (kind === 'interactive') throw { response: { status: 400, data: { code: 230099, msg: 'explicit card rejected on replay' } } };
            textStarted = true;
            sentTextBody = body;
            return await new Promise<string>(resolve => {
              releaseText = messageId => { committed.push(messageId); resolve(messageId); };
            });
          },
          getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn(),
        });
        const automatic = deliverDirectFinalOutputWithJournal(ds, { type: 'final_output', ...output }, 'direct-race', journal, sink, () => true);
        for (let i = 0; i < 120 && !textStarted; i++) {
          await vi.advanceTimersByTimeAsync(1_000);
          await flushAsyncWork(1_000);
        }
        expect(textStarted).toBe(true);

        let explicitDispatched = false;
        const explicit = ledger.execute(
          { larkAppId: 'cli_test', sessionId: output.sessionId, turnId: output.turnId },
          'final', explicitText,
          async () => {
            explicitDispatched = true;
            committed.push('om_explicit_retry_card');
            return 'om_explicit_retry_card';
          },
          { fenced: true, providerUuid: 'brc_explicit_retry', reuseExistingFinal: true },
        );
        await vi.advanceTimersByTimeAsync(1_000);
        await flushAsyncWork(1_000);
        expect(explicitDispatched).toBe(false);

        releaseText('om_direct_serialized_text');
        const automaticResult = await drivePromise(automatic);
        const explicitResult = await drivePromise(explicit);
        expect(automaticResult).toEqual({ owned: true });
        expect(explicitResult.messageId).toBe('om_explicit_retry_card');
        expect(explicitDispatched).toBe(true);
        expect(committed).toEqual(['om_direct_serialized_text', 'om_explicit_retry_card']);
        expect(sentTextBody).not.toContain(explicitText);
        expect(sentTextBody).not.toContain(output.content);
      } finally {
        ledger.close();
        journal.close();
      }
    });

    it.each(['legacy', 'unified'] as const)('completes direct dedupe acknowledgement from a known ledger receipt without resending: %s', async mode => {
      botConfigState.replyCardMode = mode;
      const output = { sessionId: 'sid-known-receipt', turnId: 'om_known_receipt', lastUuid: 'lu_known_receipt', content: 'Known final answer' };
      const sink = { kind: 'im' as const, chatId: 'oc_group_chat', chatType: 'group' as const, context: { target: { mode: 'thread' as const, rootMessageId: 'om_root_topic' } } };
      const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
      const ledger = new TurnSendLedger(config.session.dataDir);
      try {
        const snapshot = outputSnapshot('cli_test', { type: 'final_output', ...output } as any);
        const record = journal.accept(snapshot, sink);
        await drivePromise(ledger.execute(
          { larkAppId: 'cli_test', sessionId: output.sessionId, turnId: output.turnId },
          'final', nativeFinalPublicationContent(record), async () => 'om_known_final',
          { fenced: true, providerUuid: 'bf_known_receipt', reuseExistingFinal: true },
        ));

        const ds = makeDs({ sessionOverrides: { sessionId: output.sessionId } });
        const sessionReply = vi.fn(async () => 'om_forbidden_known_receipt_resend');
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        const result = await drivePromise(deliverDirectFinalOutputWithJournal(ds, { type: 'final_output', ...output }, 'known-receipt', journal, sink, () => true));
        expect(result).toEqual({ owned: true, messageId: 'om_known_final' });
        expect(sessionReply).not.toHaveBeenCalled();
        expect(ds.lastBridgeEmittedUuid).toBe('sid-known-receipt:lu_known_receipt');
      } finally {
        ledger.close();
        journal.close();
      }
    });

    it('settles a direct unified withdrawal as a suppressed terminal receipt', async () => {
      botConfigState.replyCardMode = 'unified';
      const output = { sessionId: 'sid-direct-withdrawn', turnId: 'om_direct_withdrawn', lastUuid: 'lu_direct_withdrawn', content: 'Withdrawn final answer' };
      const sink = { kind: 'im' as const, chatId: 'oc_group_chat', chatType: 'group' as const, context: { target: { mode: 'thread' as const, rootMessageId: 'om_root_topic' } } };
      const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
      try {
        const ds = makeDs({ sessionOverrides: { sessionId: output.sessionId } });
        const sessionReply = vi.fn(async () => 'om_withdrawn_working_card');
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        await updateTurnReplyCard(ds, output.turnId, { kind: 'start' }, sessionReply);
        updateMessageMock.mockRejectedValue(new ReplyCardWithdrawnError());
        const result = await drivePromise(deliverDirectFinalOutputWithJournal(ds, { type: 'final_output', ...output }, 'direct-withdrawn', journal, sink, () => true));
        expect(result).toEqual({ owned: true });
        expect(ds.lastBridgeEmittedUuid).toBe('sid-direct-withdrawn:lu_direct_withdrawn');
        const snapshot = outputSnapshot('cli_test', { type: 'final_output', ...output } as any);
        const record = journal.read(snapshot.id);
        expect(record?.state).toBe('settled');
        expect(record?.receipt).toMatchObject({ status: 'suppressed', owner: 'rejected:message_withdrawn' });
        expect(sessionReply).toHaveBeenCalledTimes(1);
      } finally {
        journal.close();
      }
    });

    it('preserves the authoritative explicit answer for a preterminal known-final replay', async () => {
      botConfigState.replyCardMode = 'unified';
      (botConfigState as any).oncallGroup = { enabled: true, chatIds: ['oc_group_chat'] };
      const output = { sessionId: 'sid-preterminal', turnId: 'om_preterminal', lastUuid: 'lu_preterminal', content: 'Wrong automatic bridge draft' };
      const explicitText = 'Final explicit preterminal answer';
      const sink = { kind: 'im' as const, chatId: 'oc_group_chat', chatType: 'group' as const, context: { target: { mode: 'thread' as const, rootMessageId: 'om_root_topic' } } };
      const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
      const ledger = new TurnSendLedger(config.session.dataDir);
      try {
        const ds = makeDs({ sessionOverrides: { sessionId: output.sessionId } });
        const sessionReply = vi.fn(async () => 'om_preexisting_final');
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        await updateTurnReplyCard(ds, output.turnId, {
          kind: 'final', text: explicitText,
          card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: explicitText }] } }),
          source: 'explicit',
        }, sessionReply);
        const key = { larkAppId: 'cli_test', sessionId: output.sessionId, turnId: output.turnId };
        const unifiedRecord = new TurnReplyCardStore(config.session.dataDir).read(key)!;
        expect(unifiedRecord.finalDelivered).toBe(true);
        expect(unifiedRecord.phase).not.toBe('completed');

        const record = journal.accept(outputSnapshot('cli_test', { type: 'final_output', ...output } as any), sink);
        await drivePromise(ledger.execute(
          { larkAppId: 'cli_test', sessionId: output.sessionId, turnId: output.turnId },
          'final', nativeFinalPublicationContent(record), async () => 'om_preexisting_final',
          { fenced: true, providerUuid: 'bf_preterminal', reuseExistingFinal: true },
        ));

        sessionReply.mockClear();
        updateMessageMock.mockClear();
        const result = await drivePromise(deliverDirectFinalOutputWithJournal(ds, { type: 'final_output', ...output }, 'preterminal', journal, sink, () => true));
        expect(result).toEqual({ owned: true, messageId: 'om_preexisting_final' });
        expect(sessionReply).not.toHaveBeenCalled();
        expect(updateMessageMock).not.toHaveBeenCalled();
        expect(ds.lastBridgeEmittedUuid).toBe('sid-preterminal:lu_preterminal');
        expect(new OncallGroupStore(config.session.dataDir).findSource('cli_test', 'om_preexisting_final')?.answer).toBe(explicitText);
      } finally {
        ledger.close();
        journal.close();
      }
    });

    it('uses the original logical sink for a readonly synthetic continuation final', async () => {
      const journal = new OutputDeliveryJournal(config.session.dataDir, 'cli_test');
      try {
        const ds = makeDs({ sessionOverrides: { sessionId: 'sid-readonly-logical' } });
        const state = {
          leaseId: 'lease-readonly-logical',
          logicalTurnId: 'om_logical_source',
          currentTurnId: 'om_synthetic_continuation',
          currentDispatchAttempt: undefined,
          currentWorkerGeneration: 1,
          status: 'delivering',
          pendingDelivery: { kind: 'completed', content: 'Continuation completed', startedAt: Date.now() },
        } as any;
        ds.session.readonlyTaskContinuation = state;
        const originalTarget = { mode: 'thread' as const, rootMessageId: 'om_original_logical_root' };
        journal.rememberSink(ds.session.sessionId, state.logicalTurnId,
          { kind: 'im', chatId: 'oc_group_chat', chatType: 'group', context: { target: originalTarget } });

        const sessionReply = vi.fn(async () => 'om_readonly_continuation_final');
        initWorkerPool({ sessionReply, getSessionWorkingDir: () => '/tmp', getActiveCount: () => 1, closeSession: vi.fn() });
        deliverReadonlyTaskContinuationPending(ds, state);
        const finalSnapshot = outputSnapshot('cli_test', {
          sessionId: ds.session.sessionId,
          turnId: state.currentTurnId,
          lastUuid: `readonly:${state.leaseId}:${state.currentTurnId}:`,
          content: 'Continuation completed',
        });
        for (let i = 0; i < 120 && journal.read(finalSnapshot.id)?.state !== 'settled'; i++) {
          await vi.advanceTimersByTimeAsync(1_000);
          await flushAsyncWork(1_000);
        }

        expect(sessionReply).toHaveBeenCalled();
        expect(sessionReply.mock.calls[0][5].replyTarget).toEqual(originalTarget);
        expect(journal.read(finalSnapshot.id)?.state).toBe('settled');
      } finally {
        journal.close();
      }
    });
  });
});
