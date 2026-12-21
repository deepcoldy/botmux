import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { closeNativeExternalLease, nativeExternalLeaseProvider, nativeReceiverFetch } from './helpers/execution-capacity-v3-native-receiver.js';
import { GOAL_COMMAND, GOAL_COMMAND_OBJECTIVE, type BotSnapshot, type RunNodeRequest, type RunNodeResult } from '../src/workflows/v3/contract.js';
import type { ExecutionCapacityPort, ExecutionCapacityPreparation, AttemptLeaseBinding } from '../src/workflows/v3/runtime-host-contract.js';

// Real receiver process boot (native receiver + sqlite) can exceed the default
// unit 30s test timeout on a contended GitHub-hosted runner. The setup ready-IPC
// bound is 60s; give the outer test room while positive fixture waits retain
// their own bounds and negative race-observation windows stay fixed.
vi.setConfig({ testTimeout: 120_000 });
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});
import { getBot, registerBot } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import * as store from '../src/services/session-store.js';
import { admitExecutionCapacity, releaseExecutionCapacityAfterTeardown } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { executionCapacitySubjectDriver } from '../src/core/execution-capacity-drivers.js';
import { drainExecutionCapacityQueue, initWorkerPool, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { createBotmuxExecutionCapacityPort, routeExecutionCapacityPorts } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createRemoteExecutionCapacityPort } from '../src/workflows/v3/execution-capacity-ipc.js';
import { readExecutionCapacityPreparation } from '../src/workflows/v3/execution-capacity-preparation.js';
import { runWorkflow, type V3RunOutcome } from '../src/workflows/v3/shared-node-runtime.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { appendEventDurable, readJournal } from '../src/workflows/v3/journal.js';
import { applyV3RunEdit } from '../src/workflows/v3/run-edit.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce, loadAuthorizedV3Run } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';

