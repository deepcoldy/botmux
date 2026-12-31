import './helpers/require-fenced-data-dir.js';
import { readIndependentCapacityLedger } from './helpers/execution-capacity-sql-reader.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionCapacitySqlMeter, sumSqlCosts } from './helpers/execution-capacity-sql-meter.js';
import type { DaemonSession } from '../src/core/types.js';
import { activeSessionKey } from '../src/core/types.js';
import type { ExecutionCapacityGrant } from '../src/workflows/v3/runtime-host-contract.js';

let dataDir: string;
const external = vi.hoisted(() => ({ spawn: vi.fn(), reply: vi.fn() }));
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});
// Delegate SQLite, admission, registered subject drivers and owned timers. Only
// the external worker and IM ports are replaced; no fake Session backs a v3 id.
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => external.spawn(...args),
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getBotClient: () => ({ im: { v1: { message: { reply: external.reply, create: external.reply } } } }),
}));
import { getBot, registerBot } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import * as sqlite from '../src/services/sqlite-compat.js';
import * as store from '../src/services/session-store.js';
import { executionCapacitySubjectDriver } from '../src/core/execution-capacity-drivers.js';
import { initWorkerPool, forkWorker, resumeExecutionCapacityQueue, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';

const APP = 'v3_housekeeping_cost';
const originalOpen = sqlite.openDatabaseSyncOrThrow;
const originalParse = JSON.parse;
const sessions = new Map<string, DaemonSession>();
const workers: ChildProcess[] = [];
let meter: ExecutionCapacitySqlMeter;
let configEnv: string | undefined;
let controllers: AbortController[];
let waiting: Promise<ExecutionCapacityGrant | undefined>[];
let observer: sqlite.DatabaseSyncLike | undefined;
let saved = false;
interface ParseCost { ledgerCalls: number; ledgerRows: number; sessionCalls: number }
let parseCost: ParseCost | undefined;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function snapshot(label: string, evidence: unknown) {
  const out = process.env.V3_CAPACITY_EVIDENCE;
  if (!out) return;
  const dir = join(out, label); mkdirSync(dir, { recursive: true });
  const db = join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db');
  const files: Record<string, unknown> = {};
  for (const suffix of ['', '-wal', '-shm']) {
    const source = db + suffix;
    if (!existsSync(source)) continue;
    const before = hash(readFileSync(source)); const copy = join(dir, 'sessions.db' + suffix);
    copyFileSync(source, copy);
    files[basename(copy)] = { sha256: hash(readFileSync(copy)), sourceSha256: before, bytes: readFileSync(copy).length };
    expect(hash(readFileSync(source))).toBe(before); expect(hash(readFileSync(copy))).toBe(before);
  }
  writeFileSync(join(dir, 'measurement.json'), JSON.stringify({ label, runtime: process.version,
    ordinaryRows: observer!.prepare('SELECT session_id FROM sessions').all().length,
    ledger: readIndependentCapacityLedger(observer!, originalParse), files, evidence }, null, 2));
  saved = true;
}
function make(label: string): DaemonSession {
  const row = store.createSession(`oc_v3_cost_${label}`, `om_v3_cost_${label}`, label, 'group', 'thread');
  row.larkAppId = APP; row.creatorOpenId = 'ou_v3_cost'; store.updateSession(row);
  const ds = { session: row, larkAppId: APP, chatId: row.chatId, chatType: 'group', scope: 'thread',
    worker: null, workerPort: null, workerToken: null, hasHistory: false, lastScreenStatus: 'idle',
    spawnedAt: Date.now(), lastMessageAt: Date.now() } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds); return ds;
}
const record = (id: string) => store.readExecutionCapacityState(APP)!.records[id];
function fakeWorker(): ChildProcess {
  const child = Object.assign(new EventEmitter(), { pid: 99999999, connected: true, killed: false,
    exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    send: vi.fn(() => true), kill: vi.fn(() => true) }) as unknown as ChildProcess;
  workers.push(child); return child;
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000000);
  dataDir = mkdtempSync(join(tmpdir(), 'v3-housekeeping-cost-')); configEnv = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  const global = join(dataDir, 'global.json'); writeFileSync(global, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = global; invalidateGlobalConfigCache();
  controllers = []; waiting = []; sessions.clear(); workers.splice(0); saved = false;
  meter = new ExecutionCapacitySqlMeter();
  vi.spyOn(sqlite, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
    const db = originalOpen(...args); return basename(args[0]) === 'sessions.db' ? meter.wrap(db) : db;
  });
  external.spawn.mockReset().mockImplementation(fakeWorker);
  external.reply.mockReset().mockImplementation((request: any) => Promise.resolve({ code: 0, data: { message_id: `om_v3_${request.data.uuid}` } }));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: false, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => dataDir, getActiveCount: () => workers.length,
    closeSession: () => {}, sessionReply: async () => 'om_v3_notice' });
  resumeExecutionCapacityQueue();
});
afterEach(async () => {
  meter.current = undefined; parseCost = undefined;
  if (!saved && observer) snapshot('cost-setup-or-assertion-tail', {});
  for (const c of controllers) c.abort(); await Promise.all(waiting);
  for (const child of workers) if (child.exitCode === null) {
    Object.assign(child, { killed: true, connected: false, exitCode: 0 }); child.emit('exit', 0, null);
  }
  await vi.advanceTimersByTimeAsync(0);
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {}, sessionReply: async () => 'fixture' });
  observer?.close(); observer = undefined; meter.closeRemaining(); vi.restoreAllMocks();
  if (configEnv === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = configEnv;
  invalidateGlobalConfigCache(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});
