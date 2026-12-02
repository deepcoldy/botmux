import type { ChildProcess } from 'node:child_process';
import { killPrivateTmuxServer } from '../scripts/test-process-reaper.mjs';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { resolveDaemonCurrentActor, snapshotProcessIdentities } from '../src/core/current-actor-attestation.js';
import { resolveDaemonCurrentExecution } from '../src/core/current-execution.js';
import { readComm } from '../src/core/session-discovery.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import type { DaemonSession } from '../src/core/types.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { resolveNodeExecutable, spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { SessionController } from '../src/core/session-controller.js';
import { SessionContractStore } from '../src/services/session-contract-store.js';
import { sameWorker } from '../src/services/session-contract.js';
import { loadWorkerPoolClosure } from './helpers/worker-pool-function-harness.js';

const tmuxAvailable = process.platform === 'linux' && probeTmuxFunctional().ok;

// 'official' models a direct npm Codex whose native leaf comm is `codex`;
// 'configured-runtime' models a renamed Codex-compatible binary (operators may
// set a custom executable): the leaf only matches through the configured
// executable name, never the static comm map.
const variants = [
  { key: 'official', leafName: 'codex' },
  { key: 'configured-runtime', leafName: 'alias-cdx' },
  { key: 'custom-codex', leafName: 'codex' },
] as const;

for (const backendType of ['pty', 'tmux'] as const) {
  it.skipIf(process.platform !== 'linux' || (backendType === 'tmux' && !tmuxAvailable))(
    `keeps native custom-codex attestation through the host contract (${backendType})`,
    () => runLauncherAttestationCase(backendType, variants[2], 0, true),
    30_000,
  );
  it.skipIf(process.platform !== 'linux' || (backendType === 'tmux' && !tmuxAvailable))(
    `attests current execution after a slow Codex launcher (${backendType})`,
    () => runLauncherAttestationCase(backendType, variants[0], 8_000),
    40_000,
  );
  for (const variant of variants) {
    it.skipIf(process.platform !== 'linux' || (backendType === 'tmux' && !tmuxAvailable))(
      `attests tools below a Codex launcher (${backendType}, ${variant.key})`,
      () => runLauncherAttestationCase(backendType, variant),
      30_000,
    );
  }
}

async function runLauncherAttestationCase(
  backendType: 'pty' | 'tmux',
  variant: { key: string; leafName: string },
  startupDelayMs = 0,
  contract = false,
): Promise<void> {
  // Keep the private Unix socket below sun_path's limit even in a long session TMPDIR.
  const root = mkdtempSync(join('/tmp', 'bmx-actor-launcher-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  const launcherRelease = join(root, 'launch');
  const shellPidFile = join(root, 'shell-pid');
  const toolRelease = join(root, 'tool');
  const pidsFile = join(root, 'pids.json');
  const peerFile = join(root, 'peer');
  const nativeScript = join(root, 'native.cjs');
  const npmLauncherScript = join(root, 'npm-launcher.cjs');
  const launcherScript = join(root, 'launcher.cjs');
  const fakeCodex = join(root, variant.key === 'custom-codex' ? 'custom-codex' : variant.leafName);
  const shellScript = join(root, 'launch.sh');
  const node = resolveNodeExecutable()!;
  const sessionId = randomUUID();
  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let worker: ChildProcess | undefined;
  let cliPids: { launcher: number; native: number } | undefined;
  let peerPid: number | undefined;
  let store: SessionContractStore | undefined;
  let host: ((message: WorkerToDaemon) => Promise<void>) | undefined;
  let ds: DaemonSession | undefined;
  const pendingHost = new Set<Promise<void>>();
  // 30s budget: the slow-launcher variants add a fixed 8s release delay plus
  // the shell→launcher→native process chain and worker discovery/IPC; the
  // historical 12s budget leaves <0.5s margin and flakes under contended CI
  // runners (CI flake #3753 / 本条记录的 12s-budget flake). Worker exit still
  // fails the wait immediately, so a real regression stays red.
  const waitFor = async (predicate: () => boolean, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline || worker?.exitCode != null) throw new Error(logs.join('') || 'worker timeout');
      await new Promise(r => setTimeout(r, 25));
    }
  };
  const attestations = () => messages.filter(
    (m): m is Extract<WorkerToDaemon, { type: 'local_process_attestation' }> => m.type === 'local_process_attestation',
  );
  writeFileSync(nativeScript, `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
process.title = ${JSON.stringify(variant.leafName)};
// Publish complete markers atomically: existsSync in the parent must not
// observe the empty file between open/truncate and write.
fs.writeFileSync(${JSON.stringify(pidsFile + '.tmp')}, JSON.stringify({launcher:process.ppid,native:process.pid}));
fs.renameSync(${JSON.stringify(pidsFile + '.tmp')}, ${JSON.stringify(pidsFile)});
process.stdout.write('› Ask Codex to do anything\\r\\n  gpt-test · /tmp\\r\\n');
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(toolRelease)})) return;
  clearInterval(timer);
  const peer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {stdio:'ignore'});
  fs.writeFileSync(${JSON.stringify(peerFile + '.tmp')}, String(peer.pid));
  fs.renameSync(${JSON.stringify(peerFile + '.tmp')}, ${JSON.stringify(peerFile)});
}, 25);
setInterval(() => {}, 1000);
`);
  writeFileSync(npmLauncherScript, `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(nativeScript)}], {stdio:'inherit'});
child.on('exit', code => process.exit(code ?? 0));
`);
  writeFileSync(launcherScript, `
const { spawn } = require('node:child_process');
const child = spawn(process.execPath, [${JSON.stringify(variant.key === 'custom-codex' ? npmLauncherScript : nativeScript)}], {stdio:'inherit'});
child.on('exit', code => process.exit(code ?? 0));
`);
  writeFileSync(shellScript, `
printf '%s\\n' "$$" > '${shellPidFile}'
while [ ! -f '${launcherRelease}' ]; do sleep 0.05; done
exec '${node}' '${launcherScript}'
`);
  writeFileSync(fakeCodex, variant.key === 'custom-codex' ? `#!${node}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(shellPidFile)}, String(process.pid));
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(launcherRelease)})) return;
  clearInterval(timer);
  require(${JSON.stringify(launcherScript)});
}, 25);
` : `#!/bin/sh\nexec /bin/sh '${shellScript}'\n`);
  chmodSync(fakeCodex, 0o755);
  try {
    worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: privateTmuxEnv(root, { SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    worker.on('message', m => {
      messages.push(m as WorkerToDaemon);
      if (host) {
        const pending = host(m as WorkerToDaemon).catch(error => logs.push(String(error)));
        pendingHost.add(pending); void pending.finally(() => pendingHost.delete(pending));
      }
    });
    worker.stdout?.on('data', b => logs.push(b.toString()));
    worker.stderr?.on('data', b => logs.push(b.toString()));
    const init: Extract<DaemonToWorker, { type: 'init' }> = {
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
      workingDir: dataDir, cliId: 'codex', cliPathOverride: fakeCodex,
      // A structured runtime shadows the canonical executable into
      // cliPathOverride and narrows descendant matching to the leaf's exact
      // basename; the static 'codex' map must never match it.
      ...(variant.key !== 'official' ? {
        cliRuntime: {
          id: variant.key === 'custom-codex' ? 'custom-codex' : 'test-alias-cdx', displayName: 'Test Codex',
          executable: fakeCodex, source: 'configured', update: { provider: 'auto' },
        },
      } : {}),
      backendType, prompt: '', turnId: 'om_test', larkAppId: 'app_test', larkAppSecret: 'test',
    };
    if (contract) {
      store = new SessionContractStore(dataDir, 'app_test');
      ds = { session: { sessionId, status: 'active', workerGeneration: 1 }, worker,
        chatId: 'oc_test', larkAppId: 'app_test', workerGeneration: 1, initConfig: init } as unknown as DaemonSession;
      const controller = new SessionController(ds, store);
      init.sessionContract = controller.bindWorker(1);
      const hostEnv: any = {
        sessionController: controller, contractWorker: init.sessionContract.worker, ds, worker,
        workerGeneration: 1, sameWorker, t: 'test', effectiveCliId: 'codex',
        sessionCliId: () => 'codex',
        logger: { warn: (text: string) => logs.push(text), debug: (text: string) => logs.push(text) },
      };
      const legacy = loadWorkerPoolClosure<(message: WorkerToDaemon) => Promise<void>>('handleLegacyWorkerMessage', hostEnv);
      hostEnv.handleLegacyWorkerMessage = (message: WorkerToDaemon) =>
        message.type === 'local_process_attestation' ? legacy(message) : Promise.resolve();
      host = loadWorkerPoolClosure('handleWorkerMessage', hostEnv);
    }
    worker.send(init);
    await waitFor(() => attestations().some(m => !!m.cliPid));
    const initial = attestations().find(m => !!m.cliPid)!;
    await waitFor(() => existsSync(shellPidFile) && Number(readFileSync(shellPidFile, 'utf8')) > 1);
    const shellPid = Number(readFileSync(shellPidFile, 'utf8'));
    if (variant.key === 'custom-codex') {
      // Direct shebang exec gives the script's comm on Node <=22 and MainThread
      // on Node 24. The kernel image is the stable interpreter identity.
      expect(basename(readlinkSync(`/proc/${shellPid}/exe`))).toBe(basename(node));
    } else {
      expect(readComm(shellPid)).toBe('sh');
    }
    expect(snapshotProcessIdentities(initial.cliPid!)).toContain(`${shellPid}:${readProcessStartIdentity(shellPid)}`);
    // Beyond the former six-second discovery budget, with no rollout/history.
    if (startupDelayMs) await new Promise(r => setTimeout(r, startupDelayMs));
    writeFileSync(launcherRelease, 'ready');
    await waitFor(() => existsSync(pidsFile));
    cliPids = JSON.parse(readFileSync(pidsFile, 'utf8'));
    await waitFor(() => attestations().some(m => m.cliPid === cliPids!.native));
    if (contract) {
      await waitFor(() => pendingHost.size === 0);
      expect(ds?.localProcessAttestation?.cliPid, logs.join('\n')).toBe(cliPids!.native);
    }
    const attestation = attestations().at(-1)!;
    if (variant.key === 'custom-codex' && contract) {
      const bindings = messages.filter((message): message is Extract<WorkerToDaemon, { type: 'runtime_binding' }> => message.type === 'runtime_binding');
      expect(bindings.some(message => message.identity.configuredExecutable?.resolved === realpathSync(fakeCodex))).toBe(true);
      expect(bindings.at(-1)?.identity.configuredExecutable).toEqual({ entry: fakeCodex, resolved: realpathSync(fakeCodex) });
    }
    ds ??= {
      session: { sessionId, status: 'active' },
      worker,
      chatId: 'oc_test', larkAppId: 'app_test', workerGeneration: 1,
      localProcessAttestation: { ...attestation, workerGeneration: 1 },
      managedTurnOrigin: {
        capability: 'ca'.repeat(32), turnId: 'om_next', callerOpenId: 'ou_test',
        preexistingProcessIdentities: snapshotProcessIdentities(attestation.cliPid!),
      },
      initConfig: { apiOnly: false },
    } as unknown as DaemonSession;
    ds.managedTurnOrigin = {
      capability: 'ca'.repeat(32), turnId: 'om_next', callerOpenId: 'ou_test',
      preexistingProcessIdentities: snapshotProcessIdentities(ds.localProcessAttestation!.cliPid!),
    };
    writeFileSync(toolRelease, 'ready');
    await waitFor(() => existsSync(peerFile));
    peerPid = Number(readFileSync(peerFile, 'utf8'));
    const request = () => resolveDaemonCurrentActor({
      sessionId, peer: { pid: peerPid!, procStart: readProcessStartIdentity(peerPid!)! },
      findSession: () => ds,
      resolveIdentity: async () => ({ openId: 'ou_test', type: 'user', email: 'test@example.com' }),
    });
    await expect(request()).resolves.toMatchObject({ ok: true, document: { actor: { email: 'test@example.com' } } });
    expect(resolveDaemonCurrentExecution({
      sessionId, peer: { pid: peerPid!, procStart: readProcessStartIdentity(peerPid!)! },
      findSession: () => ds,
    })).toMatchObject({ status: 'verified', turnId: 'om_next' });
    expect(attestation.cliPid).toBe(cliPids!.native);
    expect(attestation.cliPid).not.toBe(cliPids!.launcher);
    // The attested leaf must be the process actually carrying the variant's
    // comm — for a configured runtime this proves resolution did not fall back
    // to the static 'codex' map.
    expect(readComm(cliPids.native)).toBe(variant.leafName);
    ds.localProcessAttestation!.workerGeneration = 0;
    await expect(request()).resolves.toMatchObject({ ok: false, error: 'current_actor_unverified' });
    ds.localProcessAttestation!.workerGeneration = 1;
    ds.localProcessAttestation!.cliProcStart = 'stale';
    await expect(request()).resolves.toMatchObject({ ok: false, error: 'current_actor_unverified' });
  } finally {
    // Together with any tmux call it still has in flight: TMUX_TMPDIR goes below.
    if (worker) await killProcessTree(worker);
    await Promise.all(pendingHost);
    store?.close();
    for (const pid of [peerPid, cliPids?.native, cliPids?.launcher]) {
      if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* exited */ }
    }
    if (backendType === 'tmux') {
      const privateSocket = join(root, `tmux-${process.getuid?.() ?? 0}`, 'default');
      killPrivateTmuxServer('tmux', privateSocket, { env: privateTmuxEnv(root) });
    }
    rmSync(root, { recursive: true, force: true });
  }
}