const A = 'v3_dag_A', B = 'v3_dag_B';
let oldConfig: string | undefined;
let child: ChildProcess | undefined;
let childOutput: { stdout: string; stderr: string };
let childExit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> | undefined;
let receiver: { port: number; dataDir: string; sqliteDir: string; runtime: string; processId: number; bootInstanceId: string };
let observerA: DatabaseSyncLike | undefined, observerB: DatabaseSyncLike | undefined;
let control: AbortController;
let running: Promise<V3RunOutcome> | undefined;
let runDir: string;
let runId: string;
let capacity: ExecutionCapacityPort;
let ordinary: { id: string; token: string } | undefined;
let acquired: AttemptLeaseBinding[];
let nativeStarts: string[];
let timeline: string[];
let executions: Array<{ request: RunNodeRequest; finish(status?: RunNodeResult['status']): void }>;
let captureLabel: string;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
async function ready(predicate: () => boolean, why: string, bound = 30_000) {
  const end = Date.now() + bound;
  while (!predicate() && Date.now() < end) await sleep(10);
  if (!predicate()) throw new Error(`fixture setup did not reach ${why}`);
}
// Negative-only observation window after B is observed; spans two ~250ms
// journal-poll beats so a late forbidden A start is caught. It cannot cause
// the positive-timeout flake the condition wait removes.
const NEGATIVE_OBSERVE_MS = 500;
function sqlState(db: DatabaseSyncLike) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='executing_session_capacity'").get()) return undefined;
  const row = db.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as { value: string } | undefined;
  return row ? JSON.parse(row.value) : undefined;
}
function events() { return readJournal(join(runDir, 'journal.ndjson')); }
function aPrepared(): ExecutionCapacityPreparation | undefined {
  return readExecutionCapacityPreparation({ runId, attemptId: 'A#001/attempts/001', attemptDir: join(runDir, 'A#001/attempts/001') });
}
function aRow() { const p = aPrepared(); return p ? sqlState(observerA!)?.records[p.subject.subjectId] : undefined; }
function evidenceDir(label: string) {
  const out = process.env.V3_CAPACITY_EVIDENCE;
  return out ? join(out, label) : undefined;
}
function capture(label: string, extra: Record<string, unknown> = {}) {
  captureLabel = label;
  const dir = evidenceDir(label); if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const files: Record<string, unknown> = {};
  for (const [app, sqliteDir] of [[A, store.sessionStoreSqliteDir(A, dataDir)], [B, receiver.sqliteDir]]) {
    const dest = join(dir, app); mkdirSync(dest, { recursive: true });
    for (const suffix of ['', '-wal', '-shm']) {
      const source = join(sqliteDir, 'sessions.db') + suffix; if (!existsSync(source)) continue;
      const before = hash(readFileSync(source)); const copy = join(dest, 'sessions.db' + suffix); copyFileSync(source, copy);
      expect(hash(readFileSync(copy))).toBe(before); expect(hash(readFileSync(source))).toBe(before);
      files[`${app}/${basename(copy)}`] = { sha256: before, bytes: readFileSync(copy).length };
    }
  }
  if (existsSync(join(runDir, 'journal.ndjson'))) copyFileSync(join(runDir, 'journal.ndjson'), join(dir, 'journal.ndjson'));
  writeFileSync(join(dir, 'observed.json'), JSON.stringify({ label, runtime: process.version, receiverRuntime: receiver.runtime,
    fixtureReady: true, ordinary, prepared: aPrepared(), ledgerA: sqlState(observerA!), ledgerB: sqlState(observerB!),
    acquired, nativeStarts, timeline, journal: events(), files, ...extra }, null, 2));
}
async function setupReceiver(disabled: boolean, nativeLease = false, expectedRestore?: CapacityGrant) {
  const receiverData = join(dataDir, 'receiver-B'); mkdirSync(receiverData, { recursive: true });
  const out = evidenceDir(`${runId}${expectedRestore ? '-restored' : ''}-receiver-B`) ?? join(dataDir, 'receiver-evidence');
  childOutput = { stdout: '', stderr: '' };
  child = spawnTsScript(join(process.cwd(), 'test/helpers/execution-capacity-v3-native-receiver.ts'), ['--receiver-server', B, dataDir, out],
    { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: receiverData, CAPACITY_DISABLED: disabled ? '1' : '0', REAL_WORKER_LEASE: nativeLease ? '1' : '0', RESTORE_BOOT: expectedRestore ? '1' : '0' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  child.stdout!.on('data', b => childOutput.stdout += String(b)); child.stderr!.on('data', b => childOutput.stderr += String(b));
  childExit = new Promise((resolve, reject) => { child!.once('error', reject); child!.once('close', (code, signal) => resolve({ code, signal })); });
  receiver = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`receiver fixture start bound: ${childOutput.stderr}`)), 60_000);
    child!.on('message', message => { if ((message as any)?.kind === 'ready') { clearTimeout(timer); resolve(message as any); } });
    child!.once('error', error => { clearTimeout(timer); reject(error); });
    child!.once('exit', code => { clearTimeout(timer); reject(new Error(`receiver fixture exited ${code}: ${childOutput.stderr}`)); });
  });
  observerB = openDatabaseSyncOrThrow(join(receiver.sqliteDir, 'sessions.db'), { readOnly: true });
  expect(observerB.prepare('SELECT session_id FROM sessions').all()).toHaveLength(0);
  if (expectedRestore) expect(sqlState(observerB)!.records[expectedRestore.subjectId]).toMatchObject({ token: expectedRestore.token, ownerEpoch: expectedRestore.ownerEpoch, launchStage: 'create_intent', spawnAttempted: false });
  else expect(sqlState(observerB)).toBeUndefined(); // native receiving B has no held quota
  const remote = createRemoteExecutionCapacityPort({ daemon: { larkAppId: B, ipcPort: receiver.port,
    bootInstanceId: receiver.bootInstanceId, executionCapacityIpcProtocol: 'v1' }, secret: 'native-capacity-synthetic-ipc-secret', fetchImpl: nativeReceiverFetch(child!) });
  if (!disabled) await remote.validateReceiver!(B); // real signing/native handler; only port network is mocked
  return remote;
}
beforeEach(() => {
  vi.useRealTimers();
  // The receiver requires a canonical attempt path. macOS tmpdir() can start with /var rather than /private/var.
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'v3-startup-races-')));
  oldConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  const global = join(dataDir, 'global.json'); writeFileSync(global, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = global; invalidateGlobalConfigCache();
  acquired = []; nativeStarts = []; timeline = []; executions = []; ordinary = undefined; running = undefined; child = undefined;
  childExit = undefined; observerA = undefined; observerB = undefined; captureLabel = ''; control = new AbortController();
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {}, sessionReply: async () => 'fixture' });
});
afterEach(async () => {
  let cleanupError: unknown;
  try {
    control.abort('test cleanup');
    for (const e of executions) e.finish('cancelled');
    if (ordinary) { releaseExecutionCapacityAfterTeardown(A, ordinary.id, undefined, ordinary.token); ordinary = undefined; }
    drainExecutionCapacityQueue(1);
    if (running) {
      let joined = false;
      void running.then(() => { joined = true; }, () => { joined = true; });
      await ready(() => joined, 'owned runtime cleanup join', 5000);
    }
  } catch (error) { cleanupError = error; }
  try {
    try { await drainStartupFixtureChildren(); } catch (error) { cleanupError ??= error; }
    observerA?.close(); observerA = undefined; observerB?.close(); observerB = undefined;
    if (child?.connected) child.send({ kind: 'stop' });
    if (childExit) {
      const end = await Promise.race([childExit, sleep(5000).then(() => undefined)]);
      if (!end) { child?.kill('SIGKILL'); await childExit; throw new Error('receiver fixture cleanup bound'); }
      const dir = evidenceDir(captureLabel || runId) ?? join(dataDir, 'receiver-evidence'); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'receiver-process.json'), JSON.stringify({ ...end, spawnargs: child?.spawnargs, pid: child?.pid, ...childOutput }, null, 2));
      expect(end, 'owned native receiver terminates without leaving a service').toEqual({ code: 0, signal: null });
    }
  } finally {
    if (oldConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE; else process.env.BOTMUX_GLOBAL_CONFIG_FILE = oldConfig;
    invalidateGlobalConfigCache(); rmSync(dataDir, { recursive: true, force: true });
  }
  if (cleanupError) throw cleanupError;
});
async function fixture(id: string, nodeIds: Array<'A' | 'B'>, opts: { hold?: boolean; disabled?: boolean; gateB?: true; globalCap?: number; botCap?: number; cliCap?: number; sameReceiver?: boolean; swapReceivers?: boolean; nativeWorker?: boolean } = {}) {
  runId = id; runDir = join(dataDir, id); mkdirSync(runDir, { recursive: true });
  const disabled = opts.disabled === true;
  for (const app of [A, B]) registerBot({ larkAppId: app, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: !disabled, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(A);
  const external = nativeExternalLeaseProvider(binding => { acquired.push(structuredClone(binding)); timeline.push(`lease:${binding.attemptId}`); });
  const realLease = opts.nativeWorker ? createBotmuxAttemptLeaseProvider() : undefined;
  const provider = realLease ? { ...realLease, acquire(binding: AttemptLeaseBinding) {
    acquired.push(structuredClone(binding)); timeline.push(`lease:${binding.attemptId}`); return realLease.acquire(binding);
  } } : external;
  const local = createBotmuxExecutionCapacityPort(A, { leaseProvider: provider });
  observerA = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(A, dataDir), 'sessions.db'), { readOnly: true });
  if (opts.hold !== false) {
    // Real ordinary-session startup admission, with no external start attempt.
    // Its teardown is therefore natively qualified absence, not .killed proof.
    const row = store.createSession('oc_v3_ordinary', 'om_v3_ordinary', 'ordinary reservation', 'group');
    const held = admitExecutionCapacity({ botId: A, sessionId: row.sessionId, bootId: 'v3-ordinary-no-external-start',
      policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 }),
      request: { id: 'ordinary-original', kind: 'fork', payload: { content: 'ordinary original input' }, turnId: 'ordinary-original', state: 'prepared', admittedAt: Date.now() } });
    if (held.kind !== 'dispatch') throw new Error('fixture ordinary startup reservation not admitted');
    ordinary = { id: row.sessionId, token: held.token };
  }
  const remote = await setupReceiver(disabled, opts.nativeWorker);
  const targets = new Map<string, ExecutionCapacityPort>([[A, local], [B, remote]]); const routed = routeExecutionCapacityPorts(targets);
  // Only delay delivery of unchanged native results, never fabricate a grant.
  capacity = { ...routed, async reserve(p, signal) {
    const grant = await routed.reserve(p, signal);
    const delivered = rehydrateDelivery ? await rehydrateDelivery(p, grant, signal, provider, targets) : grant;
    if (delivered) await reserveDelivery?.(p, delivered); return delivered;
  }, async createIntent(grant) {
    await routed.createIntent(grant); await createDelivery?.(grant);
  }, bind(grant, acquisition) {
    const bound = routed.bind(grant, acquisition);
    if (!bindDelivery) return bound; // no new await in old controls or disabled/local paths
    const deliver = () => bindDelivery!(grant, acquisition);
    return bound ? bound.then(deliver) : Promise.resolve(deliver());
  }, beforeDispatch(grant, phase) {
    const authorized = routed.beforeDispatch(grant, phase);
    if (!dispatchDelivery) return authorized; // unchanged legacy call/await boundary
    const deliver = () => dispatchDelivery!(grant, phase);
    return authorized ? authorized.then(deliver) : Promise.resolve(deliver());
  } };
  const dag = fixtureDagFactory ? fixtureDagFactory(id) : validateDag({ runId: id, nodes: nodeIds.map(node => ({ id: node, bot: node, type: 'goal', goal: `original goal ${node}`, depends: [], inputs: [], ...(opts.gateB && node === 'B' ? { humanGate: { prompt: 'approve independent B' } } : {}) })) });
  const snapshots = new Map<string, BotSnapshot>([[ 'A', { larkAppId: opts.swapReceivers ? B : A, cliId: 'codex', workingDir: dataDir } ], [ 'B', { larkAppId: opts.sameReceiver || opts.swapReceivers ? A : B, cliId: 'codex', workingDir: dataDir } ]]);
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify(dag));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(snapshots)));
  const chatBinding = { larkAppId: A, chatId: 'oc_v3_run', ownerOpenId: 'ou_v3_owner' };
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId: id, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(),
    chatBinding, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  expect(loadAuthorizedV3Run(runDir).dag.runId).toBe(id);
  const runNode = vi.fn(async (request: RunNodeRequest): Promise<RunNodeResult> => {
    timeline.push(`run:${request.attemptId}`);
    if (opts.nativeWorker) return realPoolRunNode(request);
    if (request.executionCapacityGrant) {
      await capacity.beforeDispatch(request.executionCapacityGrant, 'spawn');
      await capacity.beforeDispatch(request.executionCapacityGrant, 'init');
      await capacity.beforeDispatch(request.executionCapacityGrant, 'input');
      capacity.nativeAccepted(request.executionCapacityGrant);
    }
    nativeStarts.push(request.node.id);
    const content = `original output ${request.node.id}`;
    writeFileSync(join(request.outputDir, 'out.md'), content);
    const files = [{ name: 'out', path: 'out.md', kind: 'markdown', bytes: Buffer.byteLength(content), sha256: hash(content), mime: 'text/markdown' }];
    if (request.node.resultSchema) {
      const result = JSON.stringify({ passed: true }); writeFileSync(join(request.outputDir, 'result.json'), result);
      files.push({ name: 'result', path: 'result.json', kind: 'json', bytes: Buffer.byteLength(result), sha256: hash(result), mime: 'application/json' });
    }
    writeFileSync(request.env.BOTMUX_GOAL_MANIFEST_PATH, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'fixture external result', files }));
    return await new Promise<RunNodeResult>(resolve => {
      let done = false;
      const finish = (status: RunNodeResult['status'] = 'ok') => {
        if (done) return; done = true;
        closeNativeExternalLease({ runId: request.runId, attemptId: request.attemptId, attemptDir: request.attemptDir });
        resolve({ status, manifestPath: request.env.BOTMUX_GOAL_MANIFEST_PATH });
      };
      executions.push({ request, finish }); request.cancelSignal?.addEventListener('abort', () => finish('cancelled'), { once: true });
      if (request.cancelSignal?.aborted) finish('cancelled');
    });
  });
  running = runWorkflow(dag, { executionCapacity: capacity, attemptLeaseProvider: provider, runNode,
    resolveBotSnapshot: selector => snapshots.get(selector!)!,
    validateManifest: async (path, output) => ({ ok: true, manifest: await readAndValidateManifest(path, output) }),
  }, { baseDir: dataDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots, globalConcurrency: opts.globalCap ?? 2, perBotConcurrency: opts.botCap ?? 1, perCliConcurrency: opts.cliCap ?? 2,
    chatBinding, cancelSignal: control.signal, ...(opts.gateB ? { gateMode: 'suspend' as const } : {}) });
  void running.catch(() => {});
  return { runNode, dag, snapshots, provider };
}
async function durableAWait() {
  await ready(() => aRow()?.phase === 'waiting_for_capacity', 'A durable capacity wait');
  const p = aPrepared()!, row = aRow();
  expect(row.pending).toHaveLength(1); expect(row.pending[0]).toMatchObject({ id: p.requestId, state: 'prepared', payload: { content: p.input } });
  expect(row.subject).toEqual(p.subject); expect(row.token).toBeUndefined(); expect(row.inFlight).toEqual([]);
  expect(executionCapacitySubjectDriver(p.subject.subjectId)).toBeDefined(); expect(store.getOwnedSession(p.subject.subjectId)).toBeUndefined();
  expect(acquired.filter(b => b.attemptId.startsWith('A#'))).toEqual([]);
  expect(events().filter(e => e.type === 'nodeDispatched' && e.nodeId === 'A')).toEqual([]);
  return p;
}
function releaseOrdinary() {
  if (!ordinary) throw new Error('fixture ordinary reservation missing');
  expect(releaseExecutionCapacityAfterTeardown(A, ordinary.id, undefined, ordinary.token)).toBe(true); ordinary = undefined;
  drainExecutionCapacityQueue(1);
}
async function finishSuccess() {
  for (const e of executions) e.finish();
  expect(await running).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
  await ready(() => Object.values(sqlState(observerB!)?.records ?? {}).every((r: any) => !r.token), 'B exact remote settlement');
}
let reserveDelivery: ((p: ExecutionCapacityPreparation, grant: any) => Promise<void> | void) | undefined;
let createDelivery: ((grant: any) => Promise<void> | void) | undefined;
beforeEach(() => { reserveDelivery = undefined; createDelivery = undefined; });
function waitRow(nodeId: string) {
  const p = readExecutionCapacityPreparation({ runId, attemptId: `${nodeId}#001/attempts/001`, attemptDir: join(runDir, `${nodeId}#001/attempts/001`) });
  return p ? sqlState(observerA!)?.records[p.subject.subjectId] : undefined;
}
function cut(kind: 'cancel' | 'revision' | 'proposal') {
  if (kind === 'cancel') {
    appendEventDurable(join(runDir, 'journal.ndjson'), { type: 'runCancelRequested', cancelRequestId: 'independent-cut', by: 'ou_v3_controller' });
    return { kind: 'cancel' };
  }
  return applyV3RunEdit({ baseDir: dataDir, runId, baseRevision: 1,
    patch: kind === 'revision' ? [{ op: 'reassign', nodeId: 'A', bot: 'B' }] : [{ op: 'updateNode', nodeId: 'A', set: { goal: 'independent proposed replacement' } }],
    caller: { openId: kind === 'revision' ? 'ou_v3_owner' : 'ou_v3_other', origin: 'human' },
    resolveNewBotSnapshot: () => { throw new Error('both authorized snapshots already exist'); } });
}


