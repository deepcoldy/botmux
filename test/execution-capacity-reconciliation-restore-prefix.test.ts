import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { transitionExecutionCapacitySubject } from '../src/services/execution-capacity.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { createBotmuxExecutionCapacityPort, executionCapacityLeaseIdentity } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { activateV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { spawnTsEval } from './helpers/ts-runner.js';

const APP = 'restore_prefix_guard_fixture';
const RECONCILE_REASON = 'restored_no_dispatch_requires_reconciliation';
const cases = [
  { stage: 'planned', lease: 'active' },
  { stage: 'create_intent', lease: 'active' },
  { stage: 'planned', lease: 'closed_no_spawn' },
  { stage: 'create_intent', lease: 'closed_no_spawn' },
] as const;
let priorConfig: string | undefined;
let child: ChildProcess | undefined;
let childBirth: string | undefined;
let observation: Record<string, unknown> | undefined;
const rowFor = (id: string) => store.readExecutionCapacityState(APP)!.records[id];
const rowHash = (id: string) => createHash('sha256').update(JSON.stringify(rowFor(id))).digest('hex');

function preparation() {
  const runId = 'restore-prefix'; const runDir = join(dataDir, 'runs', runId);
  mkdirSync(runDir, { recursive: true });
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

async function prefix(stage: typeof cases[number]['stage'], lease: typeof cases[number]['lease']) {
  const prepared = preparation();
  const binding = { runId: prepared.subject.runId!, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
  const provider = createBotmuxAttemptLeaseProvider();
  const original = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
  const grant = await original.reserve(prepared);
  if (stage === 'create_intent') original.createIntent(grant);
  const acquired = provider.acquire(binding);
  if (lease === 'active') {
    child = spawnTsEval('process.on("SIGTERM", () => process.exit(0)); console.log("fixture_ready"); setInterval(() => {}, 1000);',
      { env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('owned lease child did not become ready')), 5000);
      child!.once('error', error => { clearTimeout(timer); reject(error); });
      child!.stdout!.on('data', bytes => { output += String(bytes); if (output.includes('fixture_ready')) { clearTimeout(timer); resolve(); } });
    });
    childBirth = readProcessStartIdentity(child.pid!);
    expect(typeof childBirth).toBe('string');
    activateV3AttemptWorkerFence({ attemptDir: binding.attemptDir,
      armed: acquired.hostToken as Parameters<typeof activateV3AttemptWorkerFence>[0]['armed'], workerPid: child.pid! });
  } else provider.closeBeforeExecution(binding, acquired, 'setup_failed');
  const lookup = provider.lookup!(binding);
  expect(lookup.status).toBe('present');
  if (lookup.status !== 'present') throw new Error('real lookup did not retain the original fence');
  expect((lookup.acquisition.hostToken as { phase: string }).phase).toBe(lease);
  expect(rowFor(grant.subjectId).launchStage).toBe(stage);
  expect(rowFor(grant.subjectId).phase).toBe('reserved');
  expect(rowFor(grant.subjectId).leaseIdentity).toBeUndefined();
  const fresh = createBotmuxExecutionCapacityPort(APP, { leaseProvider: createBotmuxAttemptLeaseProvider() });
  return { prepared, grant, binding, original, fresh, lookup };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'restore-prefix-'));
  priorConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global.json');
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  invalidateGlobalConfigCache();
  store.init(APP);
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } });
  child = undefined; childBirth = undefined; observation = undefined;
});
afterEach(async context => {
  try {
    if (child && child.exitCode === null && child.signalCode === null) {
      expect(readProcessStartIdentity(child.pid!)).toBe(childBirth);
      await new Promise<void>(resolve => { child!.once('exit', () => resolve()); child!.kill('SIGTERM'); });
    }
    const evidence = process.env.FIX_B_M2_EVIDENCE;
    if (evidence && observation) {
      mkdirSync(evidence, { recursive: true });
      const name = createHash('sha256').update(context.task.name).digest('hex').slice(0, 16);
      writeFileSync(join(evidence, name + '.json'), JSON.stringify({ title: context.task.name, ...observation,
        ownedChildExited: !child || child.exitCode !== null || child.signalCode !== null }, null, 2));
    }
  } finally {
    if (priorConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    else process.env.BOTMUX_GLOBAL_CONFIG_FILE = priorConfig;
    invalidateGlobalConfigCache(); rmSync(dataDir, { recursive: true, force: true });
  }
});

describe('FIX-M2 prerequisite: native planned-prefix restoration before any production seal', () => {
  it.each(cases)('restores $stage with real $lease present fence without changing the exact grant', async ({ stage, lease }) => {
    const h = await prefix(stage, lease);
    const before = rowFor(h.grant.subjectId);
    const inputDigest = createHash('sha256').update(readFileSync(join(h.binding.attemptDir, 'execution-capacity-request.json'))).digest('hex');
    const restored = await h.fresh.reserve(h.prepared);
    expect(restored.token === h.grant.token && restored.ownerEpoch === h.grant.ownerEpoch
      && restored.requestId === h.grant.requestId && restored.subjectId === h.grant.subjectId).toBe(true);
    expect(!!restored.restoredLease).toBe(true);
    expect(executionCapacityLeaseIdentity(restored.restoredLease!) === executionCapacityLeaseIdentity(h.lookup.acquisition)).toBe(true);
    const after = rowFor(h.grant.subjectId);
    expect(after.launchStage).toBe('bound'); expect(after.phase).toBe('reserved');
    expect(after.spawnAttempted).toBe(false);
    expect(createHash('sha256').update(readFileSync(join(h.binding.attemptDir, 'execution-capacity-request.json'))).digest('hex')).toBe(inputDigest);
    observation = { stage, lease, beforePhase: before.phase, afterPhase: after.phase, afterLaunchStage: after.launchStage,
      exactGrantAndInputRetained: true, actualRestoredLeaseReturned: true, proposedSealWouldHit: false };
  }, 15000);

  it.each(cases)('records component-only $stage plus reconciliation_required with $lease present before asking Owner about seal compatibility', async ({ stage, lease }) => {
    const h = await prefix(stage, lease);
    // Use the actual durable transition API, never raw SQL or a fabricated restoredLease.
    // This demonstrates a reachable component prefix, not an unobserved production crash ingress.
    transitionExecutionCapacitySubject(h.grant, 'reconcile', RECONCILE_REASON);
    const before = rowFor(h.grant.subjectId); const beforeHash = rowHash(h.grant.subjectId);
    expect(before.phase).toBe('reconciliation_required'); expect(before.launchStage).toBe(stage);
    const restored = await h.fresh.reserve(h.prepared);
    expect(!!restored.restoredLease).toBe(true);
    expect(restored.token === h.grant.token && restored.ownerEpoch === h.grant.ownerEpoch).toBe(true);
    expect(rowFor(h.grant.subjectId).launchStage).toBe('bound');
    observation = { stage, lease, beforePhase: before.phase, beforeHash, afterPhase: rowFor(h.grant.subjectId).phase,
      actualRestoredLeaseReturned: true, componentPrefixNotProductionIngress: true,
      proposedSealWouldHit: true, nextLaunchOperation: stage === 'planned' ? 'create' : 'bind' };
  }, 15000);
});
