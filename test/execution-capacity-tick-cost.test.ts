import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import type { ContractScope, SessionContractBootstrap, RuntimeRef } from '../src/services/session-contract.js';
import { ExecutionCapacitySqlMeter, sumSqlCosts, type SqlFrame } from './helpers/execution-capacity-sql-meter.js';

let dataDir: string;
const external = vi.hoisted(() => ({ spawned: vi.fn(), reply: vi.fn(), create: vi.fn() }));
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
// Only external worker/IM ports are replaced. Capacity, registry/controller,
// SQLite, policy, timer and every native dispatch/terminal barrier stay real.
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => external.spawned(...args),
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getBotClient: () => ({ im: { v1: { message: { reply: external.reply, create: external.create } } } }),
}));
import { registerBot, getBot } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { replyMessage } from '../src/im/lark/client.js';
import * as larkClient from '../src/im/lark/client.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import * as sqlite from '../src/services/sqlite-compat.js';
import * as store from '../src/services/session-store.js';
import * as capacity from '../src/services/execution-capacity.js';
import { dashboardEventBus } from '../src/core/dashboard-events.js';
import {
  forkWorker, initWorkerPool, setActiveSessionsRegistry, drainExecutionCapacityQueue,
  reconcileExecutionCapacityBeforeRestore, resumeExecutionCapacityQueue,
  __testOnly_executionCapacityRuntimeMetadata,
} from '../src/core/worker-pool.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { readExecutionCapacitySettlement } from '../src/workflows/v3/execution-capacity-settlement.js';
import { probeV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

const APP = 'tick_cost_native_tick_cost';
const OUT = process.env.TICK_COST_EVIDENCE ?? mkdtempSync(join(tmpdir(), 'tick_cost-tick-evidence-'));
const STAGE = process.env.TICK_COST_STAGE;
mkdirSync(OUT, { recursive: true });
const sessions = new Map<string, DaemonSession>();
const children: FakeWorker[] = [];
const originalOpen = sqlite.openDatabaseSyncOrThrow;
const originalReply = larkClient.replyMessage;
const originalNoticeClaim = capacity.claimExecutionCapacityQueueNotice;
let noticeClaimSpy: MockInstance<typeof originalNoticeClaim>;
const transportPending = new Set<Promise<string>>();
let transportObserved = 0;
let releaseAcks: Array<() => void> = [];
let restoreTransport: (() => void) | undefined;
let restoreNoticeClaim: (() => void) | undefined;
let meter: ExecutionCapacitySqlMeter;
let observer: sqlite.DatabaseSyncLike | undefined;
let unsubscribe: (() => void) | undefined;
let restoreOpen: (() => void) | undefined;
let originalConfigEnv: string | undefined;
let projectionViolations: string[];
const sha = (value: unknown) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const record = (ds: DaemonSession) => store.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
const state = () => store.readExecutionCapacityState(APP)!;
function save(label: string, value: Record<string, unknown>) {
  const path = join(OUT, `${label}.json`);
  writeFileSync(path, JSON.stringify({ label, fixtureReady: true, runtime: process.version,
    execPath: process.execPath, fakeClockNow: Date.now(), ...value }, null, 2));
  console.log('TICK_COST_NATIVE_SQL_RECEIPT', JSON.stringify({ label, path }));
}
function committed() {
  const hit = observer?.prepare('SELECT value FROM executing_session_capacity WHERE id = 1').get() as { value: string } | undefined;
  const records = hit ? Object.values(JSON.parse(hit.value).records) as any[] : [];
  return { unknownNotices: records.filter(r => r.queueNotice?.state === 'unknown').map(r => r.sessionId),
    pendingNotices: records.filter(r => r.queueNotice?.state === 'pending').map(r => r.sessionId),
    noticeUUIDs: records.flatMap(r => [r.queueNotice, ...(r.priorQueueNotices ?? [])].filter(Boolean).map(n => n.uuid)),
    held: records.filter(r => r.token).length };
}
function configure(extra: Record<string, unknown> = {}) {
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: false, cliId: 'codex',
    executionConcurrency: { enabled: true, defaultPerInitiator: 1, totalPerBot: 1, maxWaitMs: 600000, ...extra } });
}
function runtime(row: Session): DaemonSession {
  const ds = { session: row, larkAppId: APP, chatId: row.chatId, chatType: 'group', scope: 'thread',
    worker: null, workerPort: null, workerToken: null, hasHistory: false,
    lastScreenStatus: 'idle', spawnedAt: Date.now(), lastMessageAt: Date.now() } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds); return ds;
}
function make(label: string): DaemonSession {
  const row = store.createSession(`oc_tick_cost_${label}`, `om_tick_cost_${label}`, label, 'group', 'thread');
  row.larkAppId = APP; row.creatorOpenId = 'ou_tick_cost_origin'; store.updateSession(row); return runtime(row);
}
interface FakeWorker extends ChildProcess {
  messages: any[]; bootstrap?: SessionContractBootstrap; initial?: any;
  bindingId: string; runtime?: RuntimeRef; sequence: number;
}
function fakeWorker(): FakeWorker {
  const w = Object.assign(new EventEmitter(), { pid: 99999999, connected: true, killed: false,
    exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    messages: [] as any[], bindingId: `tick_cost-external-binding-${children.length}`, sequence: 0,
    kill: vi.fn(() => true) }) as unknown as FakeWorker;
  w.send = vi.fn((message: any, ...args: any[]) => {
    w.messages.push(structuredClone(message));
    meter.event('ipcSends', { messageType: message.type, turnId: message.turnId });
    if (message.type === 'init') { w.initial = message; w.bootstrap = message.sessionContract; }
    if (message.type === 'runtime_contract_reserved' || message.type === 'runtime_contract_assigned') w.runtime = message.runtime;
    const callback = args.find(arg => typeof arg === 'function'); callback?.(null); return true;
  }) as ChildProcess['send'];
  children.push(w); meter.event('workerSpawns'); return w;
}
function scoped(w: FakeWorker, message: Record<string, unknown>, workerOnly = false) {
  if (!w.bootstrap) throw new Error('fixture cannot emit a fabricated worker contract before native init');
  const scope: ContractScope = workerOnly ? {} : { runtime: w.runtime,
    ...(message.turnId ? { execution: w.initial.sessionCommand?.execution } : {}) };
  const sequence = ++w.sequence;
  w.emit('message', { ...message, sessionContract: { version: 2, session: w.bootstrap.session,
    producer: w.bootstrap.worker, sequence, eventId: `${w.bootstrap.worker.workerId}:${sequence}`,
    scope, ...(!workerOnly || String(message.type).startsWith('runtime_binding') ? { bindingId: w.bindingId } : {}) } });
}
const microtasks = () => vi.advanceTimersByTimeAsync(0);
async function ready(ds: DaemonSession) {
  const w = ds.worker as FakeWorker;
  w.emit('message', { type: 'worker_ipc_ready' }); await microtasks();
  expect(w.bootstrap?.version, 'native controller bootstrap must be exercised, not mocked away').toBe(2);
  scoped(w, { type: 'runtime_binding_started', bindingId: w.bindingId }, true); await microtasks();
  expect(w.messages.find(m => m.type === 'runtime_contract_reserved')?.mayStart).toBe(true);
  scoped(w, { type: 'runtime_binding', bindingId: w.bindingId,
    identity: { backend: 'pty', physicalId: w.bindingId, proof: 'opaque' } }, true); await microtasks();
  expect(w.messages.find(m => m.type === 'runtime_contract_assigned')?.mayExecute).toBe(true);
  scoped(w, { type: 'ready', port: 1234, token: 'tick_cost-external-worker', cliId: 'codex', cliVersion: 'fixture' }, true);
  scoped(w, { type: 'prompt_ready' }); await microtasks();
  expect(ds.workerReady).toBe(true); return w;
}
async function startTurn(ds: DaemonSession, turnId: string) {
  const w = await ready(ds);
  scoped(w, { type: 'turn_input_committed', turnId }); await microtasks();
  scoped(w, { type: 'turn_execution_started', turnId }); await microtasks();
  scoped(w, { type: 'screen_update', turnId, content: 'working', status: 'working', backgroundTasks: 0 }); await microtasks();
  scoped(w, { type: 'native_input_consumed', turnId }); await microtasks();
  expect(record(ds).inFlight[0].state).toBe('submitted'); return w;
}
async function terminal(w: FakeWorker, ds: DaemonSession, turnId: string) {
  scoped(w, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed' }); await microtasks();
}
async function idle(w: FakeWorker, turnId: string) {
  scoped(w, { type: 'screen_update', turnId, content: 'idle', status: 'idle', backgroundTasks: 0 }); await microtasks();
}
function exited(w: FakeWorker) { Object.assign(w, { exitCode: 0, connected: false }); w.emit('exit', 0, null); }
async function history(H: number) {
  const ended: DaemonSession[] = [];
  for (let i = 0; i < H; i++) {
    const ds = make(`history-${i}`), id = `tick_cost-history-turn-${i}`;
    expect(forkWorker(ds, `historical-input-${i}`, id)).toBe(true);
    const w = await startTurn(ds, id); await terminal(w, ds, id); await idle(w, id);
    expect(record(ds)).toMatchObject({ phase: 'idle', pending: [], inFlight: [], backgroundTasks: 0 });
    expect(record(ds).token).toBeUndefined(); expect(record(ds).history).toHaveLength(1);
    exited(w); await microtasks(); expect(ds.worker).toBeNull(); ended.push(ds);
  }
  expect(__testOnly_executionCapacityRuntimeMetadata().observations).toHaveLength(0);
  // Prove native starting-card/API setup actually settled. Keep the original
  // reply promise and real 15-QPS gate; this bound is NOT a behavioral oracle.
  await microtasks();
  for (let step = 0; step < 60 && transportPending.size; step++) await vi.advanceTimersByTimeAsync(1000);
  expect(transportPending.size, 'fixture setup transport must settle before counting housekeeping').toBe(0);
  if (H) expect(transportObserved, 'forwarding IM observation must cover actual native setup').toBeGreaterThan(0);
  return ended;
}
function attachPool() {
  setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => dataDir,
    getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length, closeSession: () => {},
    sessionReply: (root, content, type, app, _turn, opts) => {
      meter.event('replyCrossings', { transactionDepth: meter.activeTransactions(), ...committed() });
      return replyMessage(app!, root, content, type, true, opts?.uuid);
    } });
}
interface TickFrame extends SqlFrame {
  getInventory: Record<string, number>;
  noticeClaims: Array<{ botId: string; sessionId: string; resultType: string; uuid: string | null }>;
}
function endTick(claimStart: number): TickFrame {
  const frame = meter.end();
  const getInventory: Record<string, number> = {};
  for (const entry of frame.trace) if (entry.type === 'sql' && entry.method === 'get') {
    const sql = String(entry.sql); getInventory[sql] = (getInventory[sql] ?? 0) + 1;
  }
  // Native calls/results from the forwarding module spy, not a reconstructed
  // notice predicate, fake store or a counter inside the production decision.
  const noticeClaims = noticeClaimSpy.mock.calls.slice(claimStart).map(([botId, sessionId], offset) => {
    const result = noticeClaimSpy.mock.results[claimStart + offset];
    return { botId, sessionId, resultType: result.type, uuid: result.type === 'return' ? result.value?.uuid ?? null : null };
  });
  return { ...frame, getInventory, noticeClaims };
}
function tickReadBudget(retainedOwners: number) {
  // Actual native inventory: batch = occupancy + ledger (2 GETs);
  // publish/refresh = table-existence + fresh ledger (2 GETs per retained owner).
  // Fixed fixture responsibility (0, or L1 + W8), NEVER historical H or a
  // production-reported owner count. Equal projections need zero current-row GETs.
  return { retainedOwners, batchGets: 2, getsPerRetainedOwner: 2,
    perTick: 2 + 2 * retainedOwners, perTenTicks: 10 * (2 + 2 * retainedOwners), currentRowGets: 0 };
}
function assertTickReads(frame: TickFrame, retainedOwners: number) {
  const budget = tickReadBudget(retainedOwners);
  expect.soft(frame.counts.get, `${frame.label}: actual GET executions are bounded independently of H`).toBeLessThanOrEqual(budget.perTick);
  expect.soft(Object.values(frame.getInventory).reduce((sum, count) => sum + count, 0),
    `${frame.label}: native GET inventory accounts for every execution`).toBe(frame.counts.get);
  const currentRowGets = Object.entries(frame.getInventory).filter(([sql]) => /\bFROM\s+(?:sessions|contracts)\b/i.test(sql))
    .reduce((sum, [, count]) => sum + count, 0);
  expect.soft(currentRowGets, `${frame.label}: unchanged projections need no per-row current reads`).toBe(budget.currentRowGets);
}
async function ticks(count: number, prefix: string, kind: SqlFrame['kind'] = 'housekeeping') {
  const frames: TickFrame[] = [];
  for (let i = 0; i < count; i++) {
    const claimStart = noticeClaimSpy.mock.calls.length;
    meter.begin(`${prefix}-tick-${i + 1}`, kind);
    await vi.advanceTimersByTimeAsync(1000); frames.push(endTick(claimStart));
  }
  return frames;
}
function noChangeBudget(frames: TickFrame[], retainedOwners = 0) {
  const total = sumSqlCosts(frames), budget = tickReadBudget(retainedOwners);
  // Hard approved boundary: EACH Bot tick has exactly one housekeeping txn.
  // Dispatch/terminal/stop/finalize frames below are deliberately separate.
  expect.soft(frames.map(f => f.counts.begins), 'one housekeeping BEGIN per Bot per tick').toEqual(Array(10).fill(1));
  expect.soft(frames.map(f => f.counts.commits), 'one housekeeping COMMIT per Bot per tick').toEqual(Array(10).fill(1));
  expect.soft(total.begins, '10 ticks = exactly 10 housekeeping transactions').toBe(10);
  expect.soft(total.fullSessionScans, 'hard whole-Session scan bound across 10 ticks').toBeLessThanOrEqual(10);
  for (const frame of frames) assertTickReads(frame, retainedOwners);
  expect.soft(total.get, '10-tick actual GET budget is independent of historical H').toBeLessThanOrEqual(budget.perTenTicks);
  expect.soft(frames.map(f => f.noticeClaims), 'history/UNKNOWN ticks must never invoke the inner notice decision').toEqual(Array.from({ length: 10 }, () => []));
  for (const key of ['capacityUpserts', 'capacityOtherWrites', 'sessionUpdates', 'sessionInserts', 'capacityEvents', 'imSends', 'replyCrossings', 'workerSpawns', 'ipcSends'] as const)
    expect.soft(total[key], `unchanged tick ${key} must be zero`).toBe(0);
  return total;
}
const NOTICE_TRIGGER = `CREATE TRIGGER tick_cost_notice_claim_fault BEFORE UPDATE ON executing_session_capacity
  WHEN EXISTS (SELECT 1 FROM json_each(OLD.value, '$.records') o JOIN json_each(NEW.value, '$.records') n ON n.key=o.key
    WHERE json_extract(o.value, '$.queueNotice.state')='pending' AND json_extract(n.value, '$.queueNotice.state')='unknown')
  BEGIN SELECT RAISE(ABORT, 'tick_cost-notice-intent-abort'); END`;
