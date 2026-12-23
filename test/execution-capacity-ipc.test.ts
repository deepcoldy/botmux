import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
const external = vi.hoisted(() => ({ spawn: vi.fn() }));
// Packaging seam only: run the complete source worker with the canonical TS
// bootstrap instead of a compiled dist file. Its IPC and teardown stay real.
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(),
  spawnWorker: (...args: unknown[]) => external.spawn(...args),
}));
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { closeSession, findActiveBySessionId, forkWorker, initWorkerPool, resumeExecutionCapacityQueue, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { createHeadlessSession } from '../src/core/session-manager.js';
import type { DaemonSession } from '../src/core/types.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { readWorkerProcessStart } from '../src/core/session-worker-identity.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { startIpcServer, setIpcAuthSecret, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { generateWorkflowDaemonBootInstanceId, generateWorkflowDaemonIpcNonce, workflowDaemonIpcHeaders, verifyWorkflowDaemonIpcResponse } from '../src/workflows/v3/daemon-ipc-auth.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { appendEventDurable } from '../src/workflows/v3/journal.js';
import type { AttemptLeaseProvider, ExecutionCapacityGrant } from '../src/workflows/v3/runtime-host-contract.js';
const APP = 'capacity_ipc_receiver'; const SOURCE = 'capacity_ipc_source'; const SECRET = 'owned-capacity-ipc-fixture';
const sessions = new Map<string, DaemonSession>();
let originalConfig: string | undefined;
let child: ChildProcess | undefined;
let nativeInit: any;
let workerMessages: unknown[];
let workerLogs: string[];
let exitEvidence: Record<string, unknown>;
function writeExternalCli(): string {
  const file = join(dataDir, 'owned-codex.cjs');
  // Only the external CLI is substituted. Keep it in its startup loading state
  // so no terminal/idle event can release ordinary capacity before teardown.
  writeFileSync(file, `#!/usr/bin/env node\nconst fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('codex-cli 0.154.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(join(dataDir, 'cli-pid'))}, String(process.pid));
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
const banner = '\\x1b[?2004h│ model: loading /model to change │\\n│ directory: loading │\\n› Ask Codex to do anything\\n  ? for shortcuts';
process.stdout.write(banner);
setInterval(() => process.stdout.write('\\x1b[2J\\x1b[H' + banner), 250);
`);
  chmodSync(file, 0o755); return file;
}
let server: IpcServerHandle; let boot: string; let baseDir: string; let closed: boolean;
const acq = { auditKind: 'attemptLease' as const, hostToken: { exactProviderBinding: 'owned-external-provider' } };
let acquisitionPresent: boolean; let acquire: Mock<() => typeof acq>; let finalize: Mock<() => void>;
function preparation(runId = 'ipc-run') {
  const runDir = join(baseDir, runId); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'original native input' }] }));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', { larkAppId: APP, cliId: 'claude-code', workingDir: dataDir }]]))));
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: { larkAppId: SOURCE, chatId: 'oc_origin' }, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  return prepareExecutionCapacityRequest({ receiverBot: APP, runId, attemptId: 'work#001/attempts/001', attemptDir: join(runDir, 'work#001/attempts/001'), input: 'original native input', snapshot: { runDir, chatBinding: { larkAppId: SOURCE, chatId: 'oc_origin' }, attachment: '/fixture/original.png' } });
}
async function request(operation: string, body: unknown, options: { nonce?: string; targetBoot?: string; authenticated?: boolean } = {}) {
  const path = `/__capacity-ipc/v1/${operation}`; const bodyRaw = JSON.stringify(body); const nonce = options.nonce ?? generateWorkflowDaemonIpcNonce();
  const target = { larkAppId: APP, ipcPort: server.port, bootInstanceId: options.targetBoot ?? boot };
  const headers = workflowDaemonIpcHeaders({ secret: SECRET, method: 'POST', pathWithQuery: path, bodyRaw, target, nonce });
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(options.authenticated === false ? {} : headers) }, body: bodyRaw });
  const raw = await response.text();
  if (response.status < 400 || response.headers.has('x-botmux-workflow-ipc-response-signature')) expect(verifyWorkflowDaemonIpcResponse({ secret: SECRET, requestNonce: nonce, method: 'POST', pathWithQuery: path, status: response.status, body: raw, target, signature: response.headers.get('x-botmux-workflow-ipc-response-signature') })).toBe(true);
  return { status: response.status, body: raw ? JSON.parse(raw) : {} };
}
beforeEach(async () => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'capacity-ipc-'))); baseDir = join(dataDir, 'runs'); boot = generateWorkflowDaemonBootInstanceId(); closed = false; acquisitionPresent = false;
  sessions.clear(); child = undefined; nativeInit = undefined; workerMessages = []; workerLogs = []; exitEvidence = {};
  originalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global.json');
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  invalidateGlobalConfigCache();
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', backendType: 'tmux', sandbox: 'off',
    cliPathOverride: writeExternalCli(), executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } });
  external.spawn.mockReset().mockImplementation((options: { env: NodeJS.ProcessEnv }) => {
    const started = spawnLoadedSourceWorker({ cwd: process.cwd(), env: options.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    child = started.child;
    const send = child.send.bind(child);
    child.send = ((message: any, ...args: any[]) => {
      if (message.type === 'init') nativeInit = structuredClone(message);
      return (send as (...values: any[]) => boolean)(message, ...args);
    }) as ChildProcess['send'];
    child.on('message', message => workerMessages.push(message));
    child.stdout?.on('data', data => workerLogs.push(String(data)));
    child.stderr?.on('data', data => workerLogs.push(String(data)));
    return child;
  });
  store.init(APP); setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => dataDir, getActiveCount: () => sessions.size,
    closeSession: () => {}, sessionReply: async () => 'om_owned_no_transport' });
  resumeExecutionCapacityQueue();
  setLarkAppId(APP); setIpcAuthSecret(SECRET); acquire = vi.fn(() => { acquisitionPresent = true; return acq; }); finalize = vi.fn();
  const provider: AttemptLeaseProvider = { acquire, lookup: () => acquisitionPresent ? { status: 'present', acquisition: acq } : { status: 'absent' }, closeBeforeExecution() { closed = true; }, drainExternallyOwned: () => closed ? { status: 'closed', finalizeAfterProof: finalize } : { status: 'pending' }, cleanupSettled() {} };
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, executionCapacity: { bootInstanceId: boot, baseDir, leaseProvider: provider } } as Parameters<typeof startIpcServer>[0]);
});
afterEach(async context => {
  try {
    for (const ds of sessions.values()) await closeSession(ds.session.sessionId, { awaitWorkerExit: true });
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => { child!.once('exit', () => resolve()); child!.kill('SIGTERM'); });
    }
    const out = process.env.ORDINARY_CAPACITY_EVIDENCE;
    if (out) {
      const directory = join(out, createHash('sha256').update(context.task.name).digest('hex').slice(0, 16));
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'ordinary-exit.json'), JSON.stringify({ exitEvidence, nativeInit,
        workerMessages, workerLogs, child: child && { pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode },
        state: store.readExecutionCapacityState(APP) }, null, 2));
      cpSync(dataDir, join(directory, 'fixture'), { recursive: true });
    }
  } finally {
    await server.close(); setActiveSessionsRegistry(undefined);
    initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {}, sessionReply: async () => 'fixture' });
    if (originalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    else process.env.BOTMUX_GLOBAL_CONFIG_FILE = originalConfig;
    invalidateGlobalConfigCache(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
  }
});
describe('receiver authoritative capacity on the real authenticated IPC server and native SQLite', () => {
  it('queues against the receiver ledger without acquiring a lease and confirms exact token binding before any native input', async () => {
    const created = await createHeadlessSession(sessions, undefined, { larkAppId: APP, title: 'occupied receiver', workingDir: dataDir });
    if (!created.ok) throw new Error(created.error);
    const ordinary = findActiveBySessionId(created.sessionId)!;
    expect(forkWorker(ordinary, 'receiver occupied', { resume: false, turnId: 'held-work' })).toBe(true);
    await vi.waitFor(() => expect(existsSync(join(dataDir, 'cli-pid')), workerLogs.join('')).toBe(true), { timeout: 35000 });
    expect(nativeInit.sessionContract.version).toBe(2);
    expect(nativeInit.turnId).toBe('held-work');
    expect(nativeInit.sessionCommand.execution).toBeDefined();
    expect(nativeInit.backendType).toBe('tmux');
    const workerPid = child!.pid!;
    const cliPid = Number(readFileSync(join(dataDir, 'cli-pid'), 'utf8'));
    const held = structuredClone(store.readExecutionCapacityState(APP)!.records[created.sessionId]);
    expect(held.token).toBeDefined();
    expect(held.workerPid).toBe(workerPid);
    expect(held.workerProcStart).toBe(readWorkerProcessStart(workerPid));
    expect(readWorkerProcessStart(cliPid)).toBeTruthy();
    expect(held.inFlight[0].turnId).toBe(nativeInit.turnId);
    exitEvidence = { workerPid, cliPid, held, cliBirth: readWorkerProcessStart(cliPid) };
    const prepared = preparation(); const queued = await request('reserve', { sourceBot: SOURCE, prepared });
    expect(queued.status).toBe(202); expect(acquire).not.toHaveBeenCalled();
    expect(store.readExecutionCapacityState(APP)!.records[prepared.subject.subjectId].phase).toBe('waiting_for_capacity');
    expect(store.readExecutionCapacityState(APP)!.records[created.sessionId].token).toBe(held.token);
    // Close through the real controller, WorkerPool and source worker. No direct
    // SQL release, fabricated stop proof, or explicit queue wake is permitted.
    const result = await closeSession(created.sessionId, { awaitWorkerExit: true });
    exitEvidence = { ...exitEvidence, result, workerExit: child!.exitCode, workerSignal: child!.signalCode,
      after: structuredClone(store.readExecutionCapacityState(APP)!.records[created.sessionId]) };
    expect(result.ok).toBe(true);
    expect(child!.exitCode !== null || child!.signalCode !== null).toBe(true);
    expect(readWorkerProcessStart(workerPid)).toBeUndefined();
    await vi.waitFor(() => expect(readWorkerProcessStart(cliPid)).toBeUndefined(), { timeout: 5000 });
    expect(store.getOwnedSession(created.sessionId)!.status).toBe('closed');
    expect(store.readExecutionCapacityState(APP)!.records[created.sessionId].token,
      'production worker-exit settlement must release the exact ordinary token').toBeUndefined();
    let grant: ExecutionCapacityGrant | undefined;
    await vi.waitFor(async () => { const result = await request('reserve', { sourceBot: SOURCE, prepared }); expect(result.status).toBe(200); grant = result.body.grant; });
    expect(grant!.receiverBot).toBe(APP); expect(grant!.requestId).toBe(prepared.requestId);
    const call = (op: string, fields: object = {}) => request(op, { sourceBot: SOURCE, grant, ...fields });
    expect((await call('spawn')).status).toBe(409); expect((await call('create')).status).toBe(200); acquire();
    expect((await call('bind', { acquisition: { auditKind: 'attemptLease', hostToken: { closed: true, arbitrary: true } } })).status).toBe(409);
    expect((await call('bind', { acquisition: acq })).status).toBe(200);
    expect((await request('spawn', { sourceBot: SOURCE, grant: { ...grant, ownerEpoch: 'old-epoch' } })).status).toBe(409);
    expect((await call('spawn')).status).toBe(200); expect((await call('input')).status).toBe(200);
    expect((await call('complete', { proof: 'arbitrary-client-proof', closed: true })).status).toBe(409);
    const journal = join(baseDir, prepared.subject.runId!, 'journal.ndjson'); appendEventDurable(journal, { type: 'runStarted', runId: prepared.subject.runId! }); appendEventDurable(journal, { type: 'nodeDispatched', nodeId: 'work', instanceId: 'work#001', attemptId: prepared.subject.attemptId! }); appendEventDurable(journal, { type: 'nodeBlocked', nodeId: 'work', instanceId: 'work#001', attemptId: prepared.subject.attemptId!, errorClass: 'workerError', errorCode: 'EXPLICIT_RECONCILIATION', message: 'unknown native input outcome' });
    const proof = createHash('sha256').update(readFileSync(journal)).digest('hex'); expect((await call('complete', { proof, closed: true })).status).toBe(202);
    expect(store.readExecutionCapacityState(APP)!.records[grant!.subjectId].token).toBe(grant!.token); expect(finalize).not.toHaveBeenCalled();
    closed = true; await vi.waitFor(() => expect(store.readExecutionCapacityState(APP)!.records[grant!.subjectId].token).toBeUndefined(), { timeout: 2500 });
    expect(finalize).toHaveBeenCalledOnce(); expect((await call('complete', { proof })).status).toBe(200);
  }, 60000);
  it('fails closed for wrong receiver, signed source mismatch, stale boot and replay, preserving upstream auth rejection', async () => {
    const prepared = preparation('auth-run');
    expect((await request('reserve', { sourceBot: SOURCE, prepared }, { authenticated: false })).status).toBe(401);
    expect((await request('reserve', { sourceBot: SOURCE, prepared }, { targetBoot: generateWorkflowDaemonBootInstanceId() })).status).toBe(401);
    expect((await request('reserve', { sourceBot: 'foreign-source', prepared })).status).toBe(409);
    expect((await request('reserve', { sourceBot: SOURCE, prepared: { ...prepared, subject: { ...prepared.subject, receiverBot: 'foreign-receiver' } } })).status).toBe(409);
    const nonce = generateWorkflowDaemonIpcNonce(); expect((await request('check', { receiverBot: APP }, { nonce })).status).toBe(200); expect((await request('check', { receiverBot: APP }, { nonce })).status).toBe(401);
    expect(acquire).not.toHaveBeenCalled(); expect(Object.values(store.readExecutionCapacityState(APP)?.records ?? {})).toEqual([]);
  });
});
