/**
 * 限额状态的粘性与自愈（daemon 侧 screen_update / screenshot_uploaded 处理器）。
 *
 * 背景：限额状态一旦命中会粘在 ds.usageLimit 上，直到下一轮用户消息才清除。
 * 2026-08 的线上误报（Codex/Hermes）有一类是：CLI 实际仍在工作（worker 持续
 * 上报 working），卡片却一直显示「限额已达」。修复约定：
 *   - worker 帧带新鲜 usageLimit → limited（权威判定）
 *   - worker 帧无 usageLimit 且状态为 working/analyzing → 旧限额是误报，清除
 *   - worker 帧无 usageLimit 且状态为 idle/stalled → 保持 limited（冷却/重试 UX）
 *
 * Run: pnpm vitest run test/usage-limit-sticky-recovery.test.ts
 */
import { EventEmitter } from 'node:events';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/utils/pty.js', () => ({
  spawn: vi.fn(() => ({
    onData: vi.fn(),
    onExit: vi.fn(),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

import { registerBot } from '../src/bot-registry.js';
import { clearUsageLimitState, closeSession, initWorkerPool, restoreUsageLimitRuntimeState, setActiveSessionsRegistry, __testOnly_setupWorkerHandlers } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import type { CliUsageLimitState } from '../src/utils/cli-usage-limit.js';
import { detectCliUsageLimit, reconcileUsageLimitState, usageLimitStateKey } from '../src/utils/cli-usage-limit.js';
import {
  ANTIGRAVITY_QUOTA_HISTORY_LIMIT, extractAntigravityErrorComposerKey, isAntigravityWorkingScreen, rememberAntigravityQuota,
} from '../src/adapters/cli/antigravity.js';
import { createUsageLimitTracker } from '../src/utils/usage-limit-tracker.js';
import { stripAnsiScreenText } from '../src/utils/idle-detector.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import type { WorkerToDaemon } from '../src/types.js';
import { antigravityScreenProducer } from './helpers/antigravity-screen-recovery.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';

function annotateComposerFixture(screen: string, state: CliUsageLimitState): CliUsageLimitState {
  const key = extractAntigravityErrorComposerKey(screen);
  return key ? { ...state, source: 'antigravity-error-composer', nativeEpisodeKey: key } : state;
}

const APP = 'limit_app';

function makeDs(over: Partial<DaemonSession> = {}): DaemonSession {
  // status:'active' 是 screen_update 处理器 ownsLifecycleMutation 守卫的要求；
  // workerPort 让 workerHasInitialized 通过（与 turn-reactions 测试同型）。
  const session: any = { sessionId: 'sess-' + Math.random().toString(36).slice(2), chatId: 'oc_x', rootMessageId: 'om_root', status: 'active' };
  return { session, larkAppId: APP, chatId: 'oc_x', scope: 'chat', ...over } as unknown as DaemonSession;
}

function makeFakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.send = vi.fn();
  worker.kill = vi.fn();
  worker.pid = 4242;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  return worker;
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
}

async function dispatch(worker: EventEmitter, message: WorkerToDaemon): Promise<void> {
  for (const listener of worker.listeners('message')) await listener(message);
  await vi.advanceTimersByTimeAsync(0);
}

function rateLimitState(): CliUsageLimitState {
  return {
    limited: true,
    kind: 'rate',
    retryAtMs: Date.now() + 60_000,
    retryLabel: '5-10 min',
    retryReady: false,
  };
}

describe('usage-limit sticky state self-heal', () => {
  afterEach(() => {
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    process.env.SESSION_DATA_DIR = mkdtempSync(join(tmpdir(), 'botmux-limit-'));
    sessionStore.init(APP);
    registerBot({
      larkAppId: APP,
      larkAppSecret: 's',
      cliId: 'claude-code',
      allowedUsers: ['ou_o'],
      disableStreamingCard: true,
    });
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
  });

  it('limited → working(无 usageLimit) 自愈：清除限额状态', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: '429 Too Many Requests', status: 'limited', usageLimit: rateLimitState() });
    await flush();
    expect(ds.usageLimit).toBeDefined();
    expect(ds.lastScreenStatus).toBe('limited');

    // CLI 恢复工作：worker 上报 working 且不带新鲜 usageLimit。
    worker.emit('message', { type: 'screen_update', content: 'working output continues', status: 'working' });
    await flush();

    expect(ds.usageLimit).toBeUndefined();
    expect(ds.usageLimitRetryTimer).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('working');
  });

  it('keeps a relative refusal deadline across repeated worker screenshots and a persisted restore', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const text = 'Individual quota reached. Resets in 1m.\nError ID: episode-one';
    const initial = detectCliUsageLimit(text);
    if (!initial.limited) throw new Error('Expected relative quota');
    worker.emit('message', { type: 'screen_update', content: text, status: 'limited', usageLimit: initial });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.usageLimit?.retryAtMs).toBe(initial.retryAtMs);
    await vi.advanceTimersByTimeAsync(20_000);
    const repeated = detectCliUsageLimit(text);
    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_relative', status: 'limited', usageLimit: repeated });
    await vi.advanceTimersByTimeAsync(0);
    expect(ds.usageLimit?.retryAtMs).toBe(initial.retryAtMs);

    const restored = makeDs({ usageLimit: JSON.parse(JSON.stringify(ds.usageLimit)) });
    restoreUsageLimitRuntimeState(restored);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(restored.usageLimit?.retryReady).toBe(true);
    expect(ds.usageLimit?.retryReady).toBe(true);
  });

  it('keeps a native quota through syslog/screenshot noise and SQLite reload, then releases on actual CLI work', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_native', 'native error', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const text = '⚠ Individual quota reached. Resets in 1m.\nError ID: native-episode\n────\n>\n────\n';
    const detected = detectCliUsageLimit(text);
    if (!detected.limited) throw new Error('Expected relative quota');
    const initial = annotateComposerFixture(text, detected);
    await dispatch(worker, { type: 'screen_update', content: text, status: 'limited', usageLimit: initial });
    await vi.advanceTimersByTimeAsync(20_000);
    await dispatch(worker, { type: 'screen_update', content: 'kernel: unrelated interface state changed', status: 'working' });
    await dispatch(worker, { type: 'screenshot_uploaded', imageKey: 'img_noise', status: 'working' });
    expect(ds.lastScreenStatus).toBe('limited');
    expect(ds.usageLimit?.retryAtMs).toBe(initial.retryAtMs);
    const stored = sessionStore.getSessionFresh(session.sessionId)!;
    const restoredWorker = makeFakeWorker();
    const restored = makeDs({ session: stored, usageLimit: stored.usageLimit, worker: restoredWorker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(restored, restoredWorker);
    restoreUsageLimitRuntimeState(restored);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(restored.usageLimit?.retryReady).toBe(true);
    expect(restored.usageLimit?.retryAtMs).toBe(initial.retryAtMs);
    await dispatch(restoredWorker, { type: 'screen_update', content: '⣻ Running command...\n>\nesc to cancel · 1 task(s)', status: 'working' });
    expect(restored.lastScreenStatus).toBe('working');
    expect(restored.usageLimit).toBeUndefined();
  });

  it.each(['screen_update', 'screenshot_uploaded'] as const)('clears a past-reset native quota on a %s without a fresh limit', async type => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_expired_native', 'expired native error', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const text = '⚠ Individual quota reached. Resets in 1m.\nError ID: expired-native\n────\n>\n────\n';
    const detected = detectCliUsageLimit(text);
    if (!detected.limited) throw new Error('Expected relative quota');
    const initial = annotateComposerFixture(text, detected);
    await dispatch(worker, { type: 'screen_update', content: text, status: 'limited', usageLimit: initial });

    await vi.advanceTimersByTimeAsync(60_000);
    const idleFrame = type === 'screen_update'
      ? { type, content: text, status: 'idle' } as const
      : { type, imageKey: 'img_stale_quota', status: 'idle' } as const;

    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected expired quota clear failure'); });
    await dispatch(worker, idleFrame);
    expect(ds.usageLimit?.relativeResetKey).toBe(initial.relativeResetKey);
    expect(ds.lastScreenStatus).toBe('limited');
    sessionStore.__testOnly_setBeforeRowPersist(undefined);

    // Local fenced retry clears without needing a second worker frame.
    await vi.advanceTimersByTimeAsync(600);
    expect(ds.lastScreenStatus).toBe('idle');
    expect(ds.usageLimit).toBeUndefined();
    const stored = sessionStore.getSessionFresh(session.sessionId);
    expect(stored?.usageLimit).toBeUndefined();
    expect(stored?.antigravityQuotaHistory).toMatchObject([{
      relativeResetKey: initial.relativeResetKey,
      retryAtMs: initial.retryAtMs,
    }]);
  });

  it.each(['first-write', 'legacy-clear'] as const)('persists cleared native quota history after a %s failure', async path => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_native_history_retry', 'native history retry', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const content = '⚠ Individual quota reached. Resets in 1m.\nError ID: old\n────\n>\n────\n';
    const detected = detectCliUsageLimit(content);
    if (!detected.limited) throw new Error('Expected relative quota');
    const limit = annotateComposerFixture(content, detected);
    const idle = { type: 'screen_update', content, status: 'idle' } as const;
    const failWrite = () => { throw new Error('injected SQLite write failure'); };

    if (path === 'first-write') {
      sessionStore.__testOnly_setBeforeRowPersist(failWrite);
      await dispatch(worker, { ...idle, status: 'limited', usageLimit: limit });
      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      await vi.advanceTimersByTimeAsync(60_000);
      await dispatch(worker, idle);
    } else {
      await vi.advanceTimersByTimeAsync(60_000);
      session.usageLimit = { ...limit, retryReady: true };
      sessionStore.updateSession(session);
      ds.usageLimit = session.usageLimit;
      restoreUsageLimitRuntimeState(ds);
      expect(sessionStore.getSessionFresh(session.sessionId)?.antigravityQuotaHistory).toMatchObject([
        { relativeResetKey: limit.relativeResetKey, retryAtMs: limit.retryAtMs },
      ]);
      sessionStore.__testOnly_setBeforeRowPersist(failWrite);
      await dispatch(worker, idle);
      expect(ds.lastScreenStatus).toBe('limited');
      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      await vi.advanceTimersByTimeAsync(600);
    }
    const stored = sessionStore.getSessionFresh(session.sessionId);
    expect(stored?.usageLimit).toBeUndefined();
    expect(stored?.antigravityQuotaHistory).toMatchObject([{ relativeResetKey: limit.relativeResetKey, retryAtMs: limit.retryAtMs }]);
  });

  it.each(['active partial', 'cleared partial'])('persists the first deadline when composer confirmation arrives after expiry (%s)', async path => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_late_composer', 'late composer', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const usageLimitTracker = createUsageLimitTracker({ isRateKindSuppressed: () => false, isOutputActive: () => false });
    type UsageFrame = Pick<Extract<WorkerToDaemon, { type: 'screen_update' }>, 'status' | 'usageLimit' | 'expiredAntigravityQuota'>;
    const classify = loadWorkerFunction<(content: string, status: 'idle') => UsageFrame>(
      'classifyUsageLimitWithNativeEvidence', {
        cliAdapter: { id: 'antigravity' }, backendScreenEvidenceIsAuthoritativeForMutation: () => true,
        stripAnsiScreenText, isAntigravityWorkingScreen, usageLimitTracker,
        reconcileUsageLimitState, rememberAntigravityQuota, antigravityQuotaHistory: undefined,
        unconfirmedAntigravityQuotas: new Map(), ANTIGRAVITY_QUOTA_HISTORY_LIMIT,
      },
    );
    const partial = '⚠ Individual quota reached. Resets in 1m.\nError ID: late-composer';
    const first = classify(partial, 'idle');
    expect(first.usageLimit?.source).toBeUndefined();
    const report = (content: string, evidence: ReturnType<typeof classify>) => dispatch(worker, { type: 'screen_update', content, ...evidence });
    await report(partial, first);
    await vi.advanceTimersByTimeAsync(60_000);
    await report(partial, classify(partial, 'idle'));
    if (path === 'cleared partial') {
      clearUsageLimitState(ds);
      ds.lastScreenStatus = 'idle';
    }
    const composer = partial + '\n────\n>\n────\n';
    const turn = usageLimitTracker.beginTurn(partial);
    const expired = classify(composer, 'idle');
    expect(expired.status).toBe('idle');
    expect(expired.usageLimit).toBeUndefined();
    expect(usageLimitTracker.detectedThisTurn(turn)).toBe(false);
    if (path === 'cleared partial') {
      sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected history write failure'); });
      await report(composer, expired);
      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      // Automatic local persistence retry commits history without needing a second worker frame.
      await vi.advanceTimersByTimeAsync(600);
    } else {
      await report(composer, expired);
    }

    const stored = sessionStore.getSessionFresh(session.sessionId);
    expect(stored?.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('idle');
    expect(stored?.antigravityQuotaHistory).toMatchObject([{
      source: 'antigravity-error-composer', relativeResetKey: first.usageLimit?.relativeResetKey,
      retryAtMs: first.usageLimit?.retryAtMs,
    }]);
    expect(ds.rateLimitNotifiedKey).toBeUndefined();
    const writes = vi.fn();
    sessionStore.__testOnly_setBeforeRowPersist(writes);
    await report(composer, classify(composer, 'idle'));
    expect(writes).not.toHaveBeenCalled();
  });

  it('restores both native quota episodes with their first deadlines from SQLite', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_native_history', 'native history', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const oldBanner = '⚠ Individual quota reached. Resets in 1m.\nError ID: old\n────\n>\n────\n';
    const newBanner = oldBanner.replace('Error ID: old', 'Error ID: new');
    const emitQuota = async (content: string) => {
      const detected = detectCliUsageLimit(content);
      if (!detected.limited) throw new Error('Expected relative quota');
      const usageLimit = annotateComposerFixture(content, detected);
      await dispatch(worker, { type: 'screen_update', content, status: 'limited', usageLimit });
      return usageLimit;
    };

    const first = await emitQuota(oldBanner);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = await emitQuota(newBanner);
    await vi.advanceTimersByTimeAsync(1_000);
    const write = vi.fn();
    sessionStore.__testOnly_setBeforeRowPersist(write);
    await emitQuota(newBanner);
    expect(write).not.toHaveBeenCalled();
    await dispatch(worker, { type: 'screen_update', content: oldBanner, status: 'idle' });
    expect(ds.usageLimit?.relativeResetKey).toBe(second.relativeResetKey);

    const stored = sessionStore.getSessionFresh(session.sessionId)!;
    const restored = makeDs({ session: stored, usageLimit: stored.usageLimit });
    restoreUsageLimitRuntimeState(restored);
    expect(restored.session.antigravityQuotaHistory).toEqual([first, second]);
    expect(restored.usageLimit?.retryAtMs).toBe(second.retryAtMs);
  });

  it('notifies a fresh refusal after the old window without an intervening idle frame', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const oldBanner = '⚠ Individual quota reached. Resets in 1m.\nError ID: initial\n────\n>\n────\n';
    const detected = detectCliUsageLimit(oldBanner);
    if (!detected.limited) throw new Error('Expected relative quota');
    const initial = annotateComposerFixture(oldBanner, detected);
    await dispatch(worker, { type: 'screen_update', content: oldBanner, status: 'limited', usageLimit: initial });
    expect(ds.rateLimitNotifiedKey).toBe(usageLimitStateKey(initial));

    await vi.advanceTimersByTimeAsync(60_000);
    const fresh = rateLimitState();
    await dispatch(worker, { type: 'screen_update', content: '429 Too Many Requests', status: 'limited', usageLimit: fresh });
    expect(ds.usageLimit).toBe(fresh);
    expect(ds.rateLimitNotifiedKey).toBe(usageLimitStateKey(fresh));
  });

  it('persists native provenance when a partial quota frame later gains its complete composer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_provenance', 'native quota provenance', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const partial = '⚠ Individual quota reached. Resets in 1m.\nError ID: partial-episode';
    const initial = detectCliUsageLimit(partial);
    if (!initial.limited) throw new Error('Expected quota');
    await dispatch(worker, { type: 'screen_update', content: partial, status: 'limited', usageLimit: initial });
    await vi.advanceTimersByTimeAsync(10_000);
    const complete = partial + '\n────\n>\n────\n';
    const confirmed = annotateComposerFixture(complete, initial);
    await dispatch(worker, { type: 'screen_update', content: complete, status: 'limited', usageLimit: confirmed });
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit?.source).toBe('antigravity-error-composer');
    expect(ds.usageLimit?.retryAtMs).toBe(initial.retryAtMs);
  });

  it('retries a failed first persistence without moving the episode deadline or losing its timer', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_retry', 'retry state write', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const text = 'Individual quota reached. Resets in 1m.\nError ID: write-episode';
    const initial = detectCliUsageLimit(text);
    if (!initial.limited) throw new Error('Expected relative quota');
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected quota write failure'); });
    await dispatch(worker, { type: 'screen_update', content: text, status: 'limited', usageLimit: initial });
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    const repeated = detectCliUsageLimit(text);
    if (!repeated.limited) throw new Error('Expected repeated quota');
    await dispatch(worker, { type: 'screen_update', content: text, status: 'limited', usageLimit: repeated });
    expect(ds.usageLimit?.retryAtMs).toBe(initial.retryAtMs);
    expect(ds.usageLimitRetryTimer).toBeDefined();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(ds.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit?.retryReady).toBe(true);
  });

  it.each(['timer', 'expired restore'] as const)('retries a failed retry-ready write from %s on the next unchanged frame', async path => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_ready_write', 'retry-ready write', 'group', 'chat');
    const ds = makeDs({ worker, workerPort: 9999, session });
    __testOnly_setupWorkerHandlers(ds, worker);
    const text = 'Individual quota reached. Resets in 1m.\nError ID: ready-write-episode';
    const initial = detectCliUsageLimit(text);
    if (!initial.limited) throw new Error('Expected relative quota');
    await dispatch(worker, { type: 'screen_update', content: text, status: 'limited', usageLimit: initial });
    if (path === 'expired restore') {
      clearTimeout(ds.usageLimitRetryTimer);
      ds.usageLimitRetryTimer = undefined;
    }
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected retry-ready write failure'); });
    await vi.advanceTimersByTimeAsync(60_000);
    if (path === 'expired restore') expect(() => restoreUsageLimitRuntimeState(ds)).toThrow('injected retry-ready write failure');
    expect(ds.usageLimitPersistPending).toBe(true);
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    const repeated = detectCliUsageLimit(text);
    if (!repeated.limited) throw new Error('Expected repeated quota');
    await dispatch(worker, { type: 'screen_update', content: text, status: 'limited', usageLimit: repeated });
    expect(ds.usageLimit?.retryAtMs).toBe(initial.retryAtMs);
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit?.retryReady).toBe(true);
    expect(ds.usageLimitPersistPending).toBe(false);
  });

  it('does not release a long restored quota when the platform timer reaches its maximum delay', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const resetAfter = 30 * 24 * 60 * 60 * 1000;
    const ds = makeDs({ usageLimit: { ...rateLimitState(), retryAtMs: Date.now() + resetAfter } });
    restoreUsageLimitRuntimeState(ds);
    await vi.advanceTimersByTimeAsync(resetAfter - 1);
    expect(ds.usageLimit?.retryReady).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(ds.usageLimit?.retryReady).toBe(true);
  });

  it('ignores an old retry timer after active work clears the quota', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    worker.emit('message', { type: 'screen_update', content: 'limited', status: 'limited', usageLimit: rateLimitState() });
    await vi.advanceTimersByTimeAsync(0);
    worker.emit('message', { type: 'screen_update', content: 'new output', status: 'working' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('working');
  });

  it('limited → idle(无 usageLimit) 保持 limited：冷却/重试 UX 不被普通 idle 帧冲掉', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const limit = rateLimitState();
    await dispatch(worker, { type: 'screen_update', content: '429 Too Many Requests', status: 'limited', usageLimit: limit });
    await dispatch(worker, { type: 'screen_update', content: 'still blocked', status: 'idle' });

    expect(ds.usageLimit).toBeDefined();
    expect(ds.lastScreenStatus).toBe('limited');
  });

  it.each(['screen_update', 'screenshot_uploaded'] as const)('clears restored agy quota on authoritative ready-composer recovery via %s', async type => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_ready', 'quota recovery', 'group', 'chat');
    session.cliId = 'antigravity';
    const limit: CliUsageLimitState = { ...rateLimitState(), kind: 'usage', source: 'antigravity-error-composer' };
    const ds = makeDs({ session, worker, workerPort: 9999, usageLimit: limit });
    __testOnly_setupWorkerHandlers(ds, worker);
    restoreUsageLimitRuntimeState(ds);
    expect(ds.usageLimitRetryTimer).toBeDefined();
    await dispatch(worker, type === 'screen_update'
      ? { type, content: 'old quota text in the display snapshot', status: 'idle', usageLimitRecovery: 'antigravity-ready-composer' }
      : { type, imageKey: 'img_recovered', status: 'idle', usageLimitRecovery: 'antigravity-ready-composer' });
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('idle');
    expect(ds.usageLimitRetryTimer).toBeUndefined();
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ds.usageLimit).toBeUndefined();
    // Recovery is not a permanent exemption: a later native refusal still wins.
    await dispatch(worker, { type: 'screen_update', content: 'new quota refusal', status: 'limited', usageLimit: limit, usageLimitRecovery: 'antigravity-ready-composer' });
    expect(ds.lastScreenStatus).toBe('limited');
    expect(ds.usageLimit).toBeDefined();
  });

  it.each([
    { proof: 'recovery', type: 'screen_update' },
    { proof: 'recovery', type: 'screenshot_uploaded' },
    { proof: 'expiry', type: 'screen_update' },
    { proof: 'expiry', type: 'screenshot_uploaded' },
  ] as const)('applies restored pre-ready $proof via $type before the sole worker edge is deduplicated', async ({ proof, type }) => {
    vi.setSystemTime(new Date(2026, 9, 1));
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_pre_ready', 'pre-ready recovery', 'group', 'chat');
    session.cliId = 'antigravity';
    const limit: CliUsageLimitState = {
      ...rateLimitState(), kind: 'usage', source: 'antigravity-error-composer',
      nativeEpisodeKey: 'composer:pre-ready', relativeResetKey: 'usage:60000:pre-ready',
    };
    Object.assign(session, {
      usageLimit: limit,
      antigravityQuotaHistory: [limit],
      antigravityQuotaCursor: { lastConfirmed: limit, recoveredEpisodeKey: null },
    });
    sessionStore.updateSession(session);
    const ds = makeDs({
      session, worker, workerPort: null, usageLimit: limit,
      antigravityQuotaHistory: [limit],
      antigravityQuotaCursor: { lastConfirmed: limit, recoveredEpisodeKey: null },
    });
    __testOnly_setupWorkerHandlers(ds, worker);
    restoreUsageLimitRuntimeState(ds);

    const frames: WorkerToDaemon[] = [];
    const pending: Promise<void>[] = [];
    const producer = antigravityScreenProducer(frame => {
      frames.push(frame);
      pending.push(dispatch(worker, frame));
    });
    producer.scope.antigravityActiveQuota = limit;
    producer.scope.antigravityQuotaHistory = [limit];
    producer.scope.antigravityQuotaCursor = { lastConfirmed: limit, recoveredEpisodeKey: null };
    if (proof === 'recovery') {
      producer.screen('output\n────\n> Auto mode: edits & safe commands\nauto-approved (shift+tab to cycle)\n────\n? for shortcuts');
    } else {
      producer.screen('⚠ Individual quota reached. Resets in 1m.\nError ID: pre-ready\n────\n>\n────');
      await vi.advanceTimersByTimeAsync(61_000);
    }

    if (type === 'screen_update') {
      producer.start();
      await vi.advanceTimersByTimeAsync(100);
    } else {
      await dispatch(worker, { type: 'capture_identity', revision: 0 } as WorkerToDaemon);
      await producer.screenshot();
    }
    await Promise.all(pending.splice(0));
    expect(frames).toHaveLength(1);
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('idle');
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();

    worker.emit('message', { type: 'ready', port: 9999, token: 'tok' });
    if (type === 'screen_update') await vi.advanceTimersByTimeAsync(500);
    else await producer.screenshot();
    await Promise.all(pending.splice(0));
    expect(frames).toHaveLength(1);
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('idle');
  });

  it.each([9999, null])('does not apply agy ready-composer recovery to another CLI (workerPort=%s)', async workerPort => {
    vi.useFakeTimers();
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_other_cli', 'other CLI quota', 'group', 'chat');
    session.cliId = 'codex';
    const ds = makeDs({ session, worker, workerPort, usageLimit: rateLimitState() });
    __testOnly_setupWorkerHandlers(ds, worker);
    await dispatch(worker, { type: 'screen_update', content: '', status: 'idle', usageLimitRecovery: 'antigravity-ready-composer' });
    expect(ds.usageLimit).toBeDefined();
    expect(ds.lastScreenStatus).toBe('limited');
  });

  it.each(['screen', 'screenshot'] as const)('delivers ready evidence after capture failure with unchanged %s content', async mode => {
    vi.useFakeTimers();
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_sampler', 'quota sampler recovery', 'group', 'chat');
    session.cliId = 'antigravity';
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const pending: Promise<void>[] = [];
    const frames: WorkerToDaemon[] = [];
    const producer = antigravityScreenProducer(frame => { frames.push(frame); pending.push(dispatch(worker, frame)); });
    const step = async () => {
      if (mode === 'screen') await vi.advanceTimersByTimeAsync(100);
      else await producer.screenshot();
      await Promise.all(pending.splice(0));
    };
    if (mode === 'screen') producer.start();
    else await dispatch(worker, { type: 'capture_identity', revision: 0 });
    producer.screen('⚠ Individual quota reached. Resets in 1h.\nError ID: sampler\n────\n>\n────');
    await step();
    expect(ds.usageLimit).toBeDefined();
    producer.screen('', true);
    await step();
    expect(ds.usageLimit).toBeDefined();
    producer.screen('output\n────\n> Auto mode: edits & safe commands\nauto-approved (shift+tab to cycle)\n────\n? for shortcuts');
    await step();
    expect(ds.lastScreenStatus).toBe('idle');
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();
    const delivered = frames.length;
    await step(); await step();
    expect(frames).toHaveLength(delivered);
    expect(frames.filter(frame => 'usageLimitRecovery' in frame)).toHaveLength(1);
  });

  it.each(['success', 'fresh refusal', 'worker replaced', 'session suspended'] as const)('retries one real sampler proof after SQLite rollback: %s', async outcome => {
    vi.useFakeTimers();
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_recovery_write', 'quota recovery retry', 'group', 'chat');
    session.cliId = 'antigravity';
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const pending: Promise<void>[] = [];
    const frames: WorkerToDaemon[] = [];
    const producer = antigravityScreenProducer(frame => { frames.push(frame); pending.push(dispatch(worker, frame)); });
    producer.screen('⚠ Individual quota reached. Resets in 1h.\nError ID: recovery\n────\n>\n────');
    producer.start();
    await vi.advanceTimersByTimeAsync(100); await Promise.all(pending.splice(0));
    const original = ds.usageLimit;
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected recovery write failure'); });
    producer.screen('output\n────\n>\n────\n? for shortcuts');
    await vi.advanceTimersByTimeAsync(100); await Promise.all(pending.splice(0));
    expect(ds.usageLimit).toBe(original);
    expect(ds.usageLimitRetryTimer).toBeDefined();
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeDefined();
    // No more producer ticks: recovery must not require a second IPC frame.
    clearInterval(producer.scope.screenUpdateTimer);
    await vi.advanceTimersByTimeAsync(500); // first local retry also rolls back
    expect(ds.usageLimit).toBe(original);
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    if (outcome === 'fresh refusal') {
      await dispatch(worker, { type: 'screen_update', content: 'new refusal', status: 'limited', usageLimit: original });
    } else if (outcome === 'worker replaced') ds.worker = makeFakeWorker();
    else if (outcome === 'session suspended') ds.session.status = 'suspended';
    await vi.advanceTimersByTimeAsync(2_000);
    expect(frames.filter(frame => 'usageLimitRecovery' in frame)).toHaveLength(1);
    if (outcome === 'success') {
      expect(ds.lastScreenStatus).toBe('idle');
      expect(ds.usageLimit).toBeUndefined();
      expect(ds.usageLimitRetryTimer).toBeUndefined();
      expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();
    } else {
      expect(ds.usageLimit).toBeDefined();
      expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeDefined();
    }
  });

  it('retains one accepted proof across the quota retry-ready transition and prolonged SQLite outage', async () => {
    vi.useFakeTimers();
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_adversarial_expiry', 'retry overlap', 'group', 'chat');
    session.cliId = 'antigravity';
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const pending: Promise<void>[] = [];
    const frames: WorkerToDaemon[] = [];
    const producer = antigravityScreenProducer(frame => { frames.push(frame); pending.push(dispatch(worker, frame)); });
    producer.screen('⚠ Individual quota reached. Resets in 1s.\nError ID: overlap\n────\n>\n────');
    producer.start();
    await vi.advanceTimersByTimeAsync(100); await Promise.all(pending.splice(0));
    expect(ds.usageLimit).toBeDefined();
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('outage spanning deadline'); });
    producer.screen('output\n────\n>\n────\n? for shortcuts');
    await vi.advanceTimersByTimeAsync(100); await Promise.all(pending.splice(0));
    clearInterval(producer.scope.screenUpdateTimer);
    await vi.advanceTimersByTimeAsync(1000);
    expect(ds.usageLimit?.retryReady).toBe(true);
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    await vi.advanceTimersByTimeAsync(5000);
    expect(frames.filter(frame => 'usageLimitRecovery' in frame)).toHaveLength(1);
    expect(ds.usageLimit).toBeUndefined();
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();
  });

  it('sends readiness after upload-time capture failure even when screenshot pixels remain unchanged', async () => {
    vi.useFakeTimers();
    const frames: WorkerToDaemon[] = [];
    const producer = antigravityScreenProducer(frame => frames.push(frame));
    producer.screen('output\n────\n>\n────\n? for shortcuts');
    let finish!: (key: string) => void;
    producer.scope.uploadImageBuffer = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const upload = producer.screenshot();
    await Promise.resolve(); await Promise.resolve();
    producer.screen('', true);
    finish('first-image'); await upload;
    expect(frames[0]).not.toHaveProperty('usageLimitRecovery');
    producer.screen('output\n────\n>\n────\n? for shortcuts');
    producer.scope.uploadImageBuffer = vi.fn(async () => 'same-image');
    await producer.screenshot();
    expect(frames).toHaveLength(2);
    expect(frames[1]).toHaveProperty('usageLimitRecovery', 'antigravity-ready-composer');
    await producer.screenshot();
    expect(frames).toHaveLength(2);
  });

  it('new worker can retain its proof before the retired worker retry timer fires', async () => {
    vi.useFakeTimers();
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_generation', 'retry generation handover', 'group', 'chat');
    session.cliId = 'antigravity';
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    await dispatch(worker, { type: 'screen_update', content: 'native error', status: 'limited', usageLimit: { ...rateLimitState(), kind: 'usage', source: 'antigravity-error-composer' } });
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('outage across worker replacement'); });
    await dispatch(worker, { type: 'screen_update', content: 'ready', status: 'idle', usageLimitRecovery: 'antigravity-ready-composer' });
    const successor = makeFakeWorker();
    ds.worker = successor;
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    __testOnly_setupWorkerHandlers(ds, successor);
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('new clear still fails'); });
    await dispatch(successor, { type: 'screen_update', content: 'ready', status: 'idle', usageLimitRecovery: 'antigravity-ready-composer' });
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    await vi.advanceTimersByTimeAsync(5000);
    expect(ds.usageLimit).toBeUndefined();
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();
  });

  it('persists a fresh refusal after recovery and refusal writes both fail without another frame', async () => {
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_new_limit_write', 'new limit persistence owner', 'group', 'chat');
    session.cliId = 'antigravity';
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    const pending: Promise<void>[] = [];
    const frames: WorkerToDaemon[] = [];
    const producer = antigravityScreenProducer(frame => { frames.push(frame); pending.push(dispatch(worker, frame)); });
    const step = async () => {
      await vi.advanceTimersByTimeAsync(100);
      await Promise.all(pending.splice(0));
    };
    producer.screen('⚠ Individual quota reached. Resets in 1h.\nError ID: original\n────\n>\n────');
    producer.start();
    await step();
    expect(ds.usageLimit).toBeDefined();

    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected consecutive write failure'); });
    producer.screen('output\n────\n>\n────\n? for shortcuts');
    await step();
    expect(ds.usageLimit).toBeDefined();
    producer.screen('429 Too Many Requests');
    await step();
    expect(ds.usageLimit).toMatchObject({ kind: 'rate' });

    clearInterval(producer.scope.screenUpdateTimer);
    const delivered = frames.length;
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(frames).toHaveLength(delivered);
    expect(ds.usageLimit).toMatchObject({ kind: 'rate' });
    expect(ds.usageLimitRetryTimer).toBeDefined();
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toMatchObject({ kind: 'rate' });

    await vi.advanceTimersByTimeAsync(900_000);
    expect(ds.usageLimit?.retryReady).toBe(true);
    expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit?.retryReady).toBe(true);
  });

  it('finishes a committed-close recovery cleanup even though close ownership is gone', async () => {
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_close_cleanup', 'close cleanup persistence', 'group', 'chat');
    session.cliId = 'antigravity';
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    try {
      await dispatch(worker, { type: 'screen_update', content: 'native error', status: 'limited', usageLimit: { ...rateLimitState(), kind: 'usage', source: 'antigravity-error-composer' } });
      sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected recovery write failure'); });
      await dispatch(worker, { type: 'screen_update', content: '', status: 'idle', usageLimitRecovery: 'antigravity-ready-composer' });

      let writes = 0;
      sessionStore.__testOnly_setBeforeRowPersist(() => {
        writes += 1;
        if (writes === 2) throw new Error('injected close cleanup failure');
      });
      await expect(closeSession(session.sessionId, { awaitWorkerExit: false })).rejects.toThrow('injected close cleanup failure');
      expect(sessionStore.getSessionFresh(session.sessionId)).toMatchObject({ status: 'closed' });
      expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeDefined();

      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it('retries a failed close-stage clear even without an earlier recovery proof', async () => {
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_close_without_proof', 'close cleanup without proof', 'group', 'chat');
    session.cliId = 'antigravity';
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    try {
      await dispatch(worker, { type: 'screen_update', content: 'native error', status: 'limited', usageLimit: { ...rateLimitState(), kind: 'usage', source: 'antigravity-error-composer' } });
      let writes = 0;
      sessionStore.__testOnly_setBeforeRowPersist(() => {
        writes += 1;
        if (writes === 2) throw new Error('injected close cleanup failure');
      });
      await expect(closeSession(session.sessionId, { awaitWorkerExit: false })).rejects.toThrow('injected close cleanup failure');
      expect(sessionStore.getSessionFresh(session.sessionId)).toMatchObject({ status: 'closed' });
      expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeDefined();

      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sessionStore.getSessionFresh(session.sessionId)?.usageLimit).toBeUndefined();
    } finally {
      setActiveSessionsRegistry(undefined);
    }
  });

  it('limited → working(带新鲜 usageLimit) 保持 limited：同回合合成冷却钉住首帧截止时间', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const first = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: '429 Too Many Requests', status: 'limited', usageLimit: first });
    await flush();

    const fresh = rateLimitState();
    worker.emit('message', { type: 'screen_update', content: '429 Too Many Requests', status: 'working', usageLimit: fresh });
    await flush();

    // 同一回合/输入世代内，合成 429 冷却保留第一帧的桶截止时间，不被后续 tick 重算；
    // 断言避开 Date.now 跨引擎毫秒漂移（bun 的 advanceTimersByTime(0) 会推进 1ms）。
    expect(ds.usageLimit).toMatchObject({
      kind: 'rate',
      retryLabel: '5-10 min',
      retryAtMs: first.retryAtMs,
    });
    expect(ds.lastScreenStatus).toBe('limited');
  });

  it('screenshot_uploaded 通道同样自愈', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999, displayMode: 'screenshot' });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_1', status: 'limited', usageLimit: rateLimitState() });
    await flush();
    expect(ds.usageLimit).toBeDefined();
    expect(ds.lastScreenStatus).toBe('limited');

    worker.emit('message', { type: 'screenshot_uploaded', imageKey: 'img_2', status: 'working' });
    await flush();

    expect(ds.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('working');
  });

  it('stalled 帧不触发自愈：停滞会话可能真的卡在限额错误屏', async () => {
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: '429 Too Many Requests', status: 'limited', usageLimit: rateLimitState() });
    await flush();

    worker.emit('message', { type: 'screen_update', content: 'no progress', status: 'stalled' });
    await flush();

    expect(ds.usageLimit).toBeDefined();
    expect(ds.lastScreenStatus).toBe('limited');
  });

  it('publishes every accepted screen status to the external runtime-card sink even when default cards are off', async () => {
    const onScreenStatus = vi.fn(async () => undefined);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
      onScreenStatus,
    });
    const worker = makeFakeWorker();
    const ds = makeDs({ worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    worker.emit('message', { type: 'screen_update', content: 'busy', status: 'working' });
    worker.emit('message', { type: 'screen_update', content: 'still busy', status: 'working' });
    worker.emit('message', { type: 'screen_update', content: 'stuck', status: 'stalled' });
    await flush();

    expect(onScreenStatus.mock.calls.map(call => call[1].status)).toEqual(['working', 'working', 'stalled']);
  });

  it('persists cursor-only antigravityQuotaCursor metadata and retries on SQLite failure without active usageLimit', async () => {
    vi.useFakeTimers();
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_cursor_retry', 'cursor retry', 'group', 'chat');
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const cursor = {
      lastConfirmed: {
        limited: true as const, kind: 'usage' as const, retryAtMs: Date.now() + 60_000,
        retryLabel: '1m', retryReady: false, source: 'antigravity-native-log' as const,
        nativeEpisodeKey: 'log:E1125 00:00:01.000000',
      },
      recoveredEpisodeKey: null,
    };
    sessionStore.__testOnly_setBeforeRowPersist(() => { throw new Error('injected cursor write failure'); });
    await dispatch(worker, { type: 'screen_update', content: 'idle', status: 'idle', antigravityQuotaCursor: cursor });
    expect(sessionStore.getSessionFresh(session.sessionId)?.antigravityQuotaCursor).toBeUndefined();

    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    await vi.advanceTimersByTimeAsync(600);
    expect(sessionStore.getSessionFresh(session.sessionId)?.antigravityQuotaCursor).toEqual(cursor);
  });

  it('notifies replacement confirmed native episode log:A -> log:B while active limited is unexpired', async () => {
    const replies: string[] = [];
    initWorkerPool({
      sessionReply: vi.fn(async (_root: string, text: string) => { replies.push(text); return 'om_reply'; }),
      getSessionWorkingDir: () => '/repo',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const worker = makeFakeWorker();
    const session = sessionStore.createSession('oc_x', 'om_replace_ep', 'replace episode', 'group', 'chat');
    session.ownerOpenId = 'ou_owner';
    sessionStore.updateSession(session);
    const ds = makeDs({ session, worker, workerPort: 9999 });
    __testOnly_setupWorkerHandlers(ds, worker);

    const nowMs = Date.now();
    await dispatch(worker, {
      type: 'screen_update',
      content: 'quota A',
      status: 'limited',
      usageLimit: {
        limited: true, kind: 'usage', retryAtMs: nowMs + 3_600_000, retryLabel: '1h', retryReady: false,
        source: 'antigravity-native-log', nativeEpisodeKey: 'log:E1125 00:00:01.000000',
      },
    });
    expect(replies).toHaveLength(1);

    await dispatch(worker, {
      type: 'screen_update',
      content: 'quota B',
      status: 'limited',
      usageLimit: {
        limited: true, kind: 'usage', retryAtMs: nowMs + 3_600_000, retryLabel: '1h', retryReady: false,
        source: 'antigravity-native-log', nativeEpisodeKey: 'log:E1125 00:00:09.000000',
      },
    });
    expect(replies).toHaveLength(2);
    expect(ds.usageLimit?.nativeEpisodeKey).toBe('log:E1125 00:00:09.000000');
  });
});
