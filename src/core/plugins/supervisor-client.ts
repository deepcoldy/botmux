import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import {
  isLinuxZombie, readFleetDurableProcessIdentity, readLinuxBootIdentity, readProcessStartIdentity,
} from '../../utils/process-identity.js';
import { scrubExternalMemberEnv } from '../../utils/child-env.js';
import { scrubSessionTempEnv } from '../session-temp.js';
import { pidNotProvablyGone } from '../../utils/process-alive.js';
import { signalAttestedFleetProcess } from '../fleet-process-identity.js';
import { mutateFleetState } from '../fleet-state-store.js';
import { pidAlive } from '../fleet-supervisor.js';
import { isStandaloneBinary, resolveEntrySpawn } from '../self-spawn.js';
import { liveGodAt } from '../legacy-pm2-reaper.js';
import {
  readStandalonePluginSupervisorSwapJournal,
  standalonePluginSupervisorSwapOwnerStatus,
} from './standalone-update-journal.js';
import { botmuxHome } from './paths.js';
import {
  pluginServiceName, pluginSupervisorDir, pluginSupervisorStatePath, readPluginSupervisorState,
  pluginSupervisorDesiredPath, readPluginSupervisorDesired, readPluginSupervisorResult,
  PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE, PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION,
  DEFAULT_PLUGIN_KILL_TIMEOUT_MS, clampPluginKillTimeoutMs,
  normalizePluginServiceSpec, type PluginServiceSpec, type PluginSupervisorResult,
} from './supervisor-store.js';

export interface PluginProcessInfo {
  name: string;
  pid?: number;
  processStart?: string;
  status?: string;
  configHash?: string;
}

type PluginServiceChangeSource = 'operator' | 'swap' | 'activation';

export function assertNoLegacyPluginPm2(): void {
  if (liveGodAt(join(botmuxHome(), 'pm2'))) {
    throw new Error('plugin_legacy_pm2_running: stop the old services with PM2_HOME="'
      + join(botmuxHome(), 'pm2') + '" pm2 kill before starting the plugin supervisor');
  }
}

export function readPluginProcesses(): PluginProcessInfo[] {
  assertNoLegacyPluginPm2();
  const desired = readPluginSupervisorDesired();
  const state = readPluginSupervisorState();
  const result = readPluginSupervisorResult();
  const pending = result?.revision !== desired.revision;
  if (!state && result && !pending && Object.keys(desired.services).length > 0) {
    throw new Error('plugin_supervisor_missing_process_state');
  }
  const processes = new Map<string, PluginProcessInfo>();
  for (const proc of state?.procs ?? []) {
    // Three-state liveness, so a read failure can never masquerade as stopped:
    //  - dead: kill(0) fails or the process is a zombie → 'stopped', pid dropped;
    //  - verified: alive AND (no recorded birth, or birth identity matches) →
    //    the supervisor's own status, pid and processStart kept;
    //  - unknown: alive but birth identity is unreadable or does not match
    //    (PID reuse candidate, /proc hiccup) → 'unknown' with the live pid
    //    retained but no processStart. Lifecycle guards (uninstall/update/start)
    //    must treat unknown like online, never like stopped; the webhook/service
    //    proxy independently requires a verified birth and answers 503 otherwise.
    const liveness = pidAlive(proc.pid) && !isLinuxZombie(proc.pid);
    let info: PluginProcessInfo;
    if (!liveness) {
      info = {
        name: proc.name,
        status: proc.status === 'online' ? 'stopped' : proc.status,
        configHash: proc?.configHash,
      };
    } else if (!proc.processStart || readFleetDurableProcessIdentity(proc.pid, proc.processStart) === proc.processStart) {
      info = {
        name: proc.name,
        pid: proc.pid,
        ...(proc.processStart ? { processStart: proc.processStart } : {}),
        status: proc.status,
        configHash: proc?.configHash,
      };
    } else {
      info = {
        name: proc.name,
        pid: proc.pid,
        status: 'unknown',
        configHash: proc?.configHash,
      };
    }
    processes.set(proc.name, info);
  }
  for (const [id, item] of Object.entries(desired.services)) {
    const name = pluginServiceName(id);
    if (item.running && !pending && !processes.has(name)) {
      throw new Error(`plugin_supervisor_missing_process:${id}`);
    }
    const proc = processes.get(name) ?? { name, status: 'stopped' };
    // An armed linked watcher can restart even a naturally stopped/parked
    // child. Require an explicit stop before allowing runtime replacement.
    if (!proc.pid && item.running && (pending || item.spec.watch)) proc.status = 'launching';
    processes.set(name, proc);
  }
  // Stop/remove also need acknowledgement: a failed spawn may have left a
  // restart timer even when there is no live PID or durable process row yet.
  if (pending && desired.target) {
    const name = pluginServiceName(desired.target);
    const proc = processes.get(name) ?? { name };
    if (!proc.pid) proc.status = 'launching';
    processes.set(name, proc);
  }
  return [...processes.values()];
}

