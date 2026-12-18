import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { closeNativeExternalLease, nativeExternalLeaseProvider, nativeReceiverFetch, NATIVE_RECEIVER_BOOT_ID } from './helpers/execution-capacity-v3-native-receiver.js';
import type { BotSnapshot, RunNodeRequest, RunNodeResult } from '../src/workflows/v3/contract.js';
import type { ExecutionCapacityPort, ExecutionCapacityPreparation, AttemptLeaseBinding } from '../src/workflows/v3/runtime-host-contract.js';

// Real receiver process boot (native receiver + sqlite) can exceed the default
// unit 30s test timeout on a contended GitHub-hosted runner. The setup ready-IPC
// bound is 60s; give the outer test room without changing strict semantic race
// windows or explicit per-it timeouts (e.g. 5s/20s).
vi.setConfig({ testTimeout: 120_000 });
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});
import { registerBot } from '../src/bot-registry.js';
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
import { materialize } from '../src/workflows/v3/state.js';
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
let receiver: { port: number; dataDir: string; sqliteDir: string; runtime: string; processId: number };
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
async function ready(predicate: () => boolean, why: string, bound = 5000) {
  const end = Date.now() + bound;
  while (!predicate() && Date.now() < end) await sleep(10);
  if (!predicate()) throw new Error(`fixture setup did not reach ${why}`);
}
// Negative-only observation window after the positive fact is already observed.
// The journal/admission scheduler wakes on a ~250ms poll; watch two beats so a
// forbidden dispatch/lease that lands just after the positive event is seen.
// This window only watches for an unwanted event, so a slow scheduler cannot
// turn it into the positive-timeout failure this change removes.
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
async function setupReceiver(disabled: boolean) {
  const receiverData = join(dataDir, 'receiver-B'); mkdirSync(receiverData, { recursive: true });
  const out = evidenceDir(`${runId}-receiver-B`) ?? join(dataDir, 'receiver-evidence');
  childOutput = { stdout: '', stderr: '' };
  child = spawnTsScript(join(process.cwd(), 'test/helpers/execution-capacity-v3-native-receiver.ts'), ['--receiver-server', B, dataDir, out],
    { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: receiverData, CAPACITY_DISABLED: disabled ? '1' : '0' },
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
  expect(sqlState(observerB)).toBeUndefined(); // native receiving B has no held quota
  const remote = createRemoteExecutionCapacityPort({ daemon: { larkAppId: B, ipcPort: receiver.port,
    bootInstanceId: NATIVE_RECEIVER_BOOT_ID, executionCapacityIpcProtocol: 'v1' }, secret: 'native-capacity-synthetic-ipc-secret', fetchImpl: nativeReceiverFetch(child!) });
  if (!disabled) await remote.validateReceiver!(B); // real signing/native handler; only port network is mocked
  return remote;
}
beforeEach(() => {
  vi.useRealTimers(); dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'v3-dag-'))); oldConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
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
async function fixture(id: string, nodeIds: Array<'A' | 'B'>, opts: { hold?: boolean; disabled?: boolean; gateB?: true } = {}) {
  runId = id; runDir = join(dataDir, id); mkdirSync(runDir, { recursive: true });
  const disabled = opts.disabled === true;
  for (const app of [A, B]) registerBot({ larkAppId: app, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: !disabled, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(A);
  const provider = nativeExternalLeaseProvider(binding => { acquired.push(structuredClone(binding)); timeline.push(`lease:${binding.attemptId}`); });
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
  const remote = await setupReceiver(disabled); capacity = routeExecutionCapacityPorts(new Map([[A, local], [B, remote]]));
  const dag = validateDag({ runId: id, nodes: nodeIds.map(node => ({ id: node, bot: node, type: 'goal', goal: `original goal ${node}`, depends: [], inputs: [], ...(opts.gateB && node === 'B' ? { humanGate: { prompt: 'approve independent B' } } : {}) })) });
  const snapshots = new Map<string, BotSnapshot>([[ 'A', { larkAppId: A, cliId: 'codex', workingDir: dataDir } ], [ 'B', { larkAppId: B, cliId: 'codex', workingDir: dataDir } ]]);
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify(dag));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(snapshots)));
  const chatBinding = { larkAppId: A, chatId: 'oc_v3_run', ownerOpenId: 'ou_v3_owner' };
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId: id, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(),
    chatBinding, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  expect(loadAuthorizedV3Run(runDir).dag.runId).toBe(id);
  const runNode = vi.fn(async (request: RunNodeRequest): Promise<RunNodeResult> => {
    timeline.push(`run:${request.attemptId}`);
    if (request.executionCapacityGrant) {
      await capacity.beforeDispatch(request.executionCapacityGrant, 'spawn');
      await capacity.beforeDispatch(request.executionCapacityGrant, 'init');
      await capacity.beforeDispatch(request.executionCapacityGrant, 'input');
      capacity.nativeAccepted(request.executionCapacityGrant);
    }
    nativeStarts.push(request.node.id);
    const content = `original output ${request.node.id}`;
    writeFileSync(join(request.outputDir, 'out.md'), content);
    writeFileSync(request.env.BOTMUX_GOAL_MANIFEST_PATH, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'fixture external result',
      files: [{ name: 'out', path: 'out.md', kind: 'markdown', bytes: Buffer.byteLength(content), sha256: hash(content), mime: 'text/markdown' }] }));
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
  }, { baseDir: dataDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots, globalConcurrency: 2, perBotConcurrency: 1, perCliConcurrency: 2,
    chatBinding, cancelSignal: control.signal, ...(opts.gateB ? { gateMode: 'suspend' as const } : {}) });
  void running.catch(() => {});
  return { runNode, dag, snapshots };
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
describe('v3 pending admission through native DAG/journal and two receiver SQLite authorities', () => {
  it('V3-DAG-FREE-CONTROL: the same receiving B is enabled, free and dispatches through signed IPC', async () => {
    await fixture('v3-free-B', ['B']);
    await ready(() => nativeStarts.includes('B'), 'ordinary enabled free B dispatch');
    expect(nativeStarts).toEqual(['B']); expect(acquired.map(b => b.attemptId)).toEqual(['B#001/attempts/001']);
    expect(events().filter(e => e.type === 'nodeDispatched' && e.nodeId === 'B')).toHaveLength(1);
    await finishSuccess(); capture('V3-DAG-FREE-CONTROL');
  });
  it('V3-DAG-A-FULL-B-FREE: one durable capacity wait cannot block an independent free B in the SAME workflow', async () => {
    await fixture('v3-same-dag', ['A', 'B']); await durableAWait();
    // The scheduler notices journal/queue progress on a ~250ms poll cadence; a
    // one-shot 500ms sleep is only two beats and reds under full-suite load.
    // Wait for the positive fact (B actually dispatched) instead of a wall clock.
    await ready(() => nativeStarts.includes('B'), 'independent free B dispatch while A remains capacity-blocked');
    // Keep the post-positive negative observation window: a late forbidden A
    // dispatch on a later poll beat must still fail this case.
    await sleep(NEGATIVE_OBSERVE_MS);
    capture('V3-DAG-A-FULL-B-FREE', { readiness: 'nativeStarts includes B', boundMs: 5000, negativeObserveMs: NEGATIVE_OBSERVE_MS });
    expect(nativeStarts, 'real ready B must dispatch while A has zero attempt lease/worker').toEqual(['B']);
    expect(acquired.filter(b => b.attemptId.startsWith('A#'))).toEqual([]);
    expect(acquired.filter(b => b.attemptId.startsWith('B#'))).toHaveLength(1);
    // Negative invariant re-checked after B moved: A is still durably queued with
    // no token, and the unrelated ordinary holder was never released.
    expect(aRow()?.phase).toBe('waiting_for_capacity');
    expect(aRow()?.token).toBeUndefined();
    expect(sqlState(observerA!)!.records[ordinary!.id].token).toBe(ordinary!.token);
  });
  it('V3-DAG-JOURNAL-CANCEL: a durable journal cut must cancel pending admission without releasing the unrelated ordinary holder', async () => {
    await fixture('v3-journal-cancel', ['A', 'B']); await durableAWait();
    const holder = { ...ordinary! };
    appendEventDurable(join(runDir, 'journal.ndjson'), { type: 'runCancelRequested', cancelRequestId: 'v3-durable-cancel', by: 'ou_v3_controller' });
    // Cancellation traverses the 250ms journal wake poll, the pending-capacity
    // withdrawal (durable prepare number + ledger write) and a second tick
    // before runCancelled is appended. Under full-suite load that chain can
    // exceed 500ms (CI run 49084209667 / job 150987140663 observed
    // 'cancelling' at the fixed 500ms mark); poll for the terminal state.
    await ready(() => materialize(events()).runStatus === 'cancelled' && aRow()?.phase === 'cancelled',
      'durable journal cancel reaches terminal cancelled and withdraws the pending row');
    // Negative window: the unrelated ordinary holder must survive a later tick.
    await sleep(NEGATIVE_OBSERVE_MS);
    capture('V3-DAG-JOURNAL-CANCEL', { readiness: 'runStatus cancelled + row cancelled', boundMs: 5000, negativeObserveMs: NEGATIVE_OBSERVE_MS });
    expect(materialize(events()).runStatus, 'scheduler must consume journal controls while capacity reserve is unresolved').toBe('cancelled');
    expect(aRow().phase).toBe('cancelled'); expect(aRow().token).toBeUndefined();
    expect(sqlState(observerA!)!.records[holder.id].token).toBe(holder.token);
    expect(acquired.filter(b => b.attemptId.startsWith('A#'))).toEqual([]);
  });
  it('V3-DAG-JOURNAL-GATE: a durable gate resolution progresses free B while A remains queued', async () => {
    await fixture('v3-gate-while-A-waits', ['A', 'B'], { gateB: true });
    await durableAWait();
    await ready(() => events().some(event => event.type === 'gateDispatched' && event.nodeId === 'B'), 'B gate journal');
    const gate = events().find(event => event.type === 'gateDispatched' && event.nodeId === 'B') as Extract<ReturnType<typeof events>[number], { type: 'gateDispatched' }>;
    appendEventDurable(join(runDir, 'journal.ndjson'), { type: 'gateResolved', nodeId: 'B', instanceId: gate.instanceId,
      waitId: gate.waitId, resolution: 'approved', by: 'ou_v3_owner' });
    // Gate resolution is another journal-control wake through the same ~250ms
    // poll; wait for the real dispatch instead of a fixed 500ms observation.
    await ready(() => nativeStarts.includes('B'), 'gate resolution wakes the scheduler and dispatches free B');
    // Negative window: A must not start on a later poll beat after B.
    await sleep(NEGATIVE_OBSERVE_MS);
    capture('V3-DAG-JOURNAL-GATE', { readiness: 'nativeStarts includes B', boundMs: 5000, negativeObserveMs: NEGATIVE_OBSERVE_MS });
    expect(nativeStarts, 'ordinary journal controls must wake the scheduler, not only cancellation/revision').toEqual(['B']);
    expect(aRow().phase).toBe('waiting_for_capacity'); expect(acquired.filter(binding => binding.attemptId.startsWith('A#'))).toEqual([]);
  });
  it('V3-DAG-GRANT-CONTROL: A resumes the exact durable run/node/attempt/input and acquires only one lease', async () => {
    const { runNode } = await fixture('v3-exact-grant', ['A']); const p = await durableAWait();
    releaseOrdinary(); await ready(() => nativeStarts.includes('A'), 'A exact driver grant delivery');
    const request = runNode.mock.calls[0][0];
    expect(request).toMatchObject({ runId, attemptId: p.subject.attemptId, node: { id: 'A' }, attemptDir: p.subject.attemptDir,
      executionCapacityGrant: { receiverBot: A, subjectId: p.subject.subjectId, requestId: p.requestId } });
    expect(acquired).toHaveLength(1); expect(nativeStarts).toEqual(['A']);
    expect(aRow().inFlight[0]).toMatchObject({ id: p.requestId, payload: { content: p.input } });
    expect(events().filter(e => e.type === 'nodeDispatched' && e.nodeId === 'A')).toHaveLength(1);
    await finishSuccess(); capture('V3-DAG-EXACT-GRANT-CONTROL');
    expect(aRow().history[0].id).toBe(p.requestId); expect(aRow().token).toBeUndefined();
  });
  it('V3-DAG-LATE-GRANT-CANCEL: a cancellation winning before grant converges without lease/native start or duplicate dispatch', async () => {
    await fixture('v3-late-grant-cancel', ['A']); const p = await durableAWait();
    appendEventDurable(join(runDir, 'journal.ndjson'), { type: 'runCancelRequested', cancelRequestId: 'v3-late-cut', by: 'ou_v3_controller' });
    releaseOrdinary();
    const observedOutcome = await running!.then(outcome => ({ outcome }), error => ({ error: String(error) }));
    capture('V3-DAG-LATE-GRANT-CANCEL', { observedOutcome });
    expect(acquired).toEqual([]); expect(nativeStarts).toEqual([]); expect(events().filter(e => e.type === 'nodeDispatched')).toEqual([]);
    expect(sqlState(observerA!)!.records[p.subject.subjectId].token).toBeUndefined();
    expect(observedOutcome, 'a grant must re-tick current cancellation, not throw the stale no-progress guard').toMatchObject({ outcome: { reason: 'terminal', runStatus: 'cancelled' } });
  });
  it('V3-DAG-SIGNAL-CANCEL-CONTROL: cancellation signal withdraws the real waiting driver with no lease or worker', async () => {
    await fixture('v3-signal-cancel', ['A']); const p = await durableAWait();
    control.abort('v3 explicit cancellation');
    expect(await running).toMatchObject({ reason: 'terminal', runStatus: 'cancelled' });
    capture('V3-DAG-SIGNAL-CANCEL-CONTROL');
    expect(aRow()).toMatchObject({ phase: 'cancelled', pending: [], inFlight: [] });
    expect(executionCapacitySubjectDriver(p.subject.subjectId)).toBeUndefined(); expect(acquired).toEqual([]); expect(nativeStarts).toEqual([]);
  });
  it('V3-DAG-REASSIGN-WAIT: a real accepted revision obsoletes waiting A and dispatches the node on free receiver B', async () => {
    const { runNode } = await fixture('v3-reassign-wait', ['A']); const p = await durableAWait();
    const revision = applyV3RunEdit({ baseDir: dataDir, runId, baseRevision: 1,
      patch: [{ op: 'reassign', nodeId: 'A', bot: 'B' }], caller: { openId: 'ou_v3_owner', origin: 'human' },
      resolveNewBotSnapshot: () => { throw new Error('both receivers already have authorized frozen snapshots'); } });
    expect(revision, 'ordinary authenticated run editor must apply the revision, not a fabricated event').toMatchObject({ kind: 'applied', revision: 2 });
    await ready(() => runNode.mock.calls.some(([r]) => r.node.id === 'A' && r.botSnapshot.larkAppId === B),
      'reassigned node dispatch on the free B receiver');
    const requests = runNode.mock.calls.map(([r]) => ({ nodeId: r.node.id, receiverBot: r.botSnapshot.larkAppId, attemptId: r.attemptId }));
    capture('V3-DAG-REASSIGN-WAIT', { revision, requests, boundedObservationMs: 500 });
    expect(requests, 'the obsolete A admission cannot hold the current node on free B').toEqual([
      expect.objectContaining({ nodeId: 'A', receiverBot: B }),
    ]);
    expect(acquired.filter(b => b.attemptId === p.subject.attemptId)).toEqual([]);
    expect(aRow().phase).toBe('cancelled'); expect(executionCapacitySubjectDriver(p.subject.subjectId)).toBeUndefined();
  });
  it('V3-DAG-PROPOSAL-LATE-GRANT: a real pending revision revokes old dispatch authority before a late grant/lease', async () => {
    await fixture('v3-proposal-late-grant', ['A']); const p = await durableAWait();
    const proposal = applyV3RunEdit({ baseDir: dataDir, runId, baseRevision: 1,
      patch: [{ op: 'updateNode', nodeId: 'A', set: { goal: 'proposed replacement goal' } }], caller: { openId: 'ou_v3_other', origin: 'human' },
      resolveNewBotSnapshot: () => { throw new Error('proposal does not add a receiver'); } });
    expect(proposal).toMatchObject({ kind: 'proposed', revision: 2 });
    releaseOrdinary();
    const observedOutcome = await running!.then(outcome => ({ outcome }), error => ({ error: String(error) }));
    capture('V3-DAG-PROPOSAL-LATE-GRANT', { proposal, observedOutcome });
    expect(acquired).toEqual([]); expect(nativeStarts).toEqual([]);
    expect(sqlState(observerA!)!.records[p.subject.subjectId].token).toBeUndefined();
    expect(observedOutcome, 'revocation must suspend at the pending proposal, not throw the stale no-progress guard')
      .toMatchObject({ outcome: { reason: 'awaitingGate', pendingRevision: 2 } });
  });
  it('V3-DAG-DISABLED-CONTROL: mixed ordinary/v3 disabled policy retains legacy synchronous two-lease dispatch ordering', async () => {
    await fixture('v3-disabled-mixed', ['A', 'B'], { disabled: true });
    await ready(() => nativeStarts.length === 2, 'legacy disabled mixed dispatch');
    expect(timeline).toEqual(['lease:A#001/attempts/001', 'lease:B#001/attempts/001', 'run:A#001/attempts/001', 'run:B#001/attempts/001']);
    expect(nativeStarts).toEqual(['A', 'B']); expect(aPrepared()).toBeUndefined();
    expect(Object.values(sqlState(observerA!)!.records).filter((r: any) => r.subject?.kind === 'v3_attempt')).toEqual([]);
    expect(sqlState(observerB!)).toBeUndefined(); await finishSuccess(); capture('V3-DAG-DISABLED-CONTROL');
  });
});
