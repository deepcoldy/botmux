import { describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { sessionWaiting, recordMemoryWaiting, clearMemoryWaiting } from '../src/core/session-waiting.js';
import { normalizeSessionWaiting, SESSION_WAIT_REASONS, type TypeAheadDeliveryReceipt } from '../src/core/session-wait-state.js';
import { classifyPreviousTurnDispatch } from '../src/core/wait-dispatch.js';
import { normalizeSessionRow } from '../src/services/session-observe.js';
import { buildStreamingCard, getCliDisplayName } from '../src/im/lark/card-builder.js';
import { t } from '../src/i18n/index.js';
import { noteStartingCardNativeAcceptance } from '../src/core/starting-card-health.js';
import { recordWorkerCliInputBacklog } from '../src/core/cli-input-backlog.js';

function session(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return { session: { status: 'active', rootMessageId: 'turn', cliId: 'traex' },
    worker: { killed: false }, workerGeneration: 2, workerReady: true, cliReady: true,
    lastScreenStatus: 'working', currentTurnId: 'turn',
    captureIdentity: { turnId: 'turn', dispatchAttempt: 1, workerGeneration: 2 },
    replyExecutionStarts: new Map([[JSON.stringify(['turn', 1]),
      { startedAtMs: 100, workerGeneration: 2, stage: 'tool_started', lastProgressAtMs: 200 }]]),
    ...overrides } as unknown as DaemonSession;
}

describe('observed session waiting', () => {
  it('handles legacy sessions without a turn identity or admission evidence', () => {
    const ds = session({ session: { status: 'active' } as DaemonSession['session'], currentTurnId: undefined, captureIdentity: undefined, worker: undefined });
    expect(sessionWaiting(ds, 1000)).toBeUndefined();
  });

  it('times the observed reason instead of the whole turn, and resets on progress', () => {
    const ds = session();
    expect(sessionWaiting(ds, 1000)).toMatchObject({ reason: 'tool', sinceMs: 1000, elapsedSeconds: 0 });
    expect(sessionWaiting(ds, 5000)).toMatchObject({ reason: 'tool', sinceMs: 1000, elapsedSeconds: 4 });
    ds.replyExecutionStarts!.get(JSON.stringify(['turn', 1]))!.stage = 'tool_returned';
    expect(sessionWaiting(ds, 6000)).toBeUndefined();
    ds.replyExecutionStarts!.get(JSON.stringify(['turn', 1]))!.stage = 'tool_started';
    expect(sessionWaiting(ds, 9000)).toMatchObject({ sinceMs: 9000, elapsedSeconds: 0 });
  });

  it.each([
    [{ pendingRepo: true }, 'repository'],
    [{ pendingRepo: true, worktreeCreating: true }, 'workspace'],
    [{ tuiPromptCardId: 'choice' }, 'user_input'],
    [{ cliReady: false, lastScreenStatus: 'starting' }, 'cli_start'],
    [{ lastScreenStatus: 'limited' }, 'model_limit'],
    [{ streamCardDisplayTarget: { mode: 'waiting-exact-turn', turnId: 'next' } }, 'previous_turn'],
  ] as const)('reports the real blocker %j', (facts, reason) => {
    expect(sessionWaiting(session(facts as Partial<DaemonSession>), 1000)?.reason).toBe(reason);
  });

  it('does not call fresh startup a wait for a nonexistent previous turn', () => {
    const ds = session({ captureIdentity: undefined, cliReady: false, lastScreenStatus: 'starting',
      streamCardDisplayTarget: { messageId: 'card', publication: 1, mode: 'waiting-exact-turn', turnId: 'turn' } });
    expect(sessionWaiting(ds, 1000)?.reason).toBe('cli_start');
  });

  it('does not let a previous worker readiness hide current startup', () => {
    const ds = session({ lastScreenStatus: 'starting', cliReady: false, cliReadyGeneration: 1 });
    expect(sessionWaiting(ds, 1000)?.reason).toBe('cli_start');
    // cliReadyGeneration counts prompt_ready events, not worker generations.
    ds.cliReady = true;
    expect(sessionWaiting(ds, 2000)).toBeUndefined();
  });

  it('does not confuse a parked task with an automatic resource queue', () => {
    const ds = session({ worker: undefined }); ds.session.queued = true;
    expect(sessionWaiting(ds, 1000)?.reason).toBe('activation');
    recordMemoryWaiting(ds, 'turn', 500);
    expect(sessionWaiting(ds, 1000)).toMatchObject({ reason: 'host_memory', sinceMs: 500 });
    clearMemoryWaiting(ds);
    expect(sessionWaiting(ds, 2000)?.reason).toBe('activation');
  });

  it('keys the opening reply in an existing thread by its reply turn, not the root', () => {
    const ds = session({
      worker: undefined, currentTurnId: undefined, openingDisplayTurnId: 'om_opening',
      session: { status: 'active', rootMessageId: 'om_root', cliId: 'traex' },
      captureIdentity: undefined,
    });
    recordMemoryWaiting(ds, 'om_opening', 500);
    expect(sessionWaiting(ds, 1000)).toMatchObject({ reason: 'host_memory', sinceMs: 500 });
    clearMemoryWaiting(ds);
  });

  it('withdraws memory evidence after a new turn, generation or live worker', () => {
    for (const change of [
      (ds: DaemonSession) => { ds.currentTurnId = 'new'; },
      (ds: DaemonSession) => { ds.workerGeneration = 3; },
      (ds: DaemonSession) => { ds.worker = { killed: false } as DaemonSession['worker']; },
    ]) {
      const ds = session({ worker: undefined }); recordMemoryWaiting(ds, 'turn', 500);
      expect(sessionWaiting(ds, 1000)?.reason).toBe('host_memory');
      change(ds); expect(sessionWaiting(ds, 2000)?.reason).not.toBe('host_memory');
    }
  });

  it('does not invent a tool or queue from missing or stale execution evidence', () => {
    const ds = session({ lastScreenContent: '◆ Queued for capacity (3s • esc to interrupt)' });
    expect(sessionWaiting(ds, 1000)?.reason).toBe('tool');
    ds.turnDispatchAttemptHighWater = { turnId: 'turn', dispatchAttempt: 2 };
    expect(sessionWaiting(ds, 2000)).toBeUndefined();
    ds.turnDispatchAttemptHighWater = undefined;
    ds.replyExecutionStarts!.get(JSON.stringify(['turn', 1]))!.stage = 'tool_returned';
    expect(sessionWaiting(ds, 3000)?.reason).toBe('model_capacity');
    ds.lastScreenContent += '\n✧ Thinking… (4s • esc to interrupt)';
    expect(sessionWaiting(ds, 4000)).toBeUndefined();
  });

  it('reports queued input while the CLI is idle, then clears it without changing turn status', () => {
    const ds = session({ lastScreenStatus: 'idle', replyExecutionStarts: new Map() });
    recordWorkerCliInputBacklog(ds.worker!, { pending: true });
    const waiting = sessionWaiting(ds, 1000);
    expect(waiting).toMatchObject({ reason: 'cli_input', sinceMs: 1000 });
    const observed = normalizeSessionRow({
      sessionId: 's', status: 'idle', queued: false, inputPending: true, waiting,
    }, { observedAt: 5000 });
    expect(observed).toMatchObject({ liveness: 'alive', turn: 'idle', queued: false, inputPending: true });
    expect(observed.waiting).toMatchObject({ reason: 'cli_input', elapsedSeconds: 4 });
    const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'idle', 'traex', 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false,
      undefined, undefined, undefined, { waiting }));
    expect(card.header.title.content).toContain(t('card.wait.cli_input', undefined, 'zh'));
    expect(card.elements.find((e: { element_id?: string }) => e.element_id === 'botmux_stream_waiting').content)
      .toContain(t('card.wait.hint.cli_input', undefined, 'zh'));

    recordWorkerCliInputBacklog(ds.worker!, { pending: false });
    expect(sessionWaiting(ds, 6000)).toBeUndefined();
    expect(normalizeSessionRow({ sessionId: 's', status: 'idle', queued: false }, { observedAt: 6000 }).inputPending)
      .toBeUndefined();
  });

  it('drops settled, closed and quota-ready observations', () => {
    expect(sessionWaiting(session({ lastScreenStatus: 'idle' }), 1000)).toBeUndefined();
    const ds = session({ tuiPromptCardId: 'choice' }); ds.session.status = 'closed';
    expect(sessionWaiting(ds, 1000)).toBeUndefined();
    expect(sessionWaiting(session({ lastScreenStatus: 'limited', usageLimit: { retryReady: true } as DaemonSession['usageLimit'] }), 1000)).toBeUndefined();
  });

  it('resets the timer for a new dispatch and bounds a backwards clock', () => {
    const ds = session({ tuiPromptCardId: 'choice' }); sessionWaiting(ds, 1000);
    ds.currentTurnId = 'new';
    expect(sessionWaiting(ds, 2000)).toMatchObject({ sinceMs: 2000, elapsedSeconds: 0 });
    expect(sessionWaiting(ds, 1500)).toMatchObject({ elapsedSeconds: 0 });
  });

  it('normalizes cross-process timing without trusting derived fields', () => {
    const waiting = { reason: 'tool', sinceMs: 1000, observedAtMs: 5000, elapsedSeconds: 999 };
    expect(normalizeSessionWaiting(waiting, 9000)).toMatchObject({ observedAtMs: 9000, elapsedSeconds: 8 });
    expect(normalizeSessionWaiting(waiting, 100)).toMatchObject({ observedAtMs: 5000, elapsedSeconds: 4 });
    for (const raw of [null, [], { ...waiting, reason: 'guessed' }, { ...waiting, sinceMs: 6000 }, { ...waiting, observedAtMs: NaN }]) {
      expect(normalizeSessionWaiting(raw)).toBeUndefined();
    }
  });

  it('exposes the same wait to observe and omits it when runtime proof is missing', () => {
    const waiting = sessionWaiting(session(), 1000)!;
    const row = { sessionId: 's', status: 'working', waiting };
    expect(normalizeSessionRow(row, { observedAt: 3000 }).waiting).toMatchObject({ reason: 'tool', elapsedSeconds: 2 });
    expect(normalizeSessionRow({ ...row, status: 'closed' }, { observedAt: 3000 }).waiting).toBeUndefined();
    expect(normalizeSessionRow(row, { observedAt: 3000, probe: { status: 'unreachable', source: 'daemon-ipc' } }).waiting).toBeUndefined();
  });

  it.each(['zh', 'en'] as const)('keeps every wait reason visible with hidden output (%s)', locale => {
    for (const reason of SESSION_WAIT_REASONS) {
      const waiting = { reason, sinceMs: 1000, observedAtMs: 5000, elapsedSeconds: 4 };
      const status = reason === 'cli_start' ? 'starting' : reason === 'model_limit' ? 'limited' : 'working';
      const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', status, 'codex', 'hidden',
        undefined, undefined, false, false, locale, undefined, undefined, false,
        undefined, undefined, undefined, { waiting }));
      if (reason === 'cli_start') {
        // Restored/not-initialized cards keep the canonical starting header
        // (restored-card-toggle-status contract, #4067); the wait detail is the
        // body line asserted below.
        expect(card.header.title.content).toContain(t('card.status.starting', undefined, locale));
        expect(card.header.title.content).not.toContain(t(`card.wait.cli_start`, undefined, locale));
      } else {
        expect(card.header.title.content).toContain(t(`card.wait.${reason}`, undefined, locale));
      }
      const line = card.elements.find((e: { element_id?: string }) => e.element_id === 'botmux_stream_waiting');
      expect(line.content).toContain(t('card.wait.elapsed', { seconds: 4 }, locale));
      expect(line.content).toContain(t(`card.wait.hint.${reason}`, undefined, locale));
    }
  });
});

