import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, promises as fsp, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import { __testOnly_resetLarkGate, LarkCircuitOpenError } from '../src/im/lark/api-gate.js';
import {
  __testOnlyDrainTurnReplyTools,
  flushTurnReplyTools,
  queueTurnReplyTools,
  settlePendingTurnReplyTools,
  settleTurnReplyCardTerminal,
  updateTurnReplyCard,
  updateTurnReplyPreparationStage,
} from '../src/core/turn-reply-card.js';
import { replyMessage } from '../src/im/lark/client.js';
import { patchPublishedGroupCard } from '../src/services/group-context-publication.js';
import { TurnReplyCardStore, type TurnReplyCardRecord } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard, replyCardPresentation } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { selectUnifiedTransportProvenanceOwner } from '../src/core/plugins/card-action-provenance.js';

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
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));

vi.mock('../src/services/group-context-runtime.js', () => ({
  observePublishedGroupMessage: vi.fn(),
}));

interface RecordedLarkRequest {
  atMs: number;
  op: 'reply' | 'patch';
  appId: string;
  messageId: string;
  content: string;
  outcome: 'ok' | '429' | 'error';
}

function make429Error(opts: { retryAfter?: string; ogwReset?: string; code?: number; status?: number } = {}): Error {
  const status = opts.status ?? 429;
  const headers: Record<string, string> = {};
  if (opts.retryAfter !== undefined) headers['retry-after'] = opts.retryAfter;
  if (opts.ogwReset !== undefined) headers['x-ogw-ratelimit-reset'] = opts.ogwReset;
  const err = new Error(`Request failed with status code ${status}`) as Error & {
    name: string;
    isAxiosError: boolean;
    config: { method: string; url: string };
    response: { status: number; data: { code?: number; msg: string }; headers: Record<string, string> };
  };
  err.name = 'AxiosError';
  err.isAxiosError = true;
  err.config = { method: 'patch', url: 'https://open.feishu.cn/open-apis/im/v1/messages' };
  err.response = {
    status,
    data: { ...(opts.code !== undefined ? { code: opts.code } : {}), msg: 'frequency limit' },
    headers,
  };
  return err;
}

function make500Error(): Error {
  const err = new Error('Request failed with status code 500') as Error & {
    name: string;
    isAxiosError: boolean;
    config: { method: string; url: string };
    response: { status: number; data: { code: number; msg: string }; headers: Record<string, string> };
  };
  err.name = 'AxiosError';
  err.isAxiosError = true;
  err.config = { method: 'patch', url: 'https://open.feishu.cn/open-apis/im/v1/messages' };
  err.response = { status: 500, data: { code: 2200, msg: 'internal error' }, headers: {} };
  return err;
}

function makeSession(appId: string, sessionId: string, turnId: string): DaemonSession {
  return {
    larkAppId: appId,
    chatId: 'oc_progress_test',
    chatType: 'group',
    scope: 'thread',
    currentTurnId: turnId,
    session: {
      sessionId,
      larkAppId: appId,
      chatId: 'oc_progress_test',
      rootMessageId: 'om_root_1',
      status: 'active',
      cliId: 'claude-code',
      backendType: 'tmux',
      workerGeneration: 1,
    },
  } as DaemonSession;
}

