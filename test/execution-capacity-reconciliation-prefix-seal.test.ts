import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { markExecutionCapacityDispatch, observeExecutionCapacityInput, transitionExecutionCapacitySubject } from '../src/services/execution-capacity.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { createBotmuxExecutionCapacityPort, executionCapacityLeaseIdentity } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { activateV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';
import { createExecutionCapacityIpcHandler } from '../src/workflows/v3/execution-capacity-ipc.js';
import { generateWorkflowDaemonBootInstanceId, generateWorkflowDaemonIpcNonce, workflowDaemonIpcHeaders, verifyWorkflowDaemonIpcResponse } from '../src/workflows/v3/daemon-ipc-auth.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { appendEventDurable } from '../src/workflows/v3/journal.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { spawnTsEval } from './helpers/ts-runner.js';
import type { ExecutionCapacityGrant } from '../src/workflows/v3/runtime-host-contract.js';

const APP = 'prefix_seal_receiver_fixture'; const SECRET = 'signed-prefix-seal-fixture';
const REASON = 'restored_no_dispatch_requires_reconciliation';
const legal = [
  { stage: 'planned', lease: 'active' }, { stage: 'create_intent', lease: 'active' },
  { stage: 'planned', lease: 'closed_no_spawn' }, { stage: 'create_intent', lease: 'closed_no_spawn' },
] as const;
const launchOps = ['create', 'bind', 'spawn', 'init', 'input'] as const;
let priorConfig: string | undefined;
let server: Server; let portNumber: number; let boot: string;
let children: Array<{ child: ChildProcess; birth: string | undefined }>;
let observations: Array<Record<string, unknown>>;
const row = (grant: ExecutionCapacityGrant) => store.readExecutionCapacityState(APP)!.records[grant.subjectId];
const hashRow = (grant: ExecutionCapacityGrant) => createHash('sha256').update(JSON.stringify(row(grant))).digest('hex');

function preparation(runId: string) {
  const runDir = join(dataDir, 'runs', runId); mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'retained original input' }] }));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([
    ['', { larkAppId: APP, cliId: 'codex', workingDir: dataDir }],
  ]))));
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(),
    authorizedAt: new Date().toISOString(), chatBinding: { larkAppId: APP, chatId: 'fixture_chat' },
    artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  return prepareExecutionCapacityRequest({ receiverBot: APP, runId, attemptId: 'work#001/attempts/001',
    attemptDir: join(runDir, 'work#001/attempts/001'), input: 'retained original input',
    snapshot: { runDir, chatBinding: { larkAppId: APP, chatId: 'fixture_chat' } } });
}
async function request(operation: string, body: Record<string, unknown>) {
  const path = '/__capacity-ipc/v1/' + operation; const bodyRaw = JSON.stringify({ sourceBot: APP, ...body });
  const nonce = generateWorkflowDaemonIpcNonce(); const target = { larkAppId: APP, ipcPort: portNumber, bootInstanceId: boot };
  const response = await fetch(`http://127.0.0.1:${portNumber}${path}`, { method: 'POST', body: bodyRaw,
    headers: { 'content-type': 'application/json', ...workflowDaemonIpcHeaders({ secret: SECRET, method: 'POST', pathWithQuery: path, bodyRaw, target, nonce }) } });
  const raw = await response.text();
  expect(verifyWorkflowDaemonIpcResponse({ secret: SECRET, requestNonce: nonce, method: 'POST', pathWithQuery: path,
    status: response.status, body: raw, target, signature: response.headers.get('x-botmux-workflow-ipc-response-signature') })).toBe(true);
  return { status: response.status, body: JSON.parse(raw) };
}
async function prefix(runId: string, stage: typeof legal[number]['stage'], lease: typeof legal[number]['lease']) {
  const prepared = preparation(runId); const provider = createBotmuxAttemptLeaseProvider();
  const local = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider }); const grant = await local.reserve(prepared);
  if (stage === 'create_intent') await local.createIntent(grant);
  const binding = { runId, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
  const acquired = provider.acquire(binding);
  if (lease === 'active') {
    const child = spawnTsEval('process.on("SIGTERM", () => process.exit(0)); console.log("fixture_ready"); setInterval(() => {}, 1000);',
      { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('owned lease child startup failed')), 5000); let output = '';
      child.once('error', e => { clearTimeout(timer); reject(e); });
      child.stdout!.on('data', b => { output += String(b); if (output.includes('fixture_ready')) { clearTimeout(timer); resolve(); } });
    });
    const birth = readProcessStartIdentity(child.pid!); children.push({ child, birth });
    activateV3AttemptWorkerFence({ attemptDir: binding.attemptDir,
      armed: acquired.hostToken as Parameters<typeof activateV3AttemptWorkerFence>[0]['armed'], workerPid: child.pid! });
  } else provider.closeBeforeExecution(binding, acquired, 'setup_failed');
  const lookup = provider.lookup!(binding); expect(lookup.status).toBe('present');
  if (lookup.status !== 'present') throw new Error('real lease prefix missing');
  expect((lookup.acquisition.hostToken as { phase: string }).phase).toBe(lease);
  return { prepared, provider, local, grant, binding, lookup };
}