function noticeFault() { const db = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db')); db.exec(NOTICE_TRIGGER); return db; }
async function blocked(P = 8) {
  const hold = make('held'); expect(forkWorker(hold, 'held-startup-input', 'held-startup')).toBe(true);
  const token = record(hold).token; expect(token).toBeTruthy();
  const waiters = Array.from({ length: P }, (_, i) => make(`waiter-${i}`));
  for (const [i, ds] of waiters.entries()) expect(forkWorker(ds, `waiting-input-${i}`, `waiting-turn-${i}`)).toBe(true);
  await microtasks();
  expect(external.spawned).toHaveBeenCalledTimes(children.filter(w => w.initial).length || 1);
  for (const ds of waiters) expect(record(ds).phase).toBe('waiting_for_capacity');
  return { hold, token, waiters };
}
function initialize(directory?: string) {
  observer?.close(); observer = undefined; meter?.closeRemaining();
  dataDir = directory ?? mkdtempSync(join(tmpdir(), 'tick_cost-native-tick-'));
  __testOnly_resetLarkGate(); // existing per-fixture transport reset, never a timer/capacity override
  sessions.clear(); children.splice(0); external.spawned.mockReset(); external.spawned.mockImplementation(fakeWorker);
  external.reply.mockReset().mockImplementation((request: any) => {
    const metadata = committed();
    meter.event('imSends', { msgType: request.data.msg_type, uuid: request.data.uuid,
      transactionDepth: meter.activeTransactions(), ...metadata });
    // Only a real durable queue notice gets the intentional ACK-lost outcome.
    // Non-notice native UI requests complete normally and cannot poison setup.
    return metadata.noticeUUIDs.includes(request.data.uuid)
      ? Promise.reject(new Error('tick_cost-external-provider-ACK-lost'))
      : Promise.resolve({ code: 0, data: { message_id: `om_tick_cost_aux_${request.data.uuid}` } });
  });
  external.create.mockReset().mockRejectedValue(new Error('unexpected external create'));
  // Genuine supported fixture policy, not a mocked memory decision or a default
  // change. Keep host telemetry from choosing whether this cost fixture starts.
  const configPath = join(dataDir, 'tick_cost-fixture-global.json');
  writeFileSync(configPath, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = configPath; invalidateGlobalConfigCache();
  configure(); store.init(APP); attachPool(); resumeExecutionCapacityQueue();
  observer = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'), { readOnly: true });
  meter.onCommit = committed;
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000000);
  originalConfigEnv = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  projectionViolations = [];
  noticeClaimSpy = vi.spyOn(capacity, 'claimExecutionCapacityQueueNotice').mockImplementation((...args) => originalNoticeClaim(...args));
  restoreNoticeClaim = () => noticeClaimSpy.mockRestore();
  transportPending.clear(); transportObserved = 0; releaseAcks = [];
  const transport = vi.spyOn(larkClient, 'replyMessage').mockImplementation((...args) => {
    const originalPromise = originalReply(...args);
    transportObserved++; transportPending.add(originalPromise);
    void originalPromise.then(() => transportPending.delete(originalPromise), () => transportPending.delete(originalPromise));
    return originalPromise; // identity, dispatch and failure timing are unchanged
  }); restoreTransport = () => transport.mockRestore();
  meter = new ExecutionCapacitySqlMeter();
  const spy = vi.spyOn(sqlite, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
    const db = originalOpen(...args); return basename(args[0]) === 'sessions.db' ? meter.wrap(db) : db;
  }); restoreOpen = () => spy.mockRestore();
  unsubscribe = dashboardEventBus.subscribe(event => {
    if (event.type !== 'session.update' || !Object.hasOwn(event.body.patch, 'executionCapacity')) return;
    const projection = event.body.patch.executionCapacity;
    // Capture only metadata capacity events, not unrelated render/UI patches.
    if (projection && ['payload', 'pending', 'inFlight', 'history', 'attachments'].some(key => Object.hasOwn(projection, key))) projectionViolations.push(event.body.sessionId);
    meter.event('capacityEvents', { sessionId: event.body.sessionId, projection: structuredClone(projection) });
  });
  initialize(STAGE ? process.env.TICK_COST_STAGE_DATA_DIR : undefined);
});
afterEach(async () => {
  meter.current = undefined; releaseAcks.forEach(ack => ack()); releaseAcks = [];
  if (!STAGE) for (const w of children) if (w.exitCode === null) { Object.assign(w, { killed: true }); exited(w); }
  await microtasks(); unsubscribe?.(); unsubscribe = undefined;
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {}, sessionReply: async () => 'fixture' });
  observer?.close(); observer = undefined; meter.closeRemaining(); restoreOpen?.(); restoreTransport?.(); restoreNoticeClaim?.();
  if (originalConfigEnv === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = originalConfigEnv;
  invalidateGlobalConfigCache(); vi.useRealTimers();
  if (!STAGE) rmSync(dataDir, { recursive: true, force: true });
  // Subscriber exceptions are swallowed by the real bus, so assert outside it.
  expect(projectionViolations, 'capacity dashboard events must contain metadata only').toEqual([]);
});

