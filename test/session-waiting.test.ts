import { describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { sessionWaiting, recordMemoryWaiting, clearMemoryWaiting } from '../src/core/session-waiting.js';
import { normalizeSessionWaiting, SESSION_WAIT_REASONS } from '../src/core/session-wait-state.js';
import { normalizeSessionRow } from '../src/services/session-observe.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { t } from '../src/i18n/index.js';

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
