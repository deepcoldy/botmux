import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withPluginServiceLock } from './service-manager.js';
import { isAotBinary, isStandaloneBinary, resolveEntrySpawn } from '../self-spawn.js';
import { readBinaryCompileMode, STANDALONE_PLUGIN_SWAP_PREPARED_ENV } from '../compile-mode.js';
import {
  pluginSupervisorDir,
  readPluginSupervisorDesired,
  readPluginSupervisorResult,
  readPluginSupervisorState,
  PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME,
} from './supervisor-store.js';
import { changePluginService, pluginSupervisorAlive, shutdownPluginSupervisor } from './supervisor-client.js';
import { resolvePluginServiceRuntime } from './service-runtime.js';
import { botmuxHome } from './paths.js';
import {
  clearStandalonePluginSupervisorSwapJournal,
  readStandalonePluginSupervisorSwapJournal,
  standalonePluginSupervisorSwapOwnerStatus,
  writeStandalonePluginSupervisorSwapJournal,
  type StandalonePluginSupervisorSwapJournal,
} from './standalone-update-journal.js';
import { FileLockTimeoutError } from '../../utils/file-lock.js';
import { readFleetDurableProcessIdentity } from '../../utils/process-identity.js';

function supervisorCapabilitiesReady(required: readonly string[]): boolean {
  if (required.length === 0) return true;
  const result = readPluginSupervisorResult();
  return !!result && pluginSupervisorAlive(result)
    && required.every(capability => result.capabilities?.includes(capability));
}

/** Stop the old compile-mode host BEFORE its executable is replaced, then
 * restore the journaled running set. The journal is durable BEFORE the first
 * stop, so a killed worker never has to reconstruct intent from partial stops.
 * The resume closure is idempotent and also used when activation rolls back. */
export interface StandalonePluginSupervisorResumeOptions {
  /** The updater already probed the selected target; do not guess from an
   * optional on-disk marker (legacy <= v3.83.1 JIT binaries have none). */
  targetCompileMode?: 'jit' | 'aot';
}