export function shouldLaunchPluginSupervisor(hasCurrent: boolean, alive: boolean, provenActive: boolean): boolean {
  return !hasCurrent && !alive && !provenActive;
}

export function pluginSupervisorAlive(result = readPluginSupervisorResult()): boolean {
  // kill(0) and the /proc birth record both remain readable for a zombie. Such
  // a host can never ACK a new revision, so a retained result must not suppress
  // the replacement launch after stop --all returns. Recheck after the identity
  // read too: the host may exit while that snapshot is being assembled.
  if (!result || supervisorProcessExited(result.pid) || !result.processStart) return false;
  return readFleetDurableProcessIdentity(result.pid, result.processStart) === result.processStart
    && !supervisorProcessExited(result.pid);
}

function assertLifecycleAdmission(source: PluginServiceChangeSource): void {
  const journal = readStandalonePluginSupervisorSwapJournal();
  if (journal?.phase !== 'activation') return;
  if (source === 'activation') {
    const processStart = readFleetDurableProcessIdentity(process.pid);
    if (journal.owner?.pid === process.pid && processStart
      && journal.owner.processStart === processStart) return;
  }
  // Once the updater is gone, ordinary lifecycle operations and recovery may
  // proceed; the next handoff consumer adopts its journal under the same lock.
  if (standalonePluginSupervisorSwapOwnerStatus(journal) === 'dead') return;
  throw new Error('plugin_supervisor_update_active: activation owner is live or unverified');
}

function supportsExternalService(result: PluginSupervisorResult, spec: PluginServiceSpec): boolean {
  if (result.capabilities?.includes(PLUGIN_SUPERVISOR_EXTERNAL_ENV_INHERITANCE) !== true) return false;
  return !spec.external.runtime
    || result.capabilities.includes(PLUGIN_SUPERVISOR_EXTERNAL_RUNTIME_RESOLUTION);
}

function liveOrUnverified(pid: number, recorded: string | undefined, current: string | undefined): boolean {
  if (supervisorProcessExited(pid)) return false;
  if (!recorded || !current) return true;
  return recorded === current;
}

interface OwnerLockHolder { pid: number; procStart?: string; bootId?: string }

function readOwnerLockEvidence(): { present: boolean; holder?: OwnerLockHolder } {
  const path = join(pluginSupervisorDir(), 'owner.lock');
  if (!existsSync(path)) return { present: false };
  let raw: string;
  try { raw = readFileSync(path, 'utf8').trim(); } catch { return { present: true }; }
  try {
    if (/^\d+$/.test(raw)) {
      const pid = Number(raw);
      return Number.isSafeInteger(pid) && pid > 1 ? { present: true, holder: { pid } } : { present: true };
    }
    const value = JSON.parse(raw) as { pid?: unknown; procStart?: unknown; bootId?: unknown };
    if (value && Number.isSafeInteger(value.pid) && (value.pid as number) > 1
      && (value.procStart === undefined || typeof value.procStart === 'string')
      && (value.bootId === undefined || typeof value.bootId === 'string')) {
      return { present: true, holder: value as OwnerLockHolder };
    }
  } catch { /* unreadable/invalid owner evidence is uncertain below */ }
  return { present: true };
}

function staleOwnerBoot(holder: OwnerLockHolder): boolean {
  if (!holder.bootId) return false;
  const boot = readLinuxBootIdentity();
  return !!boot && boot !== holder.bootId;
}

function ownerLockMayBeActive(): boolean {
  const { present, holder } = readOwnerLockEvidence();
  if (!present) return false;
  // Empty/unreadable evidence is an initialization window or unknown owner,
  // never proof that a legacy host is absent.
  if (!holder) return true;
  if (staleOwnerBoot(holder)) return false;
  return liveOrUnverified(holder.pid, holder.procStart, readProcessStartIdentity(holder.pid));
}

