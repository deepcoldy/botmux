import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import { __testOnly_resetLarkGate, LarkCircuitOpenError } from '../src/im/lark/api-gate.js';
import {
  __testOnlyDrainTurnReplyTools,
  queueTurnReplyTools,
  updateTurnReplyCard,
} from '../src/core/turn-reply-card.js';
import { replyMessage } from '../src/im/lark/client.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { __testOnly_closeSkillFeedbackStores } from '../src/services/skill-feedback-store.js';
import {
  __testOnly_clearStreamingCardRateLimitBackoffs,
  __testOnly_deliverFinalOutput,
  initWorkerPool,
  scheduleCardPatch,
  setActiveSessionsRegistry,
} from '../src/core/worker-pool.js';

const { getBotMock, getBotClientMock } = vi.hoisted(() => ({
  getBotMock: vi.fn(),
  getBotClientMock: vi.fn(),
}));

vi.mock('../src/bot-registry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/bot-registry.js')>();
  return {
    ...actual,
    getBot: (...args: unknown[]) => getBotMock(...args),
    getBotClient: (...args: unknown[]) => getBotClientMock(...args),
    getAllBots: () => [],
  };
});

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionTokenUsage: vi.fn(() => null),
  getSessionUsageWithContext: vi.fn(() => ({ snapshot: { context: null, tokens: null, turnTokens: null } })),
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));

vi.mock('../src/services/group-context-runtime.js', () => ({
  observePublishedGroupMessage: vi.fn(),
}));

interface PatchEvent {
  atMs: number;
  messageId: string;
  content: string;
  outcome: 'ok' | '429' | 'error';
}

function make429Error(opts: { retryAfter?: string; ogwReset?: string; code?: number } = {}): Error {
  const headers: Record<string, string> = {};
  if (opts.retryAfter !== undefined) headers['retry-after'] = opts.retryAfter;
  if (opts.ogwReset !== undefined) headers['x-ogw-ratelimit-reset'] = opts.ogwReset;
  const err = new Error('Request failed with status code 429') as Error & {
    name: string;
    isAxiosError: boolean;
    config: { method: string; url: string };
    response: { status: number; data: { code?: number; msg: string }; headers: Record<string, string> };
  };
  err.name = 'AxiosError';
  err.isAxiosError = true;
  err.config = { method: 'patch', url: 'https://open.feishu.cn/open-apis/im/v1/messages' };
  err.response = {
    status: 429,
    data: { ...(opts.code !== undefined ? { code: opts.code } : {}), msg: 'frequency limit' },
    headers,
  };
  return err;
}

function makeSession(appId: string, sessionId: string, turnId: string, replyCardMode: 'legacy' | 'unified' = 'legacy'): DaemonSession {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  return {
    larkAppId: appId,
    chatId: 'oc_stream_rl',
    chatType: 'group',
    scope: 'thread',
    currentTurnId: turnId,
    streamCardId: replyCardMode === 'legacy' ? 'om_stream_card_1' : undefined,
    streamCardNonce: 'nonce_1',
    lastScreenStatus: 'working',
    worker,
    workerGeneration: 1,
    frozenCards: new Map(),
    session: {
      sessionId,
      larkAppId: appId,
      chatId: 'oc_stream_rl',
      rootMessageId: 'om_root_stream',
      status: 'active',
      cliId: 'claude-code',
      backendType: 'tmux',
      workerGeneration: 1,
    },
  } as unknown as DaemonSession;
}