if (!STAGE) describe('TICK_COST real-SQL periodic tick-cost', () => {
  for (const H of [0, 32, 128]) it(`EMPTY-H${H}: 10 no-op ticks prune ended owners, zero writes/events/sends and hard constant transaction/scan cost`, async () => {
    const ended = await history(H); await vi.advanceTimersByTimeAsync(1000); // unmeasured ring/bootstrap warm-up
    const before = sha(state()), beforeRequests = ended.map(ds => sha(record(ds).history));
    const frames = await ticks(10, `empty-H${H}`); const after = sha(state());
    save(`EMPTY-H${H}`, { H, frames, total: sumSqlCosts(frames), readBudget: tickReadBudget(0), before, after,
      owners: __testOnly_executionCapacityRuntimeMetadata(), historyInputHashes: beforeRequests });
    noChangeBudget(frames);
    expect.soft(__testOnly_executionCapacityRuntimeMetadata().owners, 'ended responsibility must leave the runtime owner index').toHaveLength(0);
    expect(after, 'historical ledger/creator ring is retained unchanged, not deleted to fake a cost win').toBe(before);
    expect(ended.map(ds => sha(record(ds).history))).toEqual(beforeRequests);
  }, 180000);

  for (const H of [0, 32, 128]) it(`BLOCKED-H${H}: fixed 1 hold plus 8 waiters does not multiply 10-tick SQL cost; valid increase still wakes exact FIFO`, async () => {
    await history(H); const { hold, token, waiters } = await blocked();
    expect(waiters.every(ds => record(ds).queueNotice?.state === 'unknown')).toBe(true);
    await vi.advanceTimersByTimeAsync(1000); // allow one real warm-up, never disable the timer
    const before = sha(state()), inputs = waiters.map(ds => sha(record(ds).pending));
    const frames = await ticks(10, `blocked-H${H}`);
    save(`BLOCKED-H${H}`, { H, P: 8, token, frames, total: sumSqlCosts(frames), readBudget: tickReadBudget(1 + waiters.length), before, after: sha(state()),
      owners: __testOnly_executionCapacityRuntimeMetadata(), pendingInputHashes: inputs });
    noChangeBudget(frames, 1 + waiters.length);
    expect.soft(__testOnly_executionCapacityRuntimeMetadata().owners, 'only hold/wait/retry responsibilities remain, not H history owners').toHaveLength(9);
    expect(record(hold).token).toBe(token); expect(sha(state())).toBe(before);
    expect(waiters.map(ds => sha(record(ds).pending))).toEqual(inputs);
    const spawnCount = external.spawned.mock.calls.length;
    getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 2, maxWaitMs: 600000 };
    meter.begin(`blocked-H${H}-real-dispatch-after-policy-increase`, 'native-barrier');
    await vi.advanceTimersByTimeAsync(1000); const dispatch = meter.end();
    save(`BLOCKED-H${H}-WAKE`, { dispatch, spawnedBefore: spawnCount, spawnedAfter: external.spawned.mock.calls.length });
    expect(external.spawned).toHaveBeenCalledTimes(spawnCount + 1);
    expect(waiters[0].worker).not.toBeNull(); expect(waiters.slice(1).every(ds => !ds.worker)).toBe(true);
    expect(record(waiters[0]).inFlight[0].payload.content).toBe('waiting-input-0'); expect(record(hold).token).toBe(token);
  }, 180000);

  it('NOTICE-BATCH: H128 and 8 pending intents use one UPSERT/housekeeping txn; commit all UNKNOWN before send8, then 10 ticks never resend', async () => {
    await history(128);
    const fault = noticeFault(); let waiters: DaemonSession[], hold: DaemonSession;
    try { ({ waiters, hold } = await blocked()); } finally { fault.exec('DROP TRIGGER tick_cost_notice_claim_fault'); fault.close(); }
    expect(waiters!.every(ds => record(ds).queueNotice?.state === 'pending')).toBe(true);
    const ids = waiters!.map(ds => ds.session.sessionId);
    const acks = releaseAcks;
    external.reply.mockClear(); // only observations, after native setup transport drained
    external.reply.mockImplementation((request: any) => {
      meter.event('imSends', { msgType: request.data.msg_type, uuid: request.data.uuid, transactionDepth: meter.activeTransactions(), ...committed() });
      return new Promise(resolve => acks.push(() => resolve({ code: 0, data: { message_id: `om_tick_cost_notice_${request.data.uuid}` } })));
    });
    const claimStart = noticeClaimSpy.mock.calls.length;
    meter.begin('notice-batch-tick'); await vi.advanceTimersByTimeAsync(1000); const first = endTick(claimStart);
    const repeated = await ticks(10, 'notice-unknown-repeat');
    save('NOTICE-BATCH', { H: 128, P: 8, ids, first, repeated, repeatedTotal: sumSqlCosts(repeated),
      readBudget: tickReadBudget(1 + waiters!.length), owners: __testOnly_executionCapacityRuntimeMetadata() });
    assertTickReads(first, 1 + waiters!.length);
    expect.soft(first.noticeClaims.map(call => call.sessionId).sort(), '8 pending intents invoke exactly their 8 real inner claims, no history/hold decisions').toEqual([...ids].sort());
    expect.soft(first.noticeClaims.map(call => call.botId), 'notice decisions retain the receiver').toEqual(Array(ids.length).fill(APP));
    expect.soft(first.noticeClaims.map(call => call.uuid).sort(), 'forwarded original claim results name the exact durably UNKNOWN notices').toEqual(waiters!.map(ds => record(ds).queueNotice!.uuid).sort());
    expect.soft(first.counts.begins, 'one batch housekeeping BEGIN').toBe(1);
    expect.soft(first.counts.commits, 'one batch housekeeping COMMIT').toBe(1);
    expect.soft(first.counts.fullSessionScans, 'one whole-Session scan at most').toBeLessThanOrEqual(1);
    expect.soft(first.counts.capacityUpserts, 'one real SQLite batch UPSERT, not P/H calls').toBe(1);
    expect.soft(first.counts.serializedLedgerWrites).toBe(1);
    expect.soft(first.counts.sessionUpdates).toBe(0); expect.soft(first.counts.capacityEvents).toBe(0);
    expect(first.counts.imSends).toBe(8);
    expect.soft(first.trace.filter(e => e.type === 'committed-state').map(e => (e.unknownNotices as string[]).filter(id => ids.includes(id)).length),
      'the single committed batch contains all 8 UNKNOWN intents').toEqual([8]);
    const noticesByUuid = new Map(waiters!.map(ds => [record(ds).queueNotice!.uuid, record(ds).queueNotice!]));
    for (const [request] of external.reply.mock.calls) {
      const notice = noticesByUuid.get(request.data.uuid)!;
      expect(notice, 'native wire UUID must name its exact durable notice').toBeDefined();
      expect(request.data.msg_type).toBe('text');
      const nativeText = JSON.parse(request.data.content).text;
      expect(typeof nativeText).toBe('string'); expect(nativeText.match(/\b\d+\b/g)).toContain(String(notice.position));
    }
    const crosses = first.trace.filter(e => e.type === 'replyCrossings');
    expect.soft(crosses.map(e => (e.unknownNotices as string[]).filter(id => ids.includes(id)).length),
      'ALL eight intents are durably UNKNOWN before first transport crossing, not one commit per notice').toEqual(Array(8).fill(8));
    for (const send of first.trace.filter(e => e.type === 'imSends')) {
      expect(send.msgType).toBe('text'); expect(send.transactionDepth).toBe(0);
      expect((send.unknownNotices as string[]).filter(id => ids.includes(id))).toHaveLength(8);
    }
    noChangeBudget(repeated, 1 + waiters!.length);
    expect(waiters!.every(ds => record(ds).queueNotice?.state === 'unknown')).toBe(true);
    expect(hold!.worker).not.toBeNull();
    meter.begin('notice-ACK-native-barriers', 'native-barrier'); acks.forEach(ack => ack()); await microtasks(); const ackFrame = meter.end();
    expect(waiters!.every(ds => record(ds).queueNotice?.state === 'sent')).toBe(true);
    expect(new Set(waiters!.map(ds => record(ds).queueNotice!.uuid)).size).toBe(8);
    save('NOTICE-ACK-CONTROL', { ackFrame, notices: waiters!.map(ds => record(ds).queueNotice) });
  }, 180000);

  it('CONTROL notice SQL abort rolls back every intent and sends nothing; exact pending UUIDs survive and recover once', async () => {
    const fault = noticeFault();
    try {
      const { hold, token, waiters } = await blocked(); const notices = waiters.map(ds => structuredClone(record(ds).queueNotice));
      expect(notices.every(notice => notice?.state === 'pending')).toBe(true);
      meter.begin('notice-SQL-failed-native-intent', 'native-barrier'); await vi.advanceTimersByTimeAsync(1000); const failed = meter.end();
      expect(failed.counts.failed).toBeGreaterThan(0); expect(failed.trace.some(e => String(e.error).includes('tick_cost-notice-intent-abort'))).toBe(true);
      expect(failed.counts.rollbacks).toBeGreaterThan(0); expect(failed.counts.imSends).toBe(0);
      expect(record(hold).token).toBe(token); expect(waiters.map(ds => record(ds).queueNotice)).toEqual(notices);
      fault.exec('DROP TRIGGER tick_cost_notice_claim_fault');
      await vi.advanceTimersByTimeAsync(1000); const calls = external.reply.mock.calls.length;
      expect(calls).toBe(8); expect(waiters.map(ds => record(ds).queueNotice?.uuid)).toEqual(notices.map(notice => notice?.uuid));
      expect(waiters.every(ds => record(ds).queueNotice?.state === 'unknown')).toBe(true);
      await vi.advanceTimersByTimeAsync(10000); expect(external.reply).toHaveBeenCalledTimes(calls);
      save('CONTROL-NOTICE-ABORT', { failed, token, noticeUUIDs: notices.map(notice => notice?.uuid), sendsAfterRecovery: calls });
    } finally { try { fault.exec('DROP TRIGGER IF EXISTS tick_cost_notice_claim_fault'); } finally { fault.close(); } }
  });

  it('CONTROL registry removal cannot prune SQL-failed ordered terminal/idle retry; exact old token settles and wakes only one waiter', async () => {
    const a = make('retry-old'), b = make('retry-first'), c = make('retry-second');
    forkWorker(a, 'tick_cost-retry-original', 'retry-original'); const w = await startTurn(a, 'retry-original');
    forkWorker(b, 'tick_cost-retry-first', 'retry-first'); forkWorker(c, 'tick_cost-retry-second', 'retry-second'); await microtasks();
    const token = record(a).token!, before = structuredClone(record(a));
    const fault = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'));
    fault.exec("CREATE TRIGGER tick_cost_terminal_fault BEFORE UPDATE ON executing_session_capacity BEGIN SELECT RAISE(ABORT, 'tick_cost-terminal-journal-failure'); END");
    try {
      meter.begin('terminal-failed-native-barrier', 'native-barrier'); await terminal(w, a, 'retry-original'); await idle(w, 'retry-original'); const failed = meter.end();
      expect(failed.trace.some(e => String(e.error).includes('tick_cost-terminal-journal-failure'))).toBe(true);
      expect(record(a)).toEqual(before);
      const responsibility = __testOnly_executionCapacityRuntimeMetadata().observations.find(owner => owner.sessionId === a.session.sessionId)!;
      expect(responsibility.tokens.length).toBeGreaterThanOrEqual(2); expect(responsibility.tokens.every(t => t === token)).toBe(true);
      sessions.delete(activeSessionKey(a)); exited(w); await microtasks();
      await vi.advanceTimersByTimeAsync(1000);
      expect(record(a).token).toBe(token); expect(b.worker).toBeNull(); expect(c.worker).toBeNull();
      // PR #5462 adds one post-ready exit-reconciliation observation on top of
      // the SQL-failed terminal/idle retry entries. It must stay the exact old
      // token (idempotent, no successor) and the ordered retry queue is not
      // pruned by registry removal/exit.
      const afterExitTokens = __testOnly_executionCapacityRuntimeMetadata().observations.find(owner => owner.sessionId === a.session.sessionId)?.tokens ?? [];
      expect(afterExitTokens).toHaveLength(responsibility.tokens.length + 1);
      expect(afterExitTokens.slice(0, responsibility.tokens.length)).toEqual(responsibility.tokens);
      expect(afterExitTokens.every(t => t === token)).toBe(true);
      fault.exec('DROP TRIGGER tick_cost_terminal_fault');
      meter.begin('ordered-retry-and-real-successor-IPC', 'native-barrier'); await vi.advanceTimersByTimeAsync(1000); const recovered = meter.end();
      expect(record(a).token).toBeUndefined(); expect(record(a).history).toHaveLength(1);
      expect(record(a).history[0].payload.content).toBe('tick_cost-retry-original');
      expect(b.worker).not.toBeNull(); expect(c.worker).toBeNull(); expect(external.spawned).toHaveBeenCalledTimes(2);
      expect(__testOnly_executionCapacityRuntimeMetadata().observations).toHaveLength(0);
      const nextToken = record(b).token; await terminal(w, a, 'retry-original'); await idle(w, 'retry-original');
      expect(record(b).token).toBe(nextToken); expect(record(c).pending[0].payload.content).toBe('tick_cost-retry-second');
      save('CONTROL-ORDERED-RETRY', { failed, recovered, token, responsibility, nextToken, history: record(a).history });
    } finally { fault.exec('DROP TRIGGER IF EXISTS tick_cost_terminal_fault'); fault.close(); }
  });

  it('CONTROL late old callback cannot delete the same-session successor owner or release its token', async () => {
    const old = make('same-session'), id = 'same-session-old'; forkWorker(old, 'old-input', id);
    const w = await startTurn(old, id); await terminal(w, old, id); await idle(w, id); exited(w); await microtasks();
    const successor = runtime(store.getOwnedSession(old.session.sessionId)!);
    expect(forkWorker(successor, 'successor-input', 'same-session-new')).toBe(true);
    const newToken = record(successor).token!;
    const waiter = make('same-session-waiter'); forkWorker(waiter, 'waiting-after-successor', 'waiting-after-successor'); await microtasks();
    await terminal(w, old, id); await idle(w, id); w.emit('exit', 0, null); await microtasks();
    expect(record(successor).token).toBe(newToken); expect(record(successor).inFlight[0].payload.content).toBe('successor-input');
    const owners = __testOnly_executionCapacityRuntimeMetadata().owners.filter(owner => owner.sessionId === old.session.sessionId);
    expect(owners).toHaveLength(1); expect(owners[0]).toMatchObject({ token: newToken, registered: true });
    expect(waiter.worker).toBeNull();
    save('CONTROL-LATE-SUCCESSOR', { newToken, owners, successorInputHash: sha(record(successor).inFlight), history: record(successor).history });
  });

  it('CONTROL read-only carrier unarmed/read snapshots have identical native cost and behavior and cannot mutate owner metadata', async () => {
    async function scenario(inspect: boolean) {
      await blocked(1); await vi.advanceTimersByTimeAsync(1000);
      meter.begin(`carrier-${inspect}`, 'control');
      if (inspect) {
        const detached = __testOnly_executionCapacityRuntimeMetadata(); const id = detached.owners[0].sessionId;
        detached.owners[0].sessionId = 'mutated-detached-copy';
        expect(__testOnly_executionCapacityRuntimeMetadata().owners[0].sessionId).toBe(id);
      }
      await vi.advanceTimersByTimeAsync(1000); const frame = meter.end();
      return { counts: frame.counts, phases: Object.values(state().records).map(r => r.phase),
        pendingHashes: Object.values(state().records).map(r => sha(r.pending.map(input => input.payload))),
        nativeInitPrompts: children.flatMap(w => w.messages.filter(m => m.type === 'init').map(m => m.prompt)) };
    }
    const unarmed = await scenario(false);
    for (const w of children) if (w.exitCode === null) { Object.assign(w, { killed: true }); exited(w); }
    await microtasks(); const oldDir = dataDir; initialize(); rmSync(oldDir, { recursive: true, force: true });
    const inspected = await scenario(true); expect(inspected).toEqual(unarmed);
    save('CONTROL-CARRIER-UNARMED', { unarmed, inspected, hotPathCarrierCalls: 0 });
  });
});