describe('outbound progress 429 vs final reply priority (real gate + client + reply-card path)', () => {
  const savedDataDir = config.session.dataDir;
  let dir: string;
  let baseTime: number;
  let timeline: RecordedLarkRequest[];
  let patchHandler: (messageId: string, content: string, elapsedMs: number, appId: string) => Promise<void> | void;
  let replyHandler: (appId: string, content: string, elapsedMs: number) => Promise<void> | void;
  let replyCounter: number;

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

  const makeSender = (ds: DaemonSession) =>
    (
      body: string,
      msgType: string,
      uuid: string,
      beforeWrite: () => void | Promise<void>,
      sendOpts?: { maxRateLimitRetries?: number },
    ) =>
      replyMessage(ds.larkAppId, ds.session.rootMessageId, body, msgType, true, uuid, {
        chatId: ds.chatId,
        sessionId: ds.session.sessionId,
      }, { beforeWrite, ...sendOpts });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    baseTime = Date.UTC(2026, 11, 25, 0, 0, 0);
    vi.setSystemTime(baseTime);
    __testOnly_resetLarkGate();
    dir = mkdtempSync(join(tmpdir(), 'botmux-progress-429-'));
    config.session.dataDir = dir;
    timeline = [];
    replyCounter = 0;
    patchHandler = () => {};
    replyHandler = () => {};

    getBotMock.mockImplementation((appId: string) => ({
      config: {
        larkAppId: appId,
        cliId: 'claude-code',
        replyCardMode: 'unified',
      },
      botOpenId: 'ou_bot_test',
      botName: 'TestBot',
    }));

    getBotClientMock.mockImplementation((appId: string) => ({
      im: {
        v1: {
          message: {
            reply: vi.fn(async (req: { path: { message_id: string }; data: { content: string } }) => {
              const at = elapsed();
              try {
                await replyHandler(appId, req.data.content, at);
                const id = `om_card_${++replyCounter}`;
                timeline.push({ atMs: at, op: 'reply', appId, messageId: id, content: req.data.content, outcome: 'ok' });
                return { code: 0, data: { message_id: id, chat_id: 'oc_progress_test', root_id: req.path.message_id } };
              } catch (err) {
                const is429 = (err as any)?.response?.status === 429 || (err as any)?.response?.data?.code === 99991400;
                timeline.push({ atMs: at, op: 'reply', appId, messageId: req.path.message_id, content: req.data.content, outcome: is429 ? '429' : 'error' });
                throw err;
              }
            }),
            create: vi.fn(async (req: { data: { content: string } }) => {
              const at = elapsed();
              await replyHandler(appId, req.data.content, at);
              const id = `om_card_${++replyCounter}`;
              timeline.push({ atMs: at, op: 'reply', appId, messageId: id, content: req.data.content, outcome: 'ok' });
              return { code: 0, data: { message_id: id, chat_id: 'oc_progress_test' } };
            }),
            patch: vi.fn(async (req: { path: { message_id: string }; data: { content: string } }) => {
              const at = elapsed();
              try {
                await patchHandler(req.path.message_id, req.data.content, at, appId);
                timeline.push({ atMs: at, op: 'patch', appId, messageId: req.path.message_id, content: req.data.content, outcome: 'ok' });
                return { code: 0, data: { update_time: String(Date.now()) } };
              } catch (err) {
                const is429 = (err as any)?.response?.status === 429
                  || (err as any)?.response?.data?.code === 99991400
                  || (err as any)?.response?.data?.code === 230020;
                timeline.push({ atMs: at, op: 'patch', appId, messageId: req.path.message_id, content: req.data.content, outcome: is429 ? '429' : 'error' });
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
    replyHandler = () => {};
    const drain = __testOnlyDrainTurnReplyTools();
    for (let i = 0; i < 10; i++) {
      const done = await Promise.race([drain.then(() => true), Promise.resolve(false)]);
      if (done) break;
      await vi.advanceTimersByTimeAsync(60_000);
      await settleIo(10);
    }
    await drain;
    __testOnly_resetLarkGate();
    vi.useRealTimers();
    config.session.dataDir = savedDataDir;
    rmSync(dir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('delivers the final card at 6s without waiting out a 20s progress 429 backoff or sending stale progress', async () => {
    const ds = makeSession('app_case1', 'sid_case1', 'om_turn_1');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_1', { kind: 'start' }, send);

    let limited = true;
    patchHandler = () => {
      if (limited) throw make429Error({ retryAfter: '20', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_1',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'STALE_STEP_1' }],
    }, send, () => true);

    await vi.advanceTimersByTimeAsync(1200);
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(1);
    expect(timeline.at(-1)?.outcome).toBe('429');

    // Limit clears and turn finishes at 6000ms.
    await vi.advanceTimersByTimeAsync(1000);
    await settleIo(15);
    limited = false;
    const finalCard = buildCanonicalFinalReplyCard({ markdown: 'FINAL_ANSWER_6S' });

    let settled = false;
    const finalDone = (async () => {
      await settlePendingTurnReplyTools(ds, 'om_turn_1');
      await updateTurnReplyCard(ds, 'om_turn_1', {
        kind: 'final',
        text: 'FINAL_ANSWER_6S',
        card: finalCard,
        source: 'bridge',
      }, send);
      await settleTurnReplyCardTerminal(ds, { turnId: 'om_turn_1', status: 'completed', durationMs: 6000 }, send, () => true);
      settled = true;
    })();

    await finalDone;
    expect(settled).toBe(true);
    expect(elapsed()).toBe(6000);

    const okPatches = timeline.filter(e => e.op === 'patch' && e.outcome === 'ok');
    expect(okPatches.length).toBeGreaterThanOrEqual(1);
    expect(okPatches[0]?.atMs).toBe(6000);
    expect(okPatches[0]?.content).toContain('FINAL_ANSWER_6S');
    expect(okPatches[0]?.content).toContain('STALE_STEP_1');

    // Advancing well past the 20s Retry-After window produces zero stale progress writes.
    const countAfterFinal = timeline.length;
    await vi.advanceTimersByTimeAsync(30_000);
    await settleIo(20);
    expect(timeline.length).toBe(countAfterFinal);
  });

  it('absorbs newer activity queued during 429 backoff directly into the final card without a redundant working PATCH', async () => {
    const ds = makeSession('app_absorb', 'sid_absorb', 'om_turn_absorb');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_absorb', { kind: 'start' }, send);

    let limited = true;
    patchHandler = () => {
      if (limited) throw make429Error({ retryAfter: '20', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_absorb',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'STEP_BEFORE_429' }],
    }, send, () => true);
    await vi.advanceTimersByTimeAsync(1200);
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);

    // Newer tool arrives while backed off at 5500ms (never sent as a working PATCH).
    await vi.advanceTimersByTimeAsync(500);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_absorb',
      entries: [
        { kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'STEP_BEFORE_429' },
        { kind: 'tool_call', id: 't2', name: 'Bash', args: '{}', subject: 'STEP_DURING_BACKOFF' },
      ],
    }, send, () => true);

    // Final arrives at 6000ms.
    await vi.advanceTimersByTimeAsync(500);
    limited = false;
    await updateTurnReplyCard(ds, 'om_turn_absorb', {
      kind: 'final',
      text: 'ANSWER_WITH_BOTH_STEPS',
      card: buildCanonicalFinalReplyCard({ markdown: 'ANSWER_WITH_BOTH_STEPS' }),
      source: 'bridge',
    }, send);

    const okPatches = timeline.filter(e => e.op === 'patch' && e.outcome === 'ok');
    expect(okPatches).toHaveLength(1);
    expect(okPatches[0]?.atMs).toBe(6000);
    expect(okPatches[0]?.content).toContain('ANSWER_WITH_BOTH_STEPS');
    expect(okPatches[0]?.content).toContain('STEP_BEFORE_429');
    expect(okPatches[0]?.content).toContain('STEP_DURING_BACKOFF');

    await vi.advanceTimersByTimeAsync(30_000);
    await settleIo(20);
    expect(timeline.filter(e => e.op === 'patch' && e.outcome === 'ok')).toHaveLength(1);
  });

  it('respects x-ogw-ratelimit-reset=20, coalesces newer activity at 10s, and sends only the newest line at 25s', async () => {
    const ds = makeSession('app_case2', 'sid_case2', 'om_turn_2');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_2', { kind: 'start' }, send);

    let limited = true;
    patchHandler = (_id, _content, atMs) => {
      if (limited && atMs < 25_000) throw make429Error({ ogwReset: '20', code: 99991400 });
      limited = false;
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_2',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'OLD_STEP_5S' }],
    }, send, () => true);

    await vi.advanceTimersByTimeAsync(1200); // t = 5000ms → 429 with 20s reset
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(1);

    // Newer activity arrives at t = 10000ms during the 20s backoff.
    await vi.advanceTimersByTimeAsync(5000);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_2',
      entries: [
        { kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'OLD_STEP_5S' },
        { kind: 'tool_call', id: 't2', name: 'Edit', args: '{}', subject: 'NEW_STEP_10S' },
      ],
    }, send, () => true);

    // Even an explicit flush call during the active backoff window must not violate Retry-After.
    await flushTurnReplyTools(ds, 'om_turn_2');
    await vi.advanceTimersByTimeAsync(14_900); // t = 24900ms
    await settleIo(15);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(1);

    // At exact 25000ms, ONE PATCH fires with the newest line (NEW_STEP_10S).
    await vi.advanceTimersByTimeAsync(100); // t = 25000ms
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 2);
    await settleIo(15);
    const patches = timeline.filter(e => e.op === 'patch');
    expect(patches).toHaveLength(2);
    expect(patches[1]?.atMs).toBe(25_000);
    expect(patches[1]?.outcome).toBe('ok');
    expect(patches[1]?.content).toContain('NEW_STEP_10S');
  });

  it('bounds requests during a 90s headerless 429 outage and catches up once the limit lifts', async () => {
    const ds = makeSession('app_case3', 'sid_case3', 'om_turn_3');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_3', { kind: 'start' }, send);

    patchHandler = (_id, _content, atMs) => {
      if (atMs < 95_000) throw make429Error({ code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_3',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Bash', args: '{}', subject: 'LONG_OUTAGE_STEP' }],
    }, send, () => true);

    for (let step = 0; step < 120; step++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await waitUntil(() => vi.getTimerCount() > 0 || timeline.some(e => e.op === 'patch' && e.outcome === 'ok'));
      if (timeline.some(e => e.op === 'patch' && e.outcome === 'ok')) {
        await settleIo(20);
        break;
      }
    }

    const patches = timeline.filter(e => e.op === 'patch');
    const refused = patches.filter(e => e.outcome === '429');
    const succeeded = patches.filter(e => e.outcome === 'ok');

    expect(refused.length).toBeGreaterThanOrEqual(5);
    expect(refused.length).toBeLessThanOrEqual(8);
    expect(succeeded).toHaveLength(1);
    expect(succeeded[0]?.atMs).toBeGreaterThanOrEqual(95_000);
    expect(succeeded[0]?.content).toContain('LONG_OUTAGE_STEP');

    const record = new TurnReplyCardStore(dir).read({
      larkAppId: ds.larkAppId,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_3',
    });
    expect(record?.lastCard).toContain('LONG_OUTAGE_STEP');
  });

  it.each(['200', '429'] as const)(
    'waits for an actually in-flight progress PATCH (%s) so final never races ahead and gets overwritten',
    async inflightOutcome => {
      const ds = makeSession(`app_wire_${inflightOutcome}`, `sid_wire_${inflightOutcome}`, 'om_turn_wire');
      const send = makeSender(ds);
      await updateTurnReplyCard(ds, 'om_turn_wire', { kind: 'start' }, send);

      let releaseInFlight!: (reject?: Error) => void;
      let patchCall = 0;
      patchHandler = () => {
        patchCall += 1;
        if (patchCall === 1) {
          return new Promise<void>((resolve, reject) => {
            releaseInFlight = (err?: Error) => (err ? reject(err) : resolve());
          });
        }
      };

      await vi.advanceTimersByTimeAsync(3800);
      queueTurnReplyTools(ds, {
        turnId: 'om_turn_wire',
        entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'ON_WIRE_STEP' }],
      }, send, () => true);
      await vi.advanceTimersByTimeAsync(1200); // t = 5000ms: PATCH #1 enters wire
      await waitUntil(() => typeof releaseInFlight === 'function');

      // Final arrives at 5050ms while progress PATCH #1 is still on the wire.
      await vi.advanceTimersByTimeAsync(50);
      let finalDone = false;
      const finalPromise = updateTurnReplyCard(ds, 'om_turn_wire', {
        kind: 'final',
        text: 'FINAL_AFTER_WIRE',
        card: buildCanonicalFinalReplyCard({ markdown: 'FINAL_AFTER_WIRE' }),
        source: 'bridge',
      }, send).then(() => { finalDone = true; });

      await settleIo(25);
      // Final MUST wait for the on-the-wire request — never abort or overtake it.
      expect(patchCall).toBe(1);
      expect(finalDone).toBe(false);

      // On-the-wire request settles at 5100ms.
      await vi.advanceTimersByTimeAsync(50);
      releaseInFlight(inflightOutcome === '429' ? make429Error({ retryAfter: '20', code: 99991400 }) : undefined);
      await finalPromise;
      expect(finalDone).toBe(true);

      expect(elapsed()).toBe(5100);
      const patches = timeline.filter(e => e.op === 'patch');
      expect(patches).toHaveLength(2);
      expect(patches[0]?.outcome).toBe(inflightOutcome === '429' ? '429' : 'ok');
      expect(patches[1]?.atMs).toBe(5100);
      expect(patches[1]?.outcome).toBe('ok');
      expect(patches[1]?.content).toContain('FINAL_AFTER_WIRE');

      // No delayed backoff retry may overwrite the final card later.
      await vi.advanceTimersByTimeAsync(30_000);
      await settleIo(20);
      expect(timeline.filter(e => e.op === 'patch')).toHaveLength(2);
    },
  );

  it('drops a stale backed-off progress retry after an external explicit final already delivered the answer', async () => {
    const ds = makeSession('app_ext_final', 'sid_ext_final', 'om_turn_ext');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_ext', { kind: 'start' }, send);

    let limited = true;
    patchHandler = () => {
      if (limited) throw make429Error({ retryAfter: '20', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_ext',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'PRE_EXPLICIT_STEP' }],
    }, send, () => true);
    await vi.advanceTimersByTimeAsync(1200); // t = 5000ms → 429, arms 20s timer
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);

    // Simulate `botmux send --response-kind final` updating the shared store at 6000ms (without touching daemon memory).
    await vi.advanceTimersByTimeAsync(1000);
    limited = false;
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_turn_ext' };
    await store.update(key, {
      kind: 'final',
      text: 'EXPLICIT_FINAL_FROM_CLI',
      card: buildCanonicalFinalReplyCard({ markdown: 'EXPLICIT_FINAL_FROM_CLI' }),
      source: 'explicit',
    }, {
      beforeEffect: () => {},
      isWithdrawn: () => false,
      send: async () => { throw new Error('must patch existing card'); },
      patch: (id, body) => patchPublishedGroupCard(ds.larkAppId, ds.chatId, id, body, ds.session.rootMessageId),
      render: rec => buildTurnReplyCard(rec, replyCardPresentation({ replyCardMode: 'unified' } as any, ds.chatId)),
    });

    const patchesAfterExplicit = timeline.filter(e => e.op === 'patch');
    expect(patchesAfterExplicit).toHaveLength(2);
    expect(patchesAfterExplicit[1]?.atMs).toBe(6000);
    expect(patchesAfterExplicit[1]?.content).toContain('EXPLICIT_FINAL_FROM_CLI');
    expect(patchesAfterExplicit[1]?.content).toContain('PRE_EXPLICIT_STEP');

    // At 25000ms the daemon's backed-off retry fires; it sees finalDelivered=true and drops cleanly.
    await vi.advanceTimersByTimeAsync(25_000);
    await settleIo(20);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(2);
  });

  it('does not let rate-limited stage, working-phase, or start progress calls hold the card lock and block final', async () => {
    const ds = makeSession('app_live_kinds', 'sid_live_kinds', 'om_turn_kinds');
    const send = makeSender(ds);

    // 1. `start` hits 429 with Retry-After: 20s → must fail fast without blocking.
    let blockReplies = true;
    replyHandler = () => {
      if (blockReplies) throw make429Error({ retryAfter: '20', code: 99991400 });
    };
    await expect(updateTurnReplyCard(ds, 'om_turn_kinds', { kind: 'start' }, send)).rejects.toThrow('status code 429');
    expect(elapsed()).toBe(0);

    // Create card normally at t = 1000ms.
    await vi.advanceTimersByTimeAsync(1000);
    blockReplies = false;
    await updateTurnReplyCard(ds, 'om_turn_kinds', { kind: 'start' }, send);

    // 2. `stage` (distinct from start's model_running) and `phase: waiting` hit 429 with Retry-After: 20s → both fail fast with 0s sleep.
    let blockPatches = true;
    patchHandler = () => {
      if (blockPatches) throw make429Error({ retryAfter: '20', code: 99991400 });
    };
    const okPatchesBeforeFinal = timeline.filter(e => e.op === 'patch' && e.outcome === 'ok').length;
    await expect(updateTurnReplyPreparationStage(ds, 'om_turn_kinds', 'input_submitting', ds.session.rootMessageId)).resolves.toBe(false);
    await expect(updateTurnReplyCard(ds, 'om_turn_kinds', { kind: 'phase', phase: 'waiting' }, send)).rejects.toThrow('status code 429');
    expect(elapsed()).toBe(1000);
    expect(timeline.filter(e => e.op === 'patch' && e.outcome === '429')).toHaveLength(2);

    // 3. Final delivers immediately at t = 2000ms once the limit lifts.
    await vi.advanceTimersByTimeAsync(1000);
    blockPatches = false;
    await updateTurnReplyCard(ds, 'om_turn_kinds', {
      kind: 'final',
      text: 'FINAL_NOT_BLOCKED_BY_STAGE_OR_PHASE',
      card: buildCanonicalFinalReplyCard({ markdown: 'FINAL_NOT_BLOCKED_BY_STAGE_OR_PHASE' }),
      source: 'bridge',
    }, send);
    const finalOkPatches = timeline.filter(e => e.op === 'patch' && e.outcome === 'ok').slice(okPatchesBeforeFinal);
    expect(finalOkPatches).toHaveLength(1);
    expect(finalOkPatches[0]?.atMs).toBe(2000);
    expect(finalOkPatches[0]?.content).toContain('FINAL_NOT_BLOCKED_BY_STAGE_OR_PHASE');
  });

  it('negative control: when Lark is still rate-limiting during final delivery, final obeys Retry-After and still delivers', async () => {
    const ds = makeSession('app_final_rl', 'sid_final_rl', 'om_turn_frl');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_frl', { kind: 'start' }, send);

    patchHandler = (_id, _content, atMs) => {
      if (atMs < 9_000) throw make429Error({ retryAfter: '3', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(6000);
    let delivered = false;
    const finalPromise = updateTurnReplyCard(ds, 'om_turn_frl', {
      kind: 'final',
      text: 'FINAL_RESPECTS_RETRY_AFTER',
      card: buildCanonicalFinalReplyCard({ markdown: 'FINAL_RESPECTS_RETRY_AFTER' }),
      source: 'bridge',
    }, send).then(() => { delivered = true; });

    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1);
    await settleIo(15);
    expect(delivered).toBe(false);

    // Must not retry before the 3s Retry-After expires.
    await vi.advanceTimersByTimeAsync(2900);
    await settleIo(15);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(1);
    expect(delivered).toBe(false);

    // At 9000ms (6000 + 3000), final retries and succeeds.
    await vi.advanceTimersByTimeAsync(100);
    await finalPromise;
    expect(delivered).toBe(true);

    const patches = timeline.filter(e => e.op === 'patch');
    expect(patches).toHaveLength(2);
    expect(patches[0]?.atMs).toBe(6000);
    expect(patches[0]?.outcome).toBe('429');
    expect(patches[1]?.atMs).toBe(9000);
    expect(patches[1]?.outcome).toBe('ok');
    expect(patches[1]?.content).toContain('FINAL_RESPECTS_RETRY_AFTER');
  });

  it('negative control: does not bypass an open per-app circuit breaker for final replies, and isolates other apps', async () => {
    const dsA = makeSession('app_cb_open', 'sid_cb_a', 'om_turn_cba');
    const dsB = makeSession('app_cb_other', 'sid_cb_b', 'om_turn_cbb');
    const sendA = makeSender(dsA);
    const sendB = makeSender(dsB);
    await updateTurnReplyCard(dsA, 'om_turn_cba', { kind: 'start' }, sendA);
    await updateTurnReplyCard(dsB, 'om_turn_cbb', { kind: 'start' }, sendB);

    // Open the circuit breaker on app_cb_open via 5 consecutive distinct rate-limited PATCHes
    // (advancing 250ms each iteration to pace within the 5 req/s per-app token bucket).
    patchHandler = (_id, _content, _at, appId) => {
      if (appId === 'app_cb_open') throw make429Error({ retryAfter: '20', code: 99991400 });
    };
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(250);
      await expect(
        updateTurnReplyCard(dsA, 'om_turn_cba', {
          kind: 'tools',
          tools: [{ id: `cb_${i}`, name: 'Read', subject: `CB_TOOL_${i}` }],
        }, sendA),
      ).rejects.toThrow('status code 429');
    }
    const callsBeforeOpen = timeline.filter(e => e.appId === 'app_cb_open' && e.op === 'patch').length;
    expect(callsBeforeOpen).toBe(5);

    // While circuit is open, final on app_cb_open MUST fail with LarkCircuitOpenError without hitting network.
    let finalSettled = false;
    const finalErrPromise = updateTurnReplyCard(dsA, 'om_turn_cba', {
      kind: 'final',
      text: 'BLOCKED_BY_CIRCUIT',
      card: buildCanonicalFinalReplyCard({ markdown: 'BLOCKED_BY_CIRCUIT' }),
      source: 'bridge',
    }, sendA).catch(e => e).finally(() => { finalSettled = true; });
    for (let step = 0; step < 5000 && !finalSettled; step++) {
      if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(1_000);
      await yieldIo();
    }
    const finalErr = await finalErrPromise;
    expect(finalErr).toBeInstanceOf(LarkCircuitOpenError);
    // Zero extra network requests reached app_cb_open while its circuit was open.
    expect(timeline.filter(e => e.appId === 'app_cb_open' && e.op === 'patch')).toHaveLength(callsBeforeOpen);

    // Unrelated app_cb_other is completely unaffected.
    await updateTurnReplyCard(dsB, 'om_turn_cbb', {
      kind: 'final',
      text: 'OTHER_APP_OK',
      card: buildCanonicalFinalReplyCard({ markdown: 'OTHER_APP_OK' }),
      source: 'bridge',
    }, sendB);
    expect(timeline.filter(e => e.appId === 'app_cb_other' && e.op === 'patch' && e.outcome === 'ok')).toHaveLength(1);
  });

  it('does not trip the per-app circuit breaker or block another session after a single progress 429', async () => {
    const ds1 = makeSession('app_shared', 'sid_1', 'om_turn_s1');
    const ds2 = makeSession('app_shared', 'sid_2', 'om_turn_s2');
    const send1 = makeSender(ds1);
    const send2 = makeSender(ds2);
    await updateTurnReplyCard(ds1, 'om_turn_s1', { kind: 'start' }, send1);
    await updateTurnReplyCard(ds2, 'om_turn_s2', { kind: 'start' }, send2);

    const card1Id = timeline[0]!.messageId;
    const card2Id = timeline[1]!.messageId;

    patchHandler = (messageId) => {
      if (messageId === card1Id) throw make429Error({ retryAfter: '20', code: 230020 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds1, {
      turnId: 'om_turn_s1',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'S1_STEP' }],
    }, send1, () => true);

    await vi.advanceTimersByTimeAsync(1200); // t = 5000ms: Session 1 hits chat-level 230020
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);

    // At t = 6000ms: Session 2 delivers its final answer immediately without being delayed or circuit-broken.
    await vi.advanceTimersByTimeAsync(1000);
    const s2Final = buildCanonicalFinalReplyCard({ markdown: 'SESSION_2_FINAL' });
    await updateTurnReplyCard(ds2, 'om_turn_s2', {
      kind: 'final',
      text: 'SESSION_2_FINAL',
      card: s2Final,
      source: 'bridge',
    }, send2);

    const s2Patches = timeline.filter(e => e.op === 'patch' && e.messageId === card2Id);
    expect(s2Patches).toHaveLength(1);
    expect(s2Patches[0]?.atMs).toBe(6000);
    expect(s2Patches[0]?.outcome).toBe('ok');
    expect(s2Patches[0]?.content).toContain('SESSION_2_FINAL');
  });

  it('negative control: non-rate-limit transient 500 on progress still uses normal retries and recovers', async () => {
    const ds = makeSession('app_500', 'sid_500', 'om_turn_500');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_500', { kind: 'start' }, send);

    let attempts = 0;
    patchHandler = () => {
      attempts += 1;
      if (attempts === 1) throw make500Error();
    };

    queueTurnReplyTools(ds, {
      turnId: 'om_turn_500',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'RECOVERED_500_STEP' }],
    }, send, () => true);
    const flushPromise = flushTurnReplyTools(ds, 'om_turn_500');

    await waitUntil(() => attempts >= 1);
    // api-gate retries 500 after 500ms (NOT treated as rate-limit skip).
    await vi.advanceTimersByTimeAsync(600);
    await flushPromise;

    expect(attempts).toBe(2);
    expect(timeline.filter(e => e.op === 'patch' && e.outcome === 'ok')[0]?.content).toContain('RECOVERED_500_STEP');
  });

  it('stops retrying backed-off progress quietly when the session closes mid-backoff', async () => {
    const ds = makeSession('app_close', 'sid_close', 'om_turn_close');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_close', { kind: 'start' }, send);

    patchHandler = () => {
      throw make429Error({ retryAfter: '10', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_close',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'CLOSED_STEP' }],
    }, send, () => ds.session.status !== 'closed');
    await vi.advanceTimersByTimeAsync(1200);
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(1);

    // User closes the session mid-backoff.
    ds.session.status = 'closed';
    await vi.advanceTimersByTimeAsync(20_000);
    await settleIo(20);
    // Zero follow-up PATCHes after session close.
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(1);
  });

  it('human intervention: user Stop (phase=stopping) is not dropped on 429 and is not blocked by backed-off progress', async () => {
    const ds = makeSession('app_stop', 'sid_stop', 'om_turn_stop');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_stop', { kind: 'start' }, send);

    let mode: 'progress429' | 'stopRetryOnce' = 'progress429';
    let stopPatchCalls = 0;
    patchHandler = () => {
      if (mode === 'progress429') throw make429Error({ retryAfter: '20', code: 99991400 });
      stopPatchCalls += 1;
      if (stopPatchCalls === 1) throw make429Error({ retryAfter: '2', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_stop',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'PRE_STOP_STEP' }],
    }, send, () => true);
    await vi.advanceTimersByTimeAsync(1200); // t = 5000ms: progress hits 429 (20s)
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);

    // At t = 6000ms user clicks Stop while progress is in 20s backoff.
    await vi.advanceTimersByTimeAsync(1000);
    mode = 'stopRetryOnce';
    let stopDone = false;
    const stopPromise = updateTurnReplyCard(ds, 'om_turn_stop', { kind: 'phase', phase: 'stopping' }, send)
      .then(() => { stopDone = true; });
    await waitUntil(() => stopPatchCalls >= 1);
    await settleIo(15);
    expect(stopDone).toBe(false);

    // phase=stopping obeys its own 2s Retry-After (not maxRateLimitRetries:0) and succeeds at 8000ms.
    await vi.advanceTimersByTimeAsync(2000);
    await stopPromise;
    expect(stopDone).toBe(true);
    expect(stopPatchCalls).toBe(2);
    expect(timeline.filter(e => e.op === 'patch' && e.outcome === 'ok')).toHaveLength(1);
    expect(timeline.filter(e => e.op === 'patch' && e.outcome === 'ok')[0]?.atMs).toBe(8000);
  });

  it('half-step crash recovery: after absorbPendingTools persists newer tools and crashes before final, recover renders the absorbed tools', async () => {
    const ds = makeSession('app_crash', 'sid_crash', 'om_turn_crash');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_crash', { kind: 'start' }, send);

    let limited = true;
    patchHandler = () => {
      if (limited) throw make429Error({ retryAfter: '20', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_crash',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'PRE_CRASH_1' }],
    }, send, () => true);
    await vi.advanceTimersByTimeAsync(1200); // t = 5000ms: 429 persists pendingPatch with PRE_CRASH_1
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);

    // Newer tool arrives during backoff; settlePendingTurnReplyTools absorbs it locally (then process "crashes" before final runs).
    await vi.advanceTimersByTimeAsync(1000);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_crash',
      entries: [
        { kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'PRE_CRASH_1' },
        { kind: 'tool_call', id: 't2', name: 'Edit', args: '{}', subject: 'PRE_CRASH_2_ABSORBED' },
      ],
    }, send, () => true);
    await settlePendingTurnReplyTools(ds, 'om_turn_crash');

    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_turn_crash' };
    const persisted = store.read(key);
    expect(persisted?.tools.map(t => t.subject)).toContain('PRE_CRASH_2_ABSORBED');
    expect(persisted?.pendingPatch).toBeUndefined();

    // Simulate daemon restart recovery once rate limit clears: recovers cleanly with PRE_CRASH_2_ABSORBED intact.
    limited = false;
    await store.update(key, { kind: 'recover' }, {
      beforeEffect: () => {},
      isWithdrawn: () => false,
      send: async () => { throw new Error('must patch existing card'); },
      patch: (id, body) => patchPublishedGroupCard(ds.larkAppId, ds.chatId, id, body, ds.session.rootMessageId),
      render: rec => buildTurnReplyCard(rec, replyCardPresentation({ replyCardMode: 'unified' } as any, ds.chatId)),
    });
    const okPatch = timeline.find(e => e.op === 'patch' && e.outcome === 'ok');
    expect(okPatch?.content).toContain('PRE_CRASH_2_ABSORBED');
  });

  it('crash recovery re-renders absorbed tools instead of replaying an older final pendingPatch', async () => {
    const key = { larkAppId: 'app_absorb_final_pending', sessionId: 'sid_absorb_final_pending', turnId: 'om_turn_absorb_final_pending' };
    const store = new TurnReplyCardStore(dir);
    store.prepareSync(key, { mode: 'unified', chatId: 'oc_progress_test', rootId: 'om_root_1' });
    const providerPatches: string[] = [];
    const io = {
      beforeEffect: () => {},
      isWithdrawn: () => false,
      send: async () => 'om_card_absorb_final_pending',
      patch: async (_id: string, body: string) => { providerPatches.push(body); },
      render: (record: TurnReplyCardRecord) => buildTurnReplyCard(record, {
        ...replyCardPresentation({ replyCardMode: 'unified' } as any, 'oc_progress_test'),
        showProcess: true,
      }),
    };
    await store.update(key, {
      kind: 'final', text: 'FINAL_PENDING_ALREADY_DELIVERED', source: 'bridge',
      card: buildCanonicalFinalReplyCard({ markdown: 'FINAL_PENDING_ALREADY_DELIVERED' }),
    }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);

    const oldTool = { id: 'bg-old', name: 'Bash', subject: 'OLD_FINAL_PENDING_REVISION' };
    const newTool = { id: 'bg-new', name: 'Bash', subject: 'NEWER_ABSORBED_REVISION_MUST_RECOVER' };
    await expect(store.update(key, {
      kind: 'tools', tools: [oldTool], activity: [{ kind: 'tool', id: oldTool.id }], allowWhileTerminal: true,
    }, {
      ...io,
      patch: async () => { throw new Error('simulated lost PATCH response'); },
    })).rejects.toThrow('simulated lost PATCH response');
    expect(store.read(key)?.pendingPatch?.final).toBe(true);
    expect(store.read(key)?.pendingPatch?.content).toContain('OLD_FINAL_PENDING_REVISION');

    await store.absorbPendingTools(key, {
      tools: [oldTool, newTool],
      activity: [{ kind: 'tool', id: oldTool.id }, { kind: 'tool', id: newTool.id }],
      allowWhileTerminal: true,
    });
    expect(store.read(key)?.tools.map(tool => tool.subject)).toContain('NEWER_ABSORBED_REVISION_MUST_RECOVER');

    const reopened = new TurnReplyCardStore(dir);
    await reopened.update(key, { kind: 'recover' }, {
      ...io,
      send: async () => { throw new Error('recovery must not create a card'); },
    });
    expect(providerPatches.at(-1)).toContain('NEWER_ABSORBED_REVISION_MUST_RECOVER');
    expect(reopened.read(key)?.lastCard).toContain('NEWER_ABSORBED_REVISION_MUST_RECOVER');
    expect(reopened.read(key)?.publishPending).toBeFalsy();
    expect(reopened.read(key)?.pendingPatch).toBeUndefined();

    const patchesAfterRecovery = providerPatches.length;
    await reopened.update(key, { kind: 'recover' }, {
      ...io,
      send: async () => { throw new Error('recovery must not create a card'); },
    });
    expect(providerPatches).toHaveLength(patchesAfterRecovery);
  });

  it('drops a backed-off retry even when newer tools arrived during backoff if external explicit final already delivered', async () => {
    const ds = makeSession('app_ext2', 'sid_ext2', 'om_turn_ext2');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_ext2', { kind: 'start' }, send);

    let limited = true;
    patchHandler = () => {
      if (limited) throw make429Error({ retryAfter: '20', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(3800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_ext2',
      entries: [{ kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'EXT2_STEP_1' }],
    }, send, () => true);
    await vi.advanceTimersByTimeAsync(1200); // t = 5000ms: 429
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= 1 && vi.getTimerCount() > 0);

    // Newer tool queues at 6s during backoff, then external explicit final delivers at 7s.
    await vi.advanceTimersByTimeAsync(1000);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_ext2',
      entries: [
        { kind: 'tool_call', id: 't1', name: 'Read', args: '{}', subject: 'EXT2_STEP_1' },
        { kind: 'tool_call', id: 't2', name: 'Bash', args: '{}', subject: 'EXT2_STEP_2_STALE' },
      ],
    }, send, () => true);

    await vi.advanceTimersByTimeAsync(1000); // t = 7000ms
    limited = false;
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_turn_ext2' };
    await store.update(key, {
      kind: 'final',
      text: 'EXPLICIT_FINAL_WINS',
      card: buildCanonicalFinalReplyCard({ markdown: 'EXPLICIT_FINAL_WINS' }),
      source: 'explicit',
    }, {
      beforeEffect: () => {},
      isWithdrawn: () => false,
      send: async () => { throw new Error('must patch existing card'); },
      patch: (id, body) => patchPublishedGroupCard(ds.larkAppId, ds.chatId, id, body, ds.session.rootMessageId),
      render: rec => buildTurnReplyCard(rec, replyCardPresentation({ replyCardMode: 'unified' } as any, ds.chatId)),
    });
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(2);

    // Backed-off timer fires at 25s → sees finalDelivered=true and drops quietly without churning the final card.
    await vi.advanceTimersByTimeAsync(25_000);
    await settleIo(20);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(2);
  });

  it('still allows post-terminal background progress (cotHeldForBackground) to recover after a 429', async () => {
    const ds = makeSession('app_bg', 'sid_bg', 'om_turn_bg');
    const send = makeSender(ds);
    await updateTurnReplyCard(ds, 'om_turn_bg', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_turn_bg', {
      kind: 'final',
      text: 'MAIN_FINAL_DONE',
      card: buildCanonicalFinalReplyCard({ markdown: 'MAIN_FINAL_DONE' }),
      source: 'bridge',
    }, send);
    await settleTurnReplyCardTerminal(ds, {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_bg',
      status: 'completed',
    }, send, () => true);

    const patchesBeforeBg = timeline.filter(e => e.op === 'patch').length;
    ds.cotHeldForBackground = { turnId: 'om_turn_bg' };
    patchHandler = (_id, _content, atMs) => {
      if (atMs < 6_000) throw make429Error({ retryAfter: '4', code: 99991400 });
    };

    await vi.advanceTimersByTimeAsync(800);
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_bg',
      entries: [{ kind: 'tool_call', id: 'bg1', name: 'Bash', args: '{}', subject: 'BG_TASK_STEP' }],
    }, send, () => true);
    await vi.advanceTimersByTimeAsync(1200); // t = 2000ms → 429 (Retry-After: 4s → retry at 6000ms)
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= patchesBeforeBg + 1 && vi.getTimerCount() > 0);

    await vi.advanceTimersByTimeAsync(4000); // t = 6000ms → retries and succeeds!
    await waitUntil(() => timeline.filter(e => e.op === 'patch').length >= patchesBeforeBg + 2);
    await settleIo(20);

    const bgPatches = timeline.filter(e => e.op === 'patch').slice(patchesBeforeBg);
    expect(bgPatches).toHaveLength(2);
    expect(bgPatches[0]?.outcome).toBe('429');
    expect(bgPatches[1]?.outcome).toBe('ok');
    expect(bgPatches[1]?.atMs).toBe(6000);
    expect(bgPatches[1]?.content).toContain('BG_TASK_STEP');
    expect(bgPatches[1]?.content).toContain('MAIN_FINAL_DONE');
  });

  it('republishes terminal background tools absorbed by a duplicate final', async () => {
    const ds = makeSession('app_bg_absorb', 'sid_bg_absorb', 'om_turn_bg_absorb');
    const send = makeSender(ds);
    const finalCard = buildCanonicalFinalReplyCard({ markdown: 'BG_ABSORB_FINAL' });
    await updateTurnReplyCard(ds, 'om_turn_bg_absorb', { kind: 'start' }, send);
    await updateTurnReplyCard(ds, 'om_turn_bg_absorb', {
      kind: 'final', text: 'BG_ABSORB_FINAL', card: finalCard, source: 'bridge', senderPluginId: 'plugin-a',
    }, send);
    await settleTurnReplyCardTerminal(ds, {
      turnId: 'om_turn_bg_absorb', status: 'completed',
    }, send, () => true);
    const key = { larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: 'om_turn_bg_absorb' };
    const ownerBeforeRetry = new TurnReplyCardStore(dir).read(key)?.senderPluginId;
    expect(ownerBeforeRetry).toBe('plugin-a');

    ds.cotHeldForBackground = { turnId: 'om_turn_bg_absorb' };
    queueTurnReplyTools(ds, {
      turnId: 'om_turn_bg_absorb',
      entries: [{ kind: 'tool_call', id: 'bg_absorbed', name: 'Bash', args: '{}', subject: 'BG_ABSORBED_MUST_PUBLISH' }],
    }, send, () => true);
    const patchesBeforeDuplicate = timeline.filter(e => e.op === 'patch').length;

    const retryCard = buildCanonicalFinalReplyCard({ markdown: 'PLUGIN_B_RETRY_MUST_NOT_REPLACE_FINAL' });
    const republished = await updateTurnReplyCard(ds, 'om_turn_bg_absorb', {
      kind: 'final', text: 'BG_ABSORB_FINAL', card: retryCard, source: 'bridge', senderPluginId: 'plugin-b',
    }, send);

    const patches = timeline.filter(e => e.op === 'patch');
    expect(patches).toHaveLength(patchesBeforeDuplicate + 1);
    expect(patches.at(-1)?.outcome).toBe('ok');
    expect(patches.at(-1)?.content).toContain('BG_ABSORBED_MUST_PUBLISH');
    expect(patches.at(-1)?.content).toContain('BG_ABSORB_FINAL');
    expect(patches.at(-1)?.content).not.toContain('PLUGIN_B_RETRY_MUST_NOT_REPLACE_FINAL');
    const record = new TurnReplyCardStore(dir).read(key);
    expect(record?.lastCard).toContain('BG_ABSORBED_MUST_PUBLISH');
    expect(record?.publishPending).toBeFalsy();
    expect(record?.senderPluginId).toBe('plugin-a');
    expect(selectUnifiedTransportProvenanceOwner(republished, 'plugin-b')).toBe('plugin-a');

    await vi.advanceTimersByTimeAsync(30_000);
    await settleIo(20);
    expect(timeline.filter(e => e.op === 'patch')).toHaveLength(patchesBeforeDuplicate + 1);
  });
});