describe('previous_turn precise dispatch projection', () => {
  it('stops calling an agy follow-up queued only after native acceptance of this attempt', () => {
    const ds = session({
      session: { status: 'active', cliId: 'antigravity' } as DaemonSession['session'],
      currentTurnId: 'om_next',
      turnDispatchAttemptHighWater: { turnId: 'om_next', dispatchAttempt: 2 },
      captureIdentity: { workerGeneration: 2, revision: 1, turnId: 'om_old', dispatchAttempt: 1 },
      streamCardDisplayTarget: { messageId: 'card', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_next' },
      typeAheadPromptTurnIds: ['om_next'],
      typeAheadDeliveryByTurnId: new Map([['om_next', { channel: 'adapter-write' }]]),
    });
    expect(sessionWaiting(ds, 1000)?.dispatch?.state).toBe('queued');
    noteStartingCardNativeAcceptance(ds, 'om_next', 1);
    expect(sessionWaiting(ds, 1100)?.dispatch?.state).toBe('queued');
    noteStartingCardNativeAcceptance(ds, 'om_next', 2);
    expect(sessionWaiting(ds, 1200)).toBeUndefined();
    expect(ds.captureIdentity?.turnId).toBe('om_old');
    ds.workerGeneration = 3;
    ds.captureIdentity = { workerGeneration: 3, revision: 1, turnId: 'om_old', dispatchAttempt: 1 };
    expect(sessionWaiting(ds, 1300)?.dispatch?.state).toBe('queued');
  });

  /** A card-bound follow-up turn waiting behind the captured active turn. */
  function previousTurnSession(overrides: Partial<DaemonSession> = {}): DaemonSession {
    return session({
      currentTurnId: 'om_next',
      lastScreenStatus: 'working',
      replyExecutionStarts: new Map(),
      captureIdentity: { workerGeneration: 2, revision: 1, turnId: 'om_turn', dispatchAttempt: 1 },
      streamCardDisplayTarget: { messageId: 'om_card', publication: 1, mode: 'waiting-exact-turn', turnId: 'om_next' },
      ...overrides,
    });
  }

  function delivered(delivery: TypeAheadDeliveryReceipt): Partial<DaemonSession> {
    return {
      typeAheadPromptTurnIds: ['om_next'],
      typeAheadDeliveryByTurnId: new Map([['om_next', delivery]]),
    };
  }

  it('requires an actual delivery receipt in addition to the pre-write queue entry', () => {
    const pending = previousTurnSession({ typeAheadPromptTurnIds: ['om_next'] });
    expect(sessionWaiting(pending, 1000)).toMatchObject({
      reason: 'previous_turn',
      dispatch: { state: 'pending', cliId: 'traex' },
    });

    const queued = previousTurnSession(delivered({ channel: 'adapter-write' }));
    expect(sessionWaiting(queued, 1000)).toMatchObject({
      reason: 'previous_turn',
      dispatch: { state: 'queued', cliId: 'traex' },
    });

    // A receipt without the corresponding live queue entry is stale evidence.
    const noQueue = previousTurnSession({
      typeAheadDeliveryByTurnId: new Map([['om_next', { channel: 'adapter-write' }]]),
    });
    expect(sessionWaiting(noQueue, 1000)?.dispatch?.state).toBe('pending');

    // A different turn's queue entry and receipt must not satisfy the target.
    const otherTurn = previousTurnSession({
      typeAheadPromptTurnIds: ['om_other'],
      typeAheadDeliveryByTurnId: new Map([['om_other', { channel: 'adapter-write' }]]),
    });
    expect(sessionWaiting(otherTurn, 1000)?.dispatch?.state).toBe('pending');
  });

  it.each([
    ['claude-code', 'steer'],
    ['seed', 'steer'],
    ['relay', 'steer'],
    ['genius', 'steer'],
    ['codex', 'steer'],
    ['codex-app', 'steer'],
    ['grok', 'steer'],
    ['dsh-tui', 'steer'],
    ['traex', 'queued'],
    ['antigravity', 'queued'],
    ['doubao', 'queued'],
    ['coco', 'queued'],
    ['pi', 'queued'],
    ['oh-my-pi', 'queued'],
    ['opencode', 'queued'],
    [undefined, 'queued'],
  ] as const)('maps cli %s to %s after an adapter write', (cliId, state) => {
    const ds = previousTurnSession({
      session: { status: 'active', rootMessageId: 'turn', ...(cliId ? { cliId } : {}) } as DaemonSession['session'],
      ...delivered({ channel: 'adapter-write' }),
      // The actual adapter write must win even when RPC was requested at spawn.
      initConfig: { codexRpcInput: true } as unknown as DaemonSession['initConfig'],
    });
    expect(sessionWaiting(ds, 1000)?.dispatch?.state).toBe(state);
  });

  it.each([
    [{ channel: 'rpc', steer: true } as const, 'steer'],
    [{ channel: 'rpc', steer: false } as const, 'queued'],
    [{ channel: 'runner', steer: true } as const, 'steer'],
    [{ channel: 'runner', steer: false } as const, 'queued'],
  ])('uses the exact write channel %j instead of the CLI preference', (delivery, state) => {
    expect(classifyPreviousTurnDispatch({
      targetTurnId: 't', queuedTurnIds: ['t'], cliId: 'traex', delivery,
    })).toBe(state);
  });

  it('does not let the adapter steer table override a serial RPC turn', () => {
    expect(classifyPreviousTurnDispatch({
      targetTurnId: 't', queuedTurnIds: ['t'], cliId: 'codex',
      delivery: { channel: 'rpc', steer: false },
    })).toBe('queued');
    expect(classifyPreviousTurnDispatch({
      targetTurnId: 't', queuedTurnIds: ['t'], cliId: 'codex',
      delivery: { channel: 'adapter-write' },
    })).toBe('steer');
  });

  it('keeps the pure classifier pending without matching queue and delivery evidence', () => {
    expect(classifyPreviousTurnDispatch({ targetTurnId: 't', queuedTurnIds: [], cliId: 'codex' })).toBe('pending');
    expect(classifyPreviousTurnDispatch({ targetTurnId: 't', queuedTurnIds: ['other'], cliId: 'codex' })).toBe('pending');
    expect(classifyPreviousTurnDispatch({ targetTurnId: 't', queuedTurnIds: ['t'], cliId: 'traex' })).toBe('pending');
    expect(classifyPreviousTurnDispatch({
      targetTurnId: 't', queuedTurnIds: ['t'], cliId: 'doubao', delivery: { channel: 'adapter-write' },
    })).toBe('queued');
  });

  it('round-trips dispatch through normalizeSessionWaiting and tolerates legacy/malformed payloads', () => {
    const waiting = {
      reason: 'previous_turn' as const, sinceMs: 1000, observedAtMs: 5000, elapsedSeconds: 4,
      dispatch: { state: 'steer' as const, cliId: 'codex' },
    };
    expect(normalizeSessionWaiting(waiting, 9000)?.dispatch).toEqual({ state: 'steer', cliId: 'codex' });
    // Malformed optional projection is dropped without invalidating the wait fact.
    expect(normalizeSessionWaiting({ ...waiting, dispatch: { state: 'guessed' } })?.dispatch).toBeUndefined();
    expect(normalizeSessionWaiting({ ...waiting, dispatch: 'steer' })?.dispatch).toBeUndefined();
    // Legacy payload from an older daemon: generic previous_turn still normalizes.
    expect(normalizeSessionWaiting({ reason: 'previous_turn', sinceMs: 1000, observedAtMs: 5000 }))
      .toMatchObject({ reason: 'previous_turn', elapsedSeconds: 4 });
  });

  it.each(['zh', 'en'] as const)('renders the three dispatch states in card header and body (%s)', locale => {
    const cases = [
      { state: 'pending' as const, cliId: 'traex' as const },
      { state: 'steer' as const, cliId: 'codex' as const },
      { state: 'queued' as const, cliId: 'doubao' as const },
    ];
    for (const c of cases) {
      const waiting = {
        reason: 'previous_turn' as const, sinceMs: 1000, observedAtMs: 5000, elapsedSeconds: 4,
        dispatch: { state: c.state, cliId: c.cliId },
      };
      const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', c.cliId, 'hidden',
        undefined, undefined, false, false, locale, undefined, undefined, false,
        undefined, undefined, undefined, { waiting }));
      expect(card.header.title.content).toContain(t(`card.wait.dispatch.${c.state}`, undefined, locale));
      const line = card.elements.find((e: { element_id?: string }) => e.element_id === 'botmux_stream_waiting');
      const cliName = getCliDisplayName(c.cliId);
      expect(line.content).toContain(t('card.wait.elapsed', { seconds: 4 }, locale));
      expect(line.content).toContain(t(`card.wait.hint.dispatch.${c.state}`, { cliName }, locale));
    }
  });

  it('renders the legacy previous_turn copy when dispatch is absent', () => {
    const waiting = { reason: 'previous_turn' as const, sinceMs: 1000, observedAtMs: 5000, elapsedSeconds: 4 };
    const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'opencode', 'hidden',
      undefined, undefined, false, false, 'zh', undefined, undefined, false,
      undefined, undefined, undefined, { waiting }));
    expect(card.header.title.content).toContain(t('card.wait.previous_turn', undefined, 'zh'));
    const line = card.elements.find((e: { element_id?: string }) => e.element_id === 'botmux_stream_waiting');
    expect(line.content).toContain(t('card.wait.hint.previous_turn', undefined, 'zh'));
    expect(line.content).not.toContain('card.wait.dispatch');
  });

  it.each(['zh', 'en'] as const)('shows only the hint at elapsedSeconds 0 without the zero prefix (%s)', locale => {
    const waiting = {
      reason: 'previous_turn' as const, sinceMs: 5000, observedAtMs: 5000, elapsedSeconds: 0,
      dispatch: { state: 'pending' as const, cliId: 'traex' },
    };
    const card = JSON.parse(buildStreamingCard('s', 'om_root', '', 'task', '', 'working', 'traex', 'hidden',
      undefined, undefined, false, false, locale, undefined, undefined, false,
      undefined, undefined, undefined, { waiting }));
    const line = card.elements.find((e: { element_id?: string }) => e.element_id === 'botmux_stream_waiting');
    expect(line.content).toBe(t('card.wait.hint.dispatch.pending', { cliName: getCliDisplayName('traex') }, locale));
    expect(line.content).not.toContain(t('card.wait.elapsed', { seconds: 0 }, locale));
  });

  it('clears the projection when capture promotes the target turn or the session leaves active', () => {
    const ds = previousTurnSession({ typeAheadPromptTurnIds: ['om_next'] });
    expect(sessionWaiting(ds, 1000)?.reason).toBe('previous_turn');
    // The card-bound turn becomes the captured producer → the predecessor wait ends.
    ds.captureIdentity = { workerGeneration: 2, revision: 2, turnId: 'om_next', dispatchAttempt: 1 };
    expect(sessionWaiting(ds, 2000)).toBeUndefined();

    const closed = previousTurnSession();
    closed.session.status = 'closed';
    expect(sessionWaiting(closed, 3000)).toBeUndefined();

    const idle = previousTurnSession({ lastScreenStatus: 'idle' });
    expect(sessionWaiting(idle, 4000)).toBeUndefined();
  });
});