export async function prepareStandalonePluginSupervisorSwap(
  options: {
    requireCompileModeChange?: boolean;
    requireCapabilities?: readonly string[];
    /** Mark a synchronous updater's activation as owned until success/rollback. */
    activation?: boolean;
  } = {},
): Promise<(resumeOptions?: StandalonePluginSupervisorResumeOptions) => Promise<void>> {
  if (!readPluginSupervisorResult() && !readStandalonePluginSupervisorSwapJournal()) return async () => {};
  const activationOwner = options.activation
    ? { pid: process.pid, processStart: readFleetDurableProcessIdentity(process.pid) }
    : undefined;
  if (options.activation && !activationOwner?.processStart) {
    throw new Error('plugin_supervisor_update_owner_unknown');
  }
  const adoptJournal = (
    current: StandalonePluginSupervisorSwapJournal,
  ): StandalonePluginSupervisorSwapJournal => {
    if (current.phase !== 'activation') return current;
    const own = activationOwner && current.owner?.pid === activationOwner.pid
      && current.owner.processStart === activationOwner.processStart;
    if (own) return current;
    if (standalonePluginSupervisorSwapOwnerStatus(current) !== 'dead') {
      throw new Error('plugin_supervisor_update_active: activation owner is live or unverified');
    }
    // A crashed updater cannot settle its activation. Preserve the running set
    // and intent fences, but make the orphaned journal adoptable exactly once.
    const { phase: _phase, owner: _owner, ...adopted } = current;
    writeStandalonePluginSupervisorSwapJournal(adopted);
    return adopted;
  };
  let armed = false;
  let resumed = false;
  const resume = async (resumeOptions: StandalonePluginSupervisorResumeOptions = {}) => {
    if (resumed) return;
    resumed = true;
    await withPluginServiceLock(async () => {
      const stored = readStandalonePluginSupervisorSwapJournal();
      if (!stored) return; // another worker already finished the complete resume
      let journal = adoptJournal(stored);
      if (journal.phase === 'activation') {
        // Reaching resume means activation has already committed or rolled back.
        // Hold the lifecycle lock while converting to an ordinary resumable
        // handoff, so a failed/crashed resume cannot block recovery forever when
        // the updater lives inside a long-running dashboard process.
        const { phase: _phase, owner: _owner, ...resumable } = journal;
        journal = resumable;
        writeStandalonePluginSupervisorSwapJournal(journal);
      }
      const desired = readPluginSupervisorDesired();
      const target = resumeOptions.targetCompileMode
        ? { standalone: true, aot: resumeOptions.targetCompileMode === 'aot' }
        : undefined;
      const errors: string[] = [];
      for (const [id, item] of Object.entries(journal.services)) {
        const current = desired.services[id];
        // A remove is an explicit fence. A changed per-service intent means the
        // operator has already started/stopped/reconfigured this member; do not
        // let the old snapshot override it or cancel unrelated members' resume.
        if (!current || (current.intentRevision ?? '') !== (item.intentRevision ?? '')) continue;
        try {
          // The installed executable may have changed compile mode (including
          // rollback to a legacy JIT host) after this spec was captured. Rebuild
          // JS command/argv/env for that target; legacy hosts ignore jsRuntime
          // and directly execute this fallback. Keep shebang specs in their
          // placeholder wire form so a recovering old host cannot bypass it.
          const resumedSpec = item.spec.external.runtime?.resolveOnSpawn === 'shebang'
            ? item.spec
            : resolvePluginServiceRuntime(item.spec, target);
          await changePluginService(id, 'start', resumedSpec, { source: activationOwner ? 'activation' : 'swap' });
        } catch (error) { errors.push(`${id}:${error instanceof Error ? error.message : String(error)}`); }
      }
      if (errors.length > 0) throw new Error(`plugin_supervisor_resume_failed:${errors.join(';')}`);
      clearStandalonePluginSupervisorSwapJournal();
    }).catch(error => {
      // Durable phase transitions and member starts are retryable under the
      // lifecycle lock. Do not strand a live long-running updater behind a
      // one-shot in-memory latch after a transient write/start failure.
      resumed = false;
      throw error;
    });
  };
  try {
    await withPluginServiceLock(async () => {
      const stored = readStandalonePluginSupervisorSwapJournal();
      let journal = stored ? adoptJournal(stored) : undefined;
      if (journal && activationOwner
        && (journal.phase !== 'activation' || journal.owner?.pid !== activationOwner.pid
          || journal.owner.processStart !== activationOwner.processStart)) {
        journal = {
          ...journal, phase: 'activation',
          owner: { pid: activationOwner.pid, processStart: activationOwner.processStart! },
        };
        writeStandalonePluginSupervisorSwapJournal(journal);
      }
      const host = options.requireCompileModeChange ? standalonePluginSupervisorMode() : undefined;
      const requiredCapabilities = options.requireCapabilities ?? [];
      const hostReady = (options.requireCompileModeChange === true || requiredCapabilities.length > 0)
        && (options.requireCompileModeChange !== true || (host?.found === true && host.same))
        && supervisorCapabilitiesReady(requiredCapabilities);
      if (journal && hostReady) {
        // A worker died after the new host had already started. Do not stop that
        // new host again; the idempotent resume below finishes/clears the journal.
        armed = true;
        return;
      }
      if (!journal && options.requireCompileModeChange && !host?.found) return;
      if (!journal && hostReady) return;
      if (!journal) {
        const desired = readPluginSupervisorDesired();
        journal = {
          revision: desired.revision,
          target: '',
          services: Object.fromEntries(Object.entries(desired.services).filter(([, item]) => item.running)),
          ...(activationOwner ? {
            phase: 'activation' as const,
            owner: { pid: activationOwner.pid, processStart: activationOwner.processStart! },
          } : {}),
        };
        writeStandalonePluginSupervisorSwapJournal(journal);
      }
      armed = true;
      await shutdownPluginSupervisor({ source: activationOwner ? 'activation' : 'swap' });
    });
  } catch (error) {
    // A half-stopped host must not turn a failed update into an unexplained
    // plugin outage. Resume only if this attempt durably armed a journal; a
    // lock-acquisition/journal-write failure before that point changed nothing.
    if (armed) try { await resume(); } catch { /* retain the original update error */ }
    throw error;
  }
  return resume;
}