beforeEach(async () => {
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'prefix-seal-'))); priorConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global.json');
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  invalidateGlobalConfigCache(); store.init(APP);
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 10, defaultPerInitiator: 10 } });
  children = []; observations = []; boot = generateWorkflowDaemonBootInstanceId();
  const handler = createExecutionCapacityIpcHandler({ receiverBot: APP, bootInstanceId: boot, baseDir: join(dataDir, 'runs'),
    secret: () => SECRET, leaseProvider: createBotmuxAttemptLeaseProvider() });
  server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  portNumber = (server.address() as { port: number }).port;
});
afterEach(async context => {
  try {
    for (const { child, birth } of children) if (child.exitCode === null && child.signalCode === null) {
      expect(readProcessStartIdentity(child.pid!)).toBe(birth);
      await new Promise<void>(resolve => { child.once('exit', () => resolve()); child.kill('SIGTERM'); });
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
    const output = process.env.PREFIX_SEAL_EVIDENCE;
    if (output) {
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, createHash('sha256').update(context.task.name).digest('hex').slice(0, 16) + '.json'),
        JSON.stringify({ title: context.task.name, observations, ownedChildrenExited: children.every(({ child }) => child.exitCode !== null || child.signalCode !== null) }, null, 2));
    }
  } finally {
    if (priorConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    else process.env.BOTMUX_GLOBAL_CONFIG_FILE = priorConfig;
    invalidateGlobalConfigCache(); rmSync(dataDir, { recursive: true, force: true });
  }
});