// Additional behavioral cuts; old assertions above remain byte-identical.
type StartupCut = 'control' | 'cancel' | 'signal' | 'revision' | 'proposal';
type CapacityGrant = Parameters<ExecutionCapacityPort['bind']>[0];
type LeaseAcquisition = Parameters<ExecutionCapacityPort['bind']>[1];
let bindDelivery: ((grant: CapacityGrant, acquisition: LeaseAcquisition) => Promise<void> | void) | undefined;
beforeEach(() => { bindDelivery = undefined; });
function startupCut(kind: StartupCut) {
  if (kind === 'control') return undefined;
  if (kind === 'signal') {
    // A real process-local signal is the input, not a synthesized journal event.
    expect(events().some(e => e.type === 'runCancelRequested')).toBe(false);
    control.abort('post-ack raw AbortSignal');
    expect(events().some(e => e.type === 'runCancelRequested')).toBe(false);
    return { kind: 'signal', aborted: control.signal.aborted };
  }
  const decision = cut(kind);
  if (kind === 'revision') expect(decision).toMatchObject({ kind: 'applied', revision: 2 });
  if (kind === 'proposal') expect(decision).toMatchObject({ kind: 'proposed', revision: 2 });
  return decision;
}
function captureStartup(label: string, prepared: ExecutionCapacityPreparation, extra: Record<string, unknown> = {}) {
  captureLabel = label;
  const dir = evidenceDir(label); if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const copiedLedgers: Record<string, unknown> = {}, files: Record<string, unknown> = {};
  // New collector only. A receiving process can commit cancellation while the
  // parent copies its WAL; preserve every rejected copy, accept only a stable
  // main+WAL pair, and read that exact owned pair with WAL-aware readonly SQL.
  for (const [app, sqliteDir] of [[A, store.sessionStoreSqliteDir(A, dataDir)], [B, receiver.sqliteDir]]) {
    let stable = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      const dest = join(dir, app, `snapshot-${attempt}`); mkdirSync(dest, { recursive: true });
      const sampled: Record<string, Buffer> = {};
      for (const suffix of ['', '-wal']) {
        const source = join(sqliteDir, 'sessions.db') + suffix;
        if (existsSync(source)) sampled[suffix] = readFileSync(source);
      }
      for (const [suffix, bytes] of Object.entries(sampled)) {
        const copy = join(dest, 'sessions.db') + suffix; writeFileSync(copy, bytes);
        expect(hash(readFileSync(copy))).toBe(hash(bytes));
      }
      const drift: string[] = [];
      for (const suffix of ['', '-wal']) {
        const source = join(sqliteDir, 'sessions.db') + suffix;
        if (Boolean(sampled[suffix]) !== existsSync(source)
          || sampled[suffix] && hash(readFileSync(source)) !== hash(sampled[suffix])) drift.push(suffix);
      }
      writeFileSync(join(dest, 'copy-receipt.json'), JSON.stringify({ app, attempt, stable: drift.length === 0, drift,
        files: Object.fromEntries(Object.entries(sampled).map(([suffix, bytes]) => ['sessions.db' + suffix, { sha256: hash(bytes), bytes: bytes.length }])) }, null, 2));
      if (drift.length > 0) continue;
      const db = openDatabaseSyncOrThrow(join(dest, 'sessions.db'), { readOnly: true });
      try { copiedLedgers[app] = sqlState(db); } finally { db.close(); }
      for (const [suffix, bytes] of Object.entries(sampled)) files[`${app}/snapshot-${attempt}/sessions.db${suffix}`] = { sha256: hash(bytes), bytes: bytes.length };
      stable = true; break;
    }
    if (!stable) throw new Error(`new fixture collector could not obtain a stable main/WAL pair for ${app}`);
  }
  const binding = { runId: prepared.subject.runId!, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
  const backendPath = join(binding.attemptDir, 'native-capacity-external-lease.json'), settlementPath = join(binding.attemptDir, 'execution-capacity-settlement.json');
  const journalPath = join(runDir, 'journal.ndjson'); copyFileSync(journalPath, join(dir, 'journal.ndjson'));
  for (const path of [join(binding.attemptDir, 'execution-capacity-request.json'), backendPath, settlementPath, join(binding.attemptDir, '.worker-fence.json'), join(binding.attemptDir, 'v3-native-worker.ndjson')]) {
    if (existsSync(path)) copyFileSync(path, join(dir, basename(path)));
  }
  writeFileSync(join(dir, 'observed.json'), JSON.stringify({ label, runtime: process.version, receiverRuntime: receiver.runtime,
    fixtureReady: true, ordinary, prepared, acquired, nativeStarts, timeline, journal: events(), files,
    ledgerA: copiedLedgers[A], ledgerB: copiedLedgers[B], exactBinding: binding,
    externalLease: existsSync(backendPath) ? JSON.parse(readFileSync(backendPath, 'utf8')) : undefined,
    settlement: existsSync(settlementPath) ? JSON.parse(readFileSync(settlementPath, 'utf8')) : undefined,
    oldReceiverRow: (copiedLedgers[B] as any)?.records[prepared.subject.subjectId],
    workerFence: existsSync(join(binding.attemptDir, '.worker-fence.json')) ? JSON.parse(readFileSync(join(binding.attemptDir, '.worker-fence.json'), 'utf8')) : undefined,
    ...extra }, null, 2));
}
async function observedRuntime() {
  return await Promise.race([running!.then(outcome => ({ outcome }), error => ({ error: String(error) })), sleep(1).then(() => ({ pending: true }))]);
}


