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
      expect(roDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_capacity_meta'").get()).toBeFalsy();
    } finally { roDb.close(); }

    // First write transaction triggers atomic cutover and installs a legacy
    // rollback fence that older builds must reject instead of reading as empty.
    store.mutateExecutionCapacity(APP, () => undefined);

    const checkDb = openDatabaseSyncOrThrow(dbPath);
    try {
      const legacyFence = checkDb.prepare('SELECT value FROM executing_session_capacity WHERE id = 1').get() as { value: string };
      expect(JSON.parse(legacyFence.value)).toEqual({ version: 2, botId: APP, nextOrder: 1, records: {} });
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
          backgroundTasks: 0,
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

  it('migration preserves large v3 terminal input while compacting ordinary history', () => {
    const ordinary = makeSession('migration-ordinary');
    const v3Id = JSON.stringify(['v3_attempt', APP, 'run-v3', 'work#001/attempts/001']);
    const v3Payload = 'exact-v3-input-' + 'v'.repeat(20_000);
    const ordinaryPayload = 'ordinary-' + 'o'.repeat(20_000);
    const legacy: capacity.ExecutionCapacityState = { version: 1, botId: APP, nextOrder: 3, records: {
      [v3Id]: { sessionId: v3Id, subject: { kind: 'v3_attempt', receiverBot: APP, subjectId: v3Id,
        runId: 'run-v3', attemptId: 'work#001/attempts/001' }, initiator: 'v3-initiator', phase: 'idle', order: 1,
        pending: [], inFlight: [], history: [{ id: 'v3-request', kind: 'v3_attempt', turnId: 'v3-request',
          payload: { content: v3Payload }, state: 'terminal', admittedAt: 1000 }] },
      [ordinary.sessionId]: { sessionId: ordinary.sessionId, initiator: 'ordinary-initiator', phase: 'idle', order: 2,
        pending: [], inFlight: [], history: [{ id: 'ordinary-request', kind: 'input', turnId: 'ordinary-request',
          payload: { content: ordinaryPayload }, state: 'terminal', admittedAt: 1000 }] },
    } };
    const db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP), 'sessions.db'));
    try {
      db.exec('CREATE TABLE executing_session_capacity (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)');
      db.prepare('INSERT INTO executing_session_capacity (id, value) VALUES (1, ?)').run(JSON.stringify(legacy));
    } finally { db.close(); }

    store.mutateExecutionCapacity(APP, () => undefined);
    const v3 = store.readExecutionCapacityRecord(APP, v3Id)!;
    expect(v3.history[0]!.payload.content).toBe(v3Payload);
    expect(v3.history[0]!.payloadSha256).toBeUndefined();
    const compacted = store.readExecutionCapacityRecord(APP, ordinary.sessionId)!;
    expect(compacted.history[0]!.payload).toEqual({ content: '' });
    expect(compacted.history[0]!.payloadSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('v3 exact input survives native completion and later housekeeping', () => {
    const subjectId = JSON.stringify(['v3_attempt', APP, 'run-v3-runtime', 'work#001/attempts/001']);
    const subject = { kind: 'v3_attempt' as const, receiverBot: APP, subjectId, runId: 'run-v3-runtime', attemptId: 'work#001/attempts/001' };
    const exactPayload = 'exact-v3-runtime-' + 'x'.repeat(20_000);
    const request: capacity.CapacityRequest = { id: 'v3-runtime-request', kind: 'v3_attempt', turnId: 'v3-runtime-request',
      payload: { content: exactPayload }, state: 'prepared', admittedAt: Date.now(), snapshot: { inputRef: '/fixture/exact-input.json' } };
    const admission = capacity.admitExecutionCapacity({ botId: APP, sessionId: subjectId, subject, request, policy: POLICY, bootId: BOOT });
    if (admission.kind !== 'dispatch' || !admission.ownerEpoch) throw new Error('v3 admission failed');
    const grant = { receiverBot: APP, subjectId, requestId: request.id, token: admission.token, ownerEpoch: admission.ownerEpoch };
    capacity.transitionExecutionCapacitySubject(grant, 'create');
    capacity.transitionExecutionCapacitySubject(grant, 'bind', 'lease-v3-runtime');
    capacity.transitionExecutionCapacitySubject(grant, 'spawn');
    capacity.transitionExecutionCapacitySubject(grant, 'init');
    capacity.transitionExecutionCapacitySubject(grant, 'input');
    capacity.transitionExecutionCapacitySubject(grant, 'native');
    capacity.transitionExecutionCapacitySubject(grant, 'main');
    capacity.transitionExecutionCapacitySubject(grant, 'closed');
    expect(capacity.transitionExecutionCapacitySubject(grant, 'complete', 'durable-terminal-proof')).toBe(true);
    expect(store.readExecutionCapacityRecord(APP, subjectId)!.history[0]).toMatchObject({
      payload: { content: exactPayload }, snapshot: { inputRef: '/fixture/exact-input.json' },
    });
    capacity.reconcileExecutionCapacityStaleSlots({ botId: APP, policy: POLICY, bootId: BOOT,
      now: Date.now() + 365 * 24 * 60 * 60_000, inspect: () => ({ hasLiveWorker: false }) });
    const after = store.readExecutionCapacityRecord(APP, subjectId)!.history[0]!;
    expect(after.payload.content).toBe(exactPayload);
    expect(after.payloadSha256).toBeUndefined();
  });

  it('legacy rollback fence fails closed and an unexpected real legacy ledger is preserved', () => {
    const s = makeSession('rollback-fence');
    const req: capacity.CapacityRequest = { id: 'normalized-request', kind: 'input', turnId: 'turn-normalized',
      payload: { content: 'normalized' }, state: 'prepared', admittedAt: Date.now() };
    expect(capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT }).kind).toBe('dispatch');
    const dbPath = join(store.sessionStoreSqliteDir(APP), 'sessions.db');
    const db = openDatabaseSyncOrThrow(dbPath);
    const marker = db.prepare('SELECT value FROM executing_session_capacity WHERE id = 1').get() as { value: string };
    expect(JSON.parse(marker.value).version).toBe(2);

    // The legacy parser rejects the marker instead of mistaking a migrated store
    // for an empty ledger. Use a legacy-only database so the normalized reader
    // cannot hide the parser behavior by selecting the new tables first.
    const legacyOnly = openDatabaseSyncOrThrow(join(dataDir, 'legacy-only.db'));
    try {
      legacyOnly.exec('CREATE TABLE executing_session_capacity (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL)');
      legacyOnly.prepare('INSERT INTO executing_session_capacity (id, value) VALUES (1, ?)').run(marker.value);
      expect(() => store.readExecutionCapacityStateFromDb(legacyOnly, APP)).toThrow(/invalid executing-session capacity journal/);
    } finally { legacyOnly.close(); }

    const legacyRequest: capacity.CapacityRequest = { id: 'request-written-during-rollback', kind: 'input', turnId: 'turn-rollback',
      payload: { content: 'must survive' }, state: 'prepared', admittedAt: Date.now() };
    const realLegacy: capacity.ExecutionCapacityState = { version: 1, botId: APP, nextOrder: 2, records: {
      [s.sessionId]: { sessionId: s.sessionId, initiator: JSON.stringify([APP, 'ou_rollback-fence']), phase: 'reserved',
        token: 'rollback-token', order: 1, pending: [], inFlight: [legacyRequest], history: [] },
    } };
    const serializedLegacy = JSON.stringify(realLegacy);
    // Keep the production connection open: its WeakSet is already marked as
    // migrated, so neither DROP nor a real legacy rewrite may bypass the fence.
    db.exec('DROP TABLE executing_session_capacity');
    store.mutateExecutionCapacity(APP, () => undefined);
    expect(JSON.parse((db.prepare('SELECT value FROM executing_session_capacity WHERE id = 1').get() as { value: string }).value).version).toBe(2);
    db.prepare('UPDATE executing_session_capacity SET value = ? WHERE id = 1').run(serializedLegacy);
    db.close();

    expect(() => store.readExecutionCapacityState(APP)).toThrow(/legacy ledger reappeared/);
    expect(() => store.mutateExecutionCapacity(APP, () => undefined)).toThrow(/legacy ledger reappeared/);
    const preserved = openDatabaseSyncOrThrow(dbPath, { readOnly: true });
    try {
      expect((preserved.prepare('SELECT value FROM executing_session_capacity WHERE id = 1').get() as { value: string }).value).toBe(serializedLegacy);
      expect(preserved.prepare('SELECT COUNT(*) AS n FROM execution_capacity_records').get()).toEqual({ n: 1 });
    } finally { preserved.close(); }
  });

  it('record and history reads share one snapshot across a real settlement commit', () => {
    const s = makeSession('snapshot');
    const req: capacity.CapacityRequest = { id: 'snapshot-request', kind: 'input', turnId: 'turn-snapshot',
      payload: { content: 'snapshot' }, state: 'prepared', admittedAt: Date.now() };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    capacity.markExecutionCapacityDispatch(APP, s.sessionId, grant.token, req.id, 1);
    const db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP), 'sessions.db'), { readOnly: true });
    let interleaved = false;
    const originalPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      const statement = originalPrepare(sql);
      if (sql !== 'SELECT session_id, revision, row FROM execution_capacity_records') return statement;
      const all = statement.all.bind(statement);
      statement.all = ((...args: unknown[]) => {
        const records = all(...args);
        if (!interleaved) {
          interleaved = true;
          expect(capacity.settleExecutionCapacityTurn(APP, s.sessionId, req.turnId, 1)).toBe(true);
        }
        return records;
      }) as typeof statement.all;
      return statement;
    }) as typeof db.prepare);
    try {
      const snapshot = store.readExecutionCapacityStateFromDb(db, APP)!.records[s.sessionId]!;
      expect(interleaved).toBe(true);
      // Either side of the commit is valid; a mixed inFlight+terminal result is not.
      expect([{ inFlight: 1, history: 0 }, { inFlight: 0, history: 1 }])
        .toContainEqual({ inFlight: snapshot.inFlight.length, history: snapshot.history.length });
    } finally { db.close(); }
  });

  it('retains unconfirmed background state and clears the Session projection only after explicit zero', () => {
    const s = makeSession('unconfirmed-background');
    const req: capacity.CapacityRequest = { id: 'background-request', kind: 'input', turnId: 'turn-background',
      payload: { content: 'background' }, state: 'prepared', admittedAt: Date.now() };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    capacity.markExecutionCapacityDispatch(APP, s.sessionId, grant.token, req.id, 1);
    expect(capacity.settleExecutionCapacityTurnWithOutcome(APP, s.sessionId, req.turnId, 1, undefined, undefined,
      { status: 'completed', deliveredFinal: { messageId: 'om-final' }, now: Date.now() })).toEqual({ settled: true, released: true });
    const released = store.readExecutionCapacityState(APP)!.records[s.sessionId]!;
    expect(released.backgroundTasks).toBeUndefined();
    expect(released.token).toBeUndefined();
    expect(store.getOwnedSession(s.sessionId)!.executionCapacity).toBeDefined();

    store.closeSession(s.sessionId);
    const now = Date.now();
    const old = now - 25 * 60 * 60_000;
    const iso = new Date(old).toISOString();
    const row = store.getOwnedSession(s.sessionId)!;
    row.closedAt = iso; row.lastMessageAt = iso; row.createdAt = iso; store.updateSession(row);
    store.mutateExecutionCapacity(APP, state => {
      const record = state.records[s.sessionId]!;
      record.lastProgressAt = old; record.lastDeliveredAt = old; record.reservedAt = old;
      if (record.lastCompletedTurn) record.lastCompletedTurn.completedAt = old;
      for (const item of record.history) item.admittedAt = old;
    });
    const inspect = () => ({ hasLiveWorker: false });
    capacity.reconcileExecutionCapacityStaleSlots({ botId: APP, policy: POLICY, bootId: BOOT, now, inspect });
    expect(store.readExecutionCapacityRecord(APP, s.sessionId)).toBeDefined();

    // The real authoritative close path, not a fixture-only field write, proves
    // background work is zero. Its return is false because final delivery already
    // released the token, but the confirmed teardown still normalizes the record.
    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1)).toBe(false);
    expect(store.readExecutionCapacityRecord(APP, s.sessionId)!.backgroundTasks).toBe(0);
    capacity.reconcileExecutionCapacityStaleSlots({ botId: APP, policy: POLICY, bootId: BOOT, now, inspect });
    expect(store.readExecutionCapacityRecord(APP, s.sessionId)).toBeUndefined();
    expect(store.getOwnedSession(s.sessionId)!.executionCapacity).toBeUndefined();
    const db = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP), 'sessions.db'), { readOnly: true });
    try {
      const persisted = db.prepare('SELECT row FROM sessions WHERE session_id = ?').get(s.sessionId) as { row: string };
      expect(JSON.parse(persisted.row).executionCapacity).toBeUndefined();
    } finally { db.close(); }
  });

  it('confirmed teardown clears detached background evidence so a closed record can expire', () => {
    const s = makeSession('detached-background');
    const req: capacity.CapacityRequest = { id: 'detached-request', kind: 'input', turnId: 'turn-detached',
      payload: { content: 'detached' }, state: 'prepared', admittedAt: Date.now() };
    const grant = capacity.admitExecutionCapacity({ botId: APP, sessionId: s.sessionId, request: req, policy: POLICY, bootId: BOOT });
    if (grant.kind !== 'dispatch') throw new Error('fixture admission failed');
    capacity.markExecutionCapacityDispatch(APP, s.sessionId, grant.token, req.id, 1);
    expect(capacity.settleExecutionCapacityTurnWithOutcome(APP, s.sessionId, req.turnId, 1, undefined, undefined,
      { status: 'completed', deliveredFinal: { messageId: 'om-detached-final' }, backgroundTasks: 2, now: Date.now() }))
      .toEqual({ settled: true, released: true });
    const before = store.readExecutionCapacityState(APP)!.records[s.sessionId]!;
    expect(before.token).toBeUndefined();
    expect(before.backgroundTasks).toBe(2);
    expect(before.detachedBackgroundTasks).toBe(2);
    expect(store.getOwnedSession(s.sessionId)!.executionCapacity).toMatchObject({ detachedBackgroundTasks: 2 });

    store.closeSession(s.sessionId);
    const now = Date.now();
    const old = now - 25 * 60 * 60_000;
    const iso = new Date(old).toISOString();
    const row = store.getOwnedSession(s.sessionId)!;
    row.closedAt = iso; row.lastMessageAt = iso; row.createdAt = iso; store.updateSession(row);
    store.mutateExecutionCapacity(APP, state => {
      const record = state.records[s.sessionId]!;
      record.lastProgressAt = old; record.lastDeliveredAt = old; record.reservedAt = old;
      if (record.lastCompletedTurn) record.lastCompletedTurn.completedAt = old;
      for (const item of record.history) item.admittedAt = old;
    });
    const inspect = () => ({ hasLiveWorker: false });
    // Positive detached work still blocks expiry before a teardown proof exists.
    capacity.reconcileExecutionCapacityStaleSlots({ botId: APP, policy: POLICY, bootId: BOOT, now, inspect });
    expect(store.readExecutionCapacityRecord(APP, s.sessionId)).toBeDefined();

    expect(capacity.releaseExecutionCapacityAfterTeardown(APP, s.sessionId, 1)).toBe(false);
    const tornDown = store.readExecutionCapacityState(APP)!.records[s.sessionId]!;
    expect(tornDown.backgroundTasks).toBe(0);
    expect(tornDown.detachedBackgroundTasks).toBeUndefined();
    capacity.reconcileExecutionCapacityStaleSlots({ botId: APP, policy: POLICY, bootId: BOOT, now, inspect });
    expect(store.readExecutionCapacityRecord(APP, s.sessionId)).toBeUndefined();
    expect(store.getOwnedSession(s.sessionId)!.executionCapacity).toBeUndefined();
  });
});
