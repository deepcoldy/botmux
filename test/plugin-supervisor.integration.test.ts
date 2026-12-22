import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnTsScript, isBunRuntime } from './helpers/ts-runner.js';
import { fileURLToPath } from 'node:url';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import {
  startPluginServices, stopPluginServices, listPluginServiceStatus,
  deletePluginServices, assertPluginServiceStopped, resolvePluginServiceSpec,
} from '../src/core/plugins/service-manager.js';
import { loadPluginServiceDefinition } from '../src/core/plugins/runtime.js';
import { resolvePluginServiceRuntime, PLUGIN_SERVICE_RUNTIME_PLACEHOLDER_COMMAND } from '../src/core/plugins/service-runtime.js';
import { prepareStandalonePluginSupervisorSwap } from '../src/core/plugins/standalone-update-handoff.js';
import { changePluginService, pluginSupervisorAlive, readPluginProcesses } from '../src/core/plugins/supervisor-client.js';
import {
  readPluginSupervisorDesired, readPluginSupervisorResult,
  pluginSupervisorDesiredPath, pluginSupervisorStatePath, pluginSupervisorResultPath,
  pluginSupervisorDir, PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE,
  pluginSupervisorSwapJournalPath,
  PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
  PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME,
} from '../src/core/plugins/supervisor-store.js';
import { readFleetState } from '../src/core/fleet-state-store.js';
import {
  inspectFleetProcess, inspectSupervisorState, signalAttestedFleetProcess,
} from '../src/core/fleet-process-identity.js';
import { isLinuxZombie, readFleetDurableProcessIdentity, readLinuxBootIdentity, readProcessStartIdentity } from '../src/utils/process-identity.js';
import { pidAlive } from '../src/core/fleet-supervisor.js';
import { pluginRuntimeDir } from '../src/core/plugins/paths.js';
import { sessionTempDir } from '../src/core/session-temp.js';
import { userSystemdBusEnv } from '../src/core/session-scope.js';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(
  check: () => boolean,
  label: string,
  timeout = 30_000,
  diagnostics?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) {
      let detail = '';
      if (diagnostics) {
        try { detail = `\n${diagnostics()}`; }
        catch (error) { detail = `\ndiagnostics failed: ${error instanceof Error ? error.message : String(error)}`; }
      }
      throw new Error(`timed out: ${label}${detail}`);
    }
    await delay(40);
  }
}