import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import type { WorkerHandle } from '../src/workflows/shared/worker-process.js';
let dispatchDelivery: ((grant: CapacityGrant, phase: 'spawn' | 'init' | 'input') => Promise<void> | void) | undefined;
let nativeChildren: Array<{ child: ChildProcess; request: RunNodeRequest; sent: any[]; stdout: string; stderr: string; birth?: string; end?: { code: number | null; signal: NodeJS.Signals | null }; exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }>;
beforeEach(() => { dispatchDelivery = undefined; nativeChildren = []; });
function realPoolRunNode(request: RunNodeRequest): Promise<RunNodeResult> {
  const pool = createEphemeralPool({ executionCapacity: capacity, workerPath: join(process.cwd(), 'test/helpers/execution-capacity-v3-startup-worker.ts'),
    quiesceMs: 1, cancelGraceMs: 1000, manifestPollMs: 10, manifestSettleMs: 10,
    resolveLarkAppSecret: () => 'owned-synthetic-worker-secret', resolveBot: app => getBot(app).config,
    factory: { spawn(opts) {
      // ts-runner resolves the Node loader from cwd; this external fixture runs
      // in the owned source root, while the real pool's requested cwd stays in init.
      const worker = spawnTsScript(opts.workerPath, [], { cwd: process.cwd(), env: opts.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      const row: typeof nativeChildren[number] = { child: worker, request, sent: [], stdout: '', stderr: '',
        birth: worker.pid ? readProcessStartIdentity(worker.pid) : undefined,
        exit: new Promise((resolve, reject) => { worker.once('error', reject); worker.once('close', (code, signal) => { row.end = { code, signal }; resolve(row.end); }); }) };
      nativeChildren.push(row); timeline.push(`physical-spawn:${request.attemptId}:${worker.pid}`);
      worker.stdout!.on('data', b => row.stdout += String(b)); worker.stderr!.on('data', b => row.stderr += String(b));
      return { send(message) { row.sent.push(structuredClone(message)); worker.send(message as any); },
        on(event: any, callback: any) { worker.on(event, callback); },
        kill(signal) { if (worker.exitCode === null && worker.signalCode === null) worker.kill(signal); },
        get pid() { return worker.pid; }, get stdout() { return worker.stdout; }, get stderr() { return worker.stderr; } } as WorkerHandle;
    } },
  });
  return pool.runNode(request);
}
function nativeChildProjection() {
  return nativeChildren.map(w => {
    const path = join(w.request.attemptDir, 'v3-native-worker.ndjson');
    return { pid: w.child.pid, birth: w.birth, spawnargs: w.child.spawnargs, attemptId: w.request.attemptId,
      attemptDir: w.request.attemptDir, sent: w.sent, end: w.end, stdout: w.stdout, stderr: w.stderr,
      trace: existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [] };
  });
}
async function drainStartupFixtureChildren() {
  if (!nativeChildren?.length) return;
  for (const row of nativeChildren) {
    let end = await Promise.race([row.exit, sleep(5000).then(() => undefined)]);
    if (!end) { row.child.kill('SIGKILL'); end = await row.exit; throw new Error('owned startup worker did not join naturally'); }
  }
  const dir = evidenceDir(captureLabel || runId); if (!dir) return;
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'native-workers-after-join.json'), JSON.stringify(nativeChildProjection(), null, 2));
  for (const row of nativeChildren) {
    const path = join(row.request.attemptDir, 'v3-native-worker.ndjson');
    if (existsSync(path)) copyFileSync(path, join(dir, `${row.child.pid}-v3-native-worker.ndjson`));
  }
}
function originalPreparation(grant: CapacityGrant): ExecutionCapacityPreparation {
  const [kind, receiverBot, id, attemptId, attemptDir] = JSON.parse(grant.subjectId);
  expect(kind).toBe('v3_attempt'); expect(receiverBot).toBe(grant.receiverBot); expect(id).toBe(runId);
  const prepared = readExecutionCapacityPreparation({ runId: id, attemptId, attemptDir });
  if (!prepared) throw new Error('acknowledged native grant has no immutable source preparation');
  expect(prepared.requestId).toBe(grant.requestId); return prepared;
}




