import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { CompactStatusTracker, COMPACT_STATUS_TIMEOUT_MS, type CompactStatusPhase } from '../src/core/compact-status.js';
import { resolveAutoCompactPolicy } from '../src/services/auto-compact-policy.js';
import { buildCompactStatusCard } from '../src/im/lark/compact-status-card.js';
import { isClaudeFamilyCliId } from '../src/adapters/cli/types.js';
import { sessionAnchorId } from '../src/core/types.js';
import { localeForBot, t } from '../src/i18n/index.js';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';

/**
 * A threshold auto-compact used to be invisible: the daemon wrote `/compact`
 * into the session and the topic saw nothing at all until the next turn. The
 * daemon now posts ONE status card per compaction and patches that same card
 * to a terminal phase when the completion signal (SessionStart source=compact)
 * arrives — or when the compaction never reports back.
 */
function daemonScope(overrides: Record<string, unknown> = {}) {
  const sessionReply = vi.fn(async () => 'om_status_card');
  const updateMessage = vi.fn(async () => undefined);
  const updateSession = vi.fn();
  const compactStatusTracker = new CompactStatusTracker();
  const activeSessions = new Map<string, unknown>();
  const scope: Record<string, unknown> = {
    compactStatusTracker,
    COMPACT_STATUS_TIMEOUT_MS,
    sessionReply,
    updateMessage,
    sessionAnchorId,
    localeForBot,
    buildCompactStatusCard,
    isClaudeFamilyCliId,
    autoCompactPolicy: () => ({ enabled: true }),
    sessionStore: { updateSession },
    findActiveBySessionId: (sessionId: string) => activeSessions.get(sessionId),
    randomUUID,
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
    tag: () => 'sess-compact-status',
    ...overrides,
  };
  scope.patchCompactStatusCard = loadDaemonFunction<
    (entry: { messageId?: string; larkAppId: string }, phase: CompactStatusPhase) => void
  >('patchCompactStatusCard', scope);
  scope.warnCardlessCompactStatusInterruption = loadDaemonFunction<
    (entry: { sessionId: string; messageId?: string }) => void
  >('warnCardlessCompactStatusInterruption', scope);
  scope.persistPendingCompactStatus = loadDaemonFunction<
    (ds: unknown, pending: unknown) => void
  >('persistPendingCompactStatus', scope);
  scope.settleCompactStatus = loadDaemonFunction<
    (sessionId: string, phase: CompactStatusPhase) => void
  >('settleCompactStatus', scope);
  scope.armPendingCompactStatus = loadDaemonFunction<(ds: unknown) => unknown>(
    'armPendingCompactStatus', scope,
  );
  scope.adoptAllPendingCompactStatuses = loadDaemonFunction<(larkAppId: string) => void>(
    'adoptAllPendingCompactStatuses', scope,
  );
  scope.startCompactStatus = loadDaemonFunction<
    (ds: unknown, turnId?: string) => void
  >('startCompactStatus', scope);
  scope.adoptPendingCompactStatus = loadDaemonFunction<
    (ds: unknown) => void
  >('adoptPendingCompactStatus', scope);
  scope.sweepCompactStatusTimeouts = loadDaemonFunction<() => void>('sweepCompactStatusTimeouts', scope);
  return { scope, sessionReply, updateMessage, updateSession, compactStatusTracker, activeSessions };
}

/** The plain-text body of a status card, as the user reads it. */
function cardBody(cardJson: string): string {
  const card = JSON.parse(cardJson) as {
    elements?: Array<{ text?: { content?: string } }>;
  };
  return card.elements?.[0]?.text?.content ?? '';
}

function liveDaemonSession(sessionId = 'sess-compact-status', cliId = 'claude-code'): Record<string, unknown> {
  return {
    session: { sessionId, rootMessageId: 'om_root', chatId: 'oc_chat', cliId },
    larkAppId: 'app-compact-status',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    worker: { send: vi.fn(), killed: false },
    workerGeneration: 1,
  };
}