/** Inspect the live host at the installed pathname. Non-Linux retains the prior
 * conservative behavior: a live host is replaced because its inode is unavailable. */
function standalonePluginSupervisorMode(): { found: boolean; same: boolean } {
  const state = readPluginSupervisorState();
  if (!state || state.supervisorEntry !== process.execPath || !pluginSupervisorAlive()) {
    return { found: false, same: false };
  }
  let same = false;
  if (process.platform === 'linux' && state.supervisorPid > 1) {
    let runningMode: ReturnType<typeof readBinaryCompileMode> = null;
    try { runningMode = readBinaryCompileMode(`/proc/${state.supervisorPid}/exe`); }
    catch {
      if (!pluginSupervisorAlive()) return { found: false, same: false };
    }
    same = runningMode !== null && (runningMode === 'aot') === isAotBinary();
  }
  return { found: true, same };
}

function standalonePluginSupervisorNeedsSwap(): boolean {
  const host = standalonePluginSupervisorMode();
  return host.found && (!host.same
    || !supervisorCapabilitiesReady([PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME]));
}

/** The released old updater kills a synchronous post-swap --version probe after
 * 30s. A queue of services that each ignore SIGTERM until killTimeoutMs can
 * legitimately exceed that window. Detach the journaled stop/resume operation so
 * the probe validates only the new executable, never the speed of plugin exits. */
async function detachStandalonePluginSupervisorSwap(): Promise<void> {
  mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const resolved = resolveEntrySpawn('plugin-supervisor-swap', root);
  const fd = openSync(join(pluginSupervisorDir(), 'update-handoff.log'), 'a', 0o600);
  const env = { ...process.env };
  delete env.BOTMUX_INSTALL_PROBE;
  delete env[STANDALONE_PLUGIN_SWAP_PREPARED_ENV];
  delete env.BUN_BE_BUN;
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(resolved.command, resolved.args, {
      cwd: botmuxHome(), env, detached: true, stdio: ['ignore', fd, fd],
    });
  } finally { closeSync(fd); }
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
  } catch (error) {
    throw new Error(`plugin_supervisor_swap_spawn_failed:${error instanceof Error ? error.message : String(error)}`);
  }
  child.unref();
}

/** Worker entry: persist before stopping, recheck duplicate workers under the
 * lifecycle lock, and keep retrying lock-busy windows instead of abandoning a
 * pending journal merely because a legitimate operation outlasted one wait. */
export async function runStandalonePluginSupervisorSwapWorker(): Promise<void> {
  if (!isStandaloneBinary()) return;
  for (;;) {
    try {
      const resume = await prepareStandalonePluginSupervisorSwap({
        requireCompileModeChange: true,
        requireCapabilities: [PLUGIN_SUPERVISOR_EXTERNAL_JAVASCRIPT_RUNTIME],
      });
      await resume();
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
      if (!(error instanceof FileLockTimeoutError) && code !== 'FILE_LOCK_TIMEOUT') throw error;
      console.error(`[plugin-supervisor-swap] lifecycle lock busy; retrying: ${error instanceof Error ? error.message : String(error)}`);
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

/** Complete the FIRST JIT→AOT rollout from the post-swap probe itself. A pending
 * journal also schedules a continuation when an earlier worker died or failed;
 * same-mode probes without pending work never touch the live plugin host. */
export async function completeStandalonePluginSupervisorSwapAfterInstallProbe(): Promise<void> {
  if (process.env.BOTMUX_INSTALL_PROBE !== '1' || !isStandaloneBinary()) return;
  // A pre-swap candidate has a temporary execPath. Even a pending journal must
  // not make it touch the live host or leave a supervisor on a deleted pathname.
  const state = readPluginSupervisorState();
  if (!state || state.supervisorEntry !== process.execPath) return;
  const journal = readStandalonePluginSupervisorSwapJournal();
  if (!standalonePluginSupervisorNeedsSwap()
    && (!journal || process.env[STANDALONE_PLUGIN_SWAP_PREPARED_ENV] === '1')) return;
  await detachStandalonePluginSupervisorSwap();
}