describe('plugin services on the built-in supervisor', () => {
  let home: string;
  beforeEach(() => {
    // Build the fake HOME under a neutral parent, not os.tmpdir(): when this
    // suite is launched from inside a botmux review session the ambient TMPDIR is
    // the session's own /tmp/bm<uid>/<alias>/<profile>/<key> scratch, so a fake
    // HOME nested under it would itself match the session-tmp layout that
    // scrubSessionTempEnv recognises and the operator-TMPDIR positive control
    // would be stripped. /tmp is the shared temp root on the Linux/macOS hosts
    // this integration suite targets; Windows keeps os.tmpdir().
    const tempParent = process.platform === 'win32' ? tmpdir() : '/tmp';
    home = mkdtempSync(join(tempParent, 'plugin-supervisor-'));
    vi.stubEnv('HOME', home);
    // The supervisor launched below is the real entry. Started from inside a
    // bot session it moves itself into a new scope over the host's user bus
    // (core/fleet-scope.ts), and that busctl runs with a fixed PATH the systemd
    // fence's shims never see. Declare no user bus, as scripts/fenced-run.ts
    // does, and stop before launching anything if that stops hiding it.
    vi.stubEnv('BOTMUX_FENCED_RUN', '1');
    vi.stubEnv('XDG_RUNTIME_DIR', undefined);
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', undefined);
    expect(userSystemdBusEnv()).toBeUndefined();
  });
  afterEach(async () => {
    const path = pluginSupervisorStatePath();
    const state = readFleetState(path);
    if (state && state.supervisorPid > 1 && state.supervisorPid !== process.pid
      && inspectSupervisorState(state).status === 'exact') {
      process.kill(state.supervisorPid, 'SIGTERM');
      await until(() => !pidAlive(state.supervisorPid), 'supervisor shutdown');
    }
    for (const p of state?.procs ?? []) {
      if (p.pid <= 1 || p.pid === process.pid) continue;
      const inspection = inspectFleetProcess(
        p.pid, p.processStart, undefined, () => false, undefined, /* verifyPersistedCommand */ false,
      );
      if (inspection.status === 'exact') {
        signalAttestedFleetProcess(inspection.attestation, 'SIGKILL');
      }
    }
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function fixture(id: string, options: { auto?: boolean; linked?: boolean; autorestart?: boolean; killTimeoutMs?: number; body?: string; envInheritance?: 'all' | 'system'; extraEnv?: Record<string, string>; extensionlessRuntime?: 'node' | 'bun' } = {}) {
    const root = join(home, id);
    mkdirSync(join(root, 'dist', 'service'), { recursive: true });
    mkdirSync(join(root, 'dist', 'botmux-build'));
    writeFileSync(join(root, 'dist', 'package.json'), '{"type":"commonjs"}');
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: `@botmux-ai/plugin-${id}`, version: '1.0.0', keywords: ['botmux-plugin'],
      botmux: { schemaVersion: 1, id, service: { mode: options.auto ? 'auto' : 'manual' } },
    }));
    writeFileSync(join(root, 'dist', 'service', 'index.js'), `module.exports = {
      pm2: { script: ${JSON.stringify(options.extensionlessRuntime ? './service/run' : './service/server.cjs')}, args: ['hello world'],
        envInheritance: ${JSON.stringify(options.envInheritance)},
        env: { ...${JSON.stringify(options.extraEnv ?? {})}, MARKER: ${JSON.stringify(join(home, id + '.ready'))},
          OWN_VALUE: 'kept', CODEX_HOME: '/must-not-leak', BOTMUX_SESSION_ID: 'forged' },
        autorestart: ${options.autorestart !== false}, killTimeoutMs: ${options.killTimeoutMs ?? 150}, watchDelayMs: 150 }
    };`);
    writeFileSync(join(root, 'dist', 'service', 'server.cjs'), options.body ?? `
      const fs = require('node:fs');
      process.on('SIGTERM', () => process.exit(0));
      // Write the marker ATOMICALLY (tmp + rename). The reader below polls every
      // 40ms while this child writes a multi-KB JSON blob (it embeds the whole
      // env), so a plain writeFileSync lets the poller read a half-written file
      // and blow up with \`SyntaxError: JSON Parse error: Unterminated string\`
      // — MEASURED on CI, and it reads like a supervisor defect when it is only
      // a torn read. rename(2) is atomic within a filesystem, so the reader sees
      // either the old absence or the complete file, never a prefix.
      const marker = process.env.MARKER;
      const tmp = marker + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({pid: process.pid, args: process.argv.slice(2), env: process.env, cwd: process.cwd(), runtime: typeof Bun === 'undefined' ? 'node' : 'bun'}));
      fs.renameSync(tmp, marker);
      setInterval(() => {}, 1000);
    `);
    if (options.extensionlessRuntime) {
      const executable = join(root, 'dist', 'service', 'run');
      writeFileSync(executable, `#!/usr/bin/env ${options.extensionlessRuntime}\n${readFileSync(join(root, 'dist', 'service', 'server.cjs'), 'utf8')}`);
      chmodSync(executable, 0o755);
    }
    return { ...installLocalPlugin(root, { link: options.linked }), root };
  }
  function setExtensionlessRuntime(id: string, runtime: 'node' | 'bun') {
    const file = join(pluginRuntimeDir(id), 'service', 'run');
    const body = readFileSync(file, 'utf8').split('\n').slice(1).join('\n');
    writeFileSync(file, `#!/usr/bin/env ${runtime}\n${body}`);
    chmodSync(file, 0o755);
  }
  function signalFixtureBody(exitDelayMs?: number): string {
    return `
      const fs = require('node:fs');
      process.on('SIGTERM', () => {
        fs.writeFileSync(process.env.MARKER + '.term', String(process.pid));
        ${exitDelayMs === undefined ? '' : `setTimeout(() => process.exit(0), ${exitDelayMs});`}
      });
      const tmp = process.env.MARKER + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid }));
      fs.renameSync(tmp, process.env.MARKER);
      setInterval(() => {}, 1000);
    `;
  }
  const proc = (id: string) => readPluginProcesses().find(p => p.name === `botmux-plugin-${id}`);
  const readDiagnostic = (path: string): string => {
    try { return existsSync(path) ? readFileSync(path, 'utf8') : '<missing>'; }
    catch (error) { return `<unreadable: ${error instanceof Error ? error.message : String(error)}>`; }
  };
  const supervisorDiagnostics = (id?: string): string => {
    let projected = '<not requested>';
    if (id) {
      try { projected = JSON.stringify(proc(id) ?? null); }
      catch (error) { projected = `<error: ${error instanceof Error ? error.message : String(error)}>`; }
    }
    const log = readDiagnostic(join(pluginSupervisorDir(), 'supervisor.log'));
    return [
      `markerPid: ${id ? readyPid(id) ?? '<missing>' : '<not requested>'}`,
      `projected process: ${projected}`,
      `desired.json: ${readDiagnostic(pluginSupervisorDesiredPath())}`,
      `result.json: ${readDiagnostic(pluginSupervisorResultPath())}`,
      `state.json: ${readDiagnostic(pluginSupervisorStatePath())}`,
      `owner.lock: ${readDiagnostic(join(pluginSupervisorDir(), 'owner.lock'))}`,
      `supervisor.log tail:\n${log.slice(-16_000)}`,
    ].join('\n');
  };
  // A predicate that THROWS aborts the poll loop and reports the parse error as
  // the test's failure, hiding what was actually being waited for. The marker is
  // written atomically (see the fixture), so a malformed read should no longer
  // happen — but if one ever does, the honest outcome is "timed out: <id> ready",
  // not a SyntaxError masquerading as a supervisor defect.
  const readyPid = (id: string): number | undefined => {
    const marker = join(home, id + '.ready');
    if (!existsSync(marker)) return undefined;
    try { return JSON.parse(readFileSync(marker, 'utf8')).pid as number; }
    catch { return undefined; }
  };
  // ready() passes diagnostics as the 4th arg, so the 3rd-arg deadline is
  // explicit: raising the until() default alone does not extend this wait (#5005).
  const ready = (id: string) => until(() => {
    const markerPid = readyPid(id);
    return markerPid !== undefined && markerPid === proc(id)?.pid;
  }, `${id} ready`, 30_000, () => supervisorDiagnostics(id));
  const startSuccessfully = async (ids: string[]) => {
    const reports = await startPluginServices(ids);
    expect(
      reports.filter(report => report.action === 'failed'),
      `${JSON.stringify(reports)}\n${supervisorDiagnostics(ids[0])}`,
    ).toEqual([]);
    return reports;
  };
  async function expectProcessStopped(pid: number, label: string, id?: string): Promise<void> {
    // The lifecycle API must not return while the process can still execute. A
    // zombie already satisfies that contract even though kill(0) remains true
    // until its parent reaps it; keep the old PID-disappearance assertion as a
    // bounded SECOND step instead of confusing that reaping window with liveness.
    expect(
      pidAlive(pid) && !isLinuxZombie(pid),
      `${label} is still running\n${supervisorDiagnostics(id)}`,
    ).toBe(false);
    await until(
      () => !pidAlive(pid) || !isLinuxZombie(pid),
      `${label} reaped`,
      12_000,
      () => supervisorDiagnostics(id),
    );
  }

  async function stopCli(id?: string) {
    const args = ['plugin', 'service', 'stop', ...(id ? [id] : [])];
    // Keep the parent's event loop running so it can reap its supervisor child
    // while the separate CLI waits for that host to exit.
    const child = spawnTsScript(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), args, {
      env: process.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', chunk => { stderr += String(chunk); });
    child.stdout!.resume();
    const status = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('stop CLI timed out')); }, 25_000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); resolve(code); });
    });
    expect(status, stderr).toBe(0);
  }

  async function startLegacyAckHost(
    capabilities?: string[],
    stopError = false,
    options: { emptyOwnerLock?: boolean; tornAck?: boolean; ackCapabilities?: string[] } = {},
  ) {
    mkdirSync(pluginSupervisorDir(), { recursive: true });
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {
        try {
          const desired = JSON.parse(fs.readFileSync(${JSON.stringify(pluginSupervisorDesiredPath())}, 'utf8'));
          if (!desired.revision) return;
          const current = JSON.parse(fs.readFileSync(${JSON.stringify(pluginSupervisorResultPath())}, 'utf8'));
          const ack = { revision: desired.revision, pid: process.pid,
            ...(${JSON.stringify(options.tornAck)} ? {} : { processStart: current.processStart }),
            ...(${JSON.stringify(options.ackCapabilities)} ? { capabilities: ${JSON.stringify(options.ackCapabilities)} } : {}),
            ...(${JSON.stringify(stopError)} && desired.services[desired.target]?.running === false
              ? { error: 'synthetic_stop_failed' } : {}) };
          const tmp = ${JSON.stringify(pluginSupervisorResultPath())} + '.tmp';
          fs.writeFileSync(tmp, JSON.stringify(ack));
          fs.renameSync(tmp, ${JSON.stringify(pluginSupervisorResultPath())});
        } catch { /* the parent publishes/initializes atomically enough for retry */ }
      }, 25);
    `], { env: process.env, stdio: 'ignore' });
    await once(child, 'spawn');
    const processStart = readFleetDurableProcessIdentity(child.pid!);
    expect(processStart).toBeTruthy();
    writeFileSync(pluginSupervisorResultPath(), JSON.stringify({
      revision: 'legacy', pid: child.pid, processStart, ...(capabilities ? { capabilities } : {}),
    }));
    writeFileSync(join(pluginSupervisorDir(), 'owner.lock'), options.emptyOwnerLock ? '' : JSON.stringify({
      pid: child.pid,
      procStart: readProcessStartIdentity(child.pid!),
      bootId: readLinuxBootIdentity(),
    }));
    if (options.emptyOwnerLock) {
      const ownerLock = join(pluginSupervisorDir(), 'owner.lock');
      const old = new Date(Date.now() - 2_000);
      utimesSync(ownerLock, old, old);
    }
    return {
      pid: child.pid!,
      processStart: processStart!,
      stop: async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill('SIGTERM');
          await exited;
        }
        rmSync(join(pluginSupervisorDir(), 'owner.lock'), { force: true });
      },
    };
  }

  it('system-only services exclude ambient/file env across rebuild, crash restart and host recovery while legacy services retain explicit configuration', async () => {
    vi.stubEnv('SYNTH_PARENT_TOKEN', 'synthetic-parent');
    vi.stubEnv('SYNTH_EMPTY_PASSWORD', '');
    mkdirSync(join(home, '.botmux'), { recursive: true });
    writeFileSync(join(home, '.botmux', '.env'), 'SYNTH_HOME_FILE_TOKEN=synthetic-home\n');
    const isolated = fixture('isolated-env', { linked: true, envInheritance: 'system', extraEnv: { SYNTH_OWN_TOKEN: 'synthetic-own' } });
    fixture('legacy-env', { extraEnv: { SYNTH_OWN_TOKEN: 'synthetic-legacy' } });
    for (const id of ['isolated-env', 'legacy-env']) writeFileSync(join(pluginRuntimeDir(id), '.env'), 'SYNTH_CWD_FILE_TOKEN=synthetic-cwd\n');
    const check = () => {
      const value = JSON.parse(readFileSync(join(home, 'isolated-env.ready'), 'utf8'));
      expect(value.env.SYNTH_OWN_TOKEN).toBe('synthetic-own');
      expect(value.env.OWN_VALUE).toBe('kept');
      expect(value.cwd).toBe(realpathSync(pluginRuntimeDir('isolated-env')));
      for (const key of ['SYNTH_PARENT_TOKEN', 'SYNTH_EMPTY_PASSWORD', 'SYNTH_HOME_FILE_TOKEN', 'SYNTH_CWD_FILE_TOKEN']) {
        expect(Object.hasOwn(value.env, key), key).toBe(false);
      }
      return value.pid as number;
    };
    await startPluginServices(['isolated-env', 'legacy-env']);
    expect(readPluginSupervisorResult()?.capabilities).toContain(PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE);
    expect(readPluginSupervisorResult()?.capabilities).toContain(PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION);
    expect(readPluginSupervisorResult()?.capabilities).toContain(PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME);
    await ready('isolated-env'); await ready('legacy-env');
    let previous = check();
    const legacy = JSON.parse(readFileSync(join(home, 'legacy-env.ready'), 'utf8'));
    expect(legacy.env.SYNTH_PARENT_TOKEN).toBe('synthetic-parent');
    expect(Object.hasOwn(legacy.env, 'SYNTH_EMPTY_PASSWORD')).toBe(true);
    expect(legacy.env.SYNTH_OWN_TOKEN).toBe('synthetic-legacy');
    if (isBunRuntime()) expect(legacy.env.SYNTH_CWD_FILE_TOKEN).toBe('synthetic-cwd');
    writeFileSync(join(isolated.root, 'dist', 'botmux-build', 'stamp'), 'second-build');
    await until(() => readyPid('isolated-env') !== previous && readyPid('isolated-env') === proc('isolated-env')?.pid, 'linked rebuild env');
    previous = check();
    process.kill(previous, 'SIGKILL');
    await until(() => readyPid('isolated-env') !== previous && readyPid('isolated-env') === proc('isolated-env')?.pid, 'automatic restart env');
    previous = check();
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    process.kill(owner, 'SIGKILL');
    await until(() => !pidAlive(owner), 'old host exit');
    await startPluginServices(['isolated-env']);
    await until(() => readyPid('isolated-env') !== previous && readyPid('isolated-env') === proc('isolated-env')?.pid, 'reconstructed host env');
    check();
    expect(readPluginSupervisorDesired().services['isolated-env'].spec.external.envInheritance).toBe('system');
  }, 90_000);

  it.skipIf(process.platform === 'win32')('system-only extensionless Bun shebang services exclude cwd dotenv across crash restart', async () => {
    vi.stubEnv('SYNTH_PARENT_TOKEN', 'synthetic-parent');
    fixture('shebang-env', {
      envInheritance: 'system', extensionlessRuntime: 'bun', extraEnv: { SYNTH_OWN_TOKEN: 'synthetic-own' },
    });
    writeFileSync(join(pluginRuntimeDir('shebang-env'), '.env'), 'SYNTH_CWD_FILE_TOKEN=synthetic-cwd\n');
    await startPluginServices(['shebang-env']);
    await ready('shebang-env');
    const check = () => {
      const value = JSON.parse(readFileSync(join(home, 'shebang-env.ready'), 'utf8'));
      expect(value.env.SYNTH_OWN_TOKEN).toBe('synthetic-own');
      expect(Object.hasOwn(value.env, 'SYNTH_PARENT_TOKEN')).toBe(false);
      expect(Object.hasOwn(value.env, 'SYNTH_CWD_FILE_TOKEN')).toBe(false);
      return value.pid as number;
    };
    const previous = check();
    const persisted = readPluginSupervisorDesired().services['shebang-env'].spec;
    expect(persisted.external.command).toBe(PLUGIN_SERVICE_RUNTIME_PLACEHOLDER_COMMAND);
    expect(resolvePluginServiceRuntime(persisted).external.args).toContain('--no-env-file');
    process.kill(previous, 'SIGKILL');
    await until(() => readyPid('shebang-env') !== previous && readyPid('shebang-env') === proc('shebang-env')?.pid, 'shebang restart');
    check();
  }, 30_000);

  it.skipIf(process.platform === 'win32')('re-resolves a linked direct runtime on rebuild and reconciles hash and report', async () => {
    const { root } = fixture('linked-runtime', {
      linked: true, envInheritance: 'system', extensionlessRuntime: 'node',
    });
    // Watch the whole dist, so editing the entry itself triggers the rebuild.
    rmSync(join(root, 'dist', 'botmux-build'), { recursive: true, force: true });
    writeFileSync(join(pluginRuntimeDir('linked-runtime'), '.env'), 'SYNTH_CWD_FILE_TOKEN=linked-rebuild-token\n');
    await startPluginServices(['linked-runtime']);
    await ready('linked-runtime');
    const initial = JSON.parse(readFileSync(join(home, 'linked-runtime.ready'), 'utf8'));
    expect(initial.runtime).toBe('node');
    expect(initial.env.SYNTH_CWD_FILE_TOKEN).toBeUndefined();
    const initialHash = proc('linked-runtime')!.configHash;

    setExtensionlessRuntime('linked-runtime', 'bun');
    await until(() => readyPid('linked-runtime') !== initial.pid
      && readyPid('linked-runtime') === proc('linked-runtime')?.pid, 'linked runtime rebuild');
    const rebuilt = JSON.parse(readFileSync(join(home, 'linked-runtime.ready'), 'utf8'));
    expect(rebuilt.runtime).toBe('bun');
    expect(rebuilt.env.SYNTH_CWD_FILE_TOKEN).toBeUndefined();
    expect(proc('linked-runtime')!.configHash).not.toBe(initialHash);
    const desired = readPluginSupervisorDesired().services['linked-runtime'].spec;
    const refreshed = resolvePluginServiceRuntime(desired);
    expect(refreshed.external.configHash).toBe(proc('linked-runtime')!.configHash);
    expect(refreshed.external.args).toContain('--no-env-file');

    const reports = await startPluginServices(['linked-runtime']);
    expect(reports[0].action).toBe('already-running');
    expect(proc('linked-runtime')!.pid).toBe(rebuilt.pid);
  }, 30_000);

  it.skipIf(process.platform === 'win32')('re-resolves a direct runtime on crash restart and host recovery', async () => {
    fixture('crash-runtime', { envInheritance: 'system', extensionlessRuntime: 'node' });
    writeFileSync(join(pluginRuntimeDir('crash-runtime'), '.env'), 'SYNTH_CWD_FILE_TOKEN=crash-runtime-token\n');
    await startPluginServices(['crash-runtime']);
    await ready('crash-runtime');
    const initial = JSON.parse(readFileSync(join(home, 'crash-runtime.ready'), 'utf8'));
    const initialHash = proc('crash-runtime')!.configHash;

    setExtensionlessRuntime('crash-runtime', 'bun');
    process.kill(initial.pid, 'SIGKILL');
    await until(() => readyPid('crash-runtime') !== initial.pid
      && readyPid('crash-runtime') === proc('crash-runtime')?.pid, 'crash runtime refresh');
    const restarted = JSON.parse(readFileSync(join(home, 'crash-runtime.ready'), 'utf8'));
    expect(restarted.runtime).toBe('bun');
    expect(restarted.env.SYNTH_CWD_FILE_TOKEN).toBeUndefined();
    expect(proc('crash-runtime')!.configHash).not.toBe(initialHash);

    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    setExtensionlessRuntime('crash-runtime', 'node');
    process.kill(owner, 'SIGKILL');
    await until(() => !pidAlive(owner), 'runtime host exit');
    await startPluginServices(['crash-runtime']);
    await until(() => readyPid('crash-runtime') !== restarted.pid
      && readyPid('crash-runtime') === proc('crash-runtime')?.pid, 'host runtime refresh');
    const recovered = JSON.parse(readFileSync(join(home, 'crash-runtime.ready'), 'utf8'));
    expect(recovered.runtime).toBe('node');
    expect(recovered.env.SYNTH_CWD_FILE_TOKEN).toBeUndefined();
    expect(proc('crash-runtime')!.configHash).toBe(initialHash);
  }, 45_000);

  it('refuses a runtime spec when the host has only the environment capability', async () => {
    const { record } = fixture('runtime-capability', {
      envInheritance: 'system', extensionlessRuntime: 'bun',
    });
    const definition = (await loadPluginServiceDefinition(record))!;
    const spec = resolvePluginServiceSpec(record, definition);
    expect(spec.external.runtime?.resolveOnSpawn).toBe('shebang');
    const host = await startLegacyAckHost([PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE]);
    try {
      const error = await changePluginService('runtime-capability', 'start', spec).then(
        () => undefined,
        reason => reason as Error,
      );
      expect(error?.message).toContain('plugin_supervisor_env_inheritance_unsupported');
      expect(existsSync(pluginSupervisorDesiredPath())).toBe(false);
    } finally {
      await host.stop();
    }
  }, 30_000);

  it('keeps all compatible with a legacy ACK host but refuses system before changing desired', async () => {
    const { record } = fixture('legacy-protocol');
    const definition = (await loadPluginServiceDefinition(record))!;
    const host = await startLegacyAckHost();
    try {
      await changePluginService('legacy-protocol', 'start', resolvePluginServiceSpec(record, definition));
      const compatible = readPluginSupervisorDesired().services['legacy-protocol'].spec;
      expect(compatible.external.runtime).toBeUndefined();
      expect(compatible.external.jsRuntime?.resolveOnSpawn).toBe('javascript');
      expect(compatible.external.command).toBe(process.execPath);
      const before = readFileSync(pluginSupervisorDesiredPath(), 'utf8');
      const system = resolvePluginServiceSpec(record, {
        ...definition,
        pm2: { ...definition.pm2, envInheritance: 'system' },
      });
      const error = await changePluginService('legacy-protocol', 'start', system).then(
        () => undefined,
        reason => reason as Error,
      );
      expect(error?.message).toContain('plugin_supervisor_env_inheritance_unsupported');
      expect(error?.message).toContain('stop --all');
      expect(readFileSync(pluginSupervisorDesiredPath(), 'utf8')).toBe(before);
    } finally {
      await host.stop();
    }
  }, 30_000);

  it.each(['missing-result', 'missing-process-start'])('refuses system while a live owner has %s evidence', async mode => {
    const { record } = fixture(`uncertain-${mode}`);
    const definition = (await loadPluginServiceDefinition(record))!;
    const system = resolvePluginServiceSpec(record, {
      ...definition,
      pm2: { ...definition.pm2, envInheritance: 'system' },
    });
    const host = await startLegacyAckHost();
    try {
      if (mode === 'missing-result') {
        rmSync(pluginSupervisorResultPath(), { force: true });
      } else {
        const current = readPluginSupervisorResult()!;
        const withoutIdentity = { ...current, processStart: undefined };
        writeFileSync(pluginSupervisorResultPath(), JSON.stringify(withoutIdentity));
      }
      const error = await changePluginService(`uncertain-${mode}`, 'start', system).then(
        () => undefined,
        reason => reason as Error,
      );
      expect(error?.message).toContain('plugin_supervisor_env_inheritance_unsupported');
      expect(existsSync(pluginSupervisorDesiredPath())).toBe(false);
    } finally {
      await host.stop();
    }
  }, 30_000);

  async function withZombie(check: (pid: number, processStart: string) => Promise<void>) {
    // A direct Bun child can be reaped independently of this test's blocked JS
    // thread. Give the observed process a separate fixture parent instead: that
    // parent publishes the child PID, then blocks without waitpid, keeping a real
    // kernel zombie observable to BOTH test engines until we kill the fixture.
    const fixtureParent = spawn(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      child.once('spawn', () => {
        process.stdout.write(String(child.pid) + '\\n');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
      });
    `], { stdio: ['ignore', 'pipe', 'ignore'] });
    const parentExited = once(fixtureParent, 'exit');
    try {
      const zombiePid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('zombie fixture parent did not publish its child')), 5_000);
        fixtureParent.stdout!.once('data', chunk => {
          clearTimeout(timer);
          const pid = Number(String(chunk).trim());
          if (Number.isSafeInteger(pid) && pid > 1) resolve(pid);
          else reject(new Error(`invalid zombie fixture pid: ${JSON.stringify(String(chunk))}`));
        });
        fixtureParent.once('error', error => { clearTimeout(timer); reject(error); });
        fixtureParent.once('exit', code => { clearTimeout(timer); reject(new Error(`zombie fixture parent exited early: ${code}`)); });
      });
      const processStart = readFleetDurableProcessIdentity(zombiePid);
      expect(processStart).toBeTruthy();
      await until(() => isLinuxZombie(zombiePid), 'real fixture zombie', 5_000);
      await check(zombiePid, processStart!);
    } finally {
      if (fixtureParent.exitCode === null && fixtureParent.signalCode === null) fixtureParent.kill('SIGKILL');
      await parentExited;
    }
  }

  it.skipIf(process.platform !== 'linux')('does not treat a real zombie host result as alive', async () => {
    await withZombie(async (pid, processStart) => {
      expect(pluginSupervisorAlive({ revision: 'stopped', pid, processStart })).toBe(false);
    });
  });

  it.skipIf(process.platform !== 'linux')('recovers stop --all while an orphan is still a zombie', async () => {
    const id = 'zombie-orphan';
    const { record } = fixture(id, { envInheritance: 'system' });
    const spec = resolvePluginServiceSpec(record, (await loadPluginServiceDefinition(record))!);
    await withZombie(async (pid, processStart) => {
      mkdirSync(pluginSupervisorDir(), { recursive: true });
      writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({
        revision: 'before-crash', target: id, services: { [id]: { spec, running: true } },
      }));
      const startedAt = new Date().toISOString();
      writeFileSync(pluginSupervisorStatePath(), JSON.stringify({
        supervisorPid: 0, supervisorStartedAt: startedAt,
        procs: [{ name: spec.name, appId: '', pid, processStart, generation: 1, status: 'online',
          restarts: 0, lastExitCode: null, startedAt }],
      }));

      await stopPluginServices(undefined, { shutdownSupervisor: true });
      expect(isLinuxZombie(pid)).toBe(true);
      expect(readPluginSupervisorDesired().services[id].running).toBe(false);
      expect(readFleetState(pluginSupervisorStatePath())!.procs.some(p => p.pid > 1)).toBe(false);
      expect(readyPid(id)).toBeUndefined();
    });
  }, 30_000);

  it('recovers stop --all after a live supervisor loses its result', async () => {
    fixture('stop-missing-result', { envInheritance: 'system' });
    await startSuccessfully(['stop-missing-result']);
    await ready('stop-missing-result');
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    const child = proc('stop-missing-result')!.pid!;
    rmSync(pluginSupervisorResultPath(), { force: true });

    await stopPluginServices(['stop-missing-result'], { shutdownSupervisor: true });
    await expectProcessStopped(owner, 'supervisor');
    await expectProcessStopped(child, 'plugin member', 'stop-missing-result');
    expect(readPluginSupervisorDesired().services['stop-missing-result'].running).toBe(false);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);

    await startSuccessfully(['stop-missing-result']);
    await ready('stop-missing-result');
    expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).not.toBe(owner);
  }, 45_000);

  it('recovers stop --all through a stale empty owner lock and permits a later start', async () => {
    const { record } = fixture('stale-empty-owner', { envInheritance: 'system' });
    const spec = resolvePluginServiceSpec(record, (await loadPluginServiceDefinition(record))!);
    mkdirSync(pluginSupervisorDir(), { recursive: true });
    writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({
      revision: 'crashed-first-start', target: 'stale-empty-owner',
      services: { 'stale-empty-owner': { spec, running: true } },
    }));
    const before = readFileSync(pluginSupervisorDesiredPath(), 'utf8');
    const ownerLock = join(pluginSupervisorDir(), 'owner.lock');
    writeFileSync(ownerLock, '');
    await delay(1_200);

    const error = await changePluginService('stale-empty-owner', 'start', spec).then(
      () => undefined,
      reason => reason as Error,
    );
    expect(error?.message).toContain('plugin_supervisor_env_inheritance_unsupported');
    expect(readFileSync(pluginSupervisorDesiredPath(), 'utf8')).toBe(before);

    await stopPluginServices(['stale-empty-owner'], { shutdownSupervisor: true });
    expect(readPluginSupervisorDesired().services['stale-empty-owner'].running).toBe(false);
    expect(existsSync(ownerLock)).toBe(false);
    expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).toBe(0);

    await startPluginServices(['stale-empty-owner']);
    await ready('stale-empty-owner');
    // The outer budget must cover the WHOLE body, not just the ready() wait.
    // In the #5005 CI failure the pre-ready recovery had already used ~31.7s of
    // the old 45s case budget before the 12s ready deadline fired at 43.66s; with
    // ready() now allowed 30s, a 45s outer cap would still preempt it. 90s fits
    // the observed ~32s pre-ready + 30s ready worst case with headroom.
  }, 90_000);

  it('atomically stops every desired member during stale recovery without starting any entry', async () => {
    mkdirSync(pluginSupervisorDir(), { recursive: true });
    const ownerLock = join(pluginSupervisorDir(), 'owner.lock');
    writeFileSync(ownerLock, '');
    const old = new Date(Date.now() - 2_000);
    utimesSync(ownerLock, old, old);
    const services: Record<string, unknown> = {};
    for (const id of ['recovery-a', 'recovery-b']) {
      const marker = join(home, `${id}.started`);
      const script = join(home, `${id}.cjs`);
      writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);\n`);
      services[id] = {
        running: true,
        spec: {
          name: `botmux-plugin-${id}`, appId: '', botIndex: -1, logBaseName: id,
          external: {
            command: process.execPath, args: [script], cwd: home, env: {},
            envInheritance: 'system', autorestart: true, configHash: `stop-all-${id}`,
          },
        },
      };
    }
    writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify({ revision: 'crashed', target: 'recovery-a', services }));

    await stopPluginServices(undefined, { shutdownSupervisor: true });
    expect(existsSync(join(home, 'recovery-a.started'))).toBe(false);
    expect(existsSync(join(home, 'recovery-b.started'))).toBe(false);
    const desired = readPluginSupervisorDesired();
    expect(desired.services['recovery-a'].running).toBe(false);
    expect(desired.services['recovery-b'].running).toBe(false);
    expect(existsSync(ownerLock)).toBe(false);
    expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).toBe(0);
  }, 45_000);

  it('stops every running desired with a fully identified dead result and never resurrects a sibling', async () => {
    const ids = ['dead-result-a', 'dead-result-b'];
    for (const id of ids) fixture(id, { envInheritance: 'system' });
    await startSuccessfully(ids);
    for (const id of ids) await ready(id);
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    const childPids = ids.map(id => proc(id)!.pid!);
    process.kill(owner, 'SIGKILL');
    await until(() => !pidAlive(owner), 'dead-result host exit');
    for (const pid of childPids) process.kill(pid, 'SIGKILL');
    await until(() => childPids.every(pid => !pidAlive(pid)), 'dead-result children exit');

    await stopPluginServices(undefined, { shutdownSupervisor: true });
    const desired = readPluginSupervisorDesired();
    for (const id of ids) expect(desired.services[id].running).toBe(false);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
    expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).toBe(0);

    await startSuccessfully([ids[0]]);
    await ready(ids[0]);
    expect(proc(ids[1])?.pid).toBeUndefined();
    expect(proc(ids[1])?.status).toBe('stopped');
    expect(JSON.parse(readFileSync(join(home, 'dead-result-b.ready'), 'utf8')).pid).toBe(childPids[1]);
  }, 45_000);

  it.each(['full-result', 'missing-result', 'missing-process-start', 'empty-owner-missing-result'])(
    'recovers a half-shutdown state twice without resurrecting a sibling: %s', async mode => {
      const ids = ['half-a', 'half-b'];
      for (const id of ids) fixture(id, { envInheritance: 'system' });
      await startSuccessfully(ids);
      for (const id of ids) {
        await ready(id);
        await changePluginService(id, 'stop');
      }
      const owner = readPluginSupervisorResult()!.pid;
      process.kill(owner, 'SIGKILL');
      await until(() => !pidAlive(owner), 'half-shutdown host exit');
      const ownerLock = join(pluginSupervisorDir(), 'owner.lock');
      if (mode === 'missing-result' || mode === 'empty-owner-missing-result') {
        rmSync(pluginSupervisorResultPath(), { force: true });
      }
      if (mode === 'missing-process-start') {
        const current = readPluginSupervisorResult()!;
        writeFileSync(pluginSupervisorResultPath(), JSON.stringify({ ...current, processStart: undefined }));
      } else if (mode === 'empty-owner-missing-result') {
        writeFileSync(ownerLock, '');
        const old = new Date(Date.now() - 2_000);
        utimesSync(ownerLock, old, old);
      }

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await stopPluginServices(undefined, { shutdownSupervisor: true });
      }
      const desired = readPluginSupervisorDesired();
      for (const id of ids) expect(desired.services[id].running).toBe(false);
      expect(existsSync(ownerLock)).toBe(false);
      expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).toBe(0);

      await startSuccessfully([ids[0]]);
      await ready(ids[0]);
      expect(proc(ids[1])?.pid).toBeUndefined();
      expect(proc(ids[1])?.status).toBe('stopped');
    }, 60_000);

  it('recovers state-only live orphans without a result or owner lock', async () => {
    const ids = ['state-orphan-a', 'state-orphan-b'];
    for (const id of ids) fixture(id, { envInheritance: 'system' });
    await startSuccessfully(ids);
    for (const id of ids) await ready(id);
    const owner = readPluginSupervisorResult()!.pid;
    const childPids = ids.map(id => proc(id)!.pid!);
    process.kill(owner, 'SIGKILL');
    await until(() => !pidAlive(owner), 'state-orphan host exit');
    rmSync(pluginSupervisorResultPath(), { force: true });
    rmSync(join(pluginSupervisorDir(), 'owner.lock'), { force: true });
    const state = readFleetState(pluginSupervisorStatePath())!;
    state.supervisorPid = 0;
    writeFileSync(pluginSupervisorStatePath(), JSON.stringify(state));

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await stopPluginServices(undefined, { shutdownSupervisor: true });
    }
    for (const pid of childPids) await expectProcessStopped(pid, 'orphaned plugin member');
    const desired = readPluginSupervisorDesired();
    for (const id of ids) expect(desired.services[id].running).toBe(false);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
    expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).toBe(0);

    await startSuccessfully([ids[0]]);
    await ready(ids[0]);
    expect(proc(ids[1])?.pid).toBeUndefined();
    expect(proc(ids[1])?.status).toBe('stopped');
  }, 60_000);

  it.each(['missing', 'mismatched'])('rejects live state with %s identity without launching a competing host', async mode => {
    const ids = ['triad-a', 'triad-b'];
    for (const id of ids) fixture(id, { envInheritance: 'system' });
    await startSuccessfully(ids);
    for (const id of ids) await ready(id);
    const owner = readPluginSupervisorResult()!.pid;
    const childPids = ids.map(id => proc(id)!.pid!);
    const ownerLock = join(pluginSupervisorDir(), 'owner.lock');
    try {
      rmSync(pluginSupervisorResultPath(), { force: true });
      const state = readFleetState(pluginSupervisorStatePath())!;
      if (mode === 'mismatched') state.supervisorProcessStart = 'contradictory-identity';
      else delete state.supervisorProcessStart;
      writeFileSync(pluginSupervisorStatePath(), JSON.stringify(state));
      writeFileSync(ownerLock, '');
      const old = new Date(Date.now() - 2_000);
      utimesSync(ownerLock, old, old);
      const ownerInode = statSync(ownerLock).ino;
      const ownerBefore = readFileSync(ownerLock, 'utf8');
      const desiredBefore = readFileSync(pluginSupervisorDesiredPath(), 'utf8');

      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(stopPluginServices(undefined, { shutdownSupervisor: true })).rejects.toThrow();
        expect(pidAlive(owner)).toBe(true);
        for (const pid of childPids) expect(pidAlive(pid)).toBe(true);
        expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).toBe(owner);
        expect(readPluginSupervisorResult()).toBeUndefined();
        expect(existsSync(ownerLock)).toBe(true);
        expect(statSync(ownerLock).ino).toBe(ownerInode);
        expect(readFileSync(ownerLock, 'utf8')).toBe(ownerBefore);
        expect(readFileSync(pluginSupervisorDesiredPath(), 'utf8')).toBe(desiredBefore);
        const desired = readPluginSupervisorDesired();
        for (const id of ids) expect(desired.services[id].running).toBe(true);
      }
    } finally {
      if (pidAlive(owner)) process.kill(owner, 'SIGKILL');
      for (const pid of childPids) {
        if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
      }
      rmSync(ownerLock, { force: true });
    }
  }, 30_000);

  it('rejects a legacy ACK and rolls back the admitted system service', async () => {
    const { record } = fixture('downgraded-ack', { extensionlessRuntime: 'bun' });
    const definition = (await loadPluginServiceDefinition(record))!;
    const system = resolvePluginServiceSpec(record, {
      ...definition,
      pm2: { ...definition.pm2, envInheritance: 'system' },
    });
    const host = await startLegacyAckHost([
      PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE,
      PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
    ], false, { ackCapabilities: [PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE] });
    try {
      const error = await changePluginService('downgraded-ack', 'start', system).then(
        () => undefined,
        reason => reason as Error,
      );
      expect(error?.message).toContain('plugin_supervisor_env_inheritance_unsupported');
      // The capable preflight passed, but the response was deliberately
      // rewritten without the capability. The compensation stop must cancel
      // the admitted intent rather than leaving a failed start running.
      expect(readPluginSupervisorDesired().services['downgraded-ack'].spec.external.envInheritance).toBe('system');
      expect(readPluginSupervisorDesired().services['downgraded-ack'].running).toBe(false);
    } finally {
      await host.stop();
    }
  }, 30_000);

  it('does not launch a recovery host during torn capability compensation', async () => {
    const { record } = fixture('torn-capability-ack');
    const definition = (await loadPluginServiceDefinition(record))!;
    const system = resolvePluginServiceSpec(record, {
      ...definition,
      pm2: { ...definition.pm2, envInheritance: 'system' },
    });
    const host = await startLegacyAckHost([
      PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE,
      PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
    ], false, { emptyOwnerLock: true, tornAck: true });
    try {
      const error = await changePluginService('torn-capability-ack', 'start', system).then(
        () => undefined,
        reason => reason as Error,
      );
      expect(error?.message).toContain('plugin_supervisor_env_inheritance_unsupported');
      expect(readPluginSupervisorDesired().services['torn-capability-ack'].running).toBe(false);
      expect(readPluginSupervisorResult()?.pid).toBe(host.pid);
      expect(readPluginSupervisorResult()?.processStart).toBeUndefined();
      await delay(1_500);
      expect(readFleetState(pluginSupervisorStatePath())).toBeNull();
    } finally {
      await host.stop();
    }
  }, 30_000);

  it('reports both capability and compensation errors when the rollback stop fails', async () => {
    const { record } = fixture('rollback-failure', { extensionlessRuntime: 'bun' });
    const definition = (await loadPluginServiceDefinition(record))!;
    const system = resolvePluginServiceSpec(record, {
      ...definition,
      pm2: { ...definition.pm2, envInheritance: 'system' },
    });
    const host = await startLegacyAckHost([
      PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE,
      PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
    ], true, { ackCapabilities: [PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE] });
    try {
      const error = await changePluginService('rollback-failure', 'start', system).then(
        () => undefined,
        reason => reason as Error,
      );
      expect(error?.message).toContain('plugin_supervisor_env_inheritance_unsupported');
      expect(error?.message).toContain('plugin_supervisor_env_inheritance_cleanup_failed');
      expect(error?.message).toContain('synthetic_stop_failed');
    } finally {
      await host.stop();
    }
  }, 30_000);

  it('explicit stop --all exits the host and releases its owner lock after stopping members', async () => {
    fixture('one');
    fixture('two');
    await startPluginServices(['one', 'two']);
    await ready('one');
    await ready('two');
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    const one = proc('one')!.pid!;
    const two = proc('two')!.pid!;
    await stopCli('one');
    await expectProcessStopped(one, 'first plugin member', 'one');
    expect(proc('two')!.pid).toBe(two);
    expect(pidAlive(two)).toBe(true);
    expect(pidAlive(owner)).toBe(true);
    await stopCli('--all');
    await expectProcessStopped(two, 'second plugin member', 'two');
    await expectProcessStopped(owner, 'supervisor');
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
    expect(readFleetState(pluginSupervisorStatePath())!.supervisorPid).toBe(0);
  }, 60_000);

  it('keeps the host for implicit stop and exits an already idle host only for explicit --all', async () => {
    fixture('idle');
    await startPluginServices(['idle']);
    await ready('idle');
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    await stopCli();
    expect(pidAlive(owner)).toBe(true);
    expect(proc('idle')!.pid).toBeUndefined();
    await stopCli('--all');
    await expectProcessStopped(owner, 'supervisor');
    const closedResult = readFileSync(pluginSupervisorResultPath(), 'utf8');
    await stopCli('--all');
    expect(readFileSync(pluginSupervisorResultPath(), 'utf8')).toBe(closedResult);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
  }, 60_000);

  it('explicit --all cancels a failed start restart even without an installed registry member', async () => {
    const { record } = fixture('template');
    const spec = resolvePluginServiceSpec(record, (await loadPluginServiceDefinition(record))!);
    spec.name = 'botmux-plugin-unregistered';
    // Exercise the real OS exec failure, not a module-load failure after the
    // runtime has already spawned. Legacy records have no runtime metadata, so
    // their explicit command remains the exec target.
    spec.external.runtime = undefined;
    delete spec.external.jsRuntime;
    spec.external.command = join(home, 'missing-executable');
    await expect(changePluginService('unregistered', 'start', spec)).rejects.toThrow();
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    await stopCli('--all');
    expect(readPluginSupervisorDesired().services.unregistered.running).toBe(false);
    await expectProcessStopped(owner, 'supervisor');
    await delay(800);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
    expect(readPluginProcesses().every(p => !p.pid && p.status === 'stopped')).toBe(true);
  }, 60_000);

  it('keeps shutdown signals idempotent during asynchronous member cleanup', async () => {
    fixture('repeated-signal', { killTimeoutMs: 1_500, body: signalFixtureBody() });
    await startPluginServices(['repeated-signal']);
    await ready('repeated-signal');
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    process.kill(owner, 'SIGTERM');
    await until(() => existsSync(join(home, 'repeated-signal.ready.term')), 'member stop started');
    process.kill(owner, 'SIGTERM');
    await until(() => !pidAlive(owner), 'host exits after repeated signal', 8_000);
    const stopped = readFleetState(pluginSupervisorStatePath());
    expect(stopped?.supervisorPid).toBe(0);
    expect(stopped?.procs).toMatchObject([{ pid: 0, status: 'stopped' }]);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
  }, 30_000);

  it('reconciles an exited member when the stop deadline expires during a host pause', async () => {
    fixture('paused-stop', { killTimeoutMs: 1_000, body: signalFixtureBody(200) });
    await startPluginServices(['paused-stop']);
    await ready('paused-stop');
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    process.kill(owner, 'SIGTERM');
    await until(() => existsSync(join(home, 'paused-stop.ready.term')), 'member stop before pause');
    process.kill(owner, 'SIGSTOP');
    await delay(6_200);
    process.kill(owner, 'SIGCONT');
    await until(() => !pidAlive(owner), 'paused host exits', 8_000);
    const stopped = readFleetState(pluginSupervisorStatePath());
    expect(stopped?.supervisorPid).toBe(0);
    expect(stopped?.procs).toMatchObject([{ pid: 0, status: 'stopped' }]);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
  }, 30_000);

  it('starts the post-SIGKILL deadline after escalation across a host pause', async () => {
    fixture('paused-kill', { killTimeoutMs: 1_000, body: signalFixtureBody() });
    await startPluginServices(['paused-kill']);
    await ready('paused-kill');
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    const member = proc('paused-kill')!.pid!;
    process.kill(owner, 'SIGTERM');
    await until(() => existsSync(join(home, 'paused-kill.ready.term')), 'member stop before kill pause');
    process.kill(member, 'SIGSTOP');
    process.kill(owner, 'SIGSTOP');
    await delay(6_200);
    process.kill(owner, 'SIGCONT');
    await until(() => !pidAlive(owner), 'host exits after delayed escalation', 12_000);
    const stopped = readFleetState(pluginSupervisorStatePath());
    expect(stopped?.supervisorPid).toBe(0);
    expect(stopped?.procs).toMatchObject([{ pid: 0, status: 'stopped' }]);
    expect(existsSync(join(pluginSupervisorDir(), 'owner.lock'))).toBe(false);
  }, 30_000);

  it('installs and queries without creating a supervisor; update/uninstall guard checks actual liveness', async () => {
    const { root, runtimeDir } = fixture('demo');
    expect((await listPluginServiceStatus())[0].status).toBe('stopped');
    expect(existsSync(pluginSupervisorStatePath())).toBe(false);
    expect((await startPluginServices(['demo']))[0].action).toBe('started');
    await ready('demo');
    const pid = proc('demo')!.pid;
    const seen = JSON.parse(readFileSync(join(home, 'demo.ready'), 'utf8'));
    expect(seen.args).toEqual(['hello world']);
    expect(seen.env.OWN_VALUE).toBe('kept');
    expect(seen.env.CODEX_HOME).toBeUndefined();
    expect(seen.env.BOTMUX_SESSION_ID).toBeUndefined();
    expect(() => installLocalPlugin(root)).toThrow('plugin_service_running');
    expect(() => assertPluginServiceStopped('demo', 'uninstall')).toThrow('plugin_service_running');
    expect((await startPluginServices(['demo']))[0].action).toBe('already-running');
    expect(proc('demo')!.pid).toBe(pid);
    expect((await stopPluginServices(['demo']))[0].action).toBe('stopped');
    await expectProcessStopped(pid!, 'plugin member');
    expect(() => installLocalPlugin(root)).not.toThrow();
    expect((await deletePluginServices(['demo']))[0].action).toBe('deleted');
    expect(readPluginSupervisorDesired().services.demo).toBeUndefined();
    expect(readFleetState(pluginSupervisorStatePath())!.procs).toEqual([]);
    expect(existsSync(runtimeDir)).toBe(true);
    expect(existsSync(join(home, '.botmux', 'pm2', 'pm2.pid'))).toBe(false);
  }, 30_000);

  it('adds and removes services dynamically without restarting another member', async () => {
    fixture('one');
    expect((await startPluginServices(['one']))[0].action).toBe('started');
    await ready('one');
    const pid = proc('one')!.pid;
    fixture('two');
    expect((await startPluginServices(['two']))[0].action).toBe('started');
    await ready('two');
    expect(proc('one')!.pid).toBe(pid);
    const secondPid = proc('two')!.pid;
    expect((await deletePluginServices(['two']))[0].action).toBe('deleted');
    await expectProcessStopped(secondPid!, 'removed plugin member', 'two');
    expect(proc('one')!.pid).toBe(pid);
  }, 30_000);

  it('honours autoOnly and keeps a stopped manual service stopped', async () => {
    fixture('automatic', { auto: true });
    fixture('manual');
    expect((await startPluginServices(undefined, { autoOnly: true })).map(r => r.pluginId)).toEqual(['automatic']);
    await ready('automatic');
    expect(proc('manual')).toBeUndefined();
    await startPluginServices(['manual']);
    await ready('manual');
    const manualPid = proc('manual')!.pid;
    await stopPluginServices(undefined, { autoOnly: true });
    expect(proc('manual')!.pid).toBe(manualPid);
    await stopPluginServices(['manual']);
    await startPluginServices(undefined, { autoOnly: true });
    expect(proc('manual')!.status).toBe('stopped');
  }, 30_000);

  it('restarts a crashed service but never resurrects a deleted member', async () => {
    fixture('crash');
    await startPluginServices(['crash']);
    await ready('crash');
    const oldPid = proc('crash')!.pid!;
    process.kill(oldPid, 'SIGKILL');
    await until(() => !!proc('crash')?.pid && proc('crash')!.pid !== oldPid, 'crash restart');
    await ready('crash');
    process.kill(proc('crash')!.pid!, 'SIGKILL');
    expect((await deletePluginServices(['crash']))[0].action).toBe('deleted');
    await delay(700); // exceeds the known crash backoff; proves cancellation
    expect(proc('crash')).toBeUndefined();
  }, 30_000);

  it('honours autorestart=false and escalates a non-cooperative stop', async () => {
    fixture('once', { autorestart: false });
    await startPluginServices(['once']);
    await ready('once');
    process.kill(proc('once')!.pid!, 'SIGKILL');
    await until(() => proc('once')?.status === 'stopped', 'autorestart=false');
    await delay(600);
    expect(proc('once')!.pid).toBeUndefined();
    fixture('stubborn', { body: `process.on('SIGTERM',()=>{});
      const fs = require('fs'); const tmp = process.env.MARKER + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({pid:process.pid})); fs.renameSync(tmp, process.env.MARKER);
      setInterval(()=>{},1000);` });
    await startPluginServices(['stubborn']);
    await ready('stubborn');
    const pid = proc('stubborn')!.pid!;
    const start = Date.now();
    expect((await stopPluginServices(['stubborn']))[0].action).toBe('stopped');
    expect(Date.now() - start).toBeLessThan(5_000);
    await expectProcessStopped(pid, 'non-cooperative plugin member', 'stubborn');
  }, 30_000);

  it('watches linked builds and disables the watcher on stop', async () => {
    const { root } = fixture('linked', { linked: true });
    await startPluginServices(['linked']);
    await ready('linked');
    const oldPid = proc('linked')!.pid;
    writeFileSync(join(root, 'dist', 'botmux-build', 'stamp'), 'new build');
    await until(() => !!proc('linked')?.pid && proc('linked')!.pid !== oldPid, 'linked rebuild');
    await ready('linked');
    const nextPid = proc('linked')!.pid!;
    await stopPluginServices(['linked']);
    writeFileSync(join(root, 'dist', 'botmux-build', 'stamp'), 'another build');
    await delay(800);
    await expectProcessStopped(nextPid, 'stopped linked plugin member', 'linked');
    expect(proc('linked')!.status).toBe('stopped');
  }, 30_000);

  it('replaces changed configuration, waits for the old pid, and preserves argument boundaries', async () => {
    const { record } = fixture('config');
    const definition = (await loadPluginServiceDefinition(record))!;
    const first = resolvePluginServiceSpec(record, definition);
    await changePluginService('config', 'start', first);
    await ready('config');
    const oldPid = proc('config')!.pid!;
    definition.pm2.args = ['changed argument'];
    const second = resolvePluginServiceSpec(record, definition);
    await changePluginService('config', 'start', second);
    await ready('config');
    await expectProcessStopped(oldPid, 'previous plugin generation');
    expect(JSON.parse(readFileSync(join(home, 'config.ready'), 'utf8')).args).toEqual(['changed argument']);
    expect(proc('config')!.configHash).toBe(second.external.configHash);
  }, 30_000);

  it('requires an explicit stop when a linked service exits but its watcher remains armed', async () => {
    const { root } = fixture('watched-exit', { linked: true, autorestart: false });
    await startPluginServices(['watched-exit']);
    await ready('watched-exit');
    const pid = proc('watched-exit')!.pid!;
    process.kill(pid, 'SIGKILL');
    await until(() => !proc('watched-exit')?.pid, 'linked child exit');
    expect(() => installLocalPlugin(root)).toThrow('plugin_service_running');
    await stopPluginServices(['watched-exit']);
    expect(() => installLocalPlugin(root)).not.toThrow();
  }, 30_000);

  it.skipIf(process.platform === 'win32')('isolates a broken linked watcher from other services', async () => {
    const { root } = fixture('broken-watch', { linked: true });
    fixture('unrelated');
    await startPluginServices(['broken-watch', 'unrelated']);
    await ready('broken-watch');
    await ready('unrelated');
    const first = proc('broken-watch')!.pid;
    const second = proc('unrelated')!.pid;
    const buildDir = join(root, 'dist', 'botmux-build');
    rmSync(buildDir, { recursive: true });
    symlinkSync('botmux-build', buildDir); // ELOOP even when tests run as root
    await delay(700);
    expect(proc('broken-watch')!.pid).toBe(first);
    expect(proc('unrelated')!.pid).toBe(second);
    expect(pidAlive(first!)).toBe(true);
    expect(pidAlive(second!)).toBe(true);
  }, 30_000);

  it('recovers orphaned children after owner SIGKILL without reviving an explicitly stopped service', async () => {
    fixture('survivor');
    fixture('stopped', { autorestart: false });
    await startPluginServices(['survivor', 'stopped']);
    await ready('survivor');
    await ready('stopped');
    process.kill(proc('stopped')!.pid!, 'SIGKILL');
    await until(() => proc('stopped')?.status === 'stopped', 'natural exit');
    await stopPluginServices(['stopped']); // must persist stop even if already down
    expect(readPluginSupervisorDesired().services.stopped.running).toBe(false);
    const oldPid = proc('survivor')!.pid!;
    const owner = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    process.kill(owner, 'SIGKILL');
    await until(() => !pidAlive(owner), 'killed owner');
    expect((await startPluginServices(['survivor']))[0].action).not.toBe('failed');
    await ready('survivor');
    expect(proc('survivor')!.pid).not.toBe(oldPid);
    await expectProcessStopped(oldPid, 'previous plugin generation');
    expect(proc('stopped')!.status).toBe('stopped');
    expect(readFleetState(pluginSupervisorStatePath())!.procs.filter(p => p.pid > 1)).toHaveLength(1);
  }, 30_000);

  it('reports exec failure and removes its pending restart before allowing uninstall', async () => {
    const { record } = fixture('missing');
    const spec = resolvePluginServiceSpec(record, (await loadPluginServiceDefinition(record))!);
    spec.external.runtime = undefined;
    delete spec.external.jsRuntime;
    spec.external.command = join(home, 'no-such-executable');
    await expect(changePluginService('missing', 'start', spec)).rejects.toThrow();
    expect(() => assertPluginServiceStopped('missing', 'uninstall')).toThrow('plugin_service_running');
    expect((await deletePluginServices(['missing']))[0].action).toBe('deleted');
    await delay(700);
    expect(proc('missing')).toBeUndefined();
    expect(readFleetState(pluginSupervisorStatePath())!.procs).toEqual([]);
  }, 30_000);

  it('fails closed on a malformed acknowledgement instead of approving an update', async () => {
    const { root } = fixture('corrupt');
    await startPluginServices(['corrupt']);
    await ready('corrupt');
    writeFileSync(pluginSupervisorResultPath(), '{}');
    expect(() => installLocalPlugin(root)).toThrow('plugin_supervisor_invalid_result');
    expect(() => assertPluginServiceStopped('corrupt', 'uninstall')).toThrow('plugin_supervisor_invalid_result');
  }, 30_000);

  it('recovers and starts a plugin service when its persisted pid was recycled by an unrelated process', async () => {
    fixture('recycled', { auto: true });
    const unrelated = spawn(process.execPath, ['-e', `console.log('ready'); setInterval(() => {}, 1000);`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      await new Promise<void>((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => reject(new Error('unrelated fixture did not become ready')), 5_000);
        unrelated.stdout!.on('data', (chunk: Buffer) => {
          output += chunk.toString();
          if (output.includes('ready')) { clearTimeout(timer); resolve(); }
        });
        unrelated.once('error', error => { clearTimeout(timer); reject(error); });
        unrelated.once('exit', () => { clearTimeout(timer); reject(new Error('unrelated fixture exited before ready')); });
      });
      const currentIdentity = readFleetDurableProcessIdentity(unrelated.pid!);
      if (!currentIdentity) throw new Error('cannot read unrelated fixture identity');
      mkdirSync(join(home, '.botmux', 'plugin-supervisor'), { recursive: true });
      writeFileSync(pluginSupervisorStatePath(), JSON.stringify({
        supervisorPid: 0,
        supervisorStartedAt: '2026-01-01T00:00:00.000Z',
        procs: [{
          name: 'botmux-plugin-recycled',
          appId: '',
          pid: unrelated.pid,
          generation: 1,
          status: 'online',
          restarts: 0,
          lastExitCode: null,
          startedAt: '2026-01-01T00:00:00.000Z',
          processStart: `${currentIdentity}:recycled`,
        }],
      }));
      const reports = await startPluginServices(['recycled']);
      expect(reports[0].action).toBe('started');
      await ready('recycled');
      expect(proc('recycled')!.status).toBe('online');
      expect(proc('recycled')!.pid).not.toBe(unrelated.pid);
      expect(pidAlive(unrelated.pid!)).toBe(true);
    } finally {
      // Never persist the test runner's PID: even a failed start leaves teardown
      // with only this dedicated fixture child, never process.kill(process.pid).
      if (unrelated.exitCode === null && unrelated.signalCode === null) {
        const exited = once(unrelated, 'exit');
        unrelated.kill('SIGKILL');
        await exited;
      }
    }
  }, 30_000);

  it('scrubs session-scoped TMPDIR/TMP/TEMP when launched from an agent session but keeps operator TMPDIR', async () => {
    const sessionScratch = sessionTempDir(join(home, '.botmux', 'data'), 'sess-origin');
    vi.stubEnv('TMPDIR', sessionScratch);
    vi.stubEnv('TMP', sessionScratch);
    vi.stubEnv('TEMP', sessionScratch);
    fixture('from-session');
    expect((await startPluginServices(['from-session']))[0].action).toBe('started');
    await ready('from-session');
    const seenSession = JSON.parse(readFileSync(join(home, 'from-session.ready'), 'utf8'));
    expect(seenSession.env.TMPDIR).toBeUndefined();
    expect(seenSession.env.TMP).toBeUndefined();
    expect(seenSession.env.TEMP).toBeUndefined();

    // Tear down the supervisor so the next launch starts fresh with an operator TMPDIR.
    const state = readFleetState(pluginSupervisorStatePath());
    if (state && state.supervisorPid > 1 && pidAlive(state.supervisorPid)) {
      process.kill(state.supervisorPid, 'SIGTERM');
      await until(() => !pidAlive(state.supervisorPid), 'supervisor shutdown for operator tmpdir check');
    }

    const operatorTmp = join(home, 'operator-tmp');
    mkdirSync(operatorTmp, { recursive: true });
    vi.stubEnv('TMPDIR', operatorTmp);
    vi.stubEnv('TMP', operatorTmp);
    vi.stubEnv('TEMP', operatorTmp);
    fixture('from-operator');
    expect((await startPluginServices(['from-operator']))[0].action).toBe('started');
    await ready('from-operator');
    const seenOperator = JSON.parse(readFileSync(join(home, 'from-operator.ready'), 'utf8'));
    expect(seenOperator.env.TMPDIR).toBe(operatorTmp);
    expect(seenOperator.env.TMP).toBe(operatorTmp);
    expect(seenOperator.env.TEMP).toBe(operatorTmp);
  }, 30_000);

  it('scrubs a session TMPDIR minted under the worker HOME when the CLI HOME is overridden per-bot', async () => {
    // Regression: a supported per-bot `env.HOME` override means the nested
    // `botmux plugin` process has a HOME different from the worker HOME that
    // minted the session scratch. The path must be recognised by its layout, not
    // by recomputing roots from the scrubber's HOME. The fixture HOME stays
    // `home` so plugin install, supervisor state and marker paths keep working;
    // only the TMPDIR value's origin HOME differs (the harness-safe shape of the
    // production mismatch).
    const workerHome = mkdtempSync(join(tmpdir(), 'plugin-worker-home-'));
    try {
      vi.stubEnv('HOME', workerHome);
      const foreignScratch = sessionTempDir(join(workerHome, '.botmux', 'data'), 'sess-home-override');
      vi.stubEnv('HOME', home);
      vi.stubEnv('TMPDIR', foreignScratch);
      vi.stubEnv('TMP', foreignScratch);
      vi.stubEnv('TEMP', foreignScratch);

      fixture('home-override');
      expect((await startPluginServices(['home-override']))[0].action).toBe('started');
      await ready('home-override');
      const seen = JSON.parse(readFileSync(join(home, 'home-override.ready'), 'utf8'));
      expect(seen.env.TMPDIR, 'cross-HOME session TMPDIR must be scrubbed').toBeUndefined();
      expect(seen.env.TMP).toBeUndefined();
      expect(seen.env.TEMP).toBeUndefined();
    } finally {
      rmSync(workerHome, { recursive: true, force: true });
    }
  }, 30_000);

  it('scrubs a nested session-tmp cache descendant through the real plugin chain', async () => {
    // R4 review 6141033366: a cache spelling whose scratch descendant itself
    // contains a segment named `session-tmp` must still be recognised via the
    // outer `.cache/botmux/session-tmp` root (the predicate must scan every
    // three-component sequence, not only the last `session-tmp` segment).
    const nestedWorkerParent = process.platform === 'win32' ? tmpdir() : '/tmp';
    const workerHome = mkdtempSync(join(nestedWorkerParent, 'plugin-nested-worker-'));
    try {
      const cacheRoot = join(workerHome, '.cache', 'botmux', 'session-tmp');
      const scratchLeaf = sessionTempDir(join(workerHome, '.botmux', 'data'), 'sess-nested', cacheRoot);
      const nestedScratch = join(scratchLeaf, 'session-tmp', 'nested');
      vi.stubEnv('TMPDIR', nestedScratch);
      vi.stubEnv('TMP', nestedScratch);
      vi.stubEnv('TEMP', nestedScratch);

      fixture('nested-cache');
      expect((await startPluginServices(['nested-cache']))[0].action).toBe('started');
      await ready('nested-cache');
      const seen = JSON.parse(readFileSync(join(home, 'nested-cache.ready'), 'utf8'));
      expect(seen.env.TMPDIR, 'nested session-tmp cache descendant must be scrubbed').toBeUndefined();
      expect(seen.env.TMP).toBeUndefined();
      expect(seen.env.TEMP).toBeUndefined();
    } finally {
      rmSync(workerHome, { recursive: true, force: true });
    }
  }, 30_000);

  it('keeps an updater activation journal owned until rollback or success settles it', async () => {
    fixture('activation-race');
    await startSuccessfully(['activation-race']);
    await ready('activation-race');
    const resume = await prepareStandalonePluginSupervisorSwap({ activation: true });
    const journalBefore = readFileSync(pluginSupervisorSwapJournalPath(), 'utf8');
    const desiredBefore = readPluginSupervisorDesired();
    const resultBefore = readPluginSupervisorResult();

    await expect(startPluginServices(['activation-race'])).rejects.toThrow('plugin_supervisor_update_active');
    for (const operation of ['stop', 'remove'] as const) {
      await expect(changePluginService('activation-race', operation)).rejects.toThrow('plugin_supervisor_update_active');
    }
    await expect(changePluginService('', 'stop-all')).rejects.toThrow('plugin_supervisor_update_active');
    expect(readFileSync(pluginSupervisorSwapJournalPath(), 'utf8')).toBe(journalBefore);
    expect(readPluginSupervisorDesired()).toEqual(desiredBefore);
    expect(readPluginSupervisorResult()).toEqual(resultBefore);

    // The original updater must still be able to settle a rollback after the
    // rejected concurrent start; consuming/clearing its journal would make this
    // resume a no-op and strand the activation target.
    await resume();
    await ready('activation-race');
    expect(readPluginSupervisorDesired().services['activation-race'].running).toBe(true);
    expect(existsSync(pluginSupervisorSwapJournalPath())).toBe(false);
  }, 30_000);

  it('converges a legacy online host and normalizes historical JavaScript desired state on ordinary start', async () => {
    fixture('legacy-upgrade');
    await startSuccessfully(['legacy-upgrade']);
    await ready('legacy-upgrade');
    const ownerBefore = readFleetState(pluginSupervisorStatePath())!.supervisorPid;
    const childBefore = readyPid('legacy-upgrade')!;

    // Reconstruct the exact two-generation on-disk boundary: v3.84.0 persisted
    // JavaScript in external.runtime, while the v3.83.1 host ACK advertises only
    // env + shebang runtime resolution. state.json retains its legacy shape.
    const historical = readPluginSupervisorDesired();
    const item = historical.services['legacy-upgrade'];
    const javascript = item.spec.external.jsRuntime!;
    expect(javascript.resolveOnSpawn).toBe('javascript');
    item.spec.external.runtime = javascript;
    delete item.spec.external.jsRuntime;
    writeFileSync(pluginSupervisorDesiredPath(), JSON.stringify(historical));
    writeFileSync(pluginSupervisorResultPath(), JSON.stringify({
      ...readPluginSupervisorResult(),
      capabilities: [
        PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE,
        PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
      ],
    }));

    await startSuccessfully(['legacy-upgrade']);
    await ready('legacy-upgrade');
    expect(readyPid('legacy-upgrade')).not.toBe(childBefore);
    expect(pidAlive(ownerBefore) && !isLinuxZombie(ownerBefore)).toBe(false);
    expect(readPluginSupervisorResult()?.pid).not.toBe(ownerBefore);
    expect(readPluginSupervisorResult()?.capabilities).toContain(PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME);
    const desired = readPluginSupervisorDesired().services['legacy-upgrade'];
    expect(desired.running).toBe(true);
    expect(desired.spec.external.runtime).toBeUndefined();
    expect(desired.spec.external.jsRuntime).toEqual(javascript);
    expect(existsSync(pluginSupervisorSwapJournalPath())).toBe(false);
  }, 45_000);

  it('fences a pending swap resume when stop-all observes only stopped members', async () => {
    fixture('operator-stop');
    await startSuccessfully(['operator-stop']);
    await ready('operator-stop');
    const originalPid = readyPid('operator-stop');
    const resume = await prepareStandalonePluginSupervisorSwap();
    const stopped = readPluginSupervisorDesired();
    expect(stopped.services['operator-stop'].running).toBe(false);

    const reports = await stopPluginServices(undefined, { shutdownSupervisor: true });
    expect(reports.filter(report => report.action === 'failed')).toEqual([]);
    const fenced = readPluginSupervisorDesired();
    expect(fenced.revision).not.toBe(stopped.revision);
    expect(fenced.services['operator-stop'].intentRevision).not.toBe(stopped.services['operator-stop'].intentRevision);

    await resume();
    await delay(500);
    expect(readPluginSupervisorDesired().services['operator-stop'].running).toBe(false);
    expect(proc('operator-stop')?.pid).toBeUndefined();
    expect(readyPid('operator-stop')).toBe(originalPid);
    expect(existsSync(pluginSupervisorSwapJournalPath())).toBe(false);
  }, 30_000);

  it('resumes an untouched member without restarting the member an operator started', async () => {
    fixture('alpha');
    const { record: betaRecord } = fixture('beta');
    await startSuccessfully(['alpha', 'beta']);
    await ready('alpha');
    await ready('beta');
    const alphaBefore = readyPid('alpha');
    const betaBefore = readyPid('beta');
    const resume = await prepareStandalonePluginSupervisorSwap();

    const betaDefinition = (await loadPluginServiceDefinition(betaRecord))!;
    await changePluginService('beta', 'start', resolvePluginServiceSpec(betaRecord, betaDefinition));
    await until(() => readyPid('beta') !== betaBefore && readyPid('beta') === proc('beta')?.pid, 'operator beta restarted');
    const betaOperatorPid = readyPid('beta');
    await resume();
    await until(() => readyPid('alpha') !== alphaBefore && readyPid('alpha') === proc('alpha')?.pid, 'alpha resumed');
    await delay(500);

    expect(readPluginSupervisorDesired().services.alpha.running).toBe(true);
    expect(readPluginSupervisorDesired().services.beta.running).toBe(true);
    expect(readyPid('alpha')).not.toBe(alphaBefore);
    expect(readyPid('beta')).toBe(betaOperatorPid);
    expect(existsSync(pluginSupervisorSwapJournalPath())).toBe(false);
  }, 30_000);
});