// The daemon posts its status card in a promise chain, so every assertion
// about it needs the microtask queue drained. Fake timers keep that drain
// deterministic and cost nothing.
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('CompactStatusTracker', () => {
  it('keeps one pending status per session and settles it exactly once', () => {
    const tracker = new CompactStatusTracker();
    const entry = {
      sessionId: 's1',
      anchor: 'om_root',
      larkAppId: 'app',
      startedAtMs: 1_000,
      deadlineMs: 1_000 + COMPACT_STATUS_TIMEOUT_MS,
      phase: 'compacting' as const,
    };
    expect(tracker.arm(entry)).toBeUndefined();
    expect(tracker.peek('s1')?.phase).toBe('compacting');

    const settled = tracker.settle('s1', 'completed');
    expect(settled?.phase).toBe('completed');
    expect(tracker.peek('s1')).toBeUndefined();
    expect(tracker.settle('s1', 'completed')).toBeUndefined();
  });

  it('sweeps only the statuses whose deadline has passed', () => {
    const tracker = new CompactStatusTracker();
    tracker.arm({
      sessionId: 'old', anchor: 'om_root', larkAppId: 'app',
      startedAtMs: 0, deadlineMs: 1_000, phase: 'compacting',
    });
    tracker.arm({
      sessionId: 'new', anchor: 'om_root', larkAppId: 'app',
      startedAtMs: 0, deadlineMs: COMPACT_STATUS_TIMEOUT_MS, phase: 'compacting',
    });

    const expired = tracker.sweep(2_000);
    expect(expired.map(entry => entry.sessionId)).toEqual(['old']);
    expect(expired[0]?.phase).toBe('interrupted');
    expect(tracker.peek('new')).toBeDefined();
  });

  it('expires a status exactly at its deadline (<= boundary)', () => {
    const tracker = new CompactStatusTracker();
    tracker.arm({
      sessionId: 's1', anchor: 'om_root', larkAppId: 'app',
      startedAtMs: 0, deadlineMs: 1_000, phase: 'compacting',
    });
    expect(tracker.sweep(1_000).map(entry => entry.sessionId)).toEqual(['s1']);
    expect(tracker.peek('s1')).toBeUndefined();
  });

  it('marks a superseded status as interrupted, so its card is not stranded', () => {
    const tracker = new CompactStatusTracker();
    const first = {
      sessionId: 's1', anchor: 'om_root', larkAppId: 'app',
      startedAtMs: 0, deadlineMs: COMPACT_STATUS_TIMEOUT_MS, phase: 'compacting' as const,
    };
    tracker.arm(first);
    const replaced = tracker.arm({ ...first, startedAtMs: 10, deadlineMs: 10 + COMPACT_STATUS_TIMEOUT_MS });

    expect(replaced?.phase).toBe('interrupted');
    // The card of the evicted status may not have been posted yet; its late
    // message id must still patch it to a terminal phase.
    expect(replaced?.phase).not.toBe('compacting');
  });
});