let fixtureDagFactory: ((id: string) => ReturnType<typeof validateDag>) | undefined;
beforeEach(() => { fixtureDagFactory = undefined; });
function startupLoop(id: string) {
  return validateDag({ runId: id, nodes: [{ id: 'fix', type: 'loop', bot: 'A', depends: [], inputs: [], maxIterations: 2,
    body: { nodes: [{ id: 'verify', type: 'goal', goal: 'original loop goal', depends: [], inputs: [],
      resultSchema: { type: 'object', properties: { passed: { type: 'boolean' } }, required: ['passed'] } }] },
    exit: { node: 'verify', when: { path: 'result.passed', equals: true } }, output: { from: 'verify' } },
    { id: 'after', type: 'goal', bot: 'B', goal: 'retained downstream goal', depends: ['fix'], inputs: [] }] });
}
function loopStartupCut(kind: 'control' | 'cancel' | 'signal' | 'remove' | 'proposal' | 'reassign-refused') {
  if (kind === 'control' || kind === 'cancel' || kind === 'signal') return startupCut(kind);
  const journalHash = hash(readFileSync(join(runDir, 'journal.ndjson')));
  const decision = applyV3RunEdit({ baseDir: dataDir, runId, baseRevision: 1,
    patch: kind === 'remove' ? [{ op: 'removeNode', nodeId: 'fix' }, { op: 'setDepends', nodeId: 'after', depends: [] }]
      : kind === 'proposal' ? [{ op: 'updateNode', nodeId: 'fix', set: { maxIterations: 1 } }]
      : [{ op: 'reassign', nodeId: 'fix', bot: 'B' }],
    caller: { openId: kind === 'proposal' ? 'ou_v3_other' : 'ou_v3_owner', origin: 'human' },
    resolveNewBotSnapshot: () => { throw new Error('both original frozen receiver snapshots exist'); } });
  expect(decision).toMatchObject({ kind: kind === 'remove' ? 'applied' : kind === 'proposal' ? 'proposed' : 'invalid' });
  if (kind === 'reassign-refused') expect(hash(readFileSync(join(runDir, 'journal.ndjson')))).toBe(journalHash);
  return decision;
}