export function supervisorProvenActive(): boolean {
  const state = readPluginSupervisorState();
  if (state?.supervisorProcessStart
    && !supervisorProcessExited(state.supervisorPid)
    && readFleetDurableProcessIdentity(state.supervisorPid, state.supervisorProcessStart) === state.supervisorProcessStart
    // The host may exit and become a zombie while the identity snapshot is
    // being read; its birth record stays readable and equal until reaped, so
    // recheck after the read or a stale true would suppress replacement launch.
    && !supervisorProcessExited(state.supervisorPid)) {
    return true;
  }
  const { holder } = readOwnerLockEvidence();
  if (!holder?.procStart || staleOwnerBoot(holder)) return false;
  if (supervisorProcessExited(holder.pid)) return false;
  if (readProcessStartIdentity(holder.pid) !== holder.procStart) return false;
  return !supervisorProcessExited(holder.pid);
}

function supervisorMayBeActive(result: PluginSupervisorResult | undefined): boolean {
  if (result && liveOrUnverified(
    result.pid, result.processStart, readFleetDurableProcessIdentity(result.pid, result.processStart),
  )) return true;
  const state = readPluginSupervisorState();
  if (state && liveOrUnverified(
    state.supervisorPid, state.supervisorProcessStart,
    readFleetDurableProcessIdentity(state.supervisorPid, state.supervisorProcessStart),
  )) return true;
  return ownerLockMayBeActive();
}

export function supervisorIdentityConflict(result: PluginSupervisorResult | undefined): boolean {
  if (supervisorProvenActive()) return false;
  const state = readPluginSupervisorState();
  if (state && !supervisorProcessExited(state.supervisorPid)) return true;
  if (!result || supervisorProcessExited(result.pid)) return false;
  // A live but unverified or contradictory identity is never a recovery host.
  return true;
}

function externalEnvInheritanceHostRequired(): Error {
  return new Error('plugin_supervisor_env_inheritance_unsupported: '
    + 'a legacy or unverified plugin supervisor may be active; '
    + 'run "botmux plugin service stop --all" to replace it, then retry');
}

function supervisorProcessExited(pid: number): boolean {
  // pid 0 is the durable "no supervisor" sentinel; kill(0, 0) would instead
  // probe this process's whole group and falsely keep the stopped state active.
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  return !pidNotProvablyGone(pid) || isLinuxZombie(pid);
}

function assertSupervisorIdentity(result: PluginSupervisorResult) {
  if (!result.processStart) throw new Error(`plugin_supervisor_identity_unknown:${result.pid}`);
  const identity = readFleetDurableProcessIdentity(result.pid, result.processStart);
  if (!identity) throw new Error(`plugin_supervisor_identity_unknown:${result.pid}`);
  if (identity !== result.processStart) throw new Error(`plugin_supervisor_identity_mismatch:${result.pid}`);
  return result.processStart;
}

function assertSupervisorOwner(result: PluginSupervisorResult) {
  const identity = assertSupervisorIdentity(result);
  const state = readPluginSupervisorState();
  if (state?.supervisorPid !== result.pid) throw new Error(`plugin_supervisor_identity_mismatch:${result.pid}`);
  if (!state.supervisorProcessStart) throw new Error(`plugin_supervisor_identity_unknown:${result.pid}`);
  if (state.supervisorProcessStart !== identity) throw new Error(`plugin_supervisor_identity_mismatch:${result.pid}`);
  return identity;
}

/** Caller holds the service-manager lock. Explicit --all also covers desired
 * members absent from the installed registry, including failed-start retries.
 * Reuse the host's signal/finally path; a delivered signal is not completion. */