// Separate fresh native test processes lose BOTH worker-pool maps and old port
// retry closures. The durable rows/preparation/finalize tail are real. This tail
// uses the existing portable opaque-proof/no-spawn contract, NOT a fabricated
// native workflow journal or a claimed real CLI execution.
let rebootResult: Promise<{ seed: any; recovered: any }> | undefined;
async function runReboot() {
  const root = mkdtempSync(join(tmpdir(), 'tick_cost-reboot-data-')), out = join(OUT, 'reboot'); mkdirSync(out, { recursive: true });
  async function child(stage: 'seed' | 'recover') {
    const report = join(out, `${stage}-native-tests.json`);
    const proc = spawnNodeTsScript(join(process.cwd(), 'node_modules/vitest/vitest.mjs'), ['run', '--project', 'unit',
      'test/execution-capacity-tick-cost.test.ts', '--maxWorkers=1', '--reporter=json', `--outputFile=${report}`],
      { cwd: process.cwd(), env: { ...process.env, TICK_COST_STAGE: stage, TICK_COST_STAGE_DATA_DIR: root, TICK_COST_EVIDENCE: out }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; proc.stdout?.on('data', value => stdout += value); proc.stderr?.on('data', value => stderr += value);
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => { proc.once('error', reject); proc.once('close', (code, signal) => resolve({ code, signal })); });
    writeFileSync(join(out, `${stage}-process.json`), JSON.stringify({ ...exit, pid: proc.pid, spawnargs: proc.spawnargs, stdout, stderr }, null, 2));
    expect(exit.signal).toBeNull(); expect(exit.code, stderr).toBe(0);
    const native = JSON.parse(readFileSync(report, 'utf8')); expect(native.numPassedTests).toBe(1); expect(native.numFailedTests).toBe(0);
    return JSON.parse(readFileSync(join(out, `REBOOT-${stage}.json`), 'utf8'));
  }
  try { const seed = await child('seed'), recovered = await child('recover'); return { seed, recovered }; }
  finally { rmSync(root, { recursive: true, force: true }); }
}
if (!STAGE) describe('TICK_COST durable reboot qualification', () => {
  it('CONTROL fresh process retains UNKNOWN exact input, two waiters, and the SQL-released pending-finalize tail without replay', async () => {
    rebootResult ??= runReboot(); const { seed, recovered } = await rebootResult;
    expect(seed.pid).not.toBe(recovered.pid); expect(recovered.beforeFinalize.status).toBe('pending');
    expect(recovered.afterFinalize.status).toBe('finalized'); expect(recovered.finalized).toBe(1);
    expect(recovered.unknownAfter.token).toBe(seed.unknownBefore.token);
    expect(recovered.unknownAfter.inFlight).toEqual(seed.unknownBefore.inFlight);
    expect(recovered.waitersAfter.map((r: any) => r.pending)).toEqual(seed.waitersBefore.map((r: any) => r.pending));
    expect(recovered.spawned).toBe(0); expect(recovered.providerSends).toBe(0);
    expect(recovered.tailAfter.history).toEqual(seed.tailBefore.history);
    noChangeBudget(recovered.frames, 3); // UNKNOWN owner plus the two preserved waiters, not H32
    save('CONTROL-REBOOT', { seed, recovered });
  }, 180000);
  it('REBOOT-INDEX: fresh owner rebuilds only UNKNOWN plus 2 waiter responsibilities, not 32 ended historical projections', async () => {
    rebootResult ??= runReboot(); const { seed, recovered } = await rebootResult;
    expect.soft(recovered.indexBeforeFinalize.owners).toHaveLength(3);
    expect.soft(recovered.indexAfterTicks.owners.map((o: any) => o.sessionId).filter((id: string) => seed.historyIds.includes(id)),
      'durable history is not runtime readiness/retry responsibility').toEqual([]);
    expect(recovered.historyHashes).toEqual(seed.historyHashes);
    save('REBOOT-INDEX', { H: 32, expectedOwners: 3, before: recovered.indexBeforeFinalize, after: recovered.indexAfterTicks });
  }, 180000);
});
if (STAGE === 'seed') describe('TICK_COST child stage', () => {
  it('seed', async () => {
    const ended = await history(32);
    const prepared = prepareExecutionCapacityRequest({ receiverBot: APP, runId: 'tick_cost-finalize-tail', attemptId: 'work/attempts/001',
      attemptDir: join(dataDir, 'tail-attempt'), input: 'original-finalize-input', snapshot: { portableComponentControl: true } });
    const provider = createBotmuxAttemptLeaseProvider(), port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
    const grant = await port.reserve(prepared); port.createIntent(grant);
    const binding = { runId: prepared.subject.runId!, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
    const acquired = await provider.acquire(binding); port.bind(grant, acquired); port.beforeDispatch(grant, 'spawn');
    provider.closeBeforeExecution(binding, acquired, 'spawn_threw');
    expect(probeV3AttemptWorkerFence(binding.attemptDir, binding)).toMatchObject({ status: 'dead', reason: 'no_worker_spawned' });
    const proof = sha('tick_cost-portable-durable-terminal-proof');
    expect(port.complete(grant, proof, () => { throw new Error('tick_cost-external-finalize-cut'); })).toBe(false);
    expect(state().records[grant.subjectId].token).toBeUndefined();
    expect(readExecutionCapacitySettlement(binding)?.status).toBe('pending');
    const { hold, waiters } = await blocked(2); await startTurn(hold, 'held-startup'); await microtasks();
    save('REBOOT-seed', { pid: process.pid, historyIds: ended.map(ds => ds.session.sessionId), historyHashes: ended.map(ds => sha(record(ds).history)),
      unknownId: hold.session.sessionId, unknownBefore: record(hold), waiterIds: waiters.map(ds => ds.session.sessionId),
      waitersBefore: waiters.map(ds => record(ds)), tailGrant: grant, tailBinding: binding, tailProof: proof, tailBefore: state().records[grant.subjectId] });
  }, 180000);
});
if (STAGE === 'recover') describe('TICK_COST child stage', () => {
  it('recover', async () => {
    const seed = JSON.parse(readFileSync(join(OUT, 'REBOOT-seed.json'), 'utf8'));
    for (const row of store.listSessions()) runtime(row);
    const rows = store.listSessions(); reconcileExecutionCapacityBeforeRestore(rows); resumeExecutionCapacityQueue(); await microtasks();
    const indexBeforeFinalize = __testOnly_executionCapacityRuntimeMetadata();
    const beforeFinalize = readExecutionCapacitySettlement(seed.tailBinding)!;
    expect(beforeFinalize.status).toBe('pending'); expect(state().records[seed.tailGrant.subjectId].token).toBeUndefined();
    const fresh = createBotmuxExecutionCapacityPort(APP); let finalized = 0;
    meter.begin('reboot-finalize-and-queued-drain', 'native-barrier');
    expect(fresh.recoverClosed!(seed.tailBinding, seed.tailProof, () => finalized++)).toBe(true);
    await microtasks(); const finalizeFrame = meter.end(); // settle setup's queued drain before measuring periodic ticks
    const frames = await ticks(10, 'reboot-unknown-repeat');
    const unknownAfter = state().records[seed.unknownId], waitersAfter = seed.waiterIds.map((id: string) => state().records[id]);
    expect(unknownAfter.token).toBe(seed.unknownBefore.token); expect(unknownAfter.inFlight).toEqual(seed.unknownBefore.inFlight);
    expect(unknownAfter.phase).toBe('reconciliation_required'); expect(waitersAfter.map((r: any) => r.pending)).toEqual(seed.waitersBefore.map((r: any) => r.pending));
    expect(finalized).toBe(1); expect(external.spawned).not.toHaveBeenCalled(); expect(external.reply).not.toHaveBeenCalled();
    save('REBOOT-recover', { pid: process.pid, finalizeFrame, frames, total: sumSqlCosts(frames), readBudget: tickReadBudget(3), indexBeforeFinalize, indexAfterTicks: __testOnly_executionCapacityRuntimeMetadata(),
      beforeFinalize, afterFinalize: readExecutionCapacitySettlement(seed.tailBinding), finalized, unknownAfter, waitersAfter,
      tailAfter: state().records[seed.tailGrant.subjectId], historyHashes: seed.historyIds.map((id: string) => sha(state().records[id].history)),
      spawned: external.spawned.mock.calls.length, providerSends: external.reply.mock.calls.length });
  }, 180000);
});