describe('streaming card 429 backoff and deliverFinalOutput #6060 compatibility (real gate + client)', () => {
  const savedDataDir = config.session.dataDir;
  let dir: string;
  let baseTime: number;
  let patchEvents: PatchEvent[];
  let replyEvents: Array<{ atMs: number; msgType: string; content: string; uuid?: string }>;
  let patchHandler: (messageId: string, content: string, atMs: number) => Promise<void> | void;
  let replyCounter: number;
  let botReplyCardMode: 'legacy' | 'unified';
  let activeSessions: Map<string, DaemonSession>;

  const registerSession = (ds: DaemonSession): DaemonSession => {
    activeSessions.set(activeSessionKey(ds), ds);
    return ds;
  };

  const elapsed = () => Date.now() - baseTime;

  // Yield past real libuv fs I/O without touching setTimeout or performance.now()
  // (Bun's fake timers intercept even saved setTimeout and freeze performance.now).
  const yieldIo = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await fsp.stat(dir).catch(() => {});
  };

  const settleIo = async (ticks = 20) => {
    for (let i = 0; i < ticks; i++) await yieldIo();
  };

  const waitUntil = async (predicate: () => boolean, maxTicks = 25_000) => {
    for (let i = 0; i < maxTicks; i++) {
      if (predicate()) return;
      await yieldIo();
    }
    throw new Error('Timed out waiting for async I/O condition');
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    baseTime = Date.UTC(2026, 11, 25, 0, 0, 0);
    vi.setSystemTime(baseTime);
    __testOnly_resetLarkGate();
    __testOnly_clearStreamingCardRateLimitBackoffs();
    dir = mkdtempSync(join(tmpdir(), 'botmux-stream-rl-'));
    config.session.dataDir = dir;
    patchEvents = [];
    replyEvents = [];
    replyCounter = 0;
    botReplyCardMode = 'legacy';
    patchHandler = () => {};
    activeSessions = new Map();
    setActiveSessionsRegistry(activeSessions);

    getBotMock.mockImplementation((appId: string) => ({
      config: {
        larkAppId: appId,
        cliId: 'claude-code',
        replyCardMode: botReplyCardMode,
      },
      botOpenId: 'ou_bot_stream',
      botName: 'StreamBot',
    }));

    getBotClientMock.mockImplementation(() => ({
      im: {
        v1: {
          message: {
            reply: vi.fn(async (req: { path: { message_id: string }; data: { msg_type: string; content: string; uuid?: string } }) => {
              const id = `om_rep_${++replyCounter}`;
              replyEvents.push({ atMs: elapsed(), msgType: req.data.msg_type, content: req.data.content, uuid: req.data.uuid });
              return { code: 0, data: { message_id: id, chat_id: 'oc_stream_rl', root_id: req.path.message_id } };
            }),
            create: vi.fn(async (req: { data: { msg_type: string; content: string; uuid?: string } }) => {
              const id = `om_rep_${++replyCounter}`;
              replyEvents.push({ atMs: elapsed(), msgType: req.data.msg_type, content: req.data.content, uuid: req.data.uuid });
              return { code: 0, data: { message_id: id, chat_id: 'oc_stream_rl' } };
            }),
            patch: vi.fn(async (req: { path: { message_id: string }; data: { content: string } }) => {
              const at = elapsed();
              try {
                await patchHandler(req.path.message_id, req.data.content, at);
                patchEvents.push({ atMs: at, messageId: req.path.message_id, content: req.data.content, outcome: 'ok' });
                return { code: 0, data: { update_time: String(Date.now()) } };
              } catch (err) {
                const is429 = (err as any)?.response?.status === 429 || (err as any)?.response?.data?.code === 99991400;
                patchEvents.push({ atMs: at, messageId: req.path.message_id, content: req.data.content, outcome: is429 ? '429' : 'error' });
                throw err;
              }
            }),
          },
        },
      },
    }));
  });

  afterEach(async () => {
    patchHandler = () => {};
    __testOnly_clearStreamingCardRateLimitBackoffs();
    const drain = __testOnlyDrainTurnReplyTools();
    for (let i = 0; i < 10; i++) {
      const done = await Promise.race([drain.then(() => true), Promise.resolve(false)]);
      if (done) break;
      await vi.advanceTimersByTimeAsync(60_000);
      await settleIo(10);
    }
    await drain;
    __testOnly_closeSkillFeedbackStores();
    setActiveSessionsRegistry(undefined);
    __testOnly_resetLarkGate();
    vi.useRealTimers();
    config.session.dataDir = savedDataDir;
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('legacy streaming card: working 429 (Retry-After 20s) does not delay idle card at 6s or send stale working later', async () => {
    const ds = registerSession(makeSession('app_stream_1', 'sid_stream_1', 'om_turn_s1', 'legacy'));
    let limited = true;
    patchHandler = () => {
      if (limited) throw make429Error({ retryAfter: '20', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(5000);
    expect(scheduleCardPatch(ds, JSON.stringify({ state: 'WORKING_5S' }), 'om_turn_s1', { visibleStatus: 'working' })).toBe(true);
    await waitUntil(() => patchEvents.length >= 1 && vi.getTimerCount() > 0);
    expect(patchEvents).toHaveLength(1);
    expect(patchEvents[0]?.outcome).toBe('429');
    expect(ds.cardPatchInFlight).toBe(false);

    // At 6000ms limit clears and turn finishes → idle card must flush immediately.
    await vi.advanceTimersByTimeAsync(1000);
    limited = false;
    ds.lastScreenStatus = 'idle';
    expect(scheduleCardPatch(ds, JSON.stringify({ state: 'IDLE_6S' }), 'om_turn_s1', { visibleStatus: 'idle' })).toBe(true);
    await waitUntil(() => patchEvents.length >= 2);
    await settleIo(15);

    expect(patchEvents).toHaveLength(2);
    expect(patchEvents[1]?.atMs).toBe(6000);
    expect(patchEvents[1]?.outcome).toBe('ok');
    expect(patchEvents[1]?.content).toContain('IDLE_6S');

    // Advancing past the old 20s Retry-After window sends zero stale working PATCHes.
    await vi.advanceTimersByTimeAsync(30_000);
    await settleIo(15);
    expect(patchEvents).toHaveLength(2);
  });

  it('legacy streaming card: coalesces newer working frames during x-ogw-ratelimit-reset=20 and sends only newest at 25s', async () => {
    const ds = registerSession(makeSession('app_stream_2', 'sid_stream_2', 'om_turn_s2', 'legacy'));
    let limited = true;
    patchHandler = (_id, _content, atMs) => {
      if (limited && atMs < 25_000) throw make429Error({ ogwReset: '20', code: 99991400 });
      limited = false;
    };

    await vi.advanceTimersByTimeAsync(5000);
    scheduleCardPatch(ds, JSON.stringify({ state: 'WORKING_OLD_5S' }), 'om_turn_s2', { visibleStatus: 'working' });
    await waitUntil(() => patchEvents.length >= 1 && vi.getTimerCount() > 0);
    expect(patchEvents).toHaveLength(1);

    // Newer working update at 10s must coalesce and not fire early.
    await vi.advanceTimersByTimeAsync(5000);
    scheduleCardPatch(ds, JSON.stringify({ state: 'WORKING_NEW_10S' }), 'om_turn_s2', { visibleStatus: 'working' });
    await vi.advanceTimersByTimeAsync(14_900); // t = 24900ms
    await settleIo(15);
    expect(patchEvents).toHaveLength(1);

    // At 25000ms, ONE PATCH fires with WORKING_NEW_10S.
    await vi.advanceTimersByTimeAsync(100);
    await waitUntil(() => patchEvents.length >= 2);
    await settleIo(15);
    expect(patchEvents).toHaveLength(2);
    expect(patchEvents[1]?.atMs).toBe(25_000);
    expect(patchEvents[1]?.outcome).toBe('ok');
    expect(patchEvents[1]?.content).toContain('WORKING_NEW_10S');
  });

  it('legacy streaming card: if idle arrives while working 429 is on the wire, idle flushes immediately when wire returns', async () => {
    const ds = registerSession(makeSession('app_stream_3', 'sid_stream_3', 'om_turn_s3', 'legacy'));
    let releaseWire!: (err?: Error) => void;
    let call = 0;
    patchHandler = () => {
      call += 1;
      if (call === 1) {
        return new Promise<void>((resolve, reject) => {
          releaseWire = err => (err ? reject(err) : resolve());
        });
      }
    };

    await vi.advanceTimersByTimeAsync(5000);
    scheduleCardPatch(ds, JSON.stringify({ state: 'WORKING_WIRE' }), 'om_turn_s3', { visibleStatus: 'working' });
    await waitUntil(() => typeof releaseWire === 'function');

    await vi.advanceTimersByTimeAsync(50);
    ds.lastScreenStatus = 'idle';
    scheduleCardPatch(ds, JSON.stringify({ state: 'IDLE_AFTER_WIRE' }), 'om_turn_s3', { visibleStatus: 'idle' });
    expect(call).toBe(1);

    await vi.advanceTimersByTimeAsync(50); // t = 5100ms
    releaseWire(make429Error({ retryAfter: '20', code: 99991400 }));
    await waitUntil(() => patchEvents.length >= 2);
    await settleIo(15);

    expect(patchEvents).toHaveLength(2);
    expect(patchEvents[0]?.outcome).toBe('429');
    expect(patchEvents[1]?.atMs).toBe(5100);
    expect(patchEvents[1]?.outcome).toBe('ok');
    expect(patchEvents[1]?.content).toContain('IDLE_AFTER_WIRE');
  });

  it('negative control: idle streaming card PATCH hitting 429 still uses gate Retry-After retry and recovers', async () => {
    const ds = registerSession(makeSession('app_stream_4', 'sid_stream_4', 'om_turn_s4', 'legacy'));
    patchHandler = (_id, _content, atMs) => {
      if (atMs < 8_000) throw make429Error({ retryAfter: '3', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(5000);
    ds.lastScreenStatus = 'idle';
    scheduleCardPatch(ds, JSON.stringify({ state: 'IDLE_RETRY' }), 'om_turn_s4', { visibleStatus: 'idle' });
    await waitUntil(() => patchEvents.length >= 1 && vi.getTimerCount() > 0);
    expect(patchEvents[0]?.outcome).toBe('429');

    await vi.advanceTimersByTimeAsync(2900);
    await settleIo(15);
    expect(patchEvents).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(100); // t = 8000ms
    await waitUntil(() => patchEvents.length >= 2);
    await settleIo(15);
    expect(patchEvents[1]?.atMs).toBe(8000);
    expect(patchEvents[1]?.outcome).toBe('ok');
    expect(patchEvents[1]?.content).toContain('IDLE_RETRY');
  });

  it('preserves botmux#6060 230099 plain-text fallback and idempotency after a rate-limited unified progress update', async () => {
    botReplyCardMode = 'unified';
    const ds = registerSession(makeSession('app_6060', 'sid_6060', 'om_turn_6060', 'unified'));
    ds.session.ownerOpenId = 'ou_human_owner_001';
    ds.session.turnReplyContexts = {
      om_turn_6060: {
        target: { mode: 'reply', anchorMessageId: 'om_root_stream', replyInThread: true },
        requesterOpenId: 'ou_human_owner_001',
        requesterIsBot: false,
        replyTargetSenderOpenId: 'ou_human_owner_001',
        replyTargetSenderIsBot: false,
      } as any,
    };
    const sessionReply = vi.fn(
      (anchor: string, content: string, msgType: string | undefined, appId: string, _turnId?: string, opts?: any) =>
        replyMessage(appId, anchor, content, msgType ?? 'text', true, opts?.uuid, {
          chatId: ds.chatId,
          sessionId: ds.session.sessionId,
        }, { beforeWrite: opts?.beforeWrite, maxRateLimitRetries: opts?.maxRateLimitRetries }),
    );
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => dir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const cardSender = (body: string, msgType: string, uuid: string, beforeWrite: () => void | Promise<void>, sendOpts?: { maxRateLimitRetries?: number }) =>
      sessionReply(ds.session.rootMessageId, body, msgType, ds.larkAppId, 'om_turn_6060', { uuid, beforeWrite, ...sendOpts });

    await updateTurnReplyCard(ds, 'om_turn_6060', { kind: 'start' }, cardSender);

    // At 5000ms: progress update gets 429 (Retry-After: 20s).
    let mode: '429' | '230099' | 'ok' = '429';
    patchHandler = () => {
      if (mode === '429') throw make429Error({ retryAfter: '20', code: 99991400 });
      if (mode === '230099') throw new LarkApiError('Failed to update message: card content rejected (code: 230099)', 230099, 'card content rejected');
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_6060',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'STEP_BEFORE_6060' }],
    }, cardSender, () => true);
    await vi.advanceTimersByTimeAsync(1200);
    await waitUntil(() => patchEvents.length >= 1 && vi.getTimerCount() > 0);
    expect(patchEvents[0]?.outcome).toBe('429');

    // At 6000ms: final_output runs through real deliverFinalOutput; Lark deterministically rejects the final card with 230099.
    await vi.advanceTimersByTimeAsync(1000);
    mode = '230099';
    let completed: { ok: boolean; msgId?: string } | undefined;
    __testOnly_deliverFinalOutput(
      ds,
      {
        type: 'final_output',
        sessionId: ds.session.sessionId,
        turnId: 'om_turn_6060',
        kind: 'bridge',
        content: 'Final answer with <at user_id="all">all</at> safely neutralized.',
      },
      'test-6060',
      0,
      (ok, msgId) => { completed = { ok, msgId }; },
      () => true,
    );

    // Advance 0ms of fake time past 6000ms (pump zero-delay timers + real fs/SQLite init) — must NOT wait 20s for progress backoff!
    for (let i = 0; i < 25_000 && completed === undefined; i++) {
      await vi.advanceTimersByTimeAsync(0);
      await yieldIo();
    }
    expect(elapsed()).toBe(6000);
    expect(completed?.ok).toBe(true);

    // Plain-text fallback sent in-place with cf_ UUID and neutralized <at> tag.
    const textReply = replyEvents.find(r => r.msgType === 'text');
    expect(textReply).toBeDefined();
    expect(textReply?.atMs).toBe(6000);
    expect(textReply?.uuid).toMatch(/^cf_[0-9a-f]{46}$/);
    expect(textReply?.content).toContain('Final answer with');
    expect(textReply?.content).not.toContain('<at user_id="all">');

    // Unified card record was cleaned up by noteRejectedFinalDeliveredExternally.
    const record = new TurnReplyCardStore(dir).read({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_6060',
    });
    expect(record?.externalFinal).toBe(true);
    expect(record?.finalCard).toBeUndefined();

    // Advancing past the old 20s Retry-After window produces zero stale progress PATCHes.
    const patchesAfterFallback = patchEvents.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await settleIo(20);
    expect(patchEvents.length).toBe(patchesAfterFallback);
  });

  it('negative control (#6060): uncertain 500 before 230099 on final card still blocks plain-text fallback after progress 429', async () => {
    botReplyCardMode = 'unified';
    const ds = registerSession(makeSession('app_6060_uncertain', 'sid_6060_u', 'om_turn_6060_u', 'unified'));
    ds.session.ownerOpenId = 'ou_human_owner_001';
    ds.session.turnReplyContexts = {
      om_turn_6060_u: {
        target: { mode: 'reply', anchorMessageId: 'om_root_stream', replyInThread: true },
        requesterOpenId: 'ou_human_owner_001',
        requesterIsBot: false,
        replyTargetSenderOpenId: 'ou_human_owner_001',
        replyTargetSenderIsBot: false,
      } as any,
    };
    const sessionReply = vi.fn(
      (anchor: string, content: string, msgType: string | undefined, appId: string, _turnId?: string, opts?: any) =>
        replyMessage(appId, anchor, content, msgType ?? 'text', true, opts?.uuid, {
          chatId: ds.chatId,
          sessionId: ds.session.sessionId,
        }, { beforeWrite: opts?.beforeWrite, maxRateLimitRetries: opts?.maxRateLimitRetries }),
    );
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => dir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const cardSender = (body: string, msgType: string, uuid: string, beforeWrite: () => void | Promise<void>, sendOpts?: { maxRateLimitRetries?: number }) =>
      sessionReply(ds.session.rootMessageId, body, msgType, ds.larkAppId, 'om_turn_6060_u', { uuid, beforeWrite, ...sendOpts });

    await updateTurnReplyCard(ds, 'om_turn_6060_u', { kind: 'start' }, cardSender);

    // Progress PATCH at 5s hits 429.
    let stage: 'progress429' | 'final500Then230099' = 'progress429';
    let finalPatchCount = 0;
    patchHandler = () => {
      if (stage === 'progress429') throw make429Error({ retryAfter: '20', code: 99991400 });
      finalPatchCount += 1;
      if (finalPatchCount === 1) {
        const err = new Error('Request failed with status code 500') as Error & {
          isAxiosError: boolean;
          response: { status: number; data: { msg: string }; headers: Record<string, string> };
        };
        err.isAxiosError = true;
        err.response = { status: 500, data: { msg: 'internal error' }, headers: {} };
        throw err;
      }
      throw new LarkApiError('Failed to update message: card content rejected (code: 230099)', 230099, 'card content rejected');
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_6060_u',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'STEP_UNCERTAIN' }],
    }, cardSender, () => true);
    await vi.advanceTimersByTimeAsync(1200);
    await waitUntil(() => patchEvents.length >= 1 && vi.getTimerCount() > 0);

    // Final attempt hits uncertain 500 first, then 230099 on retry → must NOT send plain-text fallback!
    await vi.advanceTimersByTimeAsync(1000);
    stage = 'final500Then230099';
    let completed: { ok: boolean; msgId?: string } | undefined;
    __testOnly_deliverFinalOutput(
      ds,
      {
        type: 'final_output',
        sessionId: ds.session.sessionId,
        turnId: 'om_turn_6060_u',
        kind: 'bridge',
        content: 'Do not duplicate after uncertain 500.',
      },
      'test-6060-uncertain',
      0,
      (ok, msgId) => { completed = { ok, msgId }; },
      () => true,
    );

    // Fire the 0ms timer and wait for the first final attempt (uncertain 500) to hit Lark before stepping retries.
    for (let i = 0; i < 25_000 && finalPatchCount < 1; i++) {
      await vi.advanceTimersByTimeAsync(0);
      await yieldIo();
    }
    expect(finalPatchCount).toBeGreaterThanOrEqual(1);
    // Step retry timers only when armed so slow disk/SQLite I/O never races ahead of timer registration.
    for (let i = 0; i < 25_000 && completed === undefined; i++) {
      if (vi.getTimerCount() > 0) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await yieldIo();
    }
    expect(completed?.ok).toBe(false);
    expect(replyEvents.filter(r => r.msgType === 'text')).toHaveLength(0);
  });
});