async function mixedFixture(N: number) {
  // Historical *real ordinary rows*, plus one real ordinary startup and two
  // ordinary capacity waiters. The historical rows are retained, never pruned.
  for (let i = 0; i < 32; i++) {
    const row = store.createSession(`oc_v3_ended_${i}`, `om_v3_ended_${i}`, `ended-${i}`, 'group');
    row.status = 'closed'; store.updateSession(row);
  }
  const hold = make('hold'); expect(forkWorker(hold, 'ordinary held input', 'ordinary-hold')).toBe(true);
  for (let i = 0; i < 2; i++) {
    const ds = make(`ordinary-wait-${i}`); expect(forkWorker(ds, `ordinary waiting ${i}`, `ordinary-wait-${i}`)).toBe(true);
    expect(record(ds.session.sessionId).phase).toBe('waiting_for_capacity'); expect(ds.worker).toBeNull();
  }
  expect(record(hold.session.sessionId).token).toBeTruthy(); expect(external.spawn).toHaveBeenCalledTimes(1);
  const port = createBotmuxExecutionCapacityPort(APP);
  const prepared = Array.from({ length: N }, (_, i) => prepareExecutionCapacityRequest({ receiverBot: APP,
    runId: 'v3-mixed-cost', attemptId: `wait${i}#001/attempts/001`, attemptDir: join(dataDir, 'v3-mixed-cost', `wait${i}#001/attempts/001`),
    input: `v3 original input ${i}`, snapshot: { originalOrdinal: i } }));
  for (const p of prepared) {
    const c = new AbortController(); controllers.push(c);
    waiting.push(port.reserve(p, c.signal).catch(() => undefined));
  }
  await vi.advanceTimersByTimeAsync(1000); // actual setup timers/notice ACKs finish before measurement
  // reserve() performs cold dynamic imports and durable admission before its
  // queued wait begins. Fake time alone cannot guarantee that real module I/O
  // has completed under a loaded runner, so wait for the actual queued records.
  await vi.waitFor(() => {
    for (const p of prepared) {
      expect(record(p.subject.subjectId)).toMatchObject({ phase: 'waiting_for_capacity', pending: [{ id: p.requestId }], inFlight: [] });
    }
  }, { timeout: 5_000, interval: 10 });
  for (const p of prepared) {
    expect(record(p.subject.subjectId).token).toBeUndefined();
    expect(executionCapacitySubjectDriver(p.subject.subjectId)).toBeDefined();
    expect(store.getOwnedSession(p.subject.subjectId)).toBeUndefined();
  }
  observer = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'), { readOnly: true });
  const ordinaryRows = observer.prepare('SELECT session_id FROM sessions').all().length;
  expect(ordinaryRows).toBe(35);
  const before = readIndependentCapacityLedger(observer, originalParse);
  return { prepared, ordinaryRows, before, hold, port };
}
async function measure(N: number) {
  const fixture = await mixedFixture(N);
  vi.spyOn(JSON, 'parse').mockImplementation(((text: string, reviver?: any) => {
    const result = originalParse(text, reviver);
    if (parseCost) {
      // Count original parse executions and the actual decoded row cardinality,
      // not elapsed CPU or a modeled 20N estimate. Delegation is unchanged.
      if (result?.botId === APP && result?.records) {
        parseCost.ledgerCalls++; parseCost.ledgerRows += Object.keys(result.records).length;
      } else if (typeof result?.sessionId === 'string' && result?.chatId) parseCost.sessionCalls++;
    }
    return result;
  }) as typeof JSON.parse);
  const frames = [];
  for (let tick = 1; tick <= 10; tick++) {
    parseCost = { ledgerCalls: 0, ledgerRows: 0, sessionCalls: 0 };
    meter.begin(`mixed-N${N}-tick${tick}`); await vi.advanceTimersByTimeAsync(1000);
    const sql = meter.end(); frames.push({ ...sql, jsonParses: { ...parseCost } }); parseCost = undefined;
  }
  const after = readIndependentCapacityLedger(observer!, originalParse);
  snapshot(`V3-COST-N${N}`, { N, frames, total: sumSqlCosts(frames), before: fixture.before, after });
  expect(after, 'measurement does not mutate inputs, reservation IDs, notice outcome or history').toEqual(fixture.before);
  expect(external.spawn).toHaveBeenCalledTimes(1);
  return { ...fixture, frames };
}
describe('v3 mixed native housekeeping cost', () => {
  for (const N of [0, 1, 4, 8]) it(`V3-COST-N${N}: one receiver tick bounds actual BEGIN, ordinary scan rows and ledger JSON parses`, async () => {
    const { frames, ordinaryRows } = await measure(N);
    for (const frame of frames) {
      expect.soft(frame.trace.filter(e => e.type === 'sql' && /^BEGIN IMMEDIATE$/i.test(String(e.sql))).length,
        `${frame.label}: no per-waiter housekeeping transaction`).toBeLessThanOrEqual(1);
      expect.soft(frame.counts.fullSessionScans, `${frame.label}: shared ordinary Session scan`).toBeLessThanOrEqual(1);
      expect.soft(frame.counts.fullSessionRows, `${frame.label}: actual scan rows, not live-walltime CPU`).toBeLessThanOrEqual(ordinaryRows);
      expect.soft(frame.jsonParses.sessionCalls, `${frame.label}: ordinary row JSON parse executions`).toBeLessThanOrEqual(ordinaryRows);
      expect.soft(frame.jsonParses.ledgerCalls, `${frame.label}: bounded shared decode plus owner/waiter result reads`).toBeLessThanOrEqual(1 + 3 * 3 + 2 * N);
      expect(frame.counts.capacityUpserts).toBe(0); expect(frame.counts.sessionUpdates).toBe(0);
    }
  });
  it('V3-COST-WAKE: genuine policy increase dispatches the oldest ordinary head, not a v3 overtaker', async () => {
    const { prepared } = await mixedFixture(4);
    getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 2, maxWaitMs: 600000 };
    await vi.advanceTimersByTimeAsync(1000);
    expect(external.spawn).toHaveBeenCalledTimes(2);
    const oldest = [...sessions.values()][1];
    expect(oldest.worker).not.toBeNull();
    for (const p of prepared) expect(record(p.subject.subjectId).phase).toBe('waiting_for_capacity');
    snapshot('V3-COST-WAKE-CONTROL', { preparedIds: prepared.map(p => p.requestId), ordinaryHead: oldest.session.sessionId });
  });
});
