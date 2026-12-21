import './helpers/require-fenced-data-dir.js';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/types.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/utils/logger.js', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
const { spawnWorker } = vi.hoisted(() => ({ spawnWorker: vi.fn(() => { throw new Error('must not spawn settled PTY'); }) }));
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker,
}));
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { proveClaudePtyTerminal } from '../src/services/claude-pty-capacity-recovery.js';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { registerBot } from '../src/bot-registry.js';
import { initWorkerPool, reconcileExecutionCapacityBeforeRestore, setActiveSessionsRegistry, drainExecutionCapacityQueue, resumeExecutionCapacityQueue } from '../src/core/worker-pool.js';
import * as persistentBackend from '../src/core/persistent-backend.js';
import { sessionWorkerProcessRuntime } from '../src/core/session-worker-identity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { restoreActiveSessions } from '../src/core/session-manager.js';
const APP = 'pty_terminal_recovery';
const PID = 99999991;
const BASE = Date.parse('2026-01-01T00:00:00Z');
const time = (offset: number) => new Date(BASE + offset).toISOString();
let row: Session, path: string;
let events: Record<string, unknown>[];
function current() { return store.readExecutionCapacityState(APP)!.records[row.sessionId]!; }
function save() { writeFileSync(path, events.map(e => JSON.stringify(e)).join('\n') + '\n'); }
function event(type: string, offset: number, rest: object) {
  return { type, sessionId: row.cliSessionId, timestamp: time(offset), ...rest };
}
function fence() {
  return capacity.beginExecutionCapacityRecovery(APP, row.sessionId,
    capacity.executionCapacityRecoveryReceipt(current(), store.getOwnedSession(row.sessionId), 'null'), 'new')!;
}
function reconcile() { reconcileExecutionCapacityBeforeRestore([store.getOwnedSession(row.sessionId)!]); }
beforeEach(() => {
  spawnWorker.mockClear();
  vi.useFakeTimers(); vi.setSystemTime(BASE + 10000);
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-pty-terminal-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', cliId: 'claude-code', apiOnly: true,
    executionConcurrency: { enabled: true, totalPerBot: 1 } });
  store.init(APP); setActiveSessionsRegistry(new Map());
  initWorkerPool({ larkAppId: APP, sessionReply: async () => 'om_fixture', getSessionWorkingDir: () => dataDir,
    getActiveCount: () => 0, closeSession: () => {} });
  vi.spyOn(sessionWorkerProcessRuntime, 'readIdentity').mockReturnValue(undefined);
  const originalKill = process.kill;
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid !== PID) return originalKill(pid, signal);
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  });
  row = store.createSession('oc_pty', 'om_pty', 'test', 'group', 'thread');
  // A pre-migration direct-PTY row reads back as hc after restart. Keep the
  // persistent target absent: that absence is what proves this is the legacy
  // direct-terminal recovery path, not a real hc terminal.
  Object.assign(row, { larkAppId: APP, creatorOpenId: 'ou_fixture', backendType: 'hc', backendTypeMigratedFrom: 'pty', cliId: 'claude-code',
    agentFrozen: true, workerGeneration: 3, workingDir: dataDir, cliConfigDir: join(dataDir, 'claude-profile'),
    cliSessionId: row.sessionId, lastMessageAt: time(0), lastCliInputTurnId: 'turn',
    lastTurn: { turnId: 'turn', outcome: 'delivered', at: BASE + 1000, startedAt: BASE },
    ordinaryTurnRecovery: { version: 1, logicalTurnId: 'turn', currentTurnId: 'turn', status: 'completed', continuationsStarted: 0 } });
  store.updateSession(row);
  capacity.seedExistingExecutionCapacity(APP, [{ sessionId: row.sessionId, generation: 3, backgroundTasks: 2 }], 'old');
  store.mutateExecutionCapacity(APP, state => { const r = state.records[row.sessionId]!; r.workerPid = PID; r.workerProcStart = 'old-boot:123'; });
  path = claudeJsonlPathForSession(row.cliSessionId!, dataDir, row.cliConfigDir);
  mkdirSync(dirname(path), { recursive: true });
  events = [
    event('user', 0, { uuid: 'u', parentUuid: null, message: { role: 'user', content: 'task' } }),
    event('user', 100, { uuid: 'a', parentUuid: 'u', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'launched' }] }, toolUseResult: { isAsync: true, agentId: 'agent-a' } }),
    event('user', 200, { uuid: 'b', parentUuid: 'a', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: 'launched' }] }, toolUseResult: { backgroundTaskId: 'shell-b' } }),
    event('assistant', 900, { uuid: 'f', parentUuid: 'b', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn' } }),
    event('queue-operation', 2000, { operation: 'enqueue', content: '<task-notification><task-id>agent-a</task-id><status>killed</status></task-notification>' }),
    event('queue-operation', 2001, { operation: 'enqueue', content: '<task-notification><task-id>shell-b</task-id><status>failed</status></task-notification>' }),
  ]; save();
});
afterEach(() => {
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ sessionReply: async () => 'om_fixture', getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {} });
  vi.restoreAllMocks(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

describe('owned PTY terminal proof recovery', () => {
  it('normal startup preserves the dormant session without replaying or spawning its completed input', async () => {
    const sessions = new Map<string, DaemonSession>(); setActiveSessionsRegistry(sessions);
    await restoreActiveSessions(sessions);
    expect(current().token).toBeUndefined(); expect(current().phase).toBe('idle');
    expect(store.getOwnedSession(row.sessionId)!.status).toBe('active');
    expect([...sessions.values()].find(ds => ds.session.sessionId === row.sessionId)?.worker).toBeNull();
    expect(spawnWorker).not.toHaveBeenCalled();
  });
  it('releases only capacity after exact task stops, keeps row/sidecars and is idempotent', () => {
    const before = store.getOwnedSession(row.sessionId)!;
    const sidecar = join(dataDir, 'turn-sends', `${row.sessionId}.jsonl`);
    mkdirSync(dirname(sidecar), { recursive: true }); writeFileSync(sidecar, 'retained');
    const transcript = readFileSync(path, 'utf8');
    reconcile();
    expect(current()).toMatchObject({ phase: 'idle', backgroundTasks: 0, pending: [], inFlight: [], reason: 'pty_terminal_tasks_reconciled' });
    expect(current().token).toBeUndefined();
    const { executionCapacity: _a, ...oldRow } = before;
    const { executionCapacity: _b, ...newRow } = store.getOwnedSession(row.sessionId)!;
    expect(newRow).toEqual(oldRow); expect(readFileSync(sidecar, 'utf8')).toBe('retained'); expect(readFileSync(path, 'utf8')).toBe(transcript);
    const settled = current(); reconcile(); expect(current()).toEqual(settled);
    const waiter = store.createSession('oc_wait', 'om_wait', 'wait', 'group', 'thread'); waiter.larkAppId = APP; store.updateSession(waiter);
    const admitted = capacity.admitExecutionCapacity({ botId: APP, sessionId: waiter.sessionId, bootId: 'new',
      policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1 }),
      request: { id: 'wait', kind: 'fork', turnId: 'wait', payload: { content: 'next' }, state: 'prepared', admittedAt: Date.now() } });
    expect(admitted.kind).toBe('dispatch');
  });

  it.each([
    { migratedDirect: true, expected: 'waiting' },
    { migratedDirect: false, expected: 'dispatch' },
  ] as const)('periodic reprobe preserves the correct legacy-direct/hc distinction: migratedDirect=$migratedDirect', ({ migratedDirect, expected }) => {
    // Force the probe to answer missing without any real core. Removing the
    // legacy-direct guard must turn the migratedDirect case into an early release.
    vi.spyOn(persistentBackend, 'probePersistentBackendTarget').mockReturnValue('missing');
    if (!migratedDirect) delete row.backendTypeMigratedFrom;
    events.pop(); // One background task is provably unsettled: direct proof must stay fenced.
    save();
    const ds = {
      session: row, larkAppId: APP, chatId: row.chatId, chatType: 'group', scope: 'thread',
      worker: null, workerGeneration: 3, hasHistory: true, lastScreenStatus: 'idle',
      initConfig: { backendType: 'hc', cliId: 'claude-code' },
    } as DaemonSession;
    setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
    const originalToken = current().token;
    reconcile();
    if (migratedDirect) expect(current().token).toBe(originalToken);

    resumeExecutionCapacityQueue();
    drainExecutionCapacityQueue();
    vi.setSystemTime(BASE + 40_000);
    drainExecutionCapacityQueue();
    if (migratedDirect) expect(current().token).toBe(originalToken);

    const contender = store.createSession('oc_periodic_next', 'om_periodic_next', 'next', 'group', 'thread');
    contender.larkAppId = APP;
    store.updateSession(contender);
    const admitted = capacity.admitExecutionCapacity({
      botId: APP, sessionId: contender.sessionId, bootId: 'new',
      policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1 }),
      request: { id: 'periodic-next', kind: 'fork', turnId: 'periodic-next', payload: { content: 'next' }, state: 'prepared', admittedAt: Date.now() },
    });
    expect(admitted.kind).toBe(expected);
  });

  it.each(['gap-input', 'folded-input', 'duplicate-id', 'second-root', 'missing-stop', 'wrong-task-id', 'resumed-task', 'new-input', 'unfinished-main', 'missing-parent', 'foreign-session', 'partial-json', 'stop-hook-continuation', 'monitor-expiry'])(
    'retains capacity for ambiguous transcript: %s', shape => {
      if (shape === 'gap-input') events.splice(4, 0, event('queue-operation', 950, { operation: 'enqueue', content: 'pending user input' }));
      if (shape === 'folded-input') events.push(event('attachment', 3000, { uuid: 'folded', renderedRole: 'system',
        attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'another genuine user input' } }));
      if (shape === 'duplicate-id') events[3]!.uuid = 'u';
      if (shape === 'second-root') events[3]!.parentUuid = null;
      if (shape === 'missing-stop') events.pop();
      if (shape === 'wrong-task-id') events[5]!.content = '<task-notification><task-id>unrelated</task-id><status>killed</status></task-notification>';
      if (shape === 'resumed-task') events.push(event('user', 3000, { message: { role: 'user', content: [{ type: 'tool_result', content: 'resumed' }] }, toolUseResult: { resumedAgentId: 'agent-a', success: true } }));
      if (shape === 'new-input') events.push(event('queue-operation', 3000, { operation: 'enqueue', content: 'new user task' }));
      if (shape === 'unfinished-main') (events[3]!.message as any).stop_reason = 'tool_use';
      if (shape === 'missing-parent') events[1]!.parentUuid = 'missing';
      if (shape === 'foreign-session') events[4]!.sessionId = 'foreign';
      if (shape === 'stop-hook-continuation') events.push(event('attachment', 3000, { attachment: { type: 'hook_additional_context', hookEvent: 'Stop', content: 'continue' } }));
      if (shape === 'monitor-expiry') {
        (events[2]!.toolUseResult as any) = { taskId: 'shell-b', timeoutMs: 500, persistent: false };
        events.pop(); // An elapsed timeout cannot replace an explicit task stop.
      }
      save(); if (shape === 'partial-json') appendFileSync(path, '{');
      const token = current().token; reconcile(); expect(current().token).toBe(token);
    });

  it.each(['live-pid', 'reused-pid', 'unreadable-pid', 'unbound-spawn', 'tmux', 'codex', 'unfrozen', 'new-row-input', 'recovery-pending', 'queued-input', 'activation-input'])(
    'retains capacity outside the exact owned PTY boundary: %s', shape => {
      if (shape === 'live-pid') vi.mocked(sessionWorkerProcessRuntime.readIdentity).mockReturnValue('old-boot:123');
      if (shape === 'reused-pid') vi.mocked(sessionWorkerProcessRuntime.readIdentity).mockReturnValue('old-boot:456');
      if (shape === 'unreadable-pid') vi.mocked(process.kill).mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); });
      if (shape === 'unbound-spawn') store.mutateExecutionCapacity(APP, s => { s.records[row.sessionId]!.workerPid = undefined; });
      if (shape === 'tmux') row.backendType = 'tmux';
      if (shape === 'codex') row.cliId = 'codex';
      if (shape === 'unfrozen') row.agentFrozen = undefined;
      if (shape === 'new-row-input') row.lastMessageAt = time(3000);
      if (shape === 'recovery-pending') row.ordinaryTurnRecovery!.status = 'running';
      if (shape === 'activation-input') row.queuedActivationInput = { content: 'waiting' };
      if (shape === 'queued-input') row.queuedActivationPending = true;
      store.updateSession(row); const token = current().token; reconcile(); expect(current().token).toBe(token);
    });

  it.each(['append', 'truncate', 'rotate', 'session-change', 'receipt-change', 'owner-change'])(
    'rejects evidence changed before the exact ledger commit: %s', shape => {
      const receipt = fence();
      const proof = proveClaudePtyTerminal(store.getOwnedSession(row.sessionId)!, current()); expect(proof).toBeDefined();
      if (shape === 'append') appendFileSync(path, JSON.stringify(event('queue-operation', 4000, { operation: 'enqueue', content: 'next' })) + '\n');
      if (shape === 'truncate') writeFileSync(path, '');
      if (shape === 'rotate') { renameSync(path, `${path}.old`); save(); }
      if (shape === 'session-change') { const s = store.getOwnedSession(row.sessionId)!; s.cliSessionId = 'replacement'; store.updateSession(s); }
      if (shape === 'receipt-change') store.mutateExecutionCapacity(APP, s => { s.records[row.sessionId]!.backgroundTasks = 3; });
      if (shape === 'owner-change') store.mutateExecutionCapacity(APP, s => { s.records[row.sessionId]!.ownerEpoch = 'successor'; });
      const token = current().token;
      capacity.reconcileExecutionCapacity(APP, row.sessionId, 'absent', 'new', receipt.token,
        { receipt, kind: 'pty_terminal', ptyTerminal: proof });
      expect(current().token).toBe(token);
    });
});