import type { AttemptLeaseProvider } from '../src/workflows/v3/runtime-host-contract.js';
let rehydrateDelivery: ((prepared: ExecutionCapacityPreparation, grant: CapacityGrant, signal: AbortSignal | undefined, provider: AttemptLeaseProvider, targets: Map<string, ExecutionCapacityPort>) => Promise<CapacityGrant>) | undefined;
beforeEach(() => { rehydrateDelivery = undefined; });
async function restartReceiverForRestore(expected: CapacityGrant): Promise<ExecutionCapacityPort> {
  const retired = child!, output = childOutput, exit = childExit!;
  observerB!.close(); observerB = undefined;
  retired.send({ kind: 'stop' });
  const end = await Promise.race([exit, sleep(30_000).then(() => undefined)]);
  if (!end) { retired.kill('SIGKILL'); await exit; throw new Error('owned receiving process restart did not join'); }
  const dir = evidenceDir(`${runId}-receiver-retired`)!;
  if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'receiver-process.json'), JSON.stringify({ ...end, pid: retired.pid, spawnargs: retired.spawnargs, ...output }, null, 2)); }
  expect(end).toEqual({ code: 0, signal: null });
  return await setupReceiver(false, false, expected);
}
/** Prefix reconstructed only by real reserve/create/provider acquisition. This
 * is the existing planned-orphan adapter contract, not a claim that this exact
 * no-dispatch prefix was reproduced by crashing the production scheduler. */