export async function shutdownPluginSupervisor(
  options: { source?: PluginServiceChangeSource } = {},
): Promise<void> {
  assertNoLegacyPluginPm2();
  readPluginSupervisorDesired(); // validate uncertainty even without a host result
  const initial = readPluginSupervisorResult();
  const ownerLock = join(pluginSupervisorDir(), 'owner.lock');
  const assertComplete = () => {
    const state = readPluginSupervisorState();
    if (Object.values(readPluginSupervisorDesired().services).some(item => item.running)
      || existsSync(ownerLock) || (initial && !state) || state?.supervisorPid
      || state?.procs.some(proc => proc.pid > 1 || proc.status === 'online' || proc.status === 'launching')) {
      throw new Error('plugin_supervisor_shutdown_incomplete');
    }
  };
  const durableStateComplete = () => {
    try {
      assertComplete();
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === 'plugin_supervisor_shutdown_incomplete') return false;
      throw error;
    }
  };
  if (!initial) {
    if (existsSync(ownerLock)) throw new Error('plugin_supervisor_identity_unknown');
    assertComplete();
    return;
  }
  if (durableStateComplete()) {
    const currentIdentity = readFleetDurableProcessIdentity(initial.pid, initial.processStart);
    // A completed state makes a retained result stale. A live PID is safe to
    // ignore only when its birth proves that it belongs to a different process.
    if (initial.processStart && currentIdentity && currentIdentity !== initial.processStart) return;
    // Check after the identity read too: the old host may have finished cleanup
    // and exited while that snapshot was being assembled.
    if (supervisorProcessExited(initial.pid)) return;
  }
  if (supervisorProcessExited(initial.pid)) {
    assertComplete();
    return;
  }
  try {
    assertSupervisorOwner(initial);
  } catch (error) {
    // Mirror the post-signal race handling: a completed dead host is success,
    // while incomplete durable state or any still-live identity error is fatal.
    if (supervisorProcessExited(initial.pid)) {
      assertComplete();
      return;
    }
    throw error;
  }
  for (const [id, item] of Object.entries(readPluginSupervisorDesired().services)) {
    if (item.running) await changePluginService(id, 'stop', undefined, { existingSupervisorOnly: true, source: options.source });
  }
  const desired = readPluginSupervisorDesired();
  const result = readPluginSupervisorResult();
  if (!result || result.pid !== initial.pid || result.processStart !== initial.processStart) {
    throw new Error('plugin_supervisor_identity_mismatch');
  }
  // changePluginService throws an error ACK for every revision issued above.
  // Any remaining error is historical and must not permanently veto recovery.
  if (Object.values(desired.services).some(item => item.running)) throw new Error('plugin_supervisor_members_running');
  if (supervisorProcessExited(result.pid)) {
    assertComplete();
    return;
  }
  let processStart: string;
  try {
    processStart = assertSupervisorOwner(result);
  } catch (error) {
    // The host can exit and be reaped between the liveness check and this
    // second owner assertion. Accept only the known-exit race after durable
    // cleanup is complete; a still-live or contradictory identity stays fatal.
    if (error instanceof Error
      && error.message === `plugin_supervisor_identity_unknown:${result.pid}`
      && supervisorProcessExited(result.pid)) {
      assertComplete();
      return;
    }
    // The owner state read can observe the exited host's PID cleared after the
    // birth identity was read. That mismatch is safe to accept only when the
    // process is gone and durable cleanup has already completed.
    if (error instanceof Error
      && error.message === `plugin_supervisor_identity_mismatch:${result.pid}`
      && supervisorProcessExited(result.pid)
      && durableStateComplete()) {
      return;
    }
    throw error;
  }
  if (!signalAttestedFleetProcess({ pid: result.pid, processStart }, 'SIGTERM')) {
    if (!supervisorProcessExited(result.pid)) {
      try {
        assertSupervisorIdentity(result);
      } catch (error) {
        // Same exit/reap race as the post-signal poll: the host can disappear
        // between the liveness recheck and this identity read. Accept only that
        // known-exit case; a contradictory or still-live identity stays fatal.
        if (error instanceof Error && error.message === `plugin_supervisor_identity_unknown:${result.pid}`
          && supervisorProcessExited(result.pid)) {
          assertComplete();
          return;
        }
        throw error;
      }
      throw new Error(`plugin_supervisor_signal_failed:${result.pid}`);
    }
    assertComplete();
    return;
  }
  const longestStop = Math.max(
    DEFAULT_PLUGIN_KILL_TIMEOUT_MS,
    ...Object.values(desired.services).map(item => clampPluginKillTimeoutMs(item.spec.external.killTimeoutMs)),
  );
  const deadline = Date.now() + longestStop + 6_000;
  while (Date.now() < deadline) {
    if (supervisorProcessExited(result.pid)) {
      assertComplete();
      return;
    }
    try {
      assertSupervisorIdentity(result);
    } catch (error) {
      // The host may exit (and its /proc entry may be reaped) between the
      // liveness check above and the identity read. Only that known-exit race
      // is complete; a missing recorded birth or a contradictory live identity
      // must remain fatal. Durable cleanup is still required in every case.
      if (error instanceof Error && error.message === `plugin_supervisor_identity_unknown:${result.pid}`
        && supervisorProcessExited(result.pid)) {
        assertComplete();
        return;
      }
      throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`plugin_supervisor_shutdown_timeout:${result.pid}`);
}

