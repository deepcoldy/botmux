import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir = '';
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});

import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const APP = 'cli_history_compact_test';
const BOOT = 'boot-history-compact';
const POLICY = resolveExecutionConcurrencyPolicy();

describe('execution-capacity settled history payload compaction', () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-cap-compact-'));
    store.init(APP);
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  function makeSession(suffix: string) {
    return store.createSession(`oc_${suffix}`, `om_${suffix}`, `session-${suffix}`, 'p2p', undefined, {
      source: 'user_message',
      creatorFacts: { receiverBot: APP, kind: 'human', stableId: `ou_${suffix}`, source: 'user_message', evidenceId: `ev_${suffix}` },
    });
  }

  it('strips large payloads from settled terminal history while preserving duplicate and conflict checks', () => {
    const s = makeSession('a');
    const bigPrompt = '<role>' + 'x'.repeat(40_000) + '</role>';
    const req: capacity.CapacityRequest = {
      id: 'req-big-1',
      kind: 'input',
      turnId: 'turn-big-1',
      payload: { content: bigPrompt, trustedCaller: { requestUserOpenId: 'ou_a', requestUserUnionId: 'on_a' } },
      trustedCaller: { requestUserOpenId: 'ou_a', requestUserUnionId: 'on_a' },
      state: 'prepared',
      admittedAt: Date.now(),
    };
    const granted = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(granted.kind).toBe('dispatch');
    if (granted.kind !== 'dispatch') return;
    capacity.markExecutionCapacityDispatch(APP, s.sessionId, granted.token, req.id, 1);
    capacity.observeExecutionCapacityInput(APP, s.sessionId, req.turnId, 1);
    expect(capacity.settleExecutionCapacityTurn(APP, s.sessionId, req.turnId, 1)).toBe(true);

    const state = store.readExecutionCapacityState(APP)!;
    const archived = state.records[s.sessionId]!.history[0]!;
    expect(archived.state).toBe('terminal');
    expect(archived.payload).toEqual({ content: '' });
    expect(archived.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(state), 'utf8')).toBeLessThan(4_000);

    // Re-submitting the exact same request ID and payload still reports duplicate.
    const dup = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(dup).toEqual({ kind: 'duplicate' });

    // Re-submitting the same request ID with a modified payload still rejects as input_id_conflict.
    const conflict = capacity.admitExecutionCapacity({
      botId: APP,
      sessionId: s.sessionId,
      request: { ...req, payload: { ...req.payload, content: bigPrompt + '!' } },
      policy: POLICY,
      bootId: BOOT,
    });
    expect(conflict).toEqual({ kind: 'rejected', reason: 'input_id_conflict' });
  });

  it('preserves full payload on not_started history entries so retries dispatch the original content', () => {
    const s = makeSession('b');
    // Large enough to exceed the compaction threshold: preservation must come
    // from the not_started/terminal guards, not from the size cutoff.
    const prompt = 'retryable-original-prompt-' + 'r'.repeat(30_000);
    const req: capacity.CapacityRequest = {
      id: 'req-retry-1',
      kind: 'fork',
      turnId: 'turn-retry-1',
      payload: { content: prompt },
      state: 'prepared',
      admittedAt: Date.now(),
    };
    const granted = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(granted.kind).toBe('dispatch');
    if (granted.kind !== 'dispatch') return;
    capacity.failExecutionCapacityStart(APP, s.sessionId, granted.token, 'pre-ipc failure');

    const archived = store.readExecutionCapacityState(APP)!.records[s.sessionId]!.history[0]!;
    expect(archived.outcome).toBe('not_started');
    expect(archived.payload.content).toBe(prompt);
    expect(archived.payloadSha256).toBeUndefined();

    const retried = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(retried.kind).toBe('dispatch');
    if (retried.kind === 'dispatch') expect(retried.request.payload.content).toBe(prompt);
  });

  it('keeps a legacy terminal-shaped not_started payload for exact retry during the upgrade sweep', () => {
    const s = makeSession('b2');
    const prompt = 'legacy-terminal-not-started-' + 'L'.repeat(30_000);
    // Establish the record through a real admission so its initiator/identity match.
    const warm: capacity.CapacityRequest = {
      id: 'req-warm-b2', kind: 'input', turnId: 'turn-warm-b2', payload: { content: 'warm' },
      state: 'prepared', admittedAt: Date.now(),
    };
    const granted = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: warm, policy: POLICY, bootId: BOOT });
    expect(granted.kind).toBe('dispatch');
    // A durable row from an older build can carry state terminal together with
    // outcome not_started; admission still treats it as an exact retry. The
    // upgrade sweep must not empty its payload before that retry.
    store.mutateExecutionCapacity(APP, state => {
      const record = state.records[s.sessionId]!;
      record.token = undefined;
      record.inFlight = [];
      record.phase = 'idle';
      record.history = [{
        id: 'req-legacy-ns',
        kind: 'input',
        turnId: 'turn-legacy-ns',
        payload: { content: prompt },
        state: 'terminal',
        outcome: 'not_started',
        admittedAt: Date.now() - 60_000,
      }];
    });

    capacity.reconcileExecutionCapacityStaleSlots({
      botId: APP, policy: POLICY, bootId: BOOT, now: Date.now(),
      inspect: () => ({ hasLiveWorker: false }),
    });

    const archived = store.readExecutionCapacityState(APP)!.records[s.sessionId]!.history[0]!;
    expect(archived.payload.content).toBe(prompt);
    expect(archived.payloadSha256).toBeUndefined();

    const retryReq: capacity.CapacityRequest = {
      id: 'req-legacy-ns', kind: 'input', turnId: 'turn-legacy-ns', payload: { content: prompt },
      state: 'prepared', admittedAt: Date.now(),
    };
    const retried = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: retryReq, policy: POLICY, bootId: BOOT });
    expect(retried.kind).toBe('dispatch');
    if (retried.kind === 'dispatch') expect(retried.request.payload.content).toBe(prompt);
  });

  it('compacts legacy uncompacted settled history on closed/idle records during stale-slot reconciliation', () => {
    const s = makeSession('c');
    const bigPrompt = 'legacy-' + 'z'.repeat(30_000);
    // Seed a legacy uncompacted settled record directly via mutateExecutionCapacity.
    store.mutateExecutionCapacity(APP, state => {
      state.records[s.sessionId] = {
        sessionId: s.sessionId,
        initiator: JSON.stringify([APP, 'ou_c']),
        phase: 'idle',
        order: state.nextOrder++,
        pending: [],
        inFlight: [],
        history: [{
          id: 'legacy-1',
          kind: 'input',
          turnId: 'legacy-turn-1',
          payload: { content: bigPrompt },
          state: 'terminal',
          admittedAt: Date.now() - 60_000,
        }],
      };
    });
    expect(Buffer.byteLength(JSON.stringify(store.readExecutionCapacityState(APP)), 'utf8')).toBeGreaterThan(30_000);

    capacity.reconcileExecutionCapacityStaleSlots({
      botId: APP,
      policy: POLICY,
      bootId: BOOT,
      now: Date.now(),
      inspect: () => ({ hasLiveWorker: false }),
    });

    const after = store.readExecutionCapacityState(APP)!;
    const entry = after.records[s.sessionId]!.history[0]!;
    expect(entry.payload).toEqual({ content: '' });
    expect(entry.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Buffer.byteLength(JSON.stringify(after), 'utf8')).toBeLessThan(3_000);
  });

  it('keeps small settled payloads (<= 256 bytes) intact without compaction overhead', () => {
    const s = makeSession('d');
    const req: capacity.CapacityRequest = {
      id: 'req-small-1',
      kind: 'input',
      turnId: 'turn-small-1',
      payload: { content: 'short-input' },
      state: 'prepared',
      admittedAt: Date.now(),
    };
    const granted = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    expect(granted.kind).toBe('dispatch');
    if (granted.kind !== 'dispatch') return;
    capacity.markExecutionCapacityDispatch(APP, s.sessionId, granted.token, req.id, 1);
    capacity.observeExecutionCapacityInput(APP, s.sessionId, req.turnId, 1);
    expect(capacity.settleExecutionCapacityTurn(APP, s.sessionId, req.turnId, 1)).toBe(true);

    const archived = store.readExecutionCapacityState(APP)!.records[s.sessionId]!.history[0]!;
    expect(archived.payload).toEqual({ content: 'short-input' });
    expect(archived.payloadSha256).toBeUndefined();
  });

  it('migrates legacy executing_session_capacity atomically into normalized tables and compacts bloated history', () => {
    const sActive = makeSession('mig-a');
    const sClosed = makeSession('mig-c');
    store.closeSession(sClosed.sessionId);
    const bigPrompt = '<role>' + 'm'.repeat(35_000) + '</role>';
    const retryPrompt = 'keep-not-started-' + 'r'.repeat(1_000);
    const unackPrompt = 'keep-unack-' + 'u'.repeat(1_000);
    const legacyState: capacity.ExecutionCapacityState = {
      version: 1,
      botId: APP,
      nextOrder: 7,
      cursor: JSON.stringify([APP, 'ou_mig-a']),
      records: {
        [sActive.sessionId]: {
          sessionId: sActive.sessionId,
          initiator: JSON.stringify([APP, 'ou_mig-a']),
          phase: 'executing',
          token: 'tok-live-1',
          ownerEpoch: 'epoch-live-1',
          order: 3,
          revision: 5,
          pending: [],
          inFlight: [{ id: 'inflight-1', kind: 'input', turnId: 't-in', payload: { content: 'active-turn' }, state: 'submitted', admittedAt: 1000 }],
          history: [
            { id: 'h-big', kind: 'input', turnId: 't-1', payload: { content: bigPrompt }, state: 'terminal', admittedAt: 900 },
            { id: 'h-retry', kind: 'fork', turnId: 't-2', payload: { content: retryPrompt }, state: 'prepared', outcome: 'not_started', admittedAt: 950 },
            { id: 'h-unack', kind: 'input', turnId: 't-3', payload: { content: unackPrompt }, state: 'terminal', outcome: 'rejected', terminalPreDispatch: true, admittedAt: 980 },
          ],
        },
        [sClosed.sessionId]: {
          sessionId: sClosed.sessionId,
          initiator: JSON.stringify([APP, 'ou_mig-c']),
          phase: 'idle',
          order: 2,
          revision: 1,
          pending: [],
          inFlight: [],
          history: [{ id: 'h-closed-big', kind: 'input', turnId: 't-c1', payload: { content: bigPrompt }, state: 'terminal', admittedAt: 500 }],
        },
      },
    };
    const dbPath = join(store.sessionStoreSqliteDir(APP), 'sessions.db');
    const rawDb = openDatabaseSyncOrThrow(dbPath);
    try {
      rawDb.exec('CREATE TABLE IF NOT EXISTS executing_session_capacity (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)');
      rawDb.prepare('INSERT INTO executing_session_capacity (id, value) VALUES (1, ?)').run(JSON.stringify(legacyState));
    } finally { rawDb.close(); }

    // Read-only read before migration must see legacy state without creating v2 tables.
    const roDb = openDatabaseSyncOrThrow(dbPath);
    try {
      const before = store.readExecutionCapacityStateFromDb(roDb, APP)!;
      expect(before.records[sActive.sessionId]!.token).toBe('tok-live-1');
      expect(roDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_capacity_meta'").get()).toBeUndefined();
    } finally { roDb.close(); }

    // First write transaction triggers atomic cutover and drops legacy table.
    store.mutateExecutionCapacity(APP, () => undefined);

    const checkDb = openDatabaseSyncOrThrow(dbPath);
    try {
      expect(checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='executing_session_capacity'").get()).toBeUndefined();
      const meta = checkDb.prepare('SELECT version, bot_id, next_order, cursor FROM execution_capacity_meta WHERE id = 1').get() as any;
      expect(meta).toEqual({ version: 2, bot_id: APP, next_order: 7, cursor: JSON.stringify([APP, 'ou_mig-a']) });
      expect((checkDb.prepare('SELECT COUNT(*) AS n FROM execution_capacity_records').get() as any).n).toBe(2);
      expect((checkDb.prepare('SELECT COUNT(*) AS n FROM execution_capacity_history').get() as any).n).toBe(4);
      expect((checkDb.prepare('SELECT COUNT(*) AS n FROM execution_capacity_history WHERE terminal_pending = 1').get() as any).n).toBe(1);
    } finally { checkDb.close(); }

    // Verify point-lookup O(1) read preserves order, compaction, and unresolved payloads.
    const activeRec = store.readExecutionCapacityRecord(APP, sActive.sessionId)!;
    expect(activeRec.token).toBe('tok-live-1');
    expect(activeRec.revision).toBe(5);
    expect(activeRec.history.map(h => h.id)).toEqual(['h-big', 'h-retry', 'h-unack']);
    expect(activeRec.history[0]!.payload).toEqual({ content: '' });
    expect(activeRec.history[0]!.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(activeRec.history[1]!.payload.content).toBe(retryPrompt);
    expect(activeRec.history[2]!.payload.content).toBe(unackPrompt);

    const closedRec = store.readExecutionCapacityRecord(APP, sClosed.sessionId)!;
    expect(closedRec.history[0]!.payload).toEqual({ content: '' });
    expect(closedRec.history[0]!.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('fails closed on corrupt legacy executing_session_capacity without partial migration', () => {
    makeSession('corrupt');
    const dbPath = join(store.sessionStoreSqliteDir(APP), 'sessions.db');
    const rawDb = openDatabaseSyncOrThrow(dbPath);
    try {
      rawDb.exec('CREATE TABLE IF NOT EXISTS executing_session_capacity (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)');
      rawDb.prepare('INSERT INTO executing_session_capacity (id, value) VALUES (1, ?)').run('{"version":999,"botId":"wrong"}');
    } finally { rawDb.close(); }

    expect(() => store.mutateExecutionCapacity(APP, () => undefined)).toThrow(/invalid executing-session capacity/);

    const checkDb = openDatabaseSyncOrThrow(dbPath);
    try {
      expect(checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='executing_session_capacity'").get()).toBeTruthy();
      const hasMeta = checkDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_capacity_meta'").get();
      if (hasMeta) expect(checkDb.prepare('SELECT id FROM execution_capacity_meta WHERE id = 1').get()).toBeUndefined();
    } finally { checkDb.close(); }
  });

  it('evicts fully settled closed session records after 24h while keeping recent and active records', () => {
    const sOldClosed = makeSession('evict-old');
    const sRecentClosed = makeSession('evict-recent');
    const sActive = makeSession('evict-active');
    store.closeSession(sOldClosed.sessionId);
    store.closeSession(sRecentClosed.sessionId);
    const now = Date.now();
    const oldMs = now - 25 * 60 * 60_000;
    const oldIso = new Date(oldMs).toISOString();
    // Backdate sOldClosed timestamps in sessions table so closedAt/lastMessageAt are >24h old.
    const oldRow = store.getOwnedSession(sOldClosed.sessionId)!;
    oldRow.closedAt = oldIso;
    oldRow.lastMessageAt = oldIso;
    oldRow.createdAt = oldIso;
    store.updateSession(oldRow);

    store.mutateExecutionCapacity(APP, state => {
      for (const [sid, ts] of [[sOldClosed.sessionId, oldMs], [sRecentClosed.sessionId, now - 60_000], [sActive.sessionId, oldMs]] as const) {
        state.records[sid] = {
          sessionId: sid,
          initiator: JSON.stringify([APP, `ou_${sid}`]),
          phase: 'idle',
          order: state.nextOrder++,
          pending: [],
          inFlight: [],
          lastProgressAt: ts,
          history: [{ id: `h-${sid}`, kind: 'input', turnId: `t-${sid}`, payload: { content: 'done' }, state: 'terminal', admittedAt: ts, terminalAt: ts }],
        };
      }
    });

    capacity.reconcileExecutionCapacityStaleSlots({
      botId: APP,
      policy: POLICY,
      bootId: BOOT,
      now,
      inspect: () => ({ hasLiveWorker: false }),
    });

    expect(store.readExecutionCapacityRecord(APP, sOldClosed.sessionId)).toBeUndefined();
    expect(store.readExecutionCapacityRecord(APP, sRecentClosed.sessionId)).toBeDefined();
    expect(store.readExecutionCapacityRecord(APP, sActive.sessionId)).toBeDefined();
    const db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP), 'sessions.db'));
    try {
      expect(db.prepare('SELECT COUNT(*) AS n FROM execution_capacity_history WHERE session_id = ?').get(sOldClosed.sessionId)).toEqual({ n: 0 });
    } finally { db.close(); }
  });
});
