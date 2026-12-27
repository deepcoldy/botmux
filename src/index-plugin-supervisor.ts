#!/usr/bin/env node
import './core/plugins/aot-dotenv-bootstrap.js';
import { mkdirSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { FleetSupervisor, pidAlive } from './core/fleet-supervisor.js';
import { fleetProcessIdentityRuntime } from './core/fleet-process-identity.js';
import { withFileLock } from './utils/file-lock.js';
import { atomicWriteFileSync } from './utils/atomic-write.js';
import { isLinuxZombie, readFleetDurableProcessIdentity } from './utils/process-identity.js';
import { scrubExternalMemberEnv } from './utils/child-env.js';
import { scrubSessionTempEnv } from './core/session-temp.js';
import { installStdioEpipeGuard } from './utils/stdio-epipe-guard.js';
import { moveSupervisorIntoFleetScope } from './core/fleet-scope.js';
import { resolvePluginServiceRuntime } from './core/plugins/service-runtime.js';
import { botmuxHome } from './core/plugins/paths.js';
import {
  pluginServiceName, pluginSupervisorDir, pluginSupervisorStatePath, pluginSupervisorResultPath,
  readPluginSupervisorDesired, readPluginSupervisorState, type PluginServiceSpec,
  MAX_PLUGIN_WATCH_DELAY_MS,
  PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE, PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
  PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME,
} from './core/plugins/supervisor-store.js';

installStdioEpipeGuard();
scrubExternalMemberEnv(process.env);
scrubSessionTempEnv(process.env);
delete process.env.BUN_BE_BUN;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// Poll metadata rather than binding a watcher to an inode a linked build may
// replace. This also handles new subdirectories on Linux without a dependency.
function watchFingerprint(path: string): string {
  const hash = createHash('sha256');
  const visit = (file: string) => {
    try {
      const stat = statSync(file);
      hash.update(`${file}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size};`);
      if (stat.isDirectory()) {
        for (const entry of readdirSync(file, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!entry.isSymbolicLink() && entry.name !== 'node_modules' && entry.name !== '.git') visit(join(file, entry.name));
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      hash.update(`${file}:missing;`);
    }
  };
  visit(path);
  return hash.digest('hex');
}

/** Recover only the exact child generations recorded by the previous owner.
 * An unreadable birth identity blocks recovery instead of killing a recycled PID. */
async function reapOrphans(): Promise<void> {
  for (const proc of readPluginSupervisorState()?.procs ?? []) {
    const alive = () => pidAlive(proc.pid) && !isLinuxZombie(proc.pid);
    if (!alive()) continue;
    const identity = readFleetDurableProcessIdentity(proc.pid, proc.processStart);
    if (!proc.processStart || !identity) throw new Error(`plugin_supervisor_orphan_identity_unknown:${proc.name}:${proc.pid}`);
    if (identity !== proc.processStart) continue; // stale row, never signal a recycled PID
    const same = () => readFleetDurableProcessIdentity(proc.pid, proc.processStart) === proc.processStart;
    try { process.kill(proc.pid, 'SIGTERM'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    const deadline = Date.now() + 8_000;
    while (alive() && same() && Date.now() < deadline) await delay(50);
    if (alive() && same()) {
      try { process.kill(proc.pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      const hardDeadline = Date.now() + 5_000;
      while (alive() && same() && Date.now() < hardDeadline) await delay(50);
      if (alive() && same()) throw new Error(`plugin_supervisor_orphan_stop_failed:${proc.name}`);
    }
  }
}

/** Isolate plugin processes from session cleanup before starting or recovering children. */
async function main(): Promise<void> {
  mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
  // A lifetime lock prevents concurrent CLI launches from creating two owners.
  // The shared lock implementation verifies process birth identity on recovery.
  await withFileLock(join(pluginSupervisorDir(), 'owner'), async () => {
    const scope = moveSupervisorIntoFleetScope();
    if (scope.action === 'moved') console.info(`[plugin-supervisor] moved out of ${scope.from} into ${scope.to}`);
    else if (scope.action === 'failed') console.warn(`[plugin-supervisor] staying in ${scope.unit}: ${scope.reason}`);
    else if (scope.action === 'unsupported' && process.platform === 'linux') console.info(`[plugin-supervisor] no own systemd scope: ${scope.reason}`);
    await reapOrphans();
    const supervisor = new FleetSupervisor({
      statePath: pluginSupervisorStatePath(), distDir: '', cwd: botmuxHome(),
      daemonEnv: { ...process.env }, logDir: join(pluginSupervisorDir(), 'logs'),
      // Match reapOrphans: a zombie can still answer kill(0) until its parent
      // reaps it. Retaining that PID at start([]) blocks the stop-all revision
      // because stopped plugins have no registered spec in the new supervisor.
      processIdentityRuntime: {
        ...fleetProcessIdentityRuntime,
        pidExists: pid => fleetProcessIdentityRuntime.pidExists(pid) && !isLinuxZombie(pid),
      },
      resolveExternalSpec: spec => resolvePluginServiceRuntime(spec as PluginServiceSpec),
    });
    // The lifetime owner lock above already excludes a second live owner.
    if (!supervisor.start([])) throw new Error('plugin_supervisor_state_owned_by_live_supervisor');
    let shuttingDown = false;
    const requestShutdown = () => { shuttingDown = true; };
    process.on('SIGTERM', requestShutdown);
    process.on('SIGINT', requestShutdown);
    const applied = new Map<string, { spec: PluginServiceSpec; running: boolean }>();
    const watches = new Map<string, { fingerprint: string; changedAt?: number }>();
    let revision = '';
    const acknowledge = (value: string, error?: string) => atomicWriteFileSync(pluginSupervisorResultPath(), JSON.stringify({
      revision: value, pid: process.pid, processStart: readFleetDurableProcessIdentity(process.pid),
      capabilities: [
        PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE,
        PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
        PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME,
      ], ...(error ? { error } : {}),
    }), { mode: 0o600, followTargetSymlink: false });
    acknowledge('');
    try {
      while (!shuttingDown) {
        const desired = readPluginSupervisorDesired();
        if (desired.revision !== revision) {
          try {
            const desiredNames = new Set(Object.values(desired.services).map(item => item.spec.name));
            const removals = new Set<string>();
            const removedIdsByName = new Map<string, string>();
            for (const [id, previous] of applied) {
              if (!desired.services[id]) {
                removals.add(previous.spec.name);
                removedIdsByName.set(previous.spec.name, id);
              }
            }
            for (const proc of readPluginSupervisorState()?.procs ?? []) {
              if (proc.name.startsWith('botmux-plugin-') && !desiredNames.has(proc.name)) {
                removals.add(proc.name);
              }
            }
            if (desired.target && !desired.services[desired.target]) {
              removals.add(pluginServiceName(desired.target));
            }
            for (const name of removals) {
              if (shuttingDown) break;
              await supervisor.removeExternal(name);
              const removedId = removedIdsByName.get(name);
              if (removedId !== undefined) {
                applied.delete(removedId);
                watches.delete(removedId);
              }
            }
            for (const [id, item] of Object.entries(desired.services)) {
              if (shuttingDown) break;
              const previous = applied.get(id);
              if (!previous || JSON.stringify(previous) !== JSON.stringify(item) || desired.target === id) {
                // Track failed starts too: spawn errors may leave a restart
                // timer that a later remove must cancel before deleting files.
                applied.set(id, item);
                watches.delete(id);
                if (item.running) await supervisor.upsertExternal(item.spec);
                else await supervisor.stopOneBot(item.spec.name);
                if (item.running && item.spec.watch) {
                  watches.set(id, { fingerprint: watchFingerprint(item.spec.watch.path) });
                } else watches.delete(id);
              }
            }
            if (shuttingDown) throw new Error('plugin_supervisor_shutting_down');
            acknowledge(desired.revision);
          } catch (error) {
            acknowledge(desired.revision, error instanceof Error ? error.message : String(error));
          }
          revision = desired.revision;
        }
        for (const [id, watch] of watches) {
          if (shuttingDown) break;
          try {
            const item = applied.get(id)!;
            const config = item.spec.watch!;
            const fingerprint = watchFingerprint(config.path);
            if (fingerprint !== watch.fingerprint) {
              watch.fingerprint = fingerprint;
              watch.changedAt = Date.now();
            }
            const delayMs = Number.isFinite(config.delayMs)
              ? Math.min(MAX_PLUGIN_WATCH_DELAY_MS, Math.max(0, Math.trunc(config.delayMs)))
              : 0;
            if (watch.changedAt !== undefined && Date.now() - watch.changedAt >= delayMs) {
              watch.changedAt = undefined;
              await supervisor.stopOneBot(item.spec.name);
              if (shuttingDown) break;
              const latestDesired = readPluginSupervisorDesired();
              if (latestDesired.revision !== revision || latestDesired.services[id]?.running !== true) {
                continue;
              }
              await supervisor.upsertExternal(item.spec);
            }
          } catch (error) {
            // A bad linked build must not tear down unrelated plugin services.
            // An explicit start re-arms this watcher after the build is repaired.
            watches.delete(id);
            console.error(`[plugin-supervisor] watch ${id}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        await delay(250);
      }
    } finally {
      // Keep both handlers installed through stopAll, owner-lock release and
      // process exit. A repeated signal must stay a no-op instead of reverting
      // to the default action and abandoning durable cleanup halfway through.
      await supervisor.stopAll();
    }
  }, { maxWaitMs: 1_000 });
}

// The compiled hidden CLI entry stays parked after importing this module.
// Exit only after main has stopped the children and released its lifetime lock.
main().then(() => process.exit(0)).catch(error => {
  console.error(`[plugin-supervisor] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