function isLiveSupervisorProc(proc: { pid: number }): boolean {
  return Number.isSafeInteger(proc.pid) && proc.pid > 1
    && pidNotProvablyGone(proc.pid) && !isLinuxZombie(proc.pid);
}

function hasLiveProcessRowInState(name: string): boolean {
  const state = readPluginSupervisorState();
  const proc = state?.procs.find(p => p.name === name);
  return !!proc && isLiveSupervisorProc(proc);
}

function removeStoppedProcessRowFromState(name: string): void {
  const statePath = pluginSupervisorStatePath();
  if (!existsSync(statePath)) return;
  const current = readPluginSupervisorState();
  if (!current?.procs.some(p => p.name === name)) return;
  mutateFleetState(statePath, (state) => {
    if (state.supervisorPid > 1 && !supervisorProcessExited(state.supervisorPid)) return state;
    state.procs = state.procs.filter(p => !(p.name === name
      && !isLiveSupervisorProc(p)
      && (p.status === 'stopped' || p.status === 'errored' || p.status === 'online')));
    return state;
  });
}

function launchSupervisor(): void {
  const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  const resolved = resolveEntrySpawn('plugin-supervisor', root);
  // Source development runs TS directly; dist and compiled installs use the
  // shared self-spawn resolver, including the standalone hidden entry.
  if (!isStandaloneBinary() && import.meta.url.endsWith('.ts')) {
    // @ts-ignore — Bun is absent under Node.
    const bun = typeof Bun !== 'undefined';
    resolved.args = [...(bun ? [] : ['--import', createRequire(import.meta.url).resolve('tsx')]), join(root, 'index-plugin-supervisor.ts')];
  }
  const fd = openSync(join(pluginSupervisorDir(), 'supervisor.log'), 'a', 0o600);
  const env = { ...process.env };
  scrubExternalMemberEnv(env);
  // Resolve any relative TMPDIR against the cwd the supervisor child is spawned
  // with (botmuxHome), matching the fleet boundary's cwd-aware scrub.
  scrubSessionTempEnv(env, botmuxHome());
  delete env.BUN_BE_BUN;
  try {
    const child = spawn(resolved.command, resolved.args, {
      cwd: botmuxHome(), env, detached: true, stdio: ['ignore', fd, fd],
    });
    child.on('error', () => {}); // the bounded acknowledgement wait reports failure
    child.unref();
  } finally { closeSync(fd); }
}

/** Caller holds the plugin service lock throughout publication + acknowledgement.
 * A consumed request is not success: the supervisor acknowledges only after
 * exec succeeds or the old child exits. Desired state survives a CLI crash. */