describe('independent PTY recovery adversarial sequences', () => {
  it('ADV-MANUAL: an owner change after proof collection invalidates its capacity release', () => {
    const receipt = fence();
    const proof = proveClaudePtyTerminal(store.getOwnedSession(row.sessionId)!, current());
    expect(proof).toBeDefined();
    const next = store.getOwnedSession(row.sessionId)!;
    next.ownerOpenId = 'ou_new_manual_owner';
    store.updateSession(next);
    const before = current();
    capacity.reconcileExecutionCapacity(APP, row.sessionId, 'absent', 'new', receipt.token,
      { receipt, kind: 'pty_terminal', ptyTerminal: proof });
    expect(current()).toEqual(before);
    expect(store.getOwnedSession(row.sessionId)!.ownerOpenId).toBe('ou_new_manual_owner');
  });

  it('ADV-HALF-WRITE: a committed recovery fence followed by failed release remains retryable and idempotent', () => {
    const db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    const beforeToken = current().token!;
    db.exec(`CREATE TRIGGER adversarial_release_fault BEFORE UPDATE ON executing_session_capacity
      WHEN instr(OLD.value, '${beforeToken}') > 0 AND instr(NEW.value, '${beforeToken}') = 0
      BEGIN SELECT RAISE(ABORT, 'ADVERSARIAL_RELEASE_FAULT'); END`);
    try {
      expect(() => reconcile()).toThrow('ADVERSARIAL_RELEASE_FAULT');
      const fenced = current();
      expect(fenced.token).toBe(beforeToken);
      expect(fenced.recoveryFence).toBeDefined();
      expect(fenced.phase).toBe('reconciliation_required');
      expect(fenced.backgroundTasks).toBe(2);
      db.exec('DROP TRIGGER adversarial_release_fault');
      reconcile();
      expect(current().token).toBeUndefined();
      expect(current().backgroundTasks).toBe(0);
      const released = current();
      reconcile();
      expect(current()).toEqual(released);
      console.log('ADV_HALF_WRITE', JSON.stringify({ tokenRetainedAfterFailure: fenced.token === beforeToken,
        fencePersisted: !!fenced.recoveryFence, resumedPhase: released.phase, backgroundTasks: released.backgroundTasks }));
    } finally { db.close(); }
  });

  it('ADV-TICK-LONG: a scheduled native restart inside the proof-to-commit window invalidates proof and later retries', async () => {
    const receipt = fence();
    const proof = proveClaudePtyTerminal(store.getOwnedSession(row.sessionId)!, current());
    expect(proof).toBeDefined();
    const token = current().token;
    setTimeout(() => appendFileSync(path, JSON.stringify(event('api-request', 11000,
      { querySource: 'repl_main_thread' })) + '\n'), 1000);
    await vi.advanceTimersByTimeAsync(1000);
    capacity.reconcileExecutionCapacity(APP, row.sessionId, 'absent', 'new', receipt.token,
      { receipt, kind: 'pty_terminal', ptyTerminal: proof });
    expect(current().token).toBe(token);
    reconcile();
    expect(current().token).toBe(token);
  });
});