describe('prefix-scoped reconciliation launch seal on real local and signed IPC paths', () => {
  it.each(legal)('preserves no-execution-prefix $stage/$lease restoration and its complete spawn/init/input chain', async ({ stage, lease }) => {
    for (const route of ['local', 'ipc'] as const) {
      const h = await prefix('legal-' + route, stage, lease);
      transitionExecutionCapacitySubject(h.grant, 'reconcile', REASON);
      expect(row(h.grant).phase).toBe('reconciliation_required'); expect(row(h.grant).spawnAttempted).toBe(false);
      if (stage === 'create_intent') {
        if (route === 'local') await h.local.createIntent(h.grant);
        else expect((await request('create', { grant: h.grant })).status).toBe(200);
        expect.soft(row(h.grant).phase).toBe('reserved'); // successful idempotent create is still the first launch op
        transitionExecutionCapacitySubject(h.grant, 'reconcile', REASON);
      }
      let restored: ExecutionCapacityGrant;
      if (route === 'local') restored = await createBotmuxExecutionCapacityPort(APP, { leaseProvider: createBotmuxAttemptLeaseProvider() }).reserve(h.prepared);
      else {
        let result = await request('reserve', { prepared: h.prepared });
        await vi.waitFor(async () => { if (result.status !== 200) result = await request('reserve', { prepared: h.prepared }); expect(result.status).toBe(200); });
        restored = result.body.grant;
      }
      expect(!!restored.restoredLease).toBe(true);
      expect(restored.token === h.grant.token && restored.ownerEpoch === h.grant.ownerEpoch).toBe(true);
      expect(executionCapacityLeaseIdentity(restored.restoredLease!) === executionCapacityLeaseIdentity(h.lookup.acquisition)).toBe(true);
      expect.soft(row(restored).phase).toBe('reserved'); // first successful create/bind resolved the no-prefix classification
      transitionExecutionCapacitySubject(restored, 'reconcile', REASON);
      if (route === 'local') await h.local.bind(restored, h.lookup.acquisition);
      else expect((await request('bind', { grant: restored, acquisition: h.lookup.acquisition })).status).toBe(200);
      expect.soft(row(restored).phase).toBe('reserved'); // successful idempotent bind must normalize atomically too
      // A still-unexecuted bound lease may be classified again before its first launch.
      // The allowed spawn must not turn a no-prefix reconciliation into a self-sealing init.
      transitionExecutionCapacitySubject(restored, 'reconcile', REASON);
      if (route === 'local') {
        await h.local.beforeDispatch(restored, 'spawn'); await h.local.beforeDispatch(restored, 'init'); await h.local.beforeDispatch(restored, 'input');
      } else for (const op of ['spawn', 'init', 'input']) expect((await request(op, { grant: restored })).status).toBe(200);
      expect(row(restored).phase).toBe('executing');
      expect(row(restored).inFlight[0].state).toBe('attempted');
      observations.push({ route, stage, lease, actualRestoredLeaseReturned: true, completeLaunchChainAuthorized: true, finalPhase: row(restored).phase });
    }
  }, 20000);

  it.each(['spawn', 'attempted', 'submitted', 'mixed'] as const)('refuses all five launches for %s execution prefix and preserves reconciliation/settlement', async type => {
    for (const route of ['local', 'ipc'] as const) {
      const h = await prefix('blocked-' + route, 'planned', 'closed_no_spawn');
      await h.local.createIntent(h.grant); await h.local.bind(h.grant, h.lookup.acquisition);
      if (type === 'spawn' || type === 'mixed') await h.local.beforeDispatch(h.grant, 'spawn');
      if (type === 'mixed') { await h.local.beforeDispatch(h.grant, 'init'); h.local.nativeAccepted(h.grant); }
      if (type === 'attempted' || type === 'submitted') {
        markExecutionCapacityDispatch(APP, h.grant.subjectId, h.grant.token, h.grant.requestId, 1,
          { pid: process.pid, procStart: readProcessStartIdentity(process.pid), ownerEpoch: h.grant.ownerEpoch });
        if (type === 'submitted') observeExecutionCapacityInput(APP, h.grant.subjectId, h.grant.requestId, 1, undefined, h.grant.ownerEpoch);
      }
      await h.local.reconciliationRequired!(h.grant, REASON);
      expect(row(h.grant).phase).toBe('reconciliation_required');
      expect(row(h.grant).spawnAttempted || row(h.grant).inFlight.some(x => x.state === 'attempted' || x.state === 'submitted')).toBe(true);
      const before = hashRow(h.grant); const refused: string[] = [];
      for (const op of launchOps) {
        if (route === 'ipc') {
          const result = await request(op, { grant: h.grant, acquisition: h.lookup.acquisition });
          expect.soft(result.status).toBe(409); expect.soft(String(result.body.error)).toMatch(/reconciliation/);
          if (result.status === 409 && /reconciliation/.test(String(result.body.error))) refused.push(op);
        } else {
          let error: unknown;
          try {
            if (op === 'create') await h.local.createIntent(h.grant);
            else if (op === 'bind') await h.local.bind(h.grant, h.lookup.acquisition);
            else await h.local.beforeDispatch(h.grant, op);
          } catch (e) { error = e; }
          expect.soft(String(error)).toMatch(/reconciliation/);
          if (/reconciliation/.test(String(error))) refused.push(op);
        }
        expect.soft(hashRow(h.grant) === before).toBe(true);
      }
      await h.local.reconciliationRequired!(h.grant, REASON); // idempotent observation remains open
      const failed = await h.local.failUnexecuted(h.grant, 'fixture-stop-with-prefix');
      expect(failed.status).toBe('retained'); // authority still refuses unsafe release, not reconciliation sealing
      const journal = join(dataDir, 'runs', h.binding.runId, 'journal.ndjson');
      appendEventDurable(journal, { type: 'runStarted', runId: h.binding.runId });
      appendEventDurable(journal, { type: 'nodeDispatched', nodeId: 'work', instanceId: 'work#001', attemptId: h.binding.attemptId });
      appendEventDurable(journal, { type: 'nodeBlocked', nodeId: 'work', instanceId: 'work#001', attemptId: h.binding.attemptId,
        errorClass: 'workerError', errorCode: 'FIX_B_SETTLE_PROOF', message: 'fixture durable terminal' });
      const proof = createHash('sha256').update(readFileSync(journal)).digest('hex');
      if (route === 'local') { h.local.outerClosed(h.grant); expect(h.local.complete(h.grant, proof)).toBe(true); }
      else { const result = await request('complete', { grant: h.grant, proof }); expect(result.status).toBe(200); }
      expect(row(h.grant).token).toBeUndefined();
      observations.push({ route, executionPrefix: type, refusedLaunches: refused, unchangedAfterRefusals: refused.length === 5,
        reconcileStillOpen: true, unsafeFailRetained: true, authoritativeSettlementCompleted: true });
    }
  }, 20000);
});