function enableRealRestorePrefix(onOriginal: (grant: CapacityGrant, acquisition: LeaseAcquisition) => void) {
  rehydrateDelivery = async (prepared, grant, signal, provider, targets) => {
    rehydrateDelivery = undefined;
    expect(grant.receiverBot).toBe(B);
    await targets.get(B)!.createIntent(grant);
    const binding = { runId, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
    const acquisition = provider.acquire(binding);
    onOriginal(grant, acquisition);
    expect(events().filter(e => e.type === 'nodeDispatched' && e.attemptId === binding.attemptId)).toEqual([]);
    const fresh = await restartReceiverForRestore(grant); targets.set(B, fresh);
    const restored = await fresh.reserve(prepared, signal); // real signed native ACK; never synthesize restoredLease
    expect(restored).toMatchObject({ receiverBot: grant.receiverBot, subjectId: grant.subjectId, requestId: grant.requestId, token: grant.token, ownerEpoch: grant.ownerEpoch, restoredLease: acquisition });
    return restored;
  };
}
function observeOriginalLeaseFinalizers(provider: AttemptLeaseProvider) {
  const calls: AttemptLeaseBinding[] = [];
  const drain = provider.drainExternallyOwned.bind(provider);
  vi.spyOn(provider, 'drainExternallyOwned').mockImplementation(binding => {
    const result = drain(binding);
    if (result.status !== 'closed') return result;
    return { status: 'closed' as const, finalizeAfterProof: () => {
      calls.push(structuredClone(binding));
      result.finalizeAfterProof(); // observe the real external port, never replace it
    } };
  });
  return calls;
}

describe('restored original lease after fresh native receiver acknowledgement', () => {
  for (const kind of ['control', 'cancel', 'signal', 'revision', 'proposal'] as const) {
    it(`PA-V3-RESTORE-ACK-${kind}: an existing original lease is reused or settled by original proof, never an absent-lease rollback`, async () => {
      let release!: () => void, hit = false, original!: CapacityGrant, acquisition!: LeaseAcquisition, restored!: CapacityGrant, prepared!: ExecutionCapacityPreparation;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      enableRealRestorePrefix((g, a) => { original = g; acquisition = a; });
      reserveDelivery = async (p, g) => { if (!g.restoredLease) return; prepared = p; restored = g; hit = true; timeline.push(`native-restored-bind-ack:${g.token}`); await barrier; };
      let binding: AttemptLeaseBinding | undefined;
      try {
        const { runNode, provider } = await fixture(`pa-restore-${kind}`, ['A'], { hold: false, swapReceivers: true });
        const finalized = observeOriginalLeaseFinalizers(provider);
        await ready(() => hit, 'fresh receiving process actually restores present original lease');
        binding = { runId, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
        const oldHash = hash(readFileSync(join(binding.attemptDir, 'execution-capacity-request.json')));
        expect(restored.restoredLease).toEqual(acquisition); expect(acquired).toEqual([binding]); expect(runNode).not.toHaveBeenCalled();
        expect(provider.lookup!(binding)).toEqual({ status: 'present', acquisition });
        expect(sqlState(observerB!)!.records[prepared.subject.subjectId]).toMatchObject({ token: original.token, ownerEpoch: original.ownerEpoch, launchStage: 'bound', spawnAttempted: false });
        const decision = startupCut(kind);
        captureStartup(`PA-V3-RESTORE-ACK-${kind}-held`, prepared, { prepared, original, restored, acquisition, decision, prefixScope: 'real adapter planned-orphan prefix; scheduler crash reachability not claimed' });
        release();
        if (kind === 'control') {
          await ready(() => executions.some(e => e.request.attemptId === binding!.attemptId), 'finishable original execution after restored bind ACK');
        }
        // Keep the original quiet window after readiness to catch a late
        // duplicate execution before the exact-count assertions.
        await sleep(1000);
        const observed = await observedRuntime();
        captureStartup(`PA-V3-RESTORE-ACK-${kind}`, prepared, { prepared, original, restored, acquisition, decision, observed,
          requests: runNode.mock.calls.map(([r]) => ({ attemptId: r.attemptId, receiver: r.botSnapshot.larkAppId })) });
        expect(hash(readFileSync(join(binding.attemptDir, 'execution-capacity-request.json')))).toBe(oldHash);
        expect(acquired.filter(b => b.attemptId === binding!.attemptId)).toHaveLength(1);
        if (kind === 'control') {
          expect(runNode.mock.calls.filter(([r]) => r.attemptId === binding!.attemptId), 'a real restored bound lease must not be re-created as a planned intent').toHaveLength(1);
          await finishSuccess();
        } else {
          expect(runNode.mock.calls.filter(([r]) => r.attemptId === binding!.attemptId)).toEqual([]);
          expect(existsSync(join(binding.attemptDir, 'native-capacity-external-lease.json')),
            'no-dispatch original lease tombstone must not be finalized').toBe(true);
          expect(JSON.parse(readFileSync(join(binding.attemptDir, 'native-capacity-external-lease.json'), 'utf8')).closed,
            'original present lease must use exact close/settlement, not silent failUnexecuted absence refusal').toBe(true);
          // exact-token-retention: no native journal open/close exists here.
          // Original token clearing expectations are archived with the raw FAIL.
          const retained = sqlState(observerB!)!.records[prepared.subject.subjectId];
          expect(retained.token).toBe(original.token);
          expect(retained.ownerEpoch).toBe(original.ownerEpoch);
          if (retained.stopProof) expect(retained.stopProof).toContain(original.ownerEpoch);
          expect(retained.terminalProof).toBeUndefined();
          expect(finalized.filter(b => b.attemptId === binding!.attemptId)).toEqual([]);
          expect(existsSync(join(binding.attemptDir, 'execution-capacity-settlement.json'))).toBe(false);
          expect(events().filter(e => 'attemptId' in e && e.attemptId === binding!.attemptId &&
            ['nodeDispatched', 'nodeWorkerFenceArmed', 'nodeAttemptDrained', 'nodeSucceeded', 'nodeFailed'].includes(e.type))).toEqual([]);
        }
      } finally {
        release?.();
        // Test-only external ownership cleanup; never counted as product proof.
        if (binding && existsSync(join(binding.attemptDir, 'native-capacity-external-lease.json'))) closeNativeExternalLease(binding);
      }
    });
  }
});

describe('restored no-dispatch original lease fail-closed conservation', () => {
  for (const kind of ['cancel', 'signal', 'revision', 'proposal'] as const) {
    it(`PA-V3-RESTORE-NOOPEN-${kind}: exact closed lease and quota remain until a real journal close qualifies settlement`, async () => {
      let release!: () => void, original!: CapacityGrant, acquisition!: LeaseAcquisition;
      let prepared!: ExecutionCapacityPreparation, hit = false;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      enableRealRestorePrefix((g, a) => { original = g; acquisition = a; });
      reserveDelivery = async (p, g) => { if (!g.restoredLease) return; prepared = p; hit = true; await barrier; };
      let binding: AttemptLeaseBinding | undefined;
      try {
        const { runNode, provider } = await fixture(`pa-restore-noopen-${kind}`, ['A'], { hold: false, swapReceivers: true });
        const finalized = observeOriginalLeaseFinalizers(provider);
        await ready(() => hit, 'real receiver no-open restored lease');
        binding = { runId, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
        const oldFile = join(binding.attemptDir, 'execution-capacity-request.json'), oldHash = hash(readFileSync(oldFile));
        const cleanup = vi.spyOn(provider, 'cleanupSettled');
        const absent = vi.spyOn(capacity, 'failUnexecuted');
        expect(events().filter(e => e.type === 'nodeDispatched' && e.attemptId === binding!.attemptId)).toEqual([]);
        const decision = startupCut(kind); release(); await sleep(1000);
        captureStartup(`PA-V3-RESTORE-NOOPEN-${kind}`, prepared,
          { original, acquisition, decision, observed: await observedRuntime(), cleanupCalls: cleanup.mock.calls });
        const row = sqlState(observerB!)!.records[prepared.subject.subjectId];
        const leaseFile = join(binding.attemptDir, 'native-capacity-external-lease.json');
        expect(existsSync(leaseFile), 'unqualified no-open settlement cannot finalize the original tombstone').toBe(true);
        expect(JSON.parse(readFileSync(leaseFile, 'utf8'))).toMatchObject({ binding, acquisition, closed: true });
        expect(row).toMatchObject({ token: original.token, ownerEpoch: original.ownerEpoch,
          inFlight: [{ id: prepared.requestId, state: 'prepared' }] });
        expect(row.terminalProof).toBeUndefined();
        expect(finalized.filter(b => b.attemptId === binding!.attemptId)).toEqual([]);
        expect(hash(readFileSync(oldFile))).toBe(oldHash);
        expect(existsSync(join(binding.attemptDir, 'execution-capacity-settlement.json'))).toBe(false);
        expect(acquired.filter(b => b.attemptId === binding!.attemptId)).toHaveLength(1);
        expect(runNode.mock.calls.filter(([r]) => r.attemptId === binding!.attemptId)).toEqual([]);
        expect(absent.mock.calls.filter(([g]) => g.subjectId === original.subjectId)).toEqual([]);
        expect(cleanup.mock.calls.filter(([b]) => b.attemptId === binding!.attemptId)).toEqual([]);
        expect(events().filter(e => e.type === 'nodeCapacityAdmissionWithdrawn' && e.attemptId === binding!.attemptId)).toHaveLength(1);
        expect(events().filter(e => 'attemptId' in e && e.attemptId === binding!.attemptId && ['nodeDispatched', 'nodeWorkerFenceArmed',
          'nodeAttemptDrained', 'nodeSucceeded', 'nodeFailed'].includes(e.type))).toEqual([]);
      } finally {
        release?.();
        if (binding && existsSync(join(binding.attemptDir, 'native-capacity-external-lease.json'))) closeNativeExternalLease(binding);
      }
    });
  }
});

describe('finalizer observation positive external-port control', () => {
  it('external-port finalizer detector delegates exactly one qualified external finalize call', () => {
    const binding = { runId: 'detector-only', attemptId: 'probe#001/attempts/001',
      attemptDir: join(dataDir, 'detector-only', 'probe#001/attempts/001') };
    const provider = nativeExternalLeaseProvider();
    const acquisition = provider.acquire(binding);
    provider.closeBeforeExecution(binding, acquisition, 'pre_aborted');
    const calls = observeOriginalLeaseFinalizers(provider);
    const closed = provider.drainExternallyOwned(binding);
    expect(closed.status).toBe('closed');
    expect(calls).toEqual([]);
    if (closed.status === 'closed') closed.finalizeAfterProof();
    expect(calls).toEqual([binding]);
    provider.cleanupSettled(binding, acquisition);
  });
});



// Read-only native receiver visibility probe: source-bound receiver output
// observation. Never creates another ledger, fake Session or settlement proof.
async function independentReceiverQuery() {
  const id = `independent-query-${Date.now()}`;
  const receiverChild = child!;
  return await new Promise<any>((resolve, reject) => {
    const onMessage = (m: any) => {
      if (m?.kind !== 'independent-capacity-query-result' || m.id !== id) return;
      clearTimeout(timer); receiverChild.off('message', onMessage); resolve(m);
    };
    const timer = setTimeout(() => {
      receiverChild.off('message', onMessage); reject(new Error('independent native query setup bound'));
    }, 30_000);
    receiverChild.on('message', onMessage);
    receiverChild.send({ kind: 'independent-capacity-query', id });
  });
}



// Per-node scheduling progress: hold delivery of a real committed ACK,
// without replacing capacity, the journal, or the scheduler's decision logic.


// F01 receiver classification is exact and durable; no accounting or execution action.
describe('durable reconciliation mark contract', () => {
  for (const check of ['exact-idempotent', 'wrong-identity'] as const) {
    it(`RECONCILIATION-${check}: original receipt classification cannot release or mutate another generation`, async () => {
      let release!: () => void, hit = false, original!: CapacityGrant, acquisition!: LeaseAcquisition;
      let prepared!: ExecutionCapacityPreparation;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      enableRealRestorePrefix((g, a) => { original = g; acquisition = a; });
      reserveDelivery = async (p, grant) => { if (grant.restoredLease) { prepared = p; hit = true; await barrier; } };
      let binding: AttemptLeaseBinding | undefined;
      try {
        const { runNode, provider } = await fixture(`f01-${check}`, ['A'], { hold: false, swapReceivers: true });
        const finalized = observeOriginalLeaseFinalizers(provider);
        await ready(() => hit, 'F01 original restored lease');
        binding = { runId, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
        provider.closeBeforeExecution(binding, acquisition, 'pre_aborted');
        const raw = () => observerB!.prepare('SELECT value FROM executing_session_capacity WHERE id=1').get() as { value: string };
        const before = raw().value;
        const reason = 'restored_no_dispatch_requires_reconciliation';
        if (check === 'wrong-identity') {
          await expect(capacity.reconciliationRequired!({ ...original, token: 'wrong-token' }, reason)).rejects.toThrow(/token|reservation/);
          expect(raw().value).toBe(before);
          await expect(capacity.reconciliationRequired!({ ...original, ownerEpoch: 'wrong-epoch' }, reason)).rejects.toThrow(/epoch|reservation/);
          expect(raw().value).toBe(before);
        }
        await capacity.reconciliationRequired!(original, reason);
        const once = raw().value;
        expect(JSON.parse(once).records[original.subjectId]).toMatchObject({ token: original.token,
          ownerEpoch: original.ownerEpoch, phase: 'reconciliation_required', reason });
        await capacity.reconciliationRequired!(original, reason);
        await capacity.reconciliationRequired!(original, reason);
        expect(raw().value, 'same token/epoch replay must be a durable no-op').toBe(once);
        const persisted = await independentReceiverQuery();
        expect(persisted.snapshot.find((row: any) => row.subject.subjectId === original.subjectId)).toMatchObject({
          token: original.token, phase: 'reconciliation_required', heldReason: reason });
        startupCut('cancel'); release(); await sleep(300);
        captureStartup(`RECONCILIATION-${check}`, prepared, { original, acquisition, once, after: raw().value, finalizeCalls: finalized });
        expect(sqlState(observerB!)!.records[original.subjectId]).toMatchObject({ token: original.token, ownerEpoch: original.ownerEpoch,
          inFlight: [{ id: prepared.requestId, state: 'prepared' }] });
        expect(runNode.mock.calls.filter(([r]) => r.attemptId === binding!.attemptId)).toEqual([]);
        expect(finalized.filter(b => b.attemptId === binding!.attemptId)).toEqual([]);
        expect(events().filter(e => 'attemptId' in e && e.attemptId === binding!.attemptId &&
          ['nodeDispatched','nodeWorkerFenceArmed','nodeAttemptDrained','nodeSucceeded','nodeFailed'].includes(e.type))).toEqual([]);
      } finally { release?.(); if (binding) closeNativeExternalLease(binding); }
    });
  }
});