export async function changePluginService(
  pluginId: string,
  operation: 'start' | 'stop' | 'remove' | 'stop-all',
  spec?: PluginServiceSpec,
  options: {
    existingSupervisorOnly?: boolean;
    allowSupervisorLaunch?: boolean;
    /** Swap/activation-internal writes preserve the operator intent captured in
     * the swap journal. Every ordinary lifecycle mutation advances the affected intent. */
    source?: PluginServiceChangeSource;
  } = {},
): Promise<void> {
  assertNoLegacyPluginPm2();
  assertLifecycleAdmission(options.source ?? 'operator');
  const current = options.existingSupervisorOnly ? readPluginSupervisorResult() : undefined;
  if (options.existingSupervisorOnly) {
    if (!current || !pidNotProvablyGone(current.pid)) throw new Error('plugin_supervisor_shutdown_incomplete');
    assertSupervisorOwner(current);
  }
  const desired = readPluginSupervisorDesired();
  const revision = randomUUID();
  const operatorMutation = options.source === 'operator' || options.source === undefined;
  const killTimeoutMs = operation === 'stop-all'
    ? Math.max(
      DEFAULT_PLUGIN_KILL_TIMEOUT_MS,
      ...Object.values(desired.services).map(item => clampPluginKillTimeoutMs(item.spec.external.killTimeoutMs)),
    )
    : clampPluginKillTimeoutMs(
      spec?.external.killTimeoutMs ?? desired.services[pluginId]?.spec.external.killTimeoutMs,
    );
  const name = operation === 'stop-all' ? '' : pluginServiceName(pluginId);
  if (operation === 'start') {
    if (!spec || spec.name !== name) throw new Error('plugin_supervisor_spec_required');
    spec = normalizePluginServiceSpec(spec);
    if (spec.external.envInheritance === 'system') {
      const result = readPluginSupervisorResult();
      // A legacy host would ignore the new field and ACK a full-environment
      // spawn. Reject BEFORE publishing the desired spec; stop/remove remain
      // available so the operator can replace that host with stop --all.
      const alive = pluginSupervisorAlive(result);
      if ((alive && !supportsExternalService(result!, spec))
        || (!alive && supervisorMayBeActive(result))) {
        throw externalEnvInheritanceHostRequired();
      }
    }
    const previousIntent = desired.services[pluginId]?.intentRevision;
    const intentRevision = operatorMutation ? revision : previousIntent;
    desired.services[pluginId] = {
      spec, running: true, ...(intentRevision !== undefined ? { intentRevision } : {}),
    };
  } else if (operation === 'stop') {
    const item = desired.services[pluginId];
    if (item) {
      item.running = false;
      if (operatorMutation) item.intentRevision = revision;
    }
  } else if (operation === 'remove') {
    // Its durable process row remains the source of liveness evidence until
    // the supervisor has stopped the child and acknowledged removal.
    delete desired.services[pluginId];
  } else {
    // stop-all is a single atomic revision: a recovering host must never see
    // another member marked running and resurrect it during global shutdown.
    // An explicit stop-all also fences members already stopped by a handoff.
    for (const item of Object.values(desired.services)) {
      item.running = false;
      if (operatorMutation) item.intentRevision = revision;
    }
  }
  const offlineStopOrRemove = (operation === 'stop' || operation === 'remove')
    && !current
    && !supervisorMayBeActive(readPluginSupervisorResult())
    && !hasLiveProcessRowInState(name);
  const skipSupervisorLaunch = options.allowSupervisorLaunch === false || offlineStopOrRemove;
  const noActiveSupervisor = offlineStopOrRemove
    || (skipSupervisorLaunch && !supervisorMayBeActive(readPluginSupervisorResult()));
  desired.revision = revision;
  desired.target = (operation === 'stop-all' || noActiveSupervisor) ? '' : pluginId;
  mkdirSync(pluginSupervisorDir(), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(pluginSupervisorDesiredPath(), JSON.stringify(desired), { mode: 0o600, durable: true, followTargetSymlink: false });
  if (offlineStopOrRemove) {
    if (operation === 'remove') {
      removeStoppedProcessRowFromState(name);
    }
    return;
  }
  if (!skipSupervisorLaunch
    && shouldLaunchPluginSupervisor(!!current, pluginSupervisorAlive(), supervisorProvenActive())) {
    launchSupervisor();
  }
  // An explicit stop fence for an already-stopped fleet still needs a durable
  // revision/intent write, but must not spawn or wait for an absent supervisor.
  // Any live, unknown or contradictory owner evidence keeps the ACK requirement.
  if (skipSupervisorLaunch
    && !supervisorMayBeActive(readPluginSupervisorResult())) return;
  const timeoutMs = Math.max(30_000, killTimeoutMs + 10_000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = readPluginSupervisorResult();
    if (result?.revision === desired.revision) {
      if (current && (result.pid !== current.pid || result.processStart !== current.processStart)) {
        throw new Error('plugin_supervisor_identity_mismatch');
      }
      // A legacy ACK arrives AFTER upsertExternal. Do not merely reject the
      // response: cancel autorestart and stop any child that was just admitted.
      if (operation === 'start' && spec?.external.envInheritance === 'system'
        && !supportsExternalService(result, spec)) {
        const capabilityError = externalEnvInheritanceHostRequired();
        try {
          await changePluginService(pluginId, 'stop', undefined, { allowSupervisorLaunch: false });
        } catch (cleanupError) {
          throw new Error(`${capabilityError.message}; plugin_supervisor_env_inheritance_cleanup_failed:`
            + `${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        }
        throw capabilityError;
      }
      if (result.error) throw new Error(result.error);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`plugin_supervisor_timeout:${pluginId}: see ${join(pluginSupervisorDir(), 'supervisor.log')}`);
}

/** Atomically mark every desired member stopped before a recovery launch or
 * shutdown, then use the ordinary ACK protocol to confirm the revision. */
export async function changeAllPluginServicesStopped(): Promise<void> {
  await changePluginService('', 'stop-all');
}
