import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionController } from '../src/core/session-controller.js';
import { survivingConfiguredCodexLeaf } from '../src/core/codex-launcher-runtime-recovery.js';
import { captureConfiguredCodexExecutable } from '../src/core/session-discovery.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import * as darwin from '../src/utils/darwin-libproc.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { resolveNodeExecutable } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { codexTestLeaf, waitForCodexLauncherProcessReady, spawnSleepWorkerAfter } from './helpers/codex-launcher-process-ready.js';

const supported = process.platform === 'linux' || process.platform === 'darwin';
if (supported && !codexTestLeaf.path) console.warn(`[codex-launcher-recovery] SKIP: ${codexTestLeaf.reason}`);
// CI must keep a foreign-name-capable sleep (see test/helpers/standalone-sleep.ts): fail loudly instead of skipping.
if (process.env.CI && supported && !codexTestLeaf.path) {
  throw new Error(`codex-launcher-recovery real-process cases must not be skipped in CI: ${codexTestLeaf.reason}`);
}

const children: ChildProcess[] = [];
const roots: string[] = [];
const stores: SessionContractStore[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const child of children.splice(0)) await killProcessTree(child);
  for (const store of stores.splice(0)) try { store.close(); } catch {}
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.skipIf(!supported || !codexTestLeaf.path).each([
  { shape: 'official npm entry', direct: true, bare: true, flags: false, deleted: false, official: true },
  { shape: 'direct shebang exec', direct: true, bare: false, flags: false, deleted: false },
  { shape: 'explicit node argv', direct: false, bare: false, flags: false, deleted: false },
  { shape: 'direct bare command', direct: true, bare: true, flags: false, deleted: false },
  { shape: 'explicit relative node argv', direct: false, bare: true, flags: false, deleted: false },
  { shape: 'direct env -S flags', direct: true, bare: false, flags: true, deleted: false },
  { shape: 'explicit flags', direct: false, bare: true, flags: true, deleted: false },
  ...(process.platform === 'linux' ? [{ shape: 'deleted live binaries', direct: true, bare: true, flags: false, deleted: true }] : []),
])('recovers a surviving Codex launcher by kernel ancestry without replaying its execution ($shape)', async ({ direct, bare, flags, deleted, official }) => {

  const root = mkdtempSync('/tmp/bmx-recover-'); roots.push(root);
  const sid = randomUUID(); const sessions = join(root, 'sessions'); mkdirSync(sessions);
  const rollout = join(sessions, `rollout-2026-11-30T00-00-00-${sid}.jsonl`);
  writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id: sid, source: 'cli', thread_source: 'user' } }) + '\n');
  mkdirSync(join(root, 'bin'));
  const native = join(root, 'bin', 'codex'); copyFileSync(codexTestLeaf.path!, native);
  const pidFile = join(root, 'leaf.json');
  const script = join(root, 'launcher.cjs'); const executable = join(root, official ? 'codex' : 'custom-codex');
  let node = resolveNodeExecutable()!;
  if (deleted) { const copied = join(root, 'node'); copyFileSync(node, copied); node = copied; }
  symlinkSync(script, executable);
  writeFileSync(script, `${flags ? '#!/usr/bin/env -S ' + node + ' --no-warnings' : '#!' + node}
const fs = require('node:fs'); const {spawn} = require('node:child_process');
const fd = fs.openSync(${JSON.stringify(rollout)}, 'r');
const child = spawn(${JSON.stringify(native)}, ${JSON.stringify(codexTestLeaf.args)}, {stdio:['ignore','ignore','ignore',fd]});
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({pid:child.pid}));
child.on('exit', () => process.exit());
`);
  chmodSync(script, 0o755);
  const runtime = official
    ? { id: 'codex', displayName: 'Codex', source: 'official' as const, executable: 'codex', update: { provider: 'internal' as const } }
    : { id: 'custom-codex', displayName: 'custom-codex', source: 'configured' as const,
      executable: bare ? 'custom-codex' : executable, update: { provider: 'none' as const } };
  const configuredExecutable = captureConfiguredCodexExecutable(runtime, executable);
  expect(configuredExecutable).toEqual({ entry: runtime.executable, resolved: realpathSync(script) });
  const launchOptions = { stdio: 'ignore' as const, cwd: root,
    env: { ...process.env, PATH: `${root}:${process.env.PATH}` } };
  const launcher = direct
    ? spawn(runtime.executable, [], launchOptions)
    : spawn(node, [...(flags ? ['--no-warnings'] : []), bare ? 'custom-codex' : script], launchOptions);
  children.push(launcher);
  for (let i = 0; i < 200; i++) {
    try { if (JSON.parse(readFileSync(pidFile, 'utf8')).pid) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const leafPid = JSON.parse(readFileSync(pidFile, 'utf8')).pid as number;
  await waitForCodexLauncherProcessReady(launcher.pid!, leafPid, sid);
  const workerProcess = await spawnSleepWorkerAfter(leafPid, children);
  const oldIdentity = { backend: 'tmux', physicalId: `${launcher.pid}:${readProcessStartIdentity(launcher.pid!)}`,
    proof: 'process_start' as const, nativeSessionId: sid, configuredExecutable };
  const leafIdentity = { ...oldIdentity, physicalId: `${leafPid}:${readProcessStartIdentity(leafPid)}` };
  if (deleted) { unlinkSync(node); unlinkSync(native); }
  expect(survivingConfiguredCodexLeaf(runtime, oldIdentity, leafIdentity, workerProcess.pid)).toBe(true);
  expect(survivingConfiguredCodexLeaf(runtime, { ...oldIdentity, physicalId: `${launcher.pid}:1` }, leafIdentity, workerProcess.pid)).toBe(false);
  expect(survivingConfiguredCodexLeaf(runtime, oldIdentity, { ...leafIdentity, physicalId: `${leafPid}:1` }, workerProcess.pid)).toBe(false);
  expect(survivingConfiguredCodexLeaf(runtime, oldIdentity, { ...leafIdentity, nativeSessionId: randomUUID() }, workerProcess.pid)).toBe(false);
  const claimedSid = randomUUID();
  expect(survivingConfiguredCodexLeaf(runtime, { ...oldIdentity, nativeSessionId: claimedSid },
    { ...leafIdentity, nativeSessionId: claimedSid }, workerProcess.pid)).toBe(false);
  expect(survivingConfiguredCodexLeaf({ ...runtime, executable: 'changed-entry' }, oldIdentity, leafIdentity, workerProcess.pid)).toBe(false);
  expect(survivingConfiguredCodexLeaf({ ...runtime, id: 'another-launcher' }, oldIdentity, leafIdentity, workerProcess.pid)).toBe(true);
  expect(survivingConfiguredCodexLeaf({ ...runtime, source: 'legacy-path' }, oldIdentity, leafIdentity, workerProcess.pid)).toBe(false);
  expect(survivingConfiguredCodexLeaf(runtime, oldIdentity, leafIdentity, launcher.pid)).toBe(false);
  if (official) {
    const survives = (entry?: typeof configuredExecutable) => survivingConfiguredCodexLeaf(
      runtime, { ...oldIdentity, configuredExecutable: entry }, leafIdentity, workerProcess.pid);
    expect(survives()).toBe(false);
    expect(survives({ entry: 'codex', resolved: native })).toBe(false);
    expect(survives({ entry: 'custom-codex', resolved: realpathSync(script) })).toBe(false);
    expect(captureConfiguredCodexExecutable(runtime, native)).toBeUndefined();
    const relativeScript = relative(process.cwd(), script);
    expect(captureConfiguredCodexExecutable(runtime, relativeScript)).toBeUndefined();
    expect(survives({ entry: 'codex', resolved: relativeScript })).toBe(false);
    if (process.platform === 'darwin') {
      const foreign = { ...leafIdentity, physicalId: `${process.pid}:${readProcessStartIdentity(process.pid)}` };
      expect(survivingConfiguredCodexLeaf(runtime, oldIdentity, foreign, workerProcess.pid)).toBe(false);
      const args = vi.spyOn(darwin, 'darwinReadProcessArgsAndEnv');
      args.mockReturnValueOnce({ execPath: node, argv: [script, native], env: {} });
      expect(survives(configuredExecutable)).toBe(false);
      args.mockReturnValueOnce({ execPath: node, argv: [node, script], env: {} })
        .mockReturnValueOnce({ execPath: native, argv: [native, 'app-server'], env: {} });
      expect(survives(configuredExecutable)).toBe(false);
      args.mockRestore();
      const start = darwin.darwinReadProcessStartIdentity(workerProcess.pid!)!;
      const birth = vi.spyOn(darwin, 'darwinReadProcessStartIdentity').mockReturnValueOnce(start).mockReturnValue('changed');
      expect(survives(configuredExecutable)).toBe(false);
      birth.mockRestore();
      // The same official launcher can outlive an update to its native binary.
      const readImage = darwin.darwinReadExecutableImage;
      const image = vi.spyOn(darwin, 'darwinReadExecutableImage').mockImplementation((pid, options) => {
        if (pid !== leafPid) return readImage(pid, options);
        const mapped = readImage(pid);
        return options?.allowUnlinked && mapped ? { ...mapped, unlinked: true } : undefined;
      });
      expect(survives(configuredExecutable)).toBe(true);
      image.mockRestore();
    }
  }
  const ref = { appId: 'cli_recovery', sessionId: 'recovery' };
  const store = new SessionContractStore(root, ref.appId); stores.push(store);
  const ds: any = { session: { sessionId: ref.sessionId, status: 'active' }, larkAppId: ref.appId, chatId: 'oc_test',
    initConfig: { cliId: 'codex', cliRuntime: runtime }, worker: workerProcess };
  const controller = new SessionController(ds, store);
  const oldWorker = controller.bindWorker(1).worker;
  const oldRuntime = controller.reserveBinding('old', oldWorker);
  controller.bindRuntime('old', oldWorker, oldIdentity);
  const execution = controller.admitInput('om_existing');
  store.bindQueuedExecution(ref, execution, oldRuntime);
  store.apply(ref, { type: 'execution_phase', execution, runtime: oldRuntime, phase: 'accepted' });
  controller.workerLost(oldWorker);
  const newWorker = controller.bindWorker(2).worker;
  controller.reserveBinding('new', newWorker);
  const current = controller.bindRuntime('new', newWorker, leafIdentity);
  expect(store.authorizeExecutionObserver(ref, newWorker, execution)).toBe(false);
  const before = store.execution(ref, execution.executionId);
  controller.recoverConfiguredCodexLauncher(newWorker);
  expect(store.execution(ref, execution.executionId)).toEqual(before);
  expect(store.authorizeExecutionObserver(ref, newWorker, execution)).toBe(true);
  expect(store.runtimeContinues(ref, oldRuntime, current.ref, oldWorker)).toBe(true);
  const context = { version: 2 as const, session: ref, producer: newWorker, sequence: 1,
    eventId: `${newWorker.workerId}:1`, bindingId: 'new', scope: { runtime: current.ref, execution } };
  expect(controller.ingest({ type: 'managed_turn_origin', turnId: execution.turnId, sessionContract: context }, newWorker).kind).toBe('current');
  const observerScope = new WorkerSessionEventScope(ref, newWorker);
  const liveBinding = observerScope.beginRuntime(undefined, 'surviving-cli');
  observerScope.assign(liveBinding.bindingId, current.ref);
  observerScope.noteAdmission({ ref: execution, runtime: oldRuntime, phase: 'reconciling' });
  observerScope.rememberObservedExecution(liveBinding.bindingId, oldRuntime, execution);
  const oldBinding = observerScope.bindingForRuntime(oldRuntime)!;
  const emitted = vi.fn();
  const env: any = {
    lastInitConfig: { cliId: 'codex', cliRuntime: runtime },
    workerSessionEventScope: observerScope, workerIpcPayload: (message: any) => message,
    process: { send: emitted, env: {} }, isWorkflowWorker: () => false,
    readProcessStartIdentity, effectiveBackendType: 'tmux', currentCliCredentialIsolated: false, cliSpawnGeneration: 2,
    activeTurnAuthority: { identity: () => ({ turnId: execution.turnId }), speakers: () => [] },
    sessionId: ref.sessionId, currentBotmuxTurnId: execution.turnId,
    parseDaemonIpcPort: () => undefined, randomBytes, writeCliPidMarker: vi.fn(),
  };
  env.sessionEventMetadata = loadWorkerFunction('sessionEventMetadata', env);
  env.send = loadWorkerFunction('send', env);
  env.publishSandboxRelayCapability = loadWorkerFunction('publishSandboxRelayCapability', env);
  env.publishLocalProcessAttestation = loadWorkerFunction('publishLocalProcessAttestation', env);
  observerScope.run(oldBinding, () => env.publishLocalProcessAttestation(leafPid), execution);
  const attestation = emitted.mock.calls[0][0];
  expect(attestation.sessionContract.scope.runtime).toEqual(current.ref);
  expect(attestation.sessionContract.scope.execution).toBeUndefined();
  expect(controller.ingest(attestation, newWorker).kind).toBe('current');
  const capability = emitted.mock.calls[1][0];
  expect(capability.type).toBe('managed_turn_origin');
  expect(capability.sessionContract.scope.runtime).toEqual(current.ref);
  expect(controller.ingest(capability, newWorker).kind).toBe('current');
  // A callback from a different physical CLI keeps its old runtime and fails.
  observerScope.assign(observerScope.beginRuntime(undefined, 'replacement-cli').bindingId, { runtimeId: 'replacement', epoch: 3 });
  emitted.mockClear();
  observerScope.run(oldBinding, () => env.publishLocalProcessAttestation(leafPid), execution);
  expect(controller.ingest(emitted.mock.calls[0][0], newWorker).kind).toBe('reject');
  store.close();
  const reopened = new SessionContractStore(root, ref.appId); stores.push(reopened);
  expect(reopened.runtimeContinues(ref, oldRuntime, current.ref, oldWorker)).toBe(true);
  expect(reopened.execution(ref, execution.executionId)?.phase).toBe('reconciling');
  const scope = new WorkerSessionEventScope(ref, newWorker);
  scope.noteAdmission({ ref: execution, runtime: oldRuntime, phase: 'reconciling' });
  expect(scope.canSubmit(execution.turnId)).toBe(false);
});

