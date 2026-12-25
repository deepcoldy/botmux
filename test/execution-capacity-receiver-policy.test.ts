import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { closeNativeExternalLease, nativeExternalLeaseProvider } from './helpers/execution-capacity-v3-native-receiver.js';
import type { BotSnapshot, RunNodeRequest, RunNodeResult } from '../src/workflows/v3/contract.js';
import type { ExecutionCapacityState } from '../src/services/execution-capacity.js';
import type { ExecutionCapacityPort, HostExecutorRegistry } from '../src/workflows/v3/runtime-host-contract.js';

let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});

import { registerBot } from '../src/bot-registry.js';
import { dashboardSecretPath } from '../src/core/dashboard-secret.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import * as store from '../src/services/session-store.js';
import { validateDag, type V3Dag } from '../src/workflows/v3/dag.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { artifactRef, makeManualCliRunEnvelope, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { createRemoteExecutionCapacityPort } from '../src/workflows/v3/execution-capacity-ipc.js';
import { appendEventDurable } from '../src/workflows/v3/journal.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { runWorkflow } from '../src/workflows/v3/runtime.js';
import { runWorkflow as runSharedWorkflow } from '../src/workflows/v3/shared-node-runtime.js';

const SOURCE = 'receiver_policy_source';
const RECEIVER = 'receiver_policy_target';
const SECRET = 'receiver-policy-fixture-secret';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
// The bounded waits below compose inside a single vitest test body. The unit
// project default testTimeout is 30s, shorter than startup + token clearance
// alone (25s + 15s); on a loaded shard the outer timeout killed the test before
// the inner wait could emit its diagnostic. Give this real-subprocess file the
// same 120s ceiling as the other execution-capacity suites.
const RECEIVER_STARTUP_TIMEOUT_MS = 25_000;
const RECEIVER_SNAPSHOT_TIMEOUT_MS = 10_000;
const RECEIVER_TOKEN_CLEAR_TIMEOUT_MS = 15_000;
const FILE_TEST_TIMEOUT_MS = 120_000;
vi.setConfig({ testTimeout: FILE_TEST_TIMEOUT_MS });
let baseDir: string;
let child: ChildProcess | undefined;
let childExit: Promise<number | null> | undefined;
let descriptor: { larkAppId: string; ipcPort: number; bootInstanceId: string; executionCapacityIpcProtocol: 'v1' };
let childErrors = '';
let oldGlobalConfig: string | undefined;
let oldSecret: string | undefined;

function configureReceiverLocally(enabled: boolean): void {
  registerBot({ larkAppId: RECEIVER, larkAppSecret: '', apiOnly: true, cliId: 'claude-code',
    executionConcurrency: { enabled, totalPerBot: 1, defaultPerInitiator: 1 } });
}

async function startReceiver(enabled: boolean, options: { readyDelayMs?: number } = {}): Promise<void> {
  childErrors = '';
  child = spawnTsScript(join(process.cwd(), 'test/helpers/execution-capacity-receiver-process.ts'),
    [RECEIVER, baseDir, SECRET, enabled ? '1' : '0'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SESSION_DATA_DIR: dataDir,
        ...(options.readyDelayMs ? { READY_DELAY_MS: String(options.readyDelayMs) } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
  child.stdout?.resume();
  child.stderr?.on('data', chunk => { childErrors += String(chunk); });
  childExit = new Promise(resolve => child!.once('close', code => resolve(code)));
  const ready = await new Promise<any>((resolve, reject) => {
    const onMessage = (message: unknown): void => {
      if ((message as any)?.kind !== 'ready') return;
      cleanup();
      resolve(message);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onExit = (code: number | null): void => {
      cleanup();
      reject(new Error(`receiver exited before readiness (${code}): ${childErrors}`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`receiver startup timed out: ${childErrors}`));
    }, RECEIVER_STARTUP_TIMEOUT_MS);
    const cleanup = (): void => {
      clearTimeout(timer);
      child?.off('message', onMessage);
      child?.off('error', onError);
      child?.off('exit', onExit);
    };
    child!.on('message', onMessage);
    child!.once('error', onError);
    child!.once('exit', onExit);
  });
  descriptor = ready.descriptor;
}

async function stopReceiver(): Promise<void> {
  if (!child) return;
  const owned = child;
  if (owned.exitCode === null && owned.signalCode === null) {
    if (owned.connected) owned.send({ kind: 'stop' });
    const code = await Promise.race([childExit!, sleep(5000).then(() => 'timeout' as const)]);
    if (code === 'timeout') {
      owned.kill('SIGKILL');
      await childExit;
      throw new Error(`receiver cleanup timed out: ${childErrors}`);
    }
    expect(code, childErrors).toBe(0);
  }
  child = undefined;
  childExit = undefined;
}

async function receiverState(): Promise<ExecutionCapacityState | undefined> {
  if (!child?.connected) throw new Error('receiver snapshot requires its owned process');
  const id = `${Date.now()}:${Math.random()}`;
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child!.off('message', listen); reject(new Error('receiver snapshot timed out')); }, RECEIVER_SNAPSHOT_TIMEOUT_MS);
    const listen = (message: any): void => {
      if (message?.kind !== 'snapshot') return;
      clearTimeout(timer);
      child!.off('message', listen);
      resolve(message.state);
    };
    child!.on('message', listen);
    child!.send({ kind: 'snapshot', id });
  });
}

