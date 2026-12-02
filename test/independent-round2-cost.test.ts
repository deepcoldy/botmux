import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionCapacitySqlMeter } from './helpers/execution-capacity-sql-meter.js';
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
import { initWorkerPool, forkWorker, resumeExecutionCapacityQueue, setActiveSessionsRegistry, requestExecutionCapacityQueueWake } from '../src/core/worker-pool.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';

const APP = 'round2_v3_cost';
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
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function snapshot(label: string, evidence: unknown) {
  const out = process.env.R2_V3_EVIDENCE;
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
    ledger: originalParse((observer!.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as any).value), files, evidence }, null, 2));
  saved = true;
}
function make(label: string): DaemonSession {
  const row = store.createSession(`oc_r2_cost_${label}`, `om_r2_cost_${label}`, label, 'group', 'thread');
  row.larkAppId = APP; row.creatorOpenId = 'ou_r2_cost'; store.updateSession(row);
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
  dataDir = mkdtempSync(join(tmpdir(), 'r2-v3-cost-')); configEnv = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  const global = join(dataDir, 'global.json'); writeFileSync(global, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = global; invalidateGlobalConfigCache();
  controllers = []; waiting = []; sessions.clear(); workers.splice(0); saved = false;
  meter = new ExecutionCapacitySqlMeter();
  vi.spyOn(sqlite, 'openDatabaseSyncOrThrow').mockImplementation((...args) => {
    const db = originalOpen(...args); return basename(args[0]) === 'sessions.db' ? meter.wrap(db) : db;
  });
  external.spawn.mockReset().mockImplementation(fakeWorker);
  external.reply.mockReset().mockImplementation((request: any) => Promise.resolve({ code: 0, data: { message_id: `om_r2_${request.data.uuid}` } }));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: false, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => dataDir, getActiveCount: () => workers.length,
    closeSession: () => {}, sessionReply: async () => 'om_r2_notice' });
  resumeExecutionCapacityQueue();
});
afterEach(async () => {
  meter.current = undefined;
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
    const row = store.createSession(`oc_r2_ended_${i}`, `om_r2_ended_${i}`, `ended-${i}`, 'group');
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
    runId: 'r2-mixed-cost', attemptId: `wait${i}#001/attempts/001`, attemptDir: join(dataDir, 'r2-mixed-cost', `wait${i}#001/attempts/001`),
    input: `v3 original input ${i}`, snapshot: { originalOrdinal: i } }));
  for (const p of prepared) {
    const c = new AbortController(); controllers.push(c);
    waiting.push(port.reserve(p, c.signal).catch(() => undefined));
  }
  await vi.advanceTimersByTimeAsync(1000); // actual setup timers/notice ACKs finish before measurement
  for (const p of prepared) {
    expect(record(p.subject.subjectId)).toMatchObject({ phase: 'waiting_for_capacity', pending: [{ id: p.requestId }], inFlight: [] });
    expect(record(p.subject.subjectId).token).toBeUndefined();
    expect(executionCapacitySubjectDriver(p.subject.subjectId)).toBeDefined();
    expect(store.getOwnedSession(p.subject.subjectId)).toBeUndefined();
  }
  observer = originalOpen(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'), { readOnly: true });
  const ordinaryRows = observer.prepare('SELECT session_id FROM sessions').all().length;
  expect(ordinaryRows).toBe(35);
  const before = originalParse((observer.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as any).value);
  return { prepared, ordinaryRows, before, hold, port };
}
describe('independent round2 shared wake and subject lifecycle', () => {
  it('IC-COST-COALESCE: repeated same-turn wake requests commit one shared native housekeeping snapshot', async () => {
    await mixedFixture(8);
    meter.begin('independent-coalesced-wake');
    for (let i = 0; i < 32; i++) requestExecutionCapacityQueueWake();
    await vi.advanceTimersByTimeAsync(0); const frame = meter.end();
    snapshot('IC-COST-COALESCE', { frame });
    expect(frame.counts.begins).toBe(1); expect(frame.counts.commits).toBe(1);
    expect(frame.counts.fullSessionScans).toBe(1); expect(frame.counts.fullSessionRows).toBe(35);
    expect(frame.counts.capacityUpserts).toBe(0); expect(external.spawn).toHaveBeenCalledTimes(1);
  });
  it('IC-COST-ABORT-CLEANUP: abort commits native cancellation and unregisters every subject before the next timer', async () => {
    const { prepared } = await mixedFixture(4);
    for (const c of controllers) c.abort(); await Promise.all(waiting);
    const records = prepared.map(p => record(p.subject.subjectId));
    snapshot('IC-COST-ABORT-CLEANUP', { records, drivers: prepared.map(p => !!executionCapacitySubjectDriver(p.subject.subjectId)) });
    for (const p of prepared) {
      expect(record(p.subject.subjectId)).toMatchObject({ phase: 'cancelled', pending: [], inFlight: [] });
      expect(record(p.subject.subjectId).token).toBeUndefined(); expect(executionCapacitySubjectDriver(p.subject.subjectId)).toBeUndefined();
    }
  });
  it('IC-COST-GRANT-CLEANUP: actual shared drain grants remove drivers, no shadow Session or repeat delivery', async () => {
    const { prepared, port } = await mixedFixture(4);
    getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 8, defaultPerInitiator: 8, maxWaitMs: 600000 };
    requestExecutionCapacityQueueWake(); await vi.advanceTimersByTimeAsync(0); const grants = await Promise.all(waiting);
    snapshot('IC-COST-GRANT-CLEANUP', { preparedIds: prepared.map(p => p.requestId), grants });
    expect(grants.filter(Boolean)).toHaveLength(4); expect(external.spawn).toHaveBeenCalledTimes(3);
    for (let i = 0; i < prepared.length; i++) {
      const p = prepared[i]; expect(executionCapacitySubjectDriver(p.subject.subjectId)).toBeUndefined();
      expect(store.getOwnedSession(p.subject.subjectId)).toBeUndefined(); expect(record(p.subject.subjectId).token).toBe(grants[i]!.token);
      port.failUnexecuted(grants[i]!, 'independent test exact never-created cleanup');
      expect(record(p.subject.subjectId).token).toBeUndefined();
    }
  });
  it('IC-COST-PRIMITIVE-IMMEDIATE: cancellation is durable before a coalesced wake or a housekeeping timer executes', async () => {
    const { prepared } = await mixedFixture(1); meter.begin('independent-primitive-immediate');
    controllers[0].abort();
    const committed = originalParse((observer!.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as any).value);
    const immediate = meter.end();
    expect(committed.records[prepared[0].subject.subjectId]).toMatchObject({ phase: 'cancelled', pending: [] });
    expect(immediate.counts.begins).toBe(1); expect(immediate.counts.commits).toBe(1);
    snapshot('IC-COST-PRIMITIVE-IMMEDIATE', { immediate, committed }); await Promise.all(waiting);
  });
});