it('publishes the frozen configured entry and carries it across the launcher-to-leaf binding', async () => {
  const root = mkdtempSync('/tmp/bmx-launch-entry-'); roots.push(root);
  const script = join(root, 'launcher.cjs'); const executable = join(root, 'custom-codex');
  writeFileSync(script, '#!/usr/bin/env node\n'); symlinkSync(script, executable);
  const runtime = { source: 'configured' as const, executable: 'custom-codex' };
  const configuredExecutable = captureConfiguredCodexExecutable(runtime, executable);
  expect(configuredExecutable).toEqual({ entry: 'custom-codex', resolved: realpathSync(script) });
  const scope = new WorkerSessionEventScope({ appId: 'cli_entry', sessionId: 'entry' }, { workerId: 'worker', generation: 1 });
  const binding = scope.beginRuntime(undefined, 'same-cli'); binding.configuredExecutable = configuredExecutable;
  const send = vi.fn(); const backend = { cliPid: 100 };
  const env: any = { workerSessionEventScope: scope, backend, effectiveBackendType: 'pty', send,
    lastInitConfig: { cliId: 'codex' }, readProcessStartIdentity: (pid: number) => String(pid * 10),
    readCodexLiveSessionId: () => 'native', findCodexRolloutSetByPid: () => undefined };
  env.runtimeIdentityForContract = loadWorkerFunction('runtimeIdentityForContract', env);
  const publish = loadWorkerFunction<(binding: any) => Promise<void>>('publishRuntimeContract', env);
  await publish(binding);
  expect(send.mock.calls.at(-1)![0].identity.configuredExecutable).toEqual(configuredExecutable);
  const originalRuntime = { runtimeId: 'launcher', epoch: 1 };
  scope.assign(binding.bindingId, originalRuntime);
  const handle = loadWorkerMessageHandler('runtime_contract_assigned', { workerSessionEventScope: scope, flushPending: vi.fn() });
  await handle({ type: 'runtime_contract_assigned', bindingId: binding.bindingId, runtime: originalRuntime,
    mayExecute: true, physicalOnly: true });
  backend.cliPid = 200;
  await publish(binding);
  expect(scope.currentBinding()?.bindingId).not.toBe(binding.bindingId);
  expect(scope.currentBinding()?.configuredExecutable).toEqual(configuredExecutable);
  expect(scope.canSubmit('new-input')).toBe(false);
  expect(send.mock.calls.at(-1)![0].identity).toMatchObject({ physicalId: '200:2000', configuredExecutable });
  const next = scope.currentBinding()!;
  await handle({ type: 'runtime_contract_assigned', bindingId: next.bindingId,
    runtime: { runtimeId: 'native', epoch: 2 }, mayExecute: true });
  expect(scope.canSubmit('new-input')).toBe(true);
  scope.beginRuntime(undefined, 'fresh-cli');
  expect(scope.canSubmit('new-input')).toBe(true);
});