async function waitForReceiverTokensCleared(): Promise<void> {
  let lastState: ExecutionCapacityState | undefined;
  try {
    await vi.waitFor(async () => {
      lastState = await receiverState();
      expect(Object.values(lastState?.records ?? {}).every(row => !row.token)).toBe(true);
    }, { timeout: RECEIVER_TOKEN_CLEAR_TIMEOUT_MS, interval: 50 });
  } catch (error) {
    const detail = JSON.stringify({
      records: lastState?.records ?? null,
      childExitCode: child?.exitCode ?? null,
      childSignalCode: child?.signalCode ?? null,
      childErrors: childErrors.trim() || undefined,
    });
    throw new Error(
      `timed out waiting for receiver capacity tokens to clear (${detail}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function authorize(runId: string, dag: V3Dag, snapshots: ReadonlyMap<string, BotSnapshot>) {
  const runDir = join(baseDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify(dag));
  writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(snapshots)));
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId,
    createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(),
    chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' },
    artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  return runDir;
}

function goalDag(runId: string): V3Dag {
  return validateDag({ runId, nodes: [{ id: 'work', type: 'goal', bot: 'target', goal: 'receiver-controlled original work', depends: [], inputs: [] }] });
}

function goalSnapshots(): Map<string, BotSnapshot> {
  return new Map([['target', { larkAppId: RECEIVER, cliId: 'claude-code', workingDir: dataDir }]]);
}

function successfulRunNode(capacity: ExecutionCapacityPort | undefined) {
  return async (request: RunNodeRequest): Promise<RunNodeResult> => {
    if (request.executionCapacityGrant) {
      if (!capacity) throw new Error('facade did not install the receiving capacity adapter');
      await capacity.beforeDispatch(request.executionCapacityGrant, 'spawn');
      await capacity.beforeDispatch(request.executionCapacityGrant, 'init');
      await capacity.beforeDispatch(request.executionCapacityGrant, 'input');
      capacity.nativeAccepted(request.executionCapacityGrant);
    }
    const content = `result for ${request.node.id}`;
    writeFileSync(join(request.outputDir, 'out.md'), content);
    const manifestPath = request.env.BOTMUX_GOAL_MANIFEST_PATH;
    writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'receiver fixture result',
      files: [{ name: 'out', path: 'out.md', kind: 'markdown', bytes: Buffer.byteLength(content), sha256: sha256(content), mime: 'text/markdown' }] }));
    closeNativeExternalLease({ runId: request.runId, attemptId: request.attemptId, attemptDir: request.attemptDir });
    return { status: 'ok', manifestPath };
  };
}

const validateManifest = async (path: string, output: string) => {
  try { return { ok: true as const, manifest: await readAndValidateManifest(path, output) }; }
  catch (error) { return { ok: false as const, problems: [String(error)] }; }
};

beforeEach(() => {
  vi.useRealTimers();
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'receiver-policy-')));
  baseDir = join(dataDir, 'runs');
  mkdirSync(baseDir, { recursive: true });
  oldGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global.json');
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, '{}');
  invalidateGlobalConfigCache();
  registerBot({ larkAppId: SOURCE, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: false } });
  configureReceiverLocally(false);
  store.init(SOURCE);
  const secretPath = dashboardSecretPath();
  oldSecret = existsSync(secretPath) ? readFileSync(secretPath, 'utf8') : undefined;
  mkdirSync(dirname(secretPath), { recursive: true });
  writeFileSync(secretPath, SECRET, { mode: 0o600 });
  child = undefined;
  childExit = undefined;
});

afterEach(async () => {
  await stopReceiver();
  const secretPath = dashboardSecretPath();
  if (oldSecret === undefined) rmSync(secretPath, { force: true }); else writeFileSync(secretPath, oldSecret, { mode: 0o600 });
  if (oldGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  else process.env.BOTMUX_GLOBAL_CONFIG_FILE = oldGlobalConfig;
  invalidateGlobalConfigCache();
  rmSync(dataDir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('receiver-owned policy and recovery installation', () => {
  it('uses an enabled remote receiver even when the sender has a stale disabled policy', async () => {
    await startReceiver(true);
    const runId = 'remote-policy-enabled';
    const dag = goalDag(runId);
    const snapshots = goalSnapshots();
    authorize(runId, dag, snapshots);
    const provider = nativeExternalLeaseProvider();
    const requests: RunNodeRequest[] = [];
    // Capture the facade-installed port without replacing admission or transport.
    const { botmuxExecutionCapacityPort } = await import('../src/workflows/v3/botmux-execution-capacity.js');
    const outcome = await runWorkflow(dag, {
      resolveBotSnapshot: selector => snapshots.get(selector ?? '')!,
      attemptLeaseProvider: provider,
      validateManifest,
      runNode: async request => {
        requests.push(request);
        const capacity = botmuxExecutionCapacityPort(RECEIVER);
        return successfulRunNode(capacity)(request);
      },
    }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots,
      chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } });

    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    expect(requests).toHaveLength(1);
    expect(requests[0].executionCapacityGrant).toMatchObject({ receiverBot: RECEIVER });
    await waitForReceiverTokensCleared();
  });

  // Regression for the composed-budget P2: the unit project's 30s testTimeout
  // could preempt the 25s startup + 15s token-clear waits under load, so the
  // inner diagnostic never printed. This body deliberately spends >30s across
  // slow startup and a slow worker that keeps the token held; with the file's
  // 120s ceiling it must still finish and observe clearance. Removing the
  // file-level testTimeout override makes this fail at the 30s cap.
  it('survives slow startup plus a long-held token within the composed timeout', async () => {
    await startReceiver(true, { readyDelayMs: 10_000 });
    const runId = 'slow-startup-composed-budget';
    const dag = goalDag(runId);
    const snapshots = goalSnapshots();
    authorize(runId, dag, snapshots);
    const provider = nativeExternalLeaseProvider();
    const requests: RunNodeRequest[] = [];
    const { botmuxExecutionCapacityPort } = await import('../src/workflows/v3/botmux-execution-capacity.js');
    const outcome = await runWorkflow(dag, {
      resolveBotSnapshot: selector => snapshots.get(selector ?? '')!,
      attemptLeaseProvider: provider,
      validateManifest,
      runNode: async request => {
        requests.push(request);
        const capacity = botmuxExecutionCapacityPort(RECEIVER);
        const result = await successfulRunNode(capacity)(request);
        // Keep the capacity token held well past the old 30s per-test cap.
        await sleep(22_000);
        return result;
      },
    }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots,
      chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } });

    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    expect(requests).toHaveLength(1);
    expect(requests[0].executionCapacityGrant).toMatchObject({ receiverBot: RECEIVER });
    await waitForReceiverTokensCleared();
  });

  it('preserves direct execution when both sender and receiver leave capacity disabled', async () => {
    await startReceiver(false);
    const runId = 'remote-policy-disabled';
    const dag = goalDag(runId);
    const snapshots = goalSnapshots();
    const runDir = authorize(runId, dag, snapshots);
    const provider = nativeExternalLeaseProvider();
    const requests: RunNodeRequest[] = [];
    const outcome = await runWorkflow(dag, {
      resolveBotSnapshot: selector => snapshots.get(selector ?? '')!,
      attemptLeaseProvider: provider,
      validateManifest,
      runNode: async request => {
        requests.push(request);
        const { botmuxExecutionCapacityPort } = await import('../src/workflows/v3/botmux-execution-capacity.js');
        return successfulRunNode(botmuxExecutionCapacityPort(RECEIVER))(request);
      },
    }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots,
      chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } });

    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    expect(requests).toHaveLength(1);
    expect(requests[0].executionCapacityGrant).toBeUndefined();
    expect(existsSync(join(runDir, 'work#001/attempts/001/execution-capacity-request.json'))).toBe(false);
    expect((await receiverState())?.records ?? {}).toEqual({});
  });

  it('follows an authenticated receiver-disabled response even when the sender-local policy is enabled', async () => {
    configureReceiverLocally(true);
    await startReceiver(false);
    const runId = 'remote-policy-receiver-disabled';
    const dag = goalDag(runId);
    const snapshots = goalSnapshots();
    const runDir = authorize(runId, dag, snapshots);
    const requests: RunNodeRequest[] = [];
    const outcome = await runWorkflow(dag, {
      resolveBotSnapshot: selector => snapshots.get(selector ?? '')!,
      attemptLeaseProvider: nativeExternalLeaseProvider(), validateManifest,
      runNode: async request => { requests.push(request); return successfulRunNode(undefined)(request); },
    }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots,
      chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } });

    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    expect(requests).toHaveLength(1);
    expect(requests[0].executionCapacityGrant).toBeUndefined();
    expect(existsSync(join(runDir, 'work#001/attempts/001/execution-capacity-request.json'))).toBe(false);
    expect((await receiverState())?.records ?? {}).toEqual({});
  });

  it.each([true, false])('negotiates a directly injected receiver before dispatch (receiver enabled=%s)', async receiverEnabled => {
    await startReceiver(receiverEnabled);
    const runId = `direct-receiver-${receiverEnabled}`;
    const dag = goalDag(runId);
    const snapshots = goalSnapshots();
    authorize(runId, dag, snapshots);
    const capacity = createRemoteExecutionCapacityPort({ daemon: descriptor, secret: SECRET });
    const requests: RunNodeRequest[] = [];
    const outcome = await runSharedWorkflow(dag, {
      executionCapacity: capacity,
      resolveBotSnapshot: selector => snapshots.get(selector ?? '')!,
      attemptLeaseProvider: nativeExternalLeaseProvider(), validateManifest,
      runNode: async request => { requests.push(request); return successfulRunNode(capacity)(request); },
    }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots,
      chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } });

    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    expect(requests).toHaveLength(1);
    expect(requests[0].executionCapacityGrant !== undefined).toBe(receiverEnabled);
    if (receiverEnabled) await waitForReceiverTokensCleared();
    else expect((await receiverState())?.records ?? {}).toEqual({});
  });

  it('fails before spawning when an advertised receiver cannot authenticate its current policy', async () => {
    await startReceiver(true);
    await stopReceiver(); // Preserve the fresh descriptor while making authority unavailable.
    const runId = 'remote-policy-unknown';
    const dag = goalDag(runId);
    const snapshots = goalSnapshots();
    authorize(runId, dag, snapshots);
    const runNode = vi.fn();
    await expect(runWorkflow(dag, {
      resolveBotSnapshot: selector => snapshots.get(selector ?? '')!,
      attemptLeaseProvider: nativeExternalLeaseProvider(), validateManifest, runNode,
    }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots,
      chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } })).rejects.toThrow();
    expect(runNode).not.toHaveBeenCalled();
  });

  it('recovers a removed receiver on a host-only DAG with no current bot selectors', async () => {
    await startReceiver(true);
    const runId = 'removed-receiver-host-only';
    const dag = validateDag({ runId, nodes: [{ id: 'send', type: 'host', executor: 'feishu-send',
      input: { larkAppId: { $ref: 'context.larkAppId' }, chatId: { $ref: 'context.chatId' }, content: 'host-only control' },
      depends: [], inputs: [], humanGate: { prompt: 'Approve host-only control?' } }] });
    const snapshots = new Map<string, BotSnapshot>([['removed', { larkAppId: RECEIVER, cliId: 'claude-code', workingDir: dataDir }]]);
    const runDir = authorize(runId, dag, snapshots);
    const attemptId = 'removed#001/attempts/001';
    const attemptDir = join(runDir, attemptId);
    const prepared = prepareExecutionCapacityRequest({ receiverBot: RECEIVER, runId, attemptId, attemptDir,
      input: 'original withdrawn input', snapshot: { chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } } });
    const remote = createRemoteExecutionCapacityPort({ daemon: descriptor, secret: SECRET });
    const grant = await remote.reserve(prepared);
    appendEventDurable(join(runDir, 'journal.ndjson'), { type: 'runStarted', runId });
    appendEventDurable(join(runDir, 'journal.ndjson'), { type: 'nodeCapacityAdmissionWithdrawn', nodeId: 'removed', attemptId });
    expect((await receiverState())?.records[grant.subjectId]?.token).toBe(grant.token);

    const hostExecutors: HostExecutorRegistry = new Map([['feishu-send', {
      parseInput: value => value,
      executor: { provider: 'fixture-host', idempotencyTtlMs: 1000, canonicalInput: value => value,
        invoke: async () => { throw new Error('a suspended host gate must not invoke'); } },
    }]]);
    const outcome = await runWorkflow(dag, {
      resolveBotSnapshot: () => { throw new Error('host-only DAG must not resolve a bot'); },
      attemptLeaseProvider: nativeExternalLeaseProvider(), validateManifest,
      runNode: async () => { throw new Error('host-only DAG must not spawn a goal worker'); },
      hostExecutors,
    }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots, gateMode: 'suspend',
      chatBinding: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' },
      executionContext: { params: {}, context: { larkAppId: SOURCE, chatId: 'oc_receiver_policy' } } });

    expect(outcome).toMatchObject({ reason: 'awaitingGate' });
    const recovered = (await receiverState())?.records[grant.subjectId];
    expect(recovered?.token).toBeUndefined();
    expect(recovered).toMatchObject({
      phase: 'rejected', history: [{ id: prepared.requestId, outcome: 'not_started' }],
    });
  });
});
