/**
 * The per-session idle auto-compact setting rides the session row: it must
 * survive a daemon restart (a fresh store load from SQLite), and the persisted
 * idle stretch must let the restored session keep counting from the real idle
 * start rather than from boot.
 *
 * Run: bun run vitest run test/idle-auto-compact-store.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;
vi.mock('../src/config.js', () => ({
  config: { session: { get dataDir() { return tempDir; } }, daemon: { backendType: 'tmux', cliId: 'claude-code' } },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { createSession, getSession, init, updateSession, __testOnly_setBeforeRowPersist } from '../src/services/session-store.js';
import {
  applyIdleAutoCompactSetting,
  followIdleAutoCompactDefault,
  noteIdleAutoCompactDirectInput,
  noteIdleAutoCompactRefused,
  noteIdleAutoCompactScreenStatus,
  noteIdleAutoCompactTurnStarted,
  noteIdleAutoCompactTurnEnded,
  runIdleAutoCompactSweep,
} from '../src/core/idle-auto-compact.js';
import type { WorkerToDaemon } from '../src/types.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { __testOnly_resetRestartCoordinator, __testOnly_setupWorkerHandlers, initWorkerPool, sessionSupportsIdleAutoCompact, stampIdleSinceAt } from '../src/core/worker-pool.js';

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 2, 1, 0, 0);
const APP = 'cli_idle_compact_store';

beforeEach(() => { tempDir = mkdtempSync(join(tmpdir(), 'idle-compact-store-')); init(APP); });
afterEach(() => { __testOnly_setBeforeRowPersist(undefined); rmSync(tempDir, { recursive: true, force: true }); });

describe('idle auto-compact after a physical Claude exit', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    registerBot({ larkAppId: APP, larkAppSecret: 'fixture', cliId: 'claude-code', apiOnly: true, disableStreamingCard: true });
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_fixture'),
      getSessionWorkingDir: () => tempDir,
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
  });
  afterEach(() => {
    __testOnly_resetRestartCoordinator();
    __testOnly_resetBotRegistry();
    vi.useRealTimers();
  });

  function fixture() {
    const session = createSession('oc_chat', 'om_root', 'cold Claude', 'group', 'thread');
    session.cliId = 'claude-code';
    session.backendType = 'pty';
    applyIdleAutoCompactSetting(session, { enabled: true, minutes: 30 });
    updateSession(session);
    const worker = Object.assign(new EventEmitter(), {
      send: vi.fn(), kill: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(),
    });
    const ds = {
      session, larkAppId: APP, chatId: session.chatId, chatType: 'group', scope: 'thread',
      worker, workerReady: true, cliReady: true, displayMode: 'hidden',
      lastScreenStatus: 'idle', spawnedAt: T0 - MIN,
    } as unknown as DaemonSession;
    __testOnly_setupWorkerHandlers(ds, worker as unknown as ChildProcess);
    const [onMessage] = worker.listeners('message');
    const emit = async (message: WorkerToDaemon) => { await onMessage(message); };
    const screen = (status: 'working' | 'idle') => emit({ type: 'screen_update', content: 'synthetic terminal', status });
    const finishUserTurn = async (turnId: string) => {
      noteIdleAutoCompactTurnStarted(ds, turnId, Date.now());
      await screen('working');
      await screen('idle');
    };
    const compact = vi.fn((_target: DaemonSession, _turnId: string) => true);
    const sweep = (now: number) => runIdleAutoCompactSweep([ds], {
      now: () => now, supported: sessionSupportsIdleAutoCompact,
      blockers: target => target.cliReady && target.workerReady && target.lastScreenStatus === 'idle' ? [] : ['cli_not_ready'],
      contextTokens: () => undefined, persist: target => updateSession(target.session), compact, notify: vi.fn(), log: vi.fn(),
    });
    const crash = async () => {
      await emit({ type: 'claude_exit', code: 1, signal: null });
      expect(ds.cliReady).toBe(false);
      const restart = worker.send.mock.calls.find(([message]) => message.type === 'restart')?.[0];
      expect(restart?.attemptId).toBeTruthy();
      return restart.attemptId;
    };
    const recover = async (attemptId: string) => {
      await emit({ type: 'restart_result', attemptId, status: 'succeeded' });
      await emit({ type: 'ready', port: 0, token: '', viewToken: '' });
      await emit({ type: 'prompt_ready' });
      await screen('working');
      await screen('idle');
      expect(ds.cliReady && ds.workerReady).toBe(true);
    };
    return { ds, session, screen, emit, finishUserTurn, compact, sweep, crash, recover };
  }

  it.each(['warm', 'armed'])('a replacement Claude process does not compact from the %s predecessor', async evidence => {
    const { ds, session, screen, finishUserTurn, compact, sweep, crash, recover } = fixture();
    noteIdleAutoCompactTurnStarted(ds, 'om_old_turn', T0);
    await screen('working');
    if (evidence === 'warm') await screen('idle');
    expect(evidence === 'warm' ? session.idleAutoCompact?.idleSince : session.idleAutoCompact?.armed?.at).toBe(T0);
    vi.setSystemTime(T0 + 25 * MIN);
    const attempt = await crash();
    init(APP);
    expect(getSession(session.sessionId)?.idleAutoCompact).toEqual({ enabled: true, minutes: 30 });
    await recover(attempt);
    const coldDeadline = T0 + (evidence === 'warm' ? 30 : 55) * MIN;
    expect(sweep(coldDeadline)).toBe(0);
    expect(compact).not.toHaveBeenCalled();

    vi.setSystemTime(coldDeadline);
    await finishUserTurn('om_new_turn');
    expect(sweep(coldDeadline + 29 * MIN)).toBe(0);
    expect(sweep(coldDeadline + 30 * MIN)).toBe(1);
    expect(sweep(coldDeadline + 31 * MIN)).toBe(0);
  });

  it('enabling idle compact after a crash does not revive a stretch observed while off', async () => {
    const { ds, session, finishUserTurn, sweep, crash, recover } = fixture();
    applyIdleAutoCompactSetting(session, { enabled: false });
    updateSession(session);
    await finishUserTurn('om_while_off');
    expect(ds.idleAutoCompactWarmSince).toBe(T0);
    vi.setSystemTime(T0 + 25 * MIN);
    const attempt = await crash();
    await recover(attempt);
    expect(session.idleAutoCompact?.enabled).toBe(false);
    applyIdleAutoCompactSetting(session, { enabled: true });
    updateSession(session);
    expect(sweep(T0 + 30 * MIN)).toBe(0);
  });

  it('an exit from the previous worker never invalidates the current stretch', async () => {
    const { ds, session, finishUserTurn, emit, sweep } = fixture();
    await finishUserTurn('om_new_turn');
    ds.workerGeneration = (ds.workerGeneration ?? 0) + 1;
    await emit({ type: 'claude_exit', code: 1, signal: null });
    expect(ds.cliReady).toBe(true);
    expect(sweep(T0 + 30 * MIN)).toBe(1);
    init(APP);
    expect(getSession(session.sessionId)?.idleAutoCompact?.handledIdleSince).toBe(T0);
  });

  it('continues to time background model activity on a live Claude process', async () => {
    const { ds, finishUserTurn, emit, sweep } = fixture();
    await finishUserTurn('om_turn');
    vi.setSystemTime(T0 + 20 * MIN);
    await emit({
      type: 'screen_update', content: 'background agent finished', status: 'idle',
      lastModelRequestAt: Date.now(), lastActivityRequestAt: Date.now(),
    });
    expect(ds.lastActivityRequestAt).toBe(Date.now());
    expect(sweep(T0 + 30 * MIN)).toBe(0);
    expect(sweep(T0 + 50 * MIN)).toBe(1);
  });

  it('discards the deferred retry for a refused compact from the exited process', async () => {
    const { session, finishUserTurn, emit, compact, sweep, crash, recover } = fixture();
    await finishUserTurn('om_turn');
    vi.setSystemTime(T0 + 30 * MIN);
    expect(sweep(Date.now())).toBe(1);
    const turnId = compact.mock.calls[0][1];
    await emit({
      type: 'turn_terminal', sessionId: session.sessionId, turnId, status: 'failed',
      errorCode: 'safe_composer_required', composerRefusal: 'prompt_not_framed',
    });
    expect(session.idleAutoCompact?.retry?.stretch).toBe(T0);
    const attempt = await crash();
    await recover(attempt);
    expect(sweep(T0 + 32 * MIN)).toBe(0);
    init(APP);
    expect(getSession(session.sessionId)?.idleAutoCompact?.retry).toBeUndefined();
  });

  it('keeps a deferred compact retry untouched by non-submit recovery input', async () => {
    const { session, finishUserTurn, emit, compact, sweep } = fixture();
    await finishUserTurn('om_turn');
    vi.setSystemTime(T0 + 30 * MIN);
    expect(sweep(Date.now())).toBe(1);
    const turnId = compact.mock.calls[0][1];
    await emit({
      type: 'turn_terminal', sessionId: session.sessionId, turnId, status: 'failed',
      errorCode: 'safe_composer_required', composerRefusal: 'prompt_not_framed',
    });
    const retry = structuredClone(session.idleAutoCompact?.retry);
    expect(retry).toBeDefined();
    await emit({ type: 'terminal_input', submitted: false, at: Date.now() });
    expect(session.idleAutoCompact?.retry).toEqual(retry);
  });

  it('keeps an already dispatched compact available for its own terminal receipt', async () => {
    const { ds, session, finishUserTurn, emit, compact, sweep, crash } = fixture();
    await finishUserTurn('om_turn');
    vi.setSystemTime(T0 + 30 * MIN);
    expect(sweep(Date.now())).toBe(1);
    const turnId = compact.mock.calls[0][1];
    await crash();
    init(APP);
    expect(getSession(session.sessionId)?.idleAutoCompact?.inFlight?.turnId).toBe(turnId);
    expect(ds.idleAutoCompactDispatchedTurnId).toBe(turnId);
    await emit({ type: 'turn_terminal', sessionId: session.sessionId, turnId, status: 'cancelled', errorCode: 'cli_exit' });
    expect(ds.session.idleAutoCompact?.inFlight).toBeUndefined();
    expect(ds.idleAutoCompactPendingNotice?.kind).toBe('interrupted');
    expect(sweep(Date.now())).toBe(0);
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it('clears a newer direct-input arm at exit while keeping the unsettled compact claim for its receipt', async () => {
    // Overlap found in independent R2 (review 6141138730): the first idle
    // compact is still unsettled when a real Web-terminal submit arms a newer
    // turn and the CLI crashes mid-busy. The exit reset must drop that newer
    // arm/stretch (and the old idle clock) but preserve the inFlight claim so
    // the compact's own cancelled receipt settles it. The replacement process
    // then stays cold until it receives a business turn of its own.
    const { ds, session, finishUserTurn, emit, compact, sweep, crash, recover } = fixture();
    await finishUserTurn('om_turn');
    vi.setSystemTime(T0 + 30 * MIN);
    expect(sweep(Date.now())).toBe(1);
    const compactTurnId = compact.mock.calls[0][1];
    // One minute later a real terminal submit arms a NEW turn while C1 is
    // unsettled; the screen goes busy and the turn never reaches its idle edge.
    vi.setSystemTime(T0 + 31 * MIN);
    await emit({ type: 'terminal_input', submitted: true, at: Date.now() });
    await emit({ type: 'screen_update', content: 'user typing', status: 'working' });
    expect(session.idleAutoCompact?.armed?.at).toBe(T0 + 31 * MIN);
    expect(session.idleAutoCompact?.inFlight?.turnId).toBe(compactTurnId);
    const attempt = await crash();
    // The dead compact's own terminal receipt settles the claim as cancelled.
    await emit({
      type: 'turn_terminal', sessionId: session.sessionId, turnId: compactTurnId,
      status: 'cancelled', errorCode: 'cli_exit',
    });
    expect(ds.idleAutoCompactPendingNotice?.kind).toBe('interrupted');
    await recover(attempt);
    // No new business turn after the crash: the boot working→idle repaint must
    // not open a stretch from the leaked T0+31 arm.
    expect(sweep(T0 + 60 * MIN)).toBe(0);
    expect(sweep(T0 + 61 * MIN)).toBe(0);
    expect(compact).toHaveBeenCalledTimes(1);
    init(APP);
    const row = getSession(session.sessionId)?.idleAutoCompact;
    expect(row?.inFlight).toBeUndefined();
    expect(row?.armed).toBeUndefined();
    expect(row?.idleSince).toBeUndefined();
    // A genuine business turn on the replacement still times from its own edge.
    vi.setSystemTime(T0 + 61 * MIN);
    await finishUserTurn('om_new_turn');
    expect(sweep(T0 + 61 * MIN + 29 * MIN)).toBe(0);
    expect(sweep(T0 + 61 * MIN + 30 * MIN)).toBe(1);
    expect(compact).toHaveBeenCalledTimes(2);
  });

  it('keeps the replacement cold when SQLite rolls back the exit write', async () => {
    const { finishUserTurn, compact, sweep, crash, recover } = fixture();
    await finishUserTurn('om_turn');
    vi.setSystemTime(T0 + 25 * MIN);
    const rejectWrite = vi.fn(() => { throw new Error('synthetic SQLite write failure'); });
    __testOnly_setBeforeRowPersist(rejectWrite);
    const attempt = await crash();
    expect(rejectWrite).toHaveBeenCalled();
    __testOnly_setBeforeRowPersist(undefined);
    await recover(attempt);
    expect(sweep(T0 + 30 * MIN)).toBe(0);
    expect(compact).not.toHaveBeenCalled();
  });
});

describe('idle auto-compact persistence', () => {
  it('a session following the bot / global default keeps following it after a store reload', () => {
    const session = createSession('oc_chat', 'om_root_def', 'default', 'group', 'thread');
    const step = (policy: { enabled: boolean; minutes?: number }) =>
      followIdleAutoCompactDefault(session, { supported: true, started: true, policy: () => policy });
    expect(step({ enabled: true, minutes: 40 })).toBe(true);
    updateSession(session);
    init(APP);
    const reloaded = getSession(session.sessionId)!;
    expect(reloaded.idleAutoCompact).toEqual({ enabled: true, minutes: 40, fromDefault: true });
    // Still the default's: a changed default and then off both apply.
    expect(followIdleAutoCompactDefault(reloaded, { supported: true, started: true, policy: () => ({ enabled: true, minutes: 25 }) })).toBe(true);
    updateSession(reloaded);
    init(APP);
    const again = getSession(session.sessionId)!;
    expect(again.idleAutoCompact).toEqual({ enabled: true, minutes: 25, fromDefault: true });
    expect(followIdleAutoCompactDefault(again, { supported: true, started: true, policy: () => ({ enabled: false }) })).toBe(true);
    expect(again.idleAutoCompact).toEqual({ enabled: false, minutes: 25, fromDefault: true });
    // A session's own choice survives the reload as its own.
    applyIdleAutoCompactSetting(again, { enabled: true, minutes: 10 });
    updateSession(again);
    init(APP);
    const own = getSession(session.sessionId)!;
    expect(own.idleAutoCompact).toEqual({ enabled: true, minutes: 10 });
    expect(followIdleAutoCompactDefault(own, { supported: true, started: true, policy: () => ({ enabled: false }) })).toBe(false);
  });

  it('the opt-in and the running idle stretch survive a store reload', () => {
    const session = createSession('oc_chat', 'om_root', 'idle compact', 'group', 'thread');
    session.lastMessageAt = new Date(T0 - MIN).toISOString();
    applyIdleAutoCompactSetting(session, { enabled: true, minutes: 30 });
    updateSession(session);
    // A botmux turn just ended (armed by its start) and the screen went idle.
    const live = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactArm: { at: T0 - MIN, busy: true } } as unknown as DaemonSession;
    expect(noteIdleAutoCompactScreenStatus(live, 'working', T0)).toBe(true);
    updateSession(session);

    // "Restart": drop the in-memory map and reload the row from SQLite.
    init(APP);
    const reloaded = getSession(session.sessionId)!;
    expect(reloaded.idleAutoCompact).toEqual({ enabled: true, minutes: 30, idleSince: T0 });

    const restored = { session: reloaded, lastScreenStatus: 'idle', idleSinceAt: T0 + 20 * MIN } as unknown as DaemonSession;
    noteIdleAutoCompactScreenStatus(restored, undefined, T0 + 20 * MIN);
    const compact = vi.fn(() => true);
    const sweep = (at: number) => runIdleAutoCompactSweep([restored], {
      now: () => at, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: ds => updateSession(ds.session), compact, notify: () => {}, log: () => {},
    });
    expect(sweep(T0 + 29 * MIN)).toBe(0);
    expect(sweep(T0 + 30 * MIN)).toBe(1);
    // The claim is durable too: a second restart does not re-fire the stretch.
    init(APP);
    expect(getSession(session.sessionId)!.idleAutoCompact?.handledIdleSince).toBe(T0);
  });

  it('an undelivered send releases its claim through the real store (re-assigned row objects)', () => {
    const session = createSession('oc_chat', 'om_root3', 'release', 'group', 'thread');
    session.lastMessageAt = new Date(T0 - MIN).toISOString();
    applyIdleAutoCompactSetting(session, { enabled: true });
    updateSession(session);
    const ds = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactArm: { at: T0 - MIN, busy: true } } as unknown as DaemonSession;
    noteIdleAutoCompactScreenStatus(ds, 'working', T0);
    let accept = false;
    const compact = vi.fn(() => accept);
    const sweep = (at: number) => runIdleAutoCompactSweep([ds], {
      now: () => at, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: d => updateSession(d.session), compact, notify: () => {}, log: () => {},
    });
    expect(sweep(T0 + 55 * MIN)).toBe(0);
    init(APP);
    expect(getSession(session.sessionId)!.idleAutoCompact?.handledIdleSince).toBeUndefined();
    accept = true;
    expect(sweep(T0 + 56 * MIN)).toBe(1);
  });

  it('the pre-refusal busy marker and its cancellation survive a real SQLite reload', () => {
    const session = createSession('oc_chat', 'om_root4', 'busy marker', 'group', 'thread');
    session.lastMessageAt = new Date(T0 - MIN).toISOString();
    applyIdleAutoCompactSetting(session, { enabled: true });
    const ds = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactWarmSince: T0 } as unknown as DaemonSession;
    updateSession(session);
    const compact = vi.fn(() => true);
    runIdleAutoCompactSweep([ds], {
      now: () => T0 + 55 * MIN, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: d => updateSession(d.session), compact, notify: () => {}, log: () => {},
    });
    const turnId = compact.mock.calls[0][1] as string;
    ds.lastScreenStatus = 'working';
    ds.idleSinceAt = undefined;
    expect(noteIdleAutoCompactScreenStatus(ds, 'idle', T0 + 55 * MIN + 10_000)).toBe(true);
    updateSession(session);

    init(APP);
    const reloaded = getSession(session.sessionId)!;
    expect(reloaded.idleAutoCompact?.inFlight?.busyBeforeSettled).toBe(true);
    const restored = { session: reloaded } as unknown as DaemonSession;
    expect(noteIdleAutoCompactRefused(restored, turnId, 'prompt_not_ready')?.retry).toBe(false);
    expect(restored.session.idleAutoCompact?.retry).toBeUndefined();
    expect(restored.session.idleAutoCompact?.handledIdleSince).toBe(T0);
    expect(restored.idleAutoCompactPendingNotice).toBeUndefined();
    updateSession(reloaded);
    init(APP);
    expect(getSession(session.sessionId)!.idleAutoCompact?.handledIdleSince).toBe(T0);
  });

  it('a failed busy-marker save keeps a live witness and cancels on refusal', () => {
    const session = createSession('oc_chat', 'om_root5', 'busy save failure', 'group', 'thread');
    session.lastMessageAt = new Date(T0 - MIN).toISOString();
    applyIdleAutoCompactSetting(session, { enabled: true });
    const ds = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactWarmSince: T0 } as unknown as DaemonSession;
    updateSession(session);
    const compact = vi.fn(() => true);
    const sweep = (at: number) => runIdleAutoCompactSweep([ds], {
      now: () => at, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: d => updateSession(d.session), compact, notify: () => {}, log: () => {},
    });
    sweep(T0 + 55 * MIN);
    const turnId = compact.mock.calls[0][1] as string;
    let failOnce = true;
    __testOnly_setBeforeRowPersist(() => {
      if (failOnce) { failOnce = false; throw new Error('injected SQLITE_BUSY'); }
    });
    ds.lastScreenStatus = 'working';
    stampIdleSinceAt(ds, 'idle', T0 + 55 * MIN + 10_000);
    __testOnly_setBeforeRowPersist(undefined);
    // The durable-row rollback removed the nested flag; the independent live
    // witness must still prevent a late refusal from reviving this stretch.
    expect(ds.session.idleAutoCompact?.inFlight?.busyBeforeSettled).toBeUndefined();
    expect(ds.idleAutoCompactBusyBeforeSettledTurnId).toBe(turnId);
    expect(noteIdleAutoCompactRefused(ds, turnId, 'prompt_not_ready')?.retry).toBe(false);
    updateSession(session);
    expect(ds.session.idleAutoCompact?.retry).toBeUndefined();
    ds.lastScreenStatus = 'idle';
    stampIdleSinceAt(ds, 'working', T0 + 55 * MIN + 40_000);
    expect(sweep(T0 + 56 * MIN)).toBe(0);
    expect(compact).toHaveBeenCalledTimes(1);
  });

  it.each(['completed-first', 'idle-first'] as const)('a completed-settlement rollback reconciles without duplicates (%s)', (order) => {
    const session = createSession('oc_chat', `om_rollback_${order}`, 'completed rollback', 'group', 'thread');
    session.lastMessageAt = new Date(T0 - MIN).toISOString();
    applyIdleAutoCompactSetting(session, { enabled: true });
    const ds = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactWarmSince: T0 } as unknown as DaemonSession;
    updateSession(session);
    const compact = vi.fn(() => true);
    const notices: unknown[] = [];
    const sweep = (at: number) => runIdleAutoCompactSweep([ds], {
      now: () => at, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: d => updateSession(d.session), compact, notify: (_d, notice) => { notices.push(notice); }, log: () => {},
    });
    sweep(T0 + 55 * MIN);
    const turnId = compact.mock.calls[0][1] as string;
    ds.lastScreenStatus = 'working';
    stampIdleSinceAt(ds, 'idle', T0 + 55 * MIN + 10_000);
    if (order === 'idle-first') {
      ds.lastScreenStatus = 'idle';
      stampIdleSinceAt(ds, 'working', T0 + 55 * MIN + 40_000);
    }
    let failNext = true;
    __testOnly_setBeforeRowPersist(() => {
      if (failNext) { failNext = false; throw new Error('injected completed-settlement rollback'); }
    });
    expect(noteIdleAutoCompactTurnEnded(ds, turnId, 'completed')).toBe(true);
    expect(() => updateSession(session)).toThrow('injected completed-settlement rollback');
    __testOnly_setBeforeRowPersist(undefined);
    expect(ds.idleAutoCompactCompletedTurnId).toBe(turnId);
    if (order === 'completed-first') {
      expect(ds.session.idleAutoCompact?.inFlight?.completed).toBeUndefined();
      ds.lastScreenStatus = 'idle';
      stampIdleSinceAt(ds, 'working', T0 + 55 * MIN + 40_000);
    } else {
      expect(ds.session.idleAutoCompact?.inFlight).toBeDefined();
      expect(ds.idleAutoCompactPendingNotice?.kind).toBe('compacted');
    }
    for (let m = 56; m <= 120; m += 1) sweep(T0 + m * MIN);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([{ kind: 'compacted', idleMinutes: 55 }]);
  });

  it('an inherited idle claim without a completed witness folds silently, never waits forever', () => {
    const session = createSession('oc_chat', 'om_completed_restart', 'completed restart', 'group', 'thread');
    session.lastMessageAt = new Date(T0 - MIN).toISOString();
    applyIdleAutoCompactSetting(session, { enabled: true });
    const ds = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactWarmSince: T0 } as unknown as DaemonSession;
    updateSession(session);
    const compact = vi.fn(() => true);
    const notices: unknown[] = [];
    const sweep = (target: DaemonSession, at: number) => runIdleAutoCompactSweep([target], {
      now: () => at, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: d => updateSession(d.session), compact, notify: (_d, notice) => { notices.push(notice); }, log: () => {},
    });
    sweep(ds, T0 + 55 * MIN);
    const turnId = compact.mock.calls[0][1] as string;
    ds.lastScreenStatus = 'working';
    stampIdleSinceAt(ds, 'idle', T0 + 55 * MIN + 10_000);
    ds.lastScreenStatus = 'idle';
    stampIdleSinceAt(ds, 'working', T0 + 55 * MIN + 40_000);
    let failNext = true;
    __testOnly_setBeforeRowPersist(() => {
      if (failNext) { failNext = false; throw new Error('injected completed restart rollback'); }
    });
    expect(noteIdleAutoCompactTurnEnded(ds, turnId, 'completed')).toBe(true);
    expect(() => updateSession(session)).toThrow('injected completed restart rollback');
    __testOnly_setBeforeRowPersist(undefined);

    // Restart before any sweep reconcile: the durable idle remains, while the
    // live completed witness is gone. The inherited claim folds as handled.
    init(APP);
    const reloaded = getSession(session.sessionId)!;
    expect(reloaded.idleAutoCompact?.inFlight?.idleBeforeSettled).toBe(T0 + 55 * MIN + 40_000);
    expect(reloaded.idleAutoCompact?.inFlight?.completed).toBeUndefined();
    const restored = {
      session: reloaded, lastScreenStatus: 'idle', idleSinceAt: T0 + 55 * MIN + 40_000,
    } as unknown as DaemonSession;
    for (let m = 56; m <= 120; m += 1) sweep(restored, T0 + m * MIN);
    expect(compact).toHaveBeenCalledTimes(1);
    expect(notices).toEqual([]);
    expect(restored.session.idleAutoCompact?.inFlight).toBeUndefined();
    expect(restored.session.idleAutoCompact?.handledIdleSince).toBe(T0 + 55 * MIN + 40_000);
  });

  it('a direct-input save rollback still preserves the user\'s new stretch', () => {
    const session = createSession('oc_chat', 'om_direct_rollback', 'direct rollback', 'group', 'thread');
    session.idleAutoCompact = { enabled: true, idleSince: T0 };
    const ds = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactWarmSince: T0 } as unknown as DaemonSession;
    updateSession(session);
    const compact = vi.fn(() => true);
    const sweep = (at: number) => runIdleAutoCompactSweep([ds], {
      now: () => at, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: d => updateSession(d.session), compact, notify: () => {}, log: () => {},
    });
    expect(sweep(T0 + 55 * MIN)).toBe(1);
    const turnId = compact.mock.calls[0][1] as string;
    ds.lastScreenStatus = 'working';
    stampIdleSinceAt(ds, 'idle', T0 + 55 * MIN + 5_000);
    expect(noteIdleAutoCompactDirectInput(ds, T0 + 55 * MIN + 10_000)).toBe(true);
    __testOnly_setBeforeRowPersist(() => { throw new Error('injected direct-input EIO'); });
    expect(() => updateSession(session)).toThrow('injected direct-input EIO');
    __testOnly_setBeforeRowPersist(undefined);
    // The nested arm is rolled back with the row; the live arm still opens the
    // user's new stretch, so settlement must not require another nested flag.
    expect(ds.session.idleAutoCompact?.armed).toBeUndefined();
    expect(ds.session.idleAutoCompact?.inFlight?.directInputArmed).toBeUndefined();
    expect(ds.idleAutoCompactDirectInputTurnId).toBe(turnId);
    expect(ds.idleAutoCompactArm).toBeDefined();
    expect(noteIdleAutoCompactTurnEnded(ds, turnId, 'completed')).toBe(true);
    updateSession(session);
    ds.lastScreenStatus = 'idle';
    stampIdleSinceAt(ds, 'working', T0 + 56 * MIN);
    expect(ds.session.idleAutoCompact?.idleSince).toBe(T0 + 56 * MIN);
    expect(ds.session.idleAutoCompact?.handledIdleSince).toBe(T0);
    expect(sweep(T0 + 111 * MIN)).toBe(1);
    expect(compact).toHaveBeenCalledTimes(2);
  });

  it.each(['terminal-first', 'sweep-first'] as const)('restart after the direct user\'s idle preserves the new stretch (%s)', (order) => {
    const session = createSession('oc_chat', `om_direct_restart_${order}`, 'direct restart', 'group', 'thread');
    session.idleAutoCompact = { enabled: true, idleSince: T0 };
    const ds = { session, lastScreenStatus: 'idle', idleSinceAt: T0, idleAutoCompactWarmSince: T0 } as unknown as DaemonSession;
    updateSession(session);
    const compact = vi.fn(() => true);
    const notices: unknown[] = [];
    const sweep = (target: DaemonSession, at: number) => runIdleAutoCompactSweep([target], {
      now: () => at, supported: () => true, blockers: () => [], contextTokens: () => undefined,
      persist: d => updateSession(d.session), compact, notify: (_d, notice) => { notices.push(notice); }, log: () => {},
    });
    expect(sweep(ds, T0 + 55 * MIN)).toBe(1);
    const turnId = compact.mock.calls[0][1] as string;
    ds.lastScreenStatus = 'working';
    stampIdleSinceAt(ds, 'idle', T0 + 55 * MIN + 5_000);
    noteIdleAutoCompactDirectInput(ds, T0 + 55 * MIN + 10_000);
    updateSession(session);
    // The user's idle edge precedes the compact terminal. Its new idleSince
    // must reach SQLite before the in-flight early return.
    ds.lastScreenStatus = 'idle';
    stampIdleSinceAt(ds, 'working', T0 + 56 * MIN);
    expect(session.idleAutoCompact?.idleSince).toBe(T0 + 56 * MIN);
    expect(session.idleAutoCompact?.handledIdleSince).toBe(T0);

    init(APP);
    const reloaded = getSession(session.sessionId)!;
    expect(reloaded.idleAutoCompact?.idleSince).toBe(T0 + 56 * MIN);
    const restored = { session: reloaded } as unknown as DaemonSession;
    restored.lastScreenStatus = 'idle';
    stampIdleSinceAt(restored, undefined, T0 + 56 * MIN + 30_000);
    if (order === 'terminal-first') {
      expect(noteIdleAutoCompactTurnEnded(restored, turnId, 'completed')).toBe(true);
      updateSession(reloaded);
    } else {
      // No local completed/dispatch witness: the inherited sweep retires the
      // claim silently, but must use the same new-stretch preservation rule.
      expect(sweep(restored, T0 + 57 * MIN)).toBe(0);
    }
    expect(restored.session.idleAutoCompact?.inFlight).toBeUndefined();
    expect(restored.session.idleAutoCompact?.idleSince).toBe(T0 + 56 * MIN);
    expect(restored.session.idleAutoCompact?.handledIdleSince).toBe(T0);
    expect(sweep(restored, T0 + 112 * MIN)).toBe(1);
    expect(compact).toHaveBeenCalledTimes(2);
    expect(notices).toEqual([]);
  });

  it('a session that never opted in has no setting after reload', () => {
    const session = createSession('oc_chat', 'om_root2', 'plain', 'group', 'thread');
    updateSession(session);
    init(APP);
    expect(getSession(session.sessionId)!.idleAutoCompact).toBeUndefined();
  });
});
