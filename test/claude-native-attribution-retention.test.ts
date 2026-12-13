import { afterEach, describe, expect, it, vi } from 'vitest';
import { basename } from 'node:path';
import { BridgeTurnQueue, makeFingerprint, normaliseForFingerprint, type BridgeNativeAttributionScope } from '../src/services/bridge-turn-queue.js';
import type { TranscriptEvent } from '../src/services/claude-transcript.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const start = Date.parse('2026-12-10T06:00:00Z');
const path = '/fixture/native-original.jsonl';
const scope: BridgeNativeAttributionScope = { nativeSessionId: 'native-original', physicalId: '123:456', jsonlPath: path };
const text = 'Shared first thirty characters remain identical\ninput one';
function mark(q: BridgeTurnQueue, turnId = 'om_1', content = text): void {
  q.mark(turnId, makeFingerprint(content), start, normaliseForFingerprint(content), undefined, { nativeAttributionScope: scope });
}
function ingest(q: BridgeTurnQueue, events: TranscriptEvent[], current: BridgeNativeAttributionScope | undefined = scope, source = path): void {
  q.ingest(events, source, undefined, undefined, undefined, undefined, { nativeAttributionScope: current });
}
function enqueue(content?: string): TranscriptEvent {
  return { type: 'queue-operation', operation: 'enqueue', timestamp: new Date(start + 1000).toISOString(),
    sessionId: scope.nativeSessionId, ...(content !== undefined ? { content } : {}) };
}
function user(uuid = 'u1', content = text): TranscriptEvent {
  return { type: 'user', uuid, sessionId: scope.nativeSessionId, timestamp: new Date(start + 1000).toISOString(), message: { role: 'user', content } };
}
function final(uuid = 'd1'): TranscriptEvent { return { type: 'system', subtype: 'turn_duration', uuid, sessionId: scope.nativeSessionId }; }
function worker(q: BridgeTurnQueue) {
  const env = { bridgeQueue: q, structuredTurnsWithSubmitNotice: new Set(),
    codexBridgeQueue: { dropPendingTurn: vi.fn(() => null) }, send: vi.fn(), log: vi.fn(),
    bridgeFingerprintScanLastMs: new Map(), bridgeFingerprintLastFullScanMs: new Map(), bridgeFingerprintLastAbstain: new Map(),
    journalBridgeTurnClear: vi.fn(), emitReadyCodexTurns: vi.fn() };
  return { env, report: loadWorkerFunction<() => void>('reportUnconsumedBridgeAttribution', env),
    drop: loadWorkerFunction<(id: string, attempt?: number, diagnose?: boolean, definite?: boolean) => void>('dropFailedBridgeMark', env) };
}
afterEach(() => vi.useRealTimers());