it('republishes a pre-bind capability only after the exact host execution grant', async () => {
  const session = { appId: 'cli_test', sessionId: 'session' };
  const worker = { workerId: 'worker', generation: 2 };
  const scope = new WorkerSessionEventScope(session, worker);
  const binding = scope.beginRuntime();
  const runtime = { runtimeId: 'runtime', epoch: 2 };
  const execution = { executionId: 'execution', turnId: 'om_turn' };
  scope.rememberExecution(execution, binding);
  const publish = vi.fn();
  const env = {
    workerSessionEventScope: scope, currentBotmuxTurnId: execution.turnId,
    currentBotmuxDispatchAttempt: undefined, retiredTurnIds: new Set(),
    sandboxRelayCapability: { turnId: execution.turnId }, activeTurnAuthority: { identity: () => ({ turnId: execution.turnId }) },
    publishedOriginContractScope: { bindingId: binding.bindingId, executionId: execution.executionId, contractGranted: false },
    publishSandboxRelayCapability: publish, restoredObserverGrantWait: { decide: () => false },
  };
  const handle = loadWorkerMessageHandler('runtime_contract_assigned', env);
  await handle({ type: 'runtime_contract_assigned', bindingId: binding.bindingId, runtime, mayExecute: true,
    executions: [execution], admissionStates: [{ ref: execution, runtime, phase: 'accepted' }] });
  expect(publish).toHaveBeenCalledWith({ contractGranted: true });
  publish.mockClear();
  env.publishedOriginContractScope.contractGranted = true;
  await handle({ type: 'runtime_contract_assigned', bindingId: binding.bindingId, runtime, mayExecute: true,
    executions: [execution], admissionStates: [{ ref: execution, runtime, phase: 'accepted' }] });
  expect(publish).not.toHaveBeenCalled();
});