describe('daemon compaction status card', () => {
  it('posts a "compacting" card in the session topic and patches the SAME card when the compaction completes', async () => {
    const { scope, sessionReply, updateMessage } = daemonScope();
    const ds = liveDaemonSession();

    scope.startCompactStatus(ds, 'auto-compact:abc');
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    const [anchor, cardJson, msgType, larkAppId] = sessionReply.mock.calls[0]!;
    expect(anchor).toBe('om_root');
    expect(msgType).toBe('interactive');
    expect(larkAppId).toBe('app-compact-status');
    expect(cardBody(cardJson as string)).toBe(t('compact_status.card.compacting'));

    // The completion signal patches that very message — no second message.
    scope.settleCompactStatus('sess-compact-status', 'completed');
    await vi.advanceTimersByTimeAsync(0);

    expect(updateMessage).toHaveBeenCalledTimes(1);
    const [patchAppId, messageId, patchedCard] = updateMessage.mock.calls[0]!;
    expect(patchAppId).toBe('app-compact-status');
    expect(messageId).toBe('om_status_card');
    expect(cardBody(patchedCard as string)).toBe(t('compact_status.card.completed'));
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('marks the status interrupted when the completion signal never arrives', async () => {
    const { scope, sessionReply, updateMessage } = daemonScope();
    const ds = liveDaemonSession();

    scope.startCompactStatus(ds, 'auto-compact:abc');
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(COMPACT_STATUS_TIMEOUT_MS + 1);
    scope.sweepCompactStatusTimeouts();
    await vi.advanceTimersByTimeAsync(0);

    expect(updateMessage).toHaveBeenCalledTimes(1);
    const [, messageId, patchedCard] = updateMessage.mock.calls[0]!;
    expect(messageId).toBe('om_status_card');
    expect(cardBody(patchedCard as string)).toBe(t('compact_status.card.interrupted'));
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('marks the status interrupted when the worker dies before the compaction reports back', async () => {
    const { scope, updateMessage } = daemonScope();
    const ds = liveDaemonSession();

    scope.startCompactStatus(ds, 'auto-compact:abc');
    await vi.advanceTimersByTimeAsync(0);

    scope.settleCompactStatus('sess-compact-status', 'interrupted');
    await vi.advanceTimersByTimeAsync(0);

    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(cardBody(updateMessage.mock.calls[0]![2] as string)).toBe(t('compact_status.card.interrupted'));
  });

  it('supersedes a pending visible card when the next compaction is silent', async () => {
    let notify: 'all' | 'none' = 'all';
    const { scope, sessionReply, updateMessage, compactStatusTracker, activeSessions } = daemonScope({
      autoCompactPolicy: () => ({ enabled: true, notify }),
    });
    const ds = liveDaemonSession();
    const persisted = ds.session as { pendingCompactStatus?: { messageId?: string; turnId?: string } };
    activeSessions.set('sess-compact-status', ds);

    scope.startCompactStatus(ds, 'auto-compact:old');
    await vi.advanceTimersByTimeAsync(0);
    notify = 'none';
    scope.startCompactStatus(ds, 'auto-compact:new');
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(updateMessage.mock.calls[0]![1]).toBe('om_status_card');
    expect(cardBody(updateMessage.mock.calls[0]![2] as string)).toBe(t('compact_status.card.interrupted'));
    expect(compactStatusTracker.peek('sess-compact-status')?.turnId).toBe('auto-compact:new');
    expect(compactStatusTracker.peek('sess-compact-status')?.messageId).toBeUndefined();
    expect(persisted.pendingCompactStatus?.turnId).toBe('auto-compact:new');
    expect(persisted.pendingCompactStatus).toBeDefined();
    expect(persisted.pendingCompactStatus?.messageId).toBeUndefined();

    scope.settleCompactStatus('sess-compact-status', 'completed');
    await vi.advanceTimersByTimeAsync(0);

    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(compactStatusTracker.peek('sess-compact-status')).toBeUndefined();
    expect(persisted.pendingCompactStatus).toBeUndefined();
  });

  it.each(['none', 'all'] as const)('logs when a %s compaction supersedes a silent one', async (nextNotify) => {
    let notify: 'all' | 'none' = 'none';
    const warn = vi.fn();
    const { scope, sessionReply, updateMessage, compactStatusTracker } = daemonScope({
      autoCompactPolicy: () => ({ enabled: true, notify }),
      logger: { info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() },
    });
    const ds = liveDaemonSession();
    const persisted = ds.session as { pendingCompactStatus?: { turnId?: string } };

    scope.startCompactStatus(ds, 'auto-compact:old');
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).not.toHaveBeenCalled();
    notify = nextNotify;
    scope.startCompactStatus(ds, 'auto-compact:new');
    await vi.advanceTimersByTimeAsync(0);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalledTimes(nextNotify === 'all' ? 1 : 0);
    expect(updateMessage).not.toHaveBeenCalled();
    expect(compactStatusTracker.peek('sess-compact-status')?.turnId).toBe('auto-compact:new');
    expect(persisted.pendingCompactStatus?.turnId).toBe('auto-compact:new');
  });

  it('logs a terminal warning when a silent compaction times out', async () => {
    const warn = vi.fn();
    const { scope, sessionReply, updateMessage, compactStatusTracker, activeSessions } = daemonScope({
      autoCompactPolicy: () => ({ enabled: true, notify: 'none' }),
      logger: { info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() },
    });
    const ds = liveDaemonSession();
    const persisted = ds.session as { pendingCompactStatus?: unknown };
    activeSessions.set('sess-compact-status', ds);

    scope.startCompactStatus(ds, 'auto-compact:silent');
    await vi.advanceTimersByTimeAsync(0);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(compactStatusTracker.peek('sess-compact-status')?.messageId).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(COMPACT_STATUS_TIMEOUT_MS + 1);
    scope.sweepCompactStatusTimeouts();
    await vi.advanceTimersByTimeAsync(0);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(updateMessage).not.toHaveBeenCalled();
    expect(compactStatusTracker.peek('sess-compact-status')).toBeUndefined();
    expect(persisted.pendingCompactStatus).toBeUndefined();
  });

  it('logs a terminal warning when a silent compaction is interrupted', async () => {
    const warn = vi.fn();
    const { scope, sessionReply, updateMessage, compactStatusTracker, activeSessions } = daemonScope({
      autoCompactPolicy: () => ({ enabled: true, notify: 'none' }),
      logger: { info: vi.fn(), warn, debug: vi.fn(), error: vi.fn() },
    });
    const ds = liveDaemonSession();
    const persisted = ds.session as { pendingCompactStatus?: unknown };
    activeSessions.set('sess-compact-status', ds);

    scope.startCompactStatus(ds, 'auto-compact:silent');
    await vi.advanceTimersByTimeAsync(0);
    expect(persisted.pendingCompactStatus).toBeDefined();
    scope.settleCompactStatus('sess-compact-status', 'interrupted');
    await vi.advanceTimersByTimeAsync(0);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
    expect(compactStatusTracker.peek('sess-compact-status')).toBeUndefined();
    expect(persisted.pendingCompactStatus).toBeUndefined();
  });

  it('never blocks on a card it cannot post (fail open)', async () => {
    const failingReply = vi.fn(async () => { throw new Error('lark is down'); });
    const { scope, updateMessage } = daemonScope({ sessionReply: failingReply });
    const ds = liveDaemonSession();

    expect(() => scope.startCompactStatus(ds, 'auto-compact:abc')).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    // Nothing was posted, so there is nothing to patch — and nothing throws.
    expect(failingReply).toHaveBeenCalledTimes(1);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('never posts a status card for a CLI without the compact completion hook', async () => {
    const { scope, sessionReply, compactStatusTracker } = daemonScope();
    // Codex threshold auto-compact is a supported maintenance path, but Codex
    // never emits SessionStart(source=compact); a card here could only end as a
    // false "interrupted". Keep the pre-PR behaviour for that runtime.
    const ds = liveDaemonSession('sess-codex', 'codex');

    scope.startCompactStatus(ds, 'auto-compact:codex');
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionReply).not.toHaveBeenCalled();
    expect(compactStatusTracker.size).toBe(0);
  });

  it('never lets a broken session store break the compaction itself', async () => {
    const brokenStore = vi.fn(() => { throw new Error('store is down'); });
    const { scope } = daemonScope({
      sessionStore: { updateSession: brokenStore },
    });
    const ds = liveDaemonSession();

    expect(() => scope.startCompactStatus(ds, 'auto-compact:abc')).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    expect(brokenStore).toHaveBeenCalled();
  });
});

describe('daemon compaction status survives a daemon restart', () => {
  it('persists the pending status with its message id', async () => {
    const { scope, updateSession } = daemonScope();
    const ds = liveDaemonSession();

    scope.startCompactStatus(ds, 'auto-compact:abc');
    await vi.advanceTimersByTimeAsync(0);

    const persisted = ds.session as { pendingCompactStatus?: { messageId?: string; anchor: string; deadlineMs: number } };
    expect(persisted.pendingCompactStatus?.anchor).toBe('om_root');
    expect(persisted.pendingCompactStatus?.messageId).toBe('om_status_card');
    expect(persisted.pendingCompactStatus?.deadlineMs).toBeGreaterThan(0);
    expect(updateSession).toHaveBeenCalled();
  });

  it('closes the adopted card as interrupted after a restart', async () => {
    const { scope, updateMessage } = daemonScope();
    // A status that was still "compacting" when the daemon died: the CLI it
    // belonged to died with it, so it can never report back.
    const ds = liveDaemonSession();
    (ds.session as { pendingCompactStatus?: unknown }).pendingCompactStatus = {
      anchor: 'om_root',
      larkAppId: 'app-compact-status',
      turnId: 'auto-compact:abc',
      startedAtMs: 0,
      deadlineMs: 1,
      messageId: 'om_status_card',
    };

    scope.adoptPendingCompactStatus(ds);
    await vi.advanceTimersByTimeAsync(0);

    expect(updateMessage).toHaveBeenCalledTimes(1);
    const [, messageId, patchedCard] = updateMessage.mock.calls[0]!;
    expect(messageId).toBe('om_status_card');
    expect(cardBody(patchedCard as string)).toBe(t('compact_status.card.interrupted'));
  });

  it('keeps waiting when the adopted status still has time left', async () => {
    const { scope, updateMessage } = daemonScope();
    const ds = liveDaemonSession();
    (ds.session as { pendingCompactStatus?: unknown }).pendingCompactStatus = {
      anchor: 'om_root',
      larkAppId: 'app-compact-status',
      startedAtMs: Date.now(),
      deadlineMs: Date.now() + COMPACT_STATUS_TIMEOUT_MS,
      messageId: 'om_status_card',
    };

    scope.adoptPendingCompactStatus(ds);
    await vi.advanceTimersByTimeAsync(0);

    expect(updateMessage).not.toHaveBeenCalled();

    // The completion signal still closes it.
    scope.settleCompactStatus('sess-compact-status', 'completed');
    await vi.advanceTimersByTimeAsync(0);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(cardBody(updateMessage.mock.calls[0]![2] as string)).toBe(t('compact_status.card.completed'));
  });

  it('closes a persisted row when the signal arrives before worker-ready adoption', () => {
    // The IPC server accepts hooks during the restart window before the
    // onSessionWorkerReady adoption runs; the signal must not be dropped.
    const ds = liveDaemonSession();
    (ds.session as { pendingCompactStatus?: unknown }).pendingCompactStatus = {
      anchor: 'om_root',
      larkAppId: 'app-compact-status',
      startedAtMs: Date.now(),
      deadlineMs: Date.now() + COMPACT_STATUS_TIMEOUT_MS,
      messageId: 'om_card',
    };
    const { scope, updateMessage } = daemonScope({ findActiveBySessionId: () => ds });

    scope.settleCompactStatus('sess-compact-status', 'completed');

    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(updateMessage.mock.calls[0]![1]).toBe('om_card');
    expect(cardBody(updateMessage.mock.calls[0]![2] as string)).toBe(t('compact_status.card.completed'));
    expect((ds.session as { pendingCompactStatus?: unknown }).pendingCompactStatus).toBeUndefined();
  });

  it('startup scan adopts rows without waiting for a worker to become ready', () => {
    const expired = liveDaemonSession('sess-old');
    (expired.session as { pendingCompactStatus?: unknown }).pendingCompactStatus = {
      anchor: 'om_root', larkAppId: 'app-compact-status',
      startedAtMs: 0, deadlineMs: 1, messageId: 'om_old',
    };
    const future = liveDaemonSession('sess-new');
    (future.session as { pendingCompactStatus?: unknown }).pendingCompactStatus = {
      anchor: 'om_root', larkAppId: 'app-compact-status',
      startedAtMs: Date.now(), deadlineMs: Date.now() + COMPACT_STATUS_TIMEOUT_MS, messageId: 'om_new',
    };
    const activeSessions = new Map<string, unknown>([
      ['sess-old', expired],
      ['sess-new', future],
    ]);
    const { scope, updateMessage } = daemonScope({
      activeSessions,
      findActiveBySessionId: (id: string) => activeSessions.get(id),
    });

    scope.adoptAllPendingCompactStatuses('app-compact-status');

    // The expired row is closed and cleared even though no worker became ready.
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(updateMessage.mock.calls[0]![1]).toBe('om_old');
    expect((expired.session as { pendingCompactStatus?: unknown }).pendingCompactStatus).toBeUndefined();
    // The live row stays armed and settles on its completion signal.
    scope.settleCompactStatus('sess-new', 'completed');
    expect(updateMessage).toHaveBeenCalledTimes(2);
    expect(updateMessage.mock.calls[1]![1]).toBe('om_new');
  });

  it('does not attach a superseded post id to the newer entry', async () => {
    let resolveOld!: (id: string) => void;
    let resolveNew!: (id: string) => void;
    const oldPost = new Promise<string>(resolve => { resolveOld = resolve; });
    const newPost = new Promise<string>(resolve => { resolveNew = resolve; });
    const sessionReply = vi.fn()
      .mockReturnValueOnce(oldPost)
      .mockReturnValueOnce(newPost);
    const { scope, updateMessage, compactStatusTracker } = daemonScope({ sessionReply });
    const ds = liveDaemonSession();

    scope.startCompactStatus(ds, 'auto-compact:old');
    scope.startCompactStatus(ds, 'auto-compact:new');

    // The newer card resolves first; its id must land on the current entry.
    resolveNew('om_card2');
    await vi.advanceTimersByTimeAsync(0);
    expect(compactStatusTracker.peek('sess-compact-status')?.messageId).toBe('om_card2');

    // The older card resolves late: it patches its own card, not the new one.
    resolveOld('om_card1');
    await vi.advanceTimersByTimeAsync(0);
    expect(updateMessage).toHaveBeenCalledTimes(1);
    expect(updateMessage.mock.calls[0]![1]).toBe('om_card1');

    scope.settleCompactStatus('sess-compact-status', 'completed');
    await vi.advanceTimersByTimeAsync(0);
    expect(updateMessage).toHaveBeenCalledTimes(2);
    expect(updateMessage.mock.calls[1]![1]).toBe('om_card2');
  });
});

describe('daemon auto-compact trigger', () => {
  it('announces the compaction when the threshold trigger delivers /compact', async () => {
    const deliverPassthroughToExistingSession = vi.fn(() => true);
    const { scope, sessionReply } = daemonScope({
      deliverPassthroughToExistingSession,
      reconcileAutoCompactAwaySummaryDeferral: vi.fn(),
      autoCompactCoordinator: {
        observe: (observation: { trigger: (threshold: number) => boolean }) => { observation.trigger(75); },
      },
      autoCompactThreshold: () => 75,
      autoCompactPercent: () => 80,
      autoCompactMaxTokens: () => 380_000,
      idleAutoCompactContextTokens: () => 385_776,
      autoCompactEligible: () => true,
      autoCompactBlockers: () => [],
      autoCompactSnapshot: () => ({}),
    });
    const observeAutoCompact = loadDaemonFunction<(ds: unknown, status: string) => void>(
      'observeAutoCompact', scope,
    );
    const ds = liveDaemonSession();

    observeAutoCompact(ds, 'idle');
    await vi.advanceTimersByTimeAsync(0);

    expect(deliverPassthroughToExistingSession).toHaveBeenCalledTimes(1);
    expect(deliverPassthroughToExistingSession.mock.calls[0]![1]).toBe('/compact');
    expect(sessionReply).toHaveBeenCalledTimes(1);
    expect(cardBody(sessionReply.mock.calls[0]![1] as string)).toBe(t('compact_status.card.compacting'));
  });

  it('compacts without announcing it when notify is none', async () => {
    const deliverPassthroughToExistingSession = vi.fn(() => true);
    const { scope, sessionReply, updateMessage, updateSession, compactStatusTracker, activeSessions } = daemonScope({
      deliverPassthroughToExistingSession,
      reconcileAutoCompactAwaySummaryDeferral: vi.fn(),
      autoCompactCoordinator: {
        observe: (observation: { trigger: (threshold: number) => boolean }) => {
          expect(observation.trigger(75)).toBe(true);
        },
      },
      autoCompactPolicy: () => ({ enabled: true, threshold: 75, notify: 'none' }),
      autoCompactThreshold: () => 75,
      autoCompactPercent: () => 80,
      autoCompactMaxTokens: () => undefined,
      idleAutoCompactContextTokens: () => 385_776,
      autoCompactEligible: () => true,
      autoCompactBlockers: () => [],
      autoCompactSnapshot: () => ({}),
    });
    const ds = liveDaemonSession();
    const persisted = ds.session as { pendingCompactStatus?: { messageId?: string } };
    activeSessions.set('sess-compact-status', ds);

    loadDaemonFunction<(ds: unknown, status: string) => void>('observeAutoCompact', scope)(ds, 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(compactStatusTracker.peek('sess-compact-status')?.phase).toBe('compacting');
    expect(compactStatusTracker.peek('sess-compact-status')?.messageId).toBeUndefined();
    expect(persisted.pendingCompactStatus).toBeDefined();
    expect(persisted.pendingCompactStatus?.messageId).toBeUndefined();
    expect(updateSession).toHaveBeenCalled();

    (scope.settleCompactStatus as (id: string, phase: CompactStatusPhase) => void)('sess-compact-status', 'completed');

    expect(deliverPassthroughToExistingSession).toHaveBeenCalledTimes(1);
    expect(sessionReply).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
    expect(compactStatusTracker.peek('sess-compact-status')).toBeUndefined();
    expect(persisted.pendingCompactStatus).toBeUndefined();
  });

  it('feeds both config layers into the policy', () => {
    const scope = {
      readGlobalConfig: () => ({ dashboard: { autoCompactEnabled: true, autoCompactThreshold: 60, autoCompactNotify: 'none' } }),
      getBot: () => ({ config: { autoCompact: { threshold: 75 } } }),
      resolveAutoCompactPolicy,
    };
    expect(loadDaemonFunction<(ds: unknown) => unknown>('autoCompactPolicy', scope)(liveDaemonSession()))
      .toEqual({ enabled: true, threshold: 75, notify: 'none' });
  });

  it('does not announce a compaction the worker refused to take', async () => {
    const { scope, sessionReply } = daemonScope({
      deliverPassthroughToExistingSession: vi.fn(() => false),
      reconcileAutoCompactAwaySummaryDeferral: vi.fn(),
      autoCompactCoordinator: {
        observe: (observation: { trigger: (threshold: number) => boolean }) => { observation.trigger(75); },
      },
      autoCompactThreshold: () => 75,
      autoCompactPercent: () => 80,
      autoCompactMaxTokens: () => 380_000,
      idleAutoCompactContextTokens: () => 385_776,
      autoCompactEligible: () => true,
      autoCompactBlockers: () => [],
      autoCompactSnapshot: () => ({}),
    });
    const observeAutoCompact = loadDaemonFunction<(ds: unknown, status: string) => void>(
      'observeAutoCompact', scope,
    );

    observeAutoCompact(liveDaemonSession(), 'idle');
    await vi.advanceTimersByTimeAsync(0);

    expect(sessionReply).not.toHaveBeenCalled();
  });
});

describe('daemon session-ready(compact) signal', () => {
  it('closes the pending status card when the SessionStart hook reports source=compact', async () => {
    const { scope, updateMessage } = daemonScope({
      readJsonBody: async () => ({ sessionId: 'sess-compact-status', source: 'compact' }),
      jsonRes: vi.fn(),
      isTrustedHostIpcRequest: () => true,
      activeSessions: new Map([['sess-compact-status', liveDaemonSession()]]),
      controllerForSession: () => undefined,
      waitForSessionReadyAck: () => Promise.resolve(true),
      cancelSessionReadyAck: vi.fn(),
    });
    const handleSessionLifecycleSignal = loadDaemonFunction<
      (req: unknown, res: unknown, compaction?: boolean) => Promise<void>
    >('handleSessionLifecycleSignal', scope);
    const ds = liveDaemonSession();

    scope.startCompactStatus(ds, 'auto-compact:abc');
    await vi.advanceTimersByTimeAsync(0);

    await handleSessionLifecycleSignal({}, {});

    expect(updateMessage).toHaveBeenCalledTimes(1);
    const [, messageId, patchedCard] = updateMessage.mock.calls[0]!;
    expect(messageId).toBe('om_status_card');
    expect(cardBody(patchedCard as string)).toBe(t('compact_status.card.completed'));
  });

  it('does not settle the card when runtime scope validation rejects the signal', async () => {
    const jsonRes = vi.fn();
    const { scope, updateMessage, compactStatusTracker } = daemonScope({
      readJsonBody: async () => ({ sessionId: 'sess-compact-status', source: 'compact' }),
      jsonRes,
      isTrustedHostIpcRequest: () => true,
      activeSessions: new Map([['sess-compact-status', liveDaemonSession()]]),
      // A controller exists but cannot prove this runtime binding, matching the
      // restart / unbound-signal case that yields runtime_scope_unproven.
      controllerForSession: () => ({ nativeSignal: () => undefined }),
      waitForSessionReadyAck: () => Promise.resolve(true),
      cancelSessionReadyAck: vi.fn(),
    });
    const handleSessionLifecycleSignal = loadDaemonFunction<
      (req: unknown, res: unknown, compaction?: boolean) => Promise<void>
    >('handleSessionLifecycleSignal', scope);

    scope.startCompactStatus(liveDaemonSession(), 'auto-compact:abc');
    await vi.advanceTimersByTimeAsync(0);

    await handleSessionLifecycleSignal({}, {});

    expect(jsonRes).toHaveBeenCalledTimes(1);
    expect(jsonRes.mock.calls[0]![2]).toMatchObject({
      ignored: 'runtime_scope_unproven',
    });
    expect(updateMessage).not.toHaveBeenCalled();
    expect(compactStatusTracker.peek('sess-compact-status')?.phase).toBe('compacting');
  });

  it('leaves the pending status alone for any other SessionStart source', async () => {
    const { scope, updateMessage } = daemonScope({
      readJsonBody: async () => ({ sessionId: 'sess-compact-status', source: 'startup' }),
      jsonRes: vi.fn(),
      isTrustedHostIpcRequest: () => true,
      activeSessions: new Map([['sess-compact-status', liveDaemonSession()]]),
      controllerForSession: () => undefined,
      waitForSessionReadyAck: () => Promise.resolve(true),
      cancelSessionReadyAck: vi.fn(),
    });
    const handleSessionLifecycleSignal = loadDaemonFunction<
      (req: unknown, res: unknown, compaction?: boolean) => Promise<void>
    >('handleSessionLifecycleSignal', scope);

    scope.startCompactStatus(liveDaemonSession(), 'auto-compact:abc');
    await vi.advanceTimersByTimeAsync(0);

    await handleSessionLifecycleSignal({}, {});

    expect(updateMessage).not.toHaveBeenCalled();
  });
});

describe('buildCompactStatusCard', () => {
  it('renders one phase per state and never carries an action', () => {
    for (const phase of ['compacting', 'completed', 'interrupted'] as const) {
      const card = JSON.parse(buildCompactStatusCard({ phase })) as {
        header?: { template?: string };
        elements?: Array<Record<string, unknown>>;
      };
      expect(card.header?.template).toBeTruthy();
      expect(card.elements).toHaveLength(1);
      expect(JSON.stringify(card)).not.toContain('"tag":"action"');
      expect(JSON.stringify(card)).not.toContain('"tag":"button"');
      expect(cardBody(buildCompactStatusCard({ phase }))).toBe(t(`compact_status.card.${phase}`));
    }
  });
});