describe('ordinary Claude exact native attribution retention', () => {
  it('keeps a confirmed native queue input past 30 minutes and deferred-failure cleanup until exact start and real terminal', () => {
    vi.useFakeTimers(); vi.setSystemTime(start);
    const q = new BridgeTurnQueue(); mark(q); const w = worker(q);
    ingest(q, [enqueue(text)]);
    expect(q.peek()[0]).toMatchObject({ started: false, nativeEnqueueConfirmedAtMs: start + 1000 });
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(q.peekExpired(120_000)).toEqual([]);
    expect(q.pruneExpired(120_000)).toEqual([]);
    w.drop('om_1');
    expect(w.env.send).not.toHaveBeenCalled();
    w.report(); w.report();
    expect(w.env.send.mock.calls.map(([e]) => e.type)).toEqual(['user_notify']);
    ingest(q, [user()]);
    expect(q.peek()[0]).toMatchObject({ turnId: 'om_1', started: true, exactContentMatch: true });
    expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);
    ingest(q, [final()]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1']);
  });

  for (const [name, record, current, source] of [
    ['contentless queue record', enqueue(), scope, path],
    ['prefix-only record', enqueue(text + ' other input'), scope, path],
    ['residue-only record', enqueue(text.replace('\n', '\\\n')), scope, path],
    ['foreign native session', { ...enqueue(text), sessionId: 'sibling' }, scope, path],
    ['replacement process', enqueue(text), { ...scope, physicalId: '123:457' }, path],
    ['foreign transcript path', enqueue(text), scope, '/fixture/sibling.jsonl'],
    ['no owned process proof', enqueue(text), undefined, path],
  ] as const) it(`does not infer native acceptance from ${name}`, () => {
    const q = new BridgeTurnQueue(); mark(q);
    // Pass undefined directly to the production API, rather than the helper default.
    q.ingest([record], source, undefined, undefined, undefined, undefined, { nativeAttributionScope: current });
    expect(q.peek()[0]!.nativeEnqueueConfirmedAtMs).toBeUndefined();
    expect(q.peek()[0]!.started).toBe(false);
  });

  it('refuses an enqueue shared by duplicate pending inputs instead of choosing FIFO', () => {
    const q = new BridgeTurnQueue(); mark(q); mark(q, 'om_duplicate');
    ingest(q, [enqueue(text)]);
    expect(q.peek().every(t => t.nativeEnqueueConfirmedAtMs === undefined && !t.started)).toBe(true);
  });

  it('retains an unknown candidate at the original expiry, clears only transport once, and later binds exact content', () => {
    vi.useFakeTimers(); vi.setSystemTime(start);
    const q = new BridgeTurnQueue(); mark(q); const w = worker(q);
    ingest(q, [enqueue()]);
    q.holdForWrite('om_1');
    vi.advanceTimersByTime(5 * 60 * 1000);
    q.pruneExpired(120_000); w.report();
    expect(w.env.send).not.toHaveBeenCalled();
    q.releaseWriteHold('om_1');
    vi.advanceTimersByTime(120_001);
    expect(q.peekExpired(120_000)).toEqual([]);
    expect(q.pruneExpired(120_000, Date.now(), undefined, true)).toEqual([]);
    w.report();
    q.pruneExpired(120_000, Date.now(), undefined, true); w.report();
    expect(q.peek()[0]).toMatchObject({ turnId: 'om_1', started: false, nativeAttributionQuarantined: true });
    expect(q.peek()[0]!.nativeEnqueueConfirmedAtMs).toBeUndefined();
    expect(w.env.send.mock.calls.map(([e]) => e.type)).toEqual(['turn_input_superseded', 'user_notify']);
    expect(w.env.send.mock.calls[0]![0]).toMatchObject({ turnId: 'om_1', rememberTerminal: false });
    expect(w.env.journalBridgeTurnClear).not.toHaveBeenCalled();
    ingest(q, [user(), final()]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1']);
  });

  it('retains unknown deferred submissions but still drops a proven impossible input', () => {
    const q = new BridgeTurnQueue(); mark(q); const w = worker(q);
    w.drop('om_1');
    w.drop('om_1');
    expect(q.peek()[0]).toMatchObject({ started: false, nativeAttributionQuarantined: true });
    expect(w.env.send.mock.calls.map(([e]) => e.type)).toEqual(['turn_input_superseded']);
    expect(w.env.send.mock.calls[0]![0]).toMatchObject({ rememberTerminal: false });
    expect(w.env.journalBridgeTurnClear).not.toHaveBeenCalled();
    w.drop('om_1', undefined, false, true);
    expect(q.peek()).toEqual([]);
    expect(w.env.journalBridgeTurnClear).toHaveBeenCalledOnce();
  });

  it('pins late consumption to the same process and blocks foreign terminals after a canonical start', () => {
    const q = new BridgeTurnQueue(); mark(q);
    ingest(q, [user()]);
    expect(() => ingest(q, [final()], { ...scope, physicalId: '123:457' })).toThrow(/runtime changed/);
    expect(q.drainEmittable({ terminalBoundary: true })).toEqual([]);
    ingest(q, [final()]);
    expect(q.drainEmittable({ explicitTerminalOnly: true }).map(t => t.turnId)).toEqual(['om_1']);
  });

  it('reports old observer unknowns once without claiming or clearing a fresh transport obligation', () => {
    vi.useFakeTimers(); vi.setSystemTime(start + 2 * 60 * 60 * 1000);
    const q = new BridgeTurnQueue();
    q.mark('om_old', makeFingerprint(text), start, normaliseForFingerprint(text), undefined,
      { capacityObservation: { nativeSessionId: scope.nativeSessionId } });
    const w = worker(q); w.report(); w.report();
    expect(w.env.send.mock.calls.map(([e]) => e.type)).toEqual(['user_notify']);
    expect(q.peek()[0]!.started).toBe(false);
    expect(q.peek()[0]!.nativeEnqueueConfirmedAtMs).toBeUndefined();
  });
});

describe('worker freezes native attribution authority only for an owned managed tmux', () => {
  function owned() {
    const binding = {};
    const env = { lastInitConfig: { cliId: 'claude-code' }, effectiveBackendType: 'tmux', bridgeJsonlPath: path,
      workerSessionEventScope: { currentBinding: () => binding }, basename,
      runtimeIdentityForContract: vi.fn(() => ({ proof: 'process_start', physicalId: scope.physicalId, nativeSessionId: scope.nativeSessionId })) };
    return { env, read: loadWorkerFunction<() => BridgeNativeAttributionScope | undefined>('bridgeNativeAttributionScope', env) };
  }
  it('requires current process proof and the exact native transcript path', () => {
    const f = owned(); expect(f.read()).toEqual(scope);
    f.env.runtimeIdentityForContract.mockReturnValue({ proof: 'opaque', physicalId: scope.physicalId, nativeSessionId: scope.nativeSessionId });
    expect(f.read()).toBeUndefined();
    f.env.runtimeIdentityForContract.mockReturnValue({ proof: 'process_start', physicalId: scope.physicalId, nativeSessionId: 'sibling' });
    expect(f.read()).toBeUndefined();
  });
  for (const cfg of [{ cliId: 'codex' }, { cliId: 'claude-code', adoptMode: true }, { cliId: 'claude-code', executionCapacityObservation: {} }]) {
    it(`leaves other execution ownership unchanged: ${JSON.stringify(cfg)}`, () => {
      const f = owned(); f.env.lastInitConfig = cfg;
      expect(f.read()).toBeUndefined(); expect(f.env.runtimeIdentityForContract).not.toHaveBeenCalled();
    });
  }
});
