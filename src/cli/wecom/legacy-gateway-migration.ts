/**
 * Upgrade migration: hand WeCom gateways that an older Dashboard started over
 * to the fleet.
 *
 * Before WeCom connections were fleet members, the Dashboard spawned each
 * gateway itself (detached) and recorded its birth identity in
 * `~/.botmux/wecom/dashboard-jobs/<configId>.json`. Such a gateway keeps the
 * bot's instance lock and its core's port, so the fleet member started for the
 * same connection could never come up next to it. Before a NEW supervisor is
 * started (`botmux start` with no live supervisor, `botmux restart`, first-use),
 * every such gateway that is still alive is therefore:
 *
 *   1. recorded as desired `running` — unless a person recorded an intent for
 *      the connection at or after the time that Dashboard started the gateway
 *      (`wecom stop` / `wecom start` run after the upgrade but before the first
 *      new supervisor). A later `running` record is left as it is; a later
 *      `stopped` one is kept too, and the gateway is still stopped below: the
 *      connection stays stopped, as `wecom stop` told the person it would. Any
 *      older record, or a time that cannot be read, is overwritten (only an
 *      older Dashboard leaves such a process, so it is the newer intent). A
 *      `stopped` record that carries a reason is not a person's intent but a
 *      fleet gateway's own stop (typically `instance_busy`, caused by this very
 *      old gateway holding the bot's lock), so it is overwritten too;
 *   2. stopped by its birth identity — SIGTERM, a grace period, then SIGKILL;
 *   3. followed by its core: the core the gateway was serving (identified
 *      before the gateway is signalled) must be gone too, and is stopped the
 *      same way when it outlived its gateway (an older gateway records no core
 *      generation, so the gateway's own orphan reclaim cannot find it);
 *   4. forgotten: its job file is deleted.
 *
 * A gateway whose configuration takes its credential from an environment
 * variable (`secretEnv`) that the current environment does not have is left
 * running, with a warning: it works in its own environment, and the fleet
 * started from this one could not run it.
 *
 * A job whose gateway is already gone gets no record (no record = not a
 * member) and loses its file — once its core is known to be gone too. A
 * gateway killed outright (SIGKILL) before the upgrade left its core running:
 * cores of those versions never notice their gateway dying, and the orphan
 * keeps the core port, so every new gateway for the connection fails at once.
 * Such an orphan is stopped (by birth identity, journaled first) only when
 * every piece of evidence holds — its descriptor names a live process of the
 * descriptor's birth, whose parent is not that gateway, on the configured
 * port, while no live process holds the bot's instance lock (no gateway runs
 * the bot, a terminal one included). Anything less leaves it alone with a
 * warning, and the job stays so the next start checks again. A gateway running
 * in a terminal has no job file and is never touched.
 *
 * Every step can be interrupted (the CLI killed, the machine rebooted) and the
 * next run finishes the work: the job file stays until the end, and before any
 * signal is sent the core's identity is journaled into it, so a run that finds
 * the gateway already gone still knows which core to check. Only exact birth
 * identities (pid + start time, plus the pid namespace where recorded) are ever
 * signalled, so a re-run cannot hit a process that merely reuses a pid.
 *
 * Nothing here may keep the Feishu fleet from starting: every failure becomes
 * one warning line and the caller carries on.
 */
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { procStatFieldsAfterComm } from '../../utils/proc-stat.js';
import { isLinuxZombie, readLinuxBootIdentity, readProcessStartIdentity } from '../../utils/process-identity.js';
import {
  fleetProcessIdentityRuntime,
  inspectFleetProcess,
  signalAttestedFleetProcess,
  type FleetProcessAttestation,
  type FleetProcessIdentityRuntime,
} from '../../core/fleet-process-identity.js';
import { wecomRoot } from '../../im/wecom/config/discovery.js';
import {
  readWecomFleetDesiredState,
  updateWecomFleetDesiredState,
  type WecomDesiredRecord,
} from '../../im/wecom/config/fleet-desired-state.js';
import { listWecomFleetConnections, type WecomFleetConnection } from '../../im/wecom/config/fleet-members.js';
import { wecomBotRoot } from '../../im/wecom/config/runtime.js';
import { legacyDashboardJobsDir } from './legacy-dashboard-jobs.js';

/** SIGTERM → SIGKILL window for an old gateway. It stops its own core first
 *  (SIGTERM, 5 s, SIGKILL, 5 s in the versions that wrote job files) and then
 *  exits, so this covers its whole shutdown with a little room. */
export const LEGACY_GATEWAY_STOP_GRACE_MS = 15_000;
/** SIGTERM → SIGKILL window for a core that outlived its gateway. */
export const LEGACY_CORE_STOP_GRACE_MS = 10_000;
/** How long a SIGKILLed process may take to disappear. */
export const LEGACY_KILL_WAIT_MS = 5_000;
/**
 * Upper bound of the waiting the migration does, for any number of connections
 * (they are stopped in parallel): gateways, then the cores that outlived them.
 * Process inspection (a `ps` per check on macOS) and the desired-state file
 * lock (5 s at most) come on top.
 */
export const LEGACY_GATEWAY_MIGRATION_MAX_WAIT_MS =
  LEGACY_GATEWAY_STOP_GRACE_MS + LEGACY_KILL_WAIT_MS + LEGACY_CORE_STOP_GRACE_MS + LEGACY_KILL_WAIT_MS;

const POLL_MS = 200;
const JOB_FILE = /^[0-9a-f]{64}\.json$/;
const CORE_BOT_ID = /^local_[a-z0-9_-]+$/;
const STRICT_POSITIVE_DECIMAL = /^[1-9]\d*$/;
/** Job/descriptor/lock files are read with a bounded buffer; the journal
 *  writer must never emit a job above this size or the next run cannot read it. */
export const MAX_STATE_FILE_BYTES = 64 * 1024;
/** Stable message for the deterministic case where no journal serialization
 *  fits the reader's size cap (e.g. an oversized required identity field). */
const JOURNAL_TOO_LARGE_MESSAGE = 'journal_exceeds_max_state_file_bytes';

export type LegacyMigrationStep = 'recorded' | 'gateways-stopped' | 'cores-stopped';

export interface LegacyGatewayMigrationDeps {
  root: string;
  listConnections(): WecomFleetConnection[];
  /** The desired-state records as they are now (listConnections has already
   *  refused an unreadable file). */
  readDesired(): ReadonlyMap<string, WecomDesiredRecord>;
  /** Record these connections as desired `running`, all in one write. */
  markRunning(configIds: readonly string[]): void;
  /**
   * Atomically reconcile desired state under the desired-state file lock:
   * leave any later human `stopped` or `running` record untouched and mark the
   * rest as desired `running` in one write. Returns the configIds that had a
   * later human `stopped` record (so their old gateways are stopped while the
   * connections stay stopped).
   */
  markRunningIfAllowed?(
    entries: ReadonlyArray<{ configId: string; createdAt?: number }>,
  ): ReadonlySet<string>;
  runtime: FleetProcessIdentityRuntime;
  /** Start identity in the form the core descriptor stores. */
  readStartIdentity(pid: number): string | undefined;
  readParentPid(pid: number): number | undefined;
  /** This boot's id (Linux), for lock holders that recorded one. */
  readBootId(): string | undefined;
  /**
   * When this boot began, for telling a core descriptor written during an
   * earlier boot (its pid and start time say nothing about today's processes:
   * on Linux the start time counts from boot). `not-needed` where start times
   * are absolute (macOS `ps lstart`). Absent: not needed.
   */
  readBootTime?(): { kind: 'known'; ms: number } | { kind: 'unknown' } | { kind: 'not-needed' };
  /** When a file was last written (epoch ms), undefined when it cannot be read. */
  fileWrittenAt?(path: string): number | undefined;
  /** The environment the new supervisor gets (secretEnv checks). Default: process.env. */
  env?: NodeJS.ProcessEnv;
  isZombie(pid: number): boolean;
  signal(target: FleetProcessAttestation, signal: NodeJS.Signals): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  warn(line: string): void;
  info(line: string): void;
  /** Called after each step with the connections it covered; a probe uses it
   *  to interrupt the migration there. */
  afterStep?(step: LegacyMigrationStep, configIds: readonly string[]): void;
}

interface ProcessBirth {
  pid: number;
  processStart: string;
  pidNamespace?: string;
}

interface LegacyJob {
  /** The file as written, kept whole when the journal is added. */
  raw: Record<string, unknown>;
  gateway: ProcessBirth;
  /** When that Dashboard started the gateway (epoch ms), if readable. */
  createdAt?: number;
  /** Journaled by an earlier, interrupted run. */
  journaledCore?: ProcessBirth;
  /** All known core identities when more than one generation needs recovery.
   * Includes journaledCore; migration.core remains the legacy single-core field. */
  journaledCores?: ProcessBirth[];
  /** That core was journaled as an orphan of an already-gone gateway. */
  journaledOrphan?: boolean;
  /** An earlier run had a live gateway here (it journaled before signalling it). */
  journaledLive?: boolean;
  /** ... and kept the connection stopped (a person's later stop). */
  journaledKeptStopped?: boolean;
  /**
   * The job's `migration.core` evidence is present but unusable (bad birth
   * identity, or a core reference inside a malformed migration). The core may
   * still be alive: never forget the job until a later run can prove it gone.
   */
  journalUntrusted?: boolean;
  /**
   * A prior run found the core descriptor path/file blocked by a hardening
   * check (symlink/non-file/oversize/illegal path) and could not verify a core.
   * Once persisted, a later missing descriptor is not proof the core exited.
   */
  journalBlocked?: boolean;
}

interface Candidate {
  connection: WecomFleetConnection;
  path: string;
  job: LegacyJob;
  gateway?: FleetProcessAttestation;
  core?: ProcessBirth;
  /** Additional distinct generations beyond the legacy primary core. */
  otherCores?: ProcessBirth[];
  /** A person recorded `stopped` after the gateway was started: stop it, keep the record. */
  keepStopped?: boolean;
  /** Its gateway was already gone and `core` is the orphan it left behind. */
  orphan?: boolean;
  /** Its gateway was already gone and a core may still run, unproven: leave it, keep the job. */
  unconfirmed?: boolean;
  /** A managed core is configured but its descriptor/path was rejected by a
   *  hardening check (symlink, non-regular file, oversize, illegal path); no
   *  verified core could be resolved. */
  coreBlocked?: boolean;
  /** The recovery journal could not be written; the run must not signal this
   *  candidate because the persisted evidence would be missing. */
  journalWriteFailed?: boolean;
  /** `core` was verified from a descriptor/process this run (not backfilled
   *  from an older journal). Only fresh evidence may clear blocked state. */
  coreFresh?: boolean;
}

export interface LegacyMigrationSummary {
  /** Connections whose old gateway was stopped and handed to the fleet (by this
   *  run, or by an earlier one this run finished after an interruption). */
  migrated: string[];
  /** Connections whose old gateway was stopped and that stay stopped: a person
   *  recorded `stopped` after that gateway was started. */
  keptStopped: string[];
  /** Job files removed because their gateway was already gone. */
  forgotten: string[];
  /** Connections whose gateway was already gone and whose orphaned core this
   *  run signalled and saw exit; not recorded as running (they stay not running). */
  orphansStopped: string[];
  /** Connections left for the next run (a process that would not go, or an old
   *  gateway the fleet could not run from this environment). */
  remaining: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasNulByte(value: string): boolean {
  return value.includes('\0');
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function parseStrictPositivePid(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!STRICT_POSITIVE_DECIMAL.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeBirth(value: unknown): ProcessBirth | undefined {
  if (!isPlainObject(value)) return undefined;
  const { pid, processStart, pidNamespace } = value;
  if (!Number.isSafeInteger(pid) || (pid as number) <= 1) return undefined;
  if (typeof processStart !== 'string' || processStart.length === 0) return undefined;
  if (pidNamespace !== undefined && (typeof pidNamespace !== 'string' || pidNamespace.length === 0)) {
    return undefined;
  }
  return {
    pid: pid as number,
    processStart,
    ...(pidNamespace !== undefined ? { pidNamespace } : {}),
  };
}

function birthKey(target: Pick<ProcessBirth, 'pid' | 'processStart' | 'pidNamespace'>): string {
  return `${target.pid}\0${target.processStart}\0${target.pidNamespace ?? ''}`;
}

function uniqueBirths(births: readonly ProcessBirth[]): ProcessBirth[] {
  const result: ProcessBirth[] = [];
  const seen = new Set<string>();
  for (const birth of births) {
    const key = birthKey(birth);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(birth);
    }
  }
  return result;
}

function candidateCores(candidate: Candidate): ProcessBirth[] {
  return candidate.core ? [candidate.core, ...(candidate.otherCores ?? [])] : [];
}

function addCandidateCore(candidate: Candidate, birth: ProcessBirth, fresh = false): void {
  if (fresh) candidate.coreFresh = true;
  if (candidateCores(candidate).some(existing => birthKey(existing) === birthKey(birth))) return;
  if (!candidate.core) candidate.core = birth;
  else (candidate.otherCores ??= []).push(birth);
}

function addFreshCandidateCore(
  candidate: Candidate,
  fresh: ProcessBirth,
  runtime: FleetProcessIdentityRuntime,
): void {
  // A legacy macOS lstart and its lstart-utc-v1 rendering use different keys
  // for the same process. Canonicalize an exact old identity before deduping;
  // an unverifiable or mismatched generation stays as a separate obligation.
  for (const existing of candidateCores(candidate)) {
    if (existing.pid !== fresh.pid || inspect(existing, runtime).status !== 'exact') continue;
    const processStart = runtime.readIdentity(existing.pid);
    if (!processStart) continue;
    const pidNamespace = runtime.readPidNamespace(existing.pid);
    const normalized = {
      pid: existing.pid,
      processStart,
      ...(pidNamespace ? { pidNamespace } : {}),
    };
    if (birthKey(normalized) !== birthKey(fresh)) continue;
    const remaining = candidateCores(candidate).filter(core => core !== existing);
    candidate.core = remaining[0];
    candidate.otherCores = remaining.slice(1);
  }
  addCandidateCore(candidate, fresh, true);
}

type SafeDirCheck =
  | { ok: true }
  | { ok: false; kind: 'enoent' | 'symlink' | 'not_dir' | 'invalid_path' | 'error'; code?: string; message: string };

function checkRegularDirectory(dirPath: string): SafeDirCheck {
  if (hasNulByte(dirPath)) return { ok: false, kind: 'invalid_path', code: 'EINVAL', message: 'path contains NUL byte' };
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink()) return { ok: false, kind: 'symlink', code: 'ELOOP', message: 'symlink directory rejected' };
    if (!st.isDirectory()) return { ok: false, kind: 'not_dir', code: 'ENOTDIR', message: 'not a directory' };
    return { ok: true };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return { ok: false, kind: 'enoent', code: 'ENOENT', message: e.message };
    return { ok: false, kind: 'error', code: e.code, message: e.message };
  }
}

type SafeFileRead =
  | { ok: true; text: string }
  | { ok: false; kind: 'enoent' | 'symlink' | 'not_file' | 'too_large' | 'invalid_path' | 'error'; code?: string; message: string };

function readRegularFileUtf8(filePath: string, maxBytes: number = MAX_STATE_FILE_BYTES): SafeFileRead {
  if (hasNulByte(filePath)) return { ok: false, kind: 'invalid_path', code: 'EINVAL', message: 'path contains NUL byte' };
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return { ok: false, kind: 'enoent', code: 'ENOENT', message: e.message };
    return { ok: false, kind: 'error', code: e.code, message: e.message };
  }
  if (st.isSymbolicLink()) return { ok: false, kind: 'symlink', code: 'ELOOP', message: 'symlink rejected' };
  if (!st.isFile()) return { ok: false, kind: 'not_file', code: 'EINVAL', message: 'not a regular file' };
  if (st.size > maxBytes) return { ok: false, kind: 'too_large', code: 'EFBIG', message: 'file exceeds size limit' };

  const flags = constants.O_RDONLY
    | (process.platform === 'win32' ? 0 : (constants.O_NOFOLLOW ?? 0))
    | (process.platform === 'win32' ? 0 : (constants.O_NONBLOCK ?? 0));
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { ok: false, kind: 'not_file', code: 'EINVAL', message: 'not a regular file' };
    if (fst.size > maxBytes) return { ok: false, kind: 'too_large', code: 'EFBIG', message: 'file exceeds size limit' };
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const n = readSync(fd, buf, total, buf.length - total, null);
      if (n === 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, kind: 'too_large', code: 'EFBIG', message: 'file exceeds size limit' };
    return { ok: true, text: buf.subarray(0, total).toString('utf8') };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e.code === 'ENOENT') return { ok: false, kind: 'enoent', code: 'ENOENT', message: e.message };
    if (e.code === 'ELOOP') return { ok: false, kind: 'symlink', code: 'ELOOP', message: e.message };
    return { ok: false, kind: 'error', code: e.code, message: e.message };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

function assertExistingRegularFileNoSymlink(filePath: string): void {
  if (hasNulByte(filePath)) throw new Error('unsafe_path_nul');
  const st = lstatSync(filePath);
  if (st.isSymbolicLink()) throw new Error('unsafe_symlink_target');
  if (!st.isFile()) throw new Error('unsafe_non_regular_target');
}

/** Same shape check the Dashboard that wrote the file applied. */
function readLegacyJob(path: string, configId: string): LegacyJob | undefined {
  const read = readRegularFileUtf8(path);
  if (!read.ok) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) || parsed.version !== 1 || parsed.configId !== configId
    || typeof parsed.launchId !== 'string' || typeof parsed.botKey !== 'string') {
    return undefined;
  }
  const gateway = normalizeBirth({
    pid: parsed.pid,
    processStart: parsed.processStart,
    ...(parsed.pidNamespace !== undefined ? { pidNamespace: parsed.pidNamespace } : {}),
  });
  if (!gateway) return undefined;
  const migrationObject = isPlainObject(parsed.migration) ? parsed.migration : undefined;
  const migrationValid = !!migrationObject
    && typeof migrationObject.startedAt === 'string'
    && migrationObject.startedAt.length > 0;
  const migration = migrationValid ? migrationObject : undefined;
  const corePresent = !!migrationObject
    && Object.prototype.hasOwnProperty.call(migrationObject, 'core');
  const coresPresent = !!migrationObject
    && Object.prototype.hasOwnProperty.call(migrationObject, 'cores');
  const coreBirth = migrationObject ? normalizeBirth(migrationObject.core) : undefined;
  const listedCores: ProcessBirth[] = [];
  let coresValid = true;
  if (coresPresent) {
    if (!Array.isArray(migrationObject!.cores)) {
      coresValid = false;
    } else {
      for (const value of migrationObject!.cores as unknown[]) {
        const birth = normalizeBirth(value);
        if (!birth) {
          coresValid = false;
          break;
        }
        listedCores.push(birth);
      }
    }
  }
  const blockedPresent = !!migrationObject
    && Object.prototype.hasOwnProperty.call(migrationObject, 'coreBlocked');
  const blockedUntrusted = blockedPresent && (migrationObject!.coreBlocked === true
    ? !migrationValid
    : typeof migrationObject!.coreBlocked !== 'boolean');
  // Core evidence inside a malformed migration is still evidence. Never keep
  // only the readable subset and forget an invalid sibling core/list/marker.
  const journalUntrusted = (corePresent && (!migrationValid || coreBirth === undefined))
    || (coresPresent && (!migrationValid || !coresValid))
    || blockedUntrusted;
  const usableMigration = migration && !journalUntrusted ? migration : undefined;
  const journaledCores = usableMigration
    ? uniqueBirths([...(coreBirth ? [coreBirth] : []), ...listedCores])
    : [];
  const journaledCore = journaledCores[0];
  const journalBlocked = migration?.coreBlocked === true;
  const createdAt = typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) ? parsed.createdAt : undefined;
  return {
    raw: parsed,
    ...(createdAt !== undefined ? { createdAt } : {}),
    gateway,
    ...(journaledCore ? { journaledCore } : {}),
    ...(journaledCores.length > 0 ? { journaledCores } : {}),
    ...(journalUntrusted ? { journalUntrusted: true } : {}),
    ...(journalBlocked ? { journalBlocked: true } : {}),
    ...(migration && journaledCore && migration.orphan === true ? { journaledOrphan: true } : {}),
    ...(migration && migration.orphan !== true ? { journaledLive: true } : {}),
    ...(migration && migration.orphan !== true && migration.keptStopped === true ? { journaledKeptStopped: true } : {}),
  };
}

/**
 * What a person recorded for the connection after its old gateway was started,
 * if anything: `running` / `stopped` from a record whose `updatedAt` is not
 * earlier than the job's `createdAt`; undefined when there is no record, it is
 * older, either time cannot be read, or it carries a reason (a fleet gateway
 * stopped itself, no person decided anything) — then the migration records
 * `running`.
 */
function laterIntentForCreatedAt(
  record: WecomDesiredRecord | undefined,
  createdAt: number | undefined,
): WecomDesiredRecord['desired'] | undefined {
  if (!record || record.reason !== undefined || createdAt === undefined) return undefined;
  const updatedAt = Date.parse(record.updatedAt);
  if (!Number.isFinite(updatedAt) || updatedAt < createdAt) return undefined;
  return record.desired;
}

function laterIntent(record: WecomDesiredRecord | undefined, job: LegacyJob): WecomDesiredRecord['desired'] | undefined {
  return laterIntentForCreatedAt(record, job.createdAt);
}

function inspect(birth: ProcessBirth, runtime: FleetProcessIdentityRuntime) {
  return inspectFleetProcess(birth.pid, birth.processStart, birth.pidNamespace, () => false, runtime, false);
}

function isGone(target: ProcessBirth, deps: LegacyGatewayMigrationDeps): boolean {
  if (!deps.runtime.pidExists(target.pid) || deps.isZombie(target.pid)) return true;
  const current = deps.runtime.readIdentity(target.pid, target.processStart);
  if (!current) {
    return !deps.runtime.pidExists(target.pid) || deps.isZombie(target.pid);
  }
  if (current !== target.processStart) return true;
  if (target.pidNamespace) {
    const ns = deps.runtime.readPidNamespace(target.pid);
    if (!ns) {
      return !deps.runtime.pidExists(target.pid) || deps.isZombie(target.pid);
    }
    if (ns !== target.pidNamespace) return true;
  }
  return false;
}

async function waitGone(targets: readonly ProcessBirth[], ms: number, deps: LegacyGatewayMigrationDeps): Promise<ProcessBirth[]> {
  let alive = targets.filter(target => !isGone(target, deps));
  if (alive.length === 0 || ms <= 0) return alive;
  let elapsed = 0;
  while (alive.length > 0 && elapsed < ms) {
    const step = Math.min(POLL_MS, Math.max(1, ms - elapsed));
    const before = deps.now();
    await deps.sleep(step);
    const after = deps.now();
    const wallDelta = Number.isFinite(before) && Number.isFinite(after) && after > before ? after - before : 0;
    elapsed += Math.max(step, wallDelta);
    alive = alive.filter(target => !isGone(target, deps));
  }
  return alive;
}

/** SIGTERM all, wait up to `graceMs`, SIGKILL the rest, wait again. Returns
 *  the ones still alive after that, and the birth keys a signal was delivered
 *  to (a target already gone when its turn came gets none). */
async function stopAll(
  targets: readonly FleetProcessAttestation[],
  graceMs: number,
  deps: LegacyGatewayMigrationDeps,
): Promise<{ survivors: FleetProcessAttestation[]; signalled: Set<string> }> {
  const uniqueTargets: FleetProcessAttestation[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = birthKey(target);
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueTargets.push(target);
  }
  const signalled = new Set<string>();
  for (const target of uniqueTargets) {
    if (deps.signal(target, 'SIGTERM')) signalled.add(birthKey(target));
  }
  const lingering = await waitGone(uniqueTargets, graceMs, deps) as FleetProcessAttestation[];
  for (const target of lingering) {
    if (deps.signal(target, 'SIGKILL')) signalled.add(birthKey(target));
  }
  const survivors = await waitGone(lingering, LEGACY_KILL_WAIT_MS, deps) as FleetProcessAttestation[];
  return { survivors, signalled };
}

/**
 * What `identifyCore` found. `absent` covers configurations without a managed
 * core, a missing descriptor, and semantic mismatches the migration deliberately
 * does not act on (the gateway's own shutdown is relied upon). `untrusted` means
 * a hardening check rejected the descriptor path/file (symlink, non-regular file,
 * oversize, illegal path): the core may be alive but its evidence cannot be used,
 * so the caller must not forget the job once the gateway is force-killed.
 */
type CoreIdentification =
  | { status: 'verified'; core: ProcessBirth }
  | { status: 'absent' }
  | { status: 'untrusted' };

/**
 * The core this live gateway is serving: the pid in its core descriptor, when
 * that process has the descriptor's start identity AND is the gateway's child.
 * `absent` for an external core / missing descriptor / unprovable relationship
 * (then the gateway's own shutdown is relied on, with a warning); `untrusted`
 * when the descriptor path or file failed a security check.
 */
function identifyCore(candidate: Candidate, deps: LegacyGatewayMigrationDeps): CoreIdentification {
  const { connection } = candidate;
  if (connection.config.presence !== 'present') return { status: 'absent' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(connection.config.text);
  } catch {
    return { status: 'absent' };
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.managedCore)) return { status: 'absent' };
  const { stateDir, botId } = parsed.managedCore;
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir) || typeof botId !== 'string' || !CORE_BOT_ID.test(botId)) {
    return { status: 'absent' };
  }
  const unidentified = (why: string, status: 'absent' | 'untrusted' = 'absent'): CoreIdentification => {
    deps.warn(`⚠️  企业微信连接 ${connection.memberName}：无法确认旧网关的 core 进程（${why}），`
      + '只停网关并由它自己收掉 core；之后若 core 端口仍被占用，请手动结束该 core。');
    return { status };
  };
  if (hasNulByte(stateDir)) return unidentified('core 状态目录路径非法', 'untrusted');
  const daemonsDir = join(stateDir, 'dashboard-daemons');
  const daemonsCheck = checkRegularDirectory(daemonsDir);
  if (!daemonsCheck.ok) {
    if (daemonsCheck.kind === 'enoent') {
      return unidentified('没有可读的 core 描述符');
    }
    return unidentified(
      daemonsCheck.kind === 'symlink' ? 'core 描述符目录是软链' : 'core 描述符目录不是普通目录',
      'untrusted',
    );
  }
  const descriptorRead = readRegularFileUtf8(join(daemonsDir, `${botId}.json`));
  if (!descriptorRead.ok) {
    if (descriptorRead.kind === 'enoent') {
      return unidentified('没有可读的 core 描述符');
    }
    return unidentified(descriptorRead.kind === 'symlink'
      ? 'core 描述符是软链'
      : descriptorRead.kind === 'too_large'
        ? 'core 描述符超过大小限制'
        : descriptorRead.kind === 'not_file'
          ? 'core 描述符不是普通文件'
          : 'core 描述符读不出来',
    'untrusted');
  }
  let descriptor: unknown;
  try {
    descriptor = JSON.parse(descriptorRead.text);
  } catch {
    return unidentified('没有可读的 core 描述符');
  }
  if (!isPlainObject(descriptor)) return unidentified('core 描述符格式无效');
  const pid = descriptor.pid;
  if (!Number.isSafeInteger(pid) || (pid as number) <= 1) return unidentified('描述符里的 pid 无效');
  const corePid = pid as number;
  if (deps.readParentPid(corePid) !== candidate.job.gateway.pid) return unidentified('描述符里的进程不是该网关的子进程');
  if (typeof descriptor.processStartIdentity !== 'string'
    || descriptor.processStartIdentity.length === 0
    || deps.readStartIdentity(corePid) !== descriptor.processStartIdentity) {
    return unidentified('描述符与进程的启动时间不一致');
  }
  const processStart = deps.runtime.readIdentity(corePid);
  if (!processStart) return unidentified('读不到进程出生身份');
  const pidNamespace = deps.runtime.readPidNamespace(corePid);
  return {
    status: 'verified',
    core: { pid: corePid, processStart, ...(pidNamespace ? { pidNamespace } : {}) },
  };
}

/**
 * Serialize the job with its migration journal. The reader rejects files over
 * {@link MAX_STATE_FILE_BYTES}; a job that was just under the cap can grow past
 * it once the migration is appended, so for such a job drop the fields this
 * migration never reads and write a minimal, still-readable record instead.
 */
function serializeJournal(candidate: Candidate, migration: Record<string, unknown>): string {
  const full = JSON.stringify({ ...candidate.job.raw, migration });
  if (Buffer.byteLength(full, 'utf8') <= MAX_STATE_FILE_BYTES) return full;
  const { raw, gateway, createdAt } = candidate.job;
  const bounded = {
    version: raw.version,
    configId: raw.configId,
    launchId: raw.launchId,
    botKey: raw.botKey,
    pid: gateway.pid,
    processStart: gateway.processStart,
    ...(gateway.pidNamespace ? { pidNamespace: gateway.pidNamespace } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    migration,
  };
  const boundedText = JSON.stringify(bounded);
  if (Buffer.byteLength(boundedText, 'utf8') > MAX_STATE_FILE_BYTES) {
    // Even the required identity fields are too large to fit. Do not rename an
    // unreadable file over the original: journal() throws before touching it,
    // so the last readable job stays on disk for the next run.
    throw new Error(JOURNAL_TOO_LARGE_MESSAGE);
  }
  return boundedText;
}

/** Journal the core into the job file before any signal is sent. */
function journal(candidate: Candidate, deps: LegacyGatewayMigrationDeps): void {
  const jobsDir = legacyDashboardJobsDir(deps.root);
  const dirCheck = checkRegularDirectory(jobsDir);
  if (!dirCheck.ok) throw new Error(`unsafe_jobs_dir: ${dirCheck.message}`);
  assertExistingRegularFileNoSymlink(candidate.path);

  const migration = {
    startedAt: new Date(deps.now()).toISOString(),
    ...(candidate.core ? { core: candidate.core } : {}),
    // Keep the legacy single-core field, but never overwrite one generation
    // with another: all distinct identities are persisted when there are many.
    ...(candidateCores(candidate).length > 1 ? { cores: candidateCores(candidate) } : {}),
    ...(candidate.orphan ? { orphan: true } : {}),
    ...(candidate.keepStopped ? { keptStopped: true } : {}),
    ...(candidate.coreBlocked && !candidate.coreFresh ? { coreBlocked: true } : {}),
  };
  atomicWriteFileSync(candidate.path, serializeJournal(candidate, migration), {
    mode: 0o600,
    durable: true,
    followTargetSymlink: false,
    preRename: targetPath => {
      const recheck = checkRegularDirectory(jobsDir);
      if (!recheck.ok) throw new Error(`unsafe_jobs_dir: ${recheck.message}`);
      assertExistingRegularFileNoSymlink(candidate.path);
      if (targetPath !== candidate.path) {
        assertExistingRegularFileNoSymlink(targetPath);
      }
    },
  });
}

/**
 * What to tell the person about a core that was left alone:
 *  - `kill`: no gateway runs the bot, but the core cannot be proven to be the
 *    old gateway's leftover; ending it by hand once checked is the way out;
 *  - `gateway-running`: a live gateway holds the bot's lock, so the core is in
 *    all likelihood the one it uses — never advise killing it;
 *  - `lock-unknown`: whether a gateway runs the bot cannot be told; ending the
 *    core is advised only after making sure none does.
 */
type OrphanAdvice = 'kill' | 'gateway-running' | 'lock-unknown';

type OrphanVerdict =
  | { kind: 'none' }
  | { kind: 'orphan'; core: ProcessBirth; port: number }
  | { kind: 'unconfirmed'; pid: number; port: number | undefined; why: string; advice: OrphanAdvice; holder?: number };

/** Does a live process hold the bot's instance lock? Same reading of the
 *  holder record as the file lock's own stale-break check. */
function instanceLockHolder(
  file: string,
  deps: LegacyGatewayMigrationDeps,
): { state: 'none' } | { state: 'alive' | 'unknown'; pid?: number } {
  const read = readRegularFileUtf8(file);
  if (!read.ok) {
    return read.kind === 'enoent' ? { state: 'none' } : { state: 'unknown' };
  }
  const text = read.text.trim();
  let holder: Record<string, unknown>;
  if (/^\d+$/.test(text)) {
    holder = { pid: Number(text) };
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { state: 'unknown' };
    }
    if (!isPlainObject(parsed)) return { state: 'unknown' };
    holder = parsed;
  }
  const pid = holder.pid;
  if (!Number.isSafeInteger(pid) || (pid as number) <= 1) return { state: 'unknown' };
  const holderPid = pid as number;
  if (typeof holder.bootId === 'string' && holder.bootId.length > 0) {
    const boot = deps.readBootId();
    if (typeof boot === 'string' && boot.length > 0 && boot !== holder.bootId) return { state: 'none' };
  }
  if (!deps.runtime.pidExists(holderPid)) return { state: 'none' };
  if (typeof holder.procStart === 'string' && holder.procStart.length > 0) {
    const start = deps.readStartIdentity(holderPid);
    if (typeof start !== 'string' || start.length === 0) return { state: 'unknown', pid: holderPid };
    return start === holder.procStart ? { state: 'alive', pid: holderPid } : { state: 'none' };
  }
  return { state: 'unknown', pid: holderPid };
}

/**
 * The core a gateway that is already gone may have left running. `orphan` only
 * when every piece of evidence holds:
 *  - its descriptor names a live process with the descriptor's start identity;
 *  - no live process holds the bot's instance lock (no gateway, a terminal one
 *    included, is running the bot);
 *  - that process's parent is not the job's gateway (no `ppid == 1` test: on
 *    Linux an orphan is adopted by the nearest subreaper);
 *  - it serves the configured core port;
 *  - its birth identity verifies.
 * `none` when there is nothing to look for (external core), the core is gone
 * (no descriptor, its process gone, the pid now another process's), or the
 * core is the child of the live gateway holding the lock: then it is that
 * gateway's core, not the dead one's, and the job is just a stale record.
 * `unconfirmed` when a core may be running but one of the above cannot be shown.
 */
function identifyOrphanCore(candidate: Candidate, deps: LegacyGatewayMigrationDeps): OrphanVerdict {
  const { connection } = candidate;
  if (connection.config.presence !== 'present') return { kind: 'none' };
  let parsedConfig: unknown;
  try {
    parsedConfig = JSON.parse(connection.config.text);
  } catch {
    return { kind: 'none' };
  }
  if (!isPlainObject(parsedConfig) || !isPlainObject(parsedConfig.managedCore)) return { kind: 'none' };
  const managedCore = parsedConfig.managedCore;
  const { stateDir, botId, port } = managedCore;
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir) || typeof botId !== 'string' || !CORE_BOT_ID.test(botId)) {
    return { kind: 'none' };
  }
  if (hasNulByte(stateDir)) {
    return { kind: 'unconfirmed', pid: 0, port: undefined, why: '配置的 stateDir 路径非法', advice: 'kill' };
  }
  const daemonsDir = join(stateDir, 'dashboard-daemons');
  const daemonsCheck = checkRegularDirectory(daemonsDir);
  if (!daemonsCheck.ok) {
    if (daemonsCheck.kind === 'enoent') return { kind: 'none' };
    return {
      kind: 'unconfirmed', pid: 0, port: undefined, advice: 'kill',
      why: daemonsCheck.kind === 'symlink'
        ? 'core 描述符目录是软链'
        : `core 描述符目录异常（${daemonsCheck.code ?? 'error'}）`,
    };
  }
  const descriptorPath = join(daemonsDir, `${botId}.json`);
  const descriptorRead = readRegularFileUtf8(descriptorPath);
  if (!descriptorRead.ok) {
    // A core removes its descriptor when it exits; no descriptor, no core.
    if (descriptorRead.kind === 'enoent') return { kind: 'none' };
    return {
      kind: 'unconfirmed', pid: 0, port: undefined, advice: 'kill',
      why: descriptorRead.kind === 'symlink'
        ? 'core 描述符是软链'
        : descriptorRead.kind === 'not_file'
          ? 'core 描述符不是普通文件'
          : descriptorRead.kind === 'too_large'
            ? 'core 描述符超过大小限制'
            : `core 描述符读不出来（${descriptorRead.code ?? 'error'}）`,
    };
  }

  let descriptor: unknown;
  try {
    descriptor = JSON.parse(descriptorRead.text);
  } catch {
    return { kind: 'unconfirmed', pid: 0, port: undefined, why: 'core 描述符无法解析', advice: 'kill' };
  }
  if (!isPlainObject(descriptor)) {
    return { kind: 'unconfirmed', pid: 0, port: undefined, why: 'core 描述符无法解析', advice: 'kill' };
  }
  const descriptorPort = isValidPort(descriptor.ipcPort) ? descriptor.ipcPort : undefined;
  if (!Number.isSafeInteger(descriptor.pid)
    || (descriptor.pid as number) <= 1
    || typeof descriptor.processStartIdentity !== 'string'
    || descriptor.processStartIdentity.length === 0) {
    return { kind: 'unconfirmed', pid: 0, port: descriptorPort, why: 'core 描述符缺少 pid 或启动时间', advice: 'kill' };
  }
  const pid = descriptor.pid as number;
  const unconfirmed = (why: string, advice: OrphanAdvice = 'kill', holder?: number): OrphanVerdict =>
    ({ kind: 'unconfirmed', pid, port: descriptorPort, why, advice, ...(holder !== undefined ? { holder } : {}) });
  if (!deps.runtime.pidExists(pid)) return { kind: 'none' };
  // A descriptor left by a core of an earlier boot names nothing alive today.
  // On Linux its start time counts from boot, so a process of this boot can
  // carry the same pid and start time by coincidence: such a descriptor must
  // never lead to a signal.
  const boot = deps.readBootTime?.() ?? { kind: 'not-needed' as const };
  if (boot.kind === 'unknown') return unconfirmed('读不到本次开机的时间，无法确认 core 描述符写于本次开机');
  if (boot.kind === 'known') {
    const writtenAt = deps.fileWrittenAt?.(descriptorPath);
    if (writtenAt === undefined) return unconfirmed('读不到 core 描述符的写入时间');
    if (writtenAt < boot.ms) return { kind: 'none' };
  }
  const start = deps.readStartIdentity(pid);
  if (typeof start !== 'string' || start.length === 0) return unconfirmed('读不到该进程的启动时间');
  // Another process now has the pid: the core it named is gone.
  if (start !== descriptor.processStartIdentity) return { kind: 'none' };
  if (typeof parsedConfig.botId !== 'string' || !parsedConfig.botId || hasNulByte(parsedConfig.botId)) {
    return unconfirmed('配置里没有可用的 botId，查不了实例锁');
  }
  const lock = instanceLockHolder(join(wecomBotRoot(parsedConfig.botId, deps.root), 'instance.lock'), deps);
  const parent = deps.readParentPid(pid);
  if (lock.state === 'alive') {
    // A gateway runs the bot and this core is its child: the core belongs to
    // that gateway, and the job (whose gateway is verified gone) is stale.
    if (parent !== undefined && parent === lock.pid) return { kind: 'none' };
    return unconfirmed(`实例锁由活着的进程 pid ${lock.pid} 持有`, 'gateway-running', lock.pid);
  }
  if (lock.state === 'unknown') {
    return unconfirmed('无法确认机器人实例锁的持有者是否还活着', 'lock-unknown', lock.pid);
  }
  if (parent === undefined) return unconfirmed('读不到该进程的父进程');
  if (parent === candidate.job.gateway.pid) return unconfirmed(`它的父进程仍是 job 记录的网关 pid ${parent}`);
  if (descriptorPort === undefined || !isValidPort(port) || port !== descriptorPort) {
    return unconfirmed(`配置的 core 端口 ${String(port)} 与描述符里的 ${String(descriptor.ipcPort)} 不一致`);
  }
  const processStart = deps.runtime.readIdentity(pid);
  if (!processStart) return unconfirmed('读不到该进程的出生身份');
  const pidNamespace = deps.runtime.readPidNamespace(pid);
  const inspection = inspect({ pid, processStart, ...(pidNamespace ? { pidNamespace } : {}) }, deps.runtime);
  if (inspection.status === 'stale') return { kind: 'none' };
  if (inspection.status === 'unverifiable') return unconfirmed('无法核验该进程的出生身份');
  const birth = inspection.attestation;
  return {
    kind: 'orphan',
    core: { pid: birth.pid, processStart: birth.processStart, ...(birth.pidNamespace ? { pidNamespace: birth.pidNamespace } : {}) },
    port: descriptorPort,
  };
}

/** The one warning line for a core that was left alone (see OrphanAdvice). */
function unconfirmedOrphanWarning(member: string, verdict: Extract<OrphanVerdict, { kind: 'unconfirmed' }>): string {
  const which = [verdict.pid > 1 ? `pid ${verdict.pid}` : '', verdict.port !== undefined ? `端口 ${verdict.port}` : '']
    .filter(Boolean).join('，');
  const head = `⚠️  企业微信连接 ${member}：旧版 Dashboard 记录的网关已不在`;
  const again = '下一次 `botmux start` / `botmux restart` 会再检查。';
  if (verdict.advice === 'gateway-running') {
    return `${head}，有网关（pid ${verdict.holder}）正在运行这个机器人${which ? `，core ${which}` : ''}；`
      + `旧记录保留到那个网关停止之后，${again}`;
  }
  if (verdict.advice === 'lock-unknown') {
    return `${head}，它的 core 可能还在运行${which ? `（${which}）` : ''}；无法确认是否有网关正在运行这个机器人`
      + `（${verdict.why}），未处理。确认没有网关在运行它之后，若端口仍被占用、新网关一直启动失败，`
      + `再手动结束这个 core${verdict.pid > 1 ? `（kill ${verdict.pid}）` : ''}；${again}`;
  }
  return `${head}，但它的 core 可能还在运行${which ? `（${which}）` : ''}；`
    + `无法确认是旧网关留下的（${verdict.why}），未处理。若它是遗留进程，会让新网关一直启动失败，`
    + `确认后手动结束它${verdict.pid > 1 ? `（kill ${verdict.pid}）` : ''}；${again}`;
}

/**
 * The environment variable a connection's configuration takes its credential
 * from (`secretEnv`), when `env` does not have it (unset or empty). undefined
 * when the configuration names none, or cannot be read (nothing to check).
 */
function missingCredentialEnv(connection: WecomFleetConnection, env: NodeJS.ProcessEnv): string | undefined {
  if (connection.config.presence !== 'present') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(connection.config.text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const secretEnv = parsed.secretEnv;
  if (typeof secretEnv !== 'string' || secretEnv.length === 0) return undefined;
  if (!Object.prototype.hasOwnProperty.call(env, secretEnv)) return secretEnv;
  const val = env[secretEnv];
  return typeof val === 'string' && val.length > 0 ? undefined : secretEnv;
}

/**
 * Run the migration over every job file in `<root>/dashboard-jobs`. Never
 * throws for anything it finds on disk or in the process table.
 */
export async function migrateLegacyDashboardGateways(deps: LegacyGatewayMigrationDeps): Promise<LegacyMigrationSummary> {
  const summary: LegacyMigrationSummary = { migrated: [], keptStopped: [], forgotten: [], orphansStopped: [], remaining: [] };
  const jobsDir = legacyDashboardJobsDir(deps.root);
  const jobsDirCheck = checkRegularDirectory(jobsDir);
  if (!jobsDirCheck.ok) {
    if (jobsDirCheck.kind !== 'enoent') {
      deps.warn(`⚠️  读不了 ${jobsDir}（${jobsDirCheck.message}），本次跳过旧 Dashboard 企业微信网关的迁移。`);
    }
    return summary;
  }
  let names: string[];
  try {
    names = readdirSync(jobsDir).filter(name => JOB_FILE.test(name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      deps.warn(`⚠️  读不了 ${jobsDir}（${(err as Error).message}），本次跳过旧 Dashboard 企业微信网关的迁移。`);
    }
    return summary;
  }
  if (names.length === 0) return summary;

  let connections: WecomFleetConnection[];
  try {
    connections = deps.listConnections();
  } catch (err) {
    deps.warn(`⚠️  企业微信连接登记表或期望状态文件无法读取（${(err as Error).message}），`
      + '旧 Dashboard 拉起的网关保持原样，修好后下一次 `botmux start` / `botmux restart` 再迁移。');
    return summary;
  }
  const registered = new Map(connections.map(connection => [connection.configId, connection]));

  let live: Candidate[] = [];
  const gone: Candidate[] = [];
  for (const name of names.sort()) {
    const configId = name.slice(0, 64);
    const connection = registered.get(configId);
    if (!connection) continue;
    const path = join(jobsDir, name);
    const job = readLegacyJob(path, configId);
    if (!job) {
      deps.warn(`⚠️  企业微信连接 ${connection.memberName}：旧 Dashboard 记录 ${path} 无法解析，未处理。`);
      continue;
    }
    const inspection = inspect(job.gateway, deps.runtime);
    if (inspection.status === 'unverifiable') {
      deps.warn(`⚠️  企业微信连接 ${connection.memberName}：无法核验旧 Dashboard 网关（pid ${job.gateway.pid}）的出生身份，未处理。`);
      continue;
    }
    if (inspection.status === 'exact') {
      const variable = missingCredentialEnv(connection, deps.env ?? process.env);
      if (variable) {
        // It runs fine in its own environment; the fleet started from this one
        // would fail at once (credential_env_missing). Leave it be.
        deps.warn(`⚠️  企业微信连接 ${connection.memberName}：配置从环境变量 ${variable} 读取凭据，当前环境里没有这个变量；`
          + `旧版 Dashboard 拉起的网关（pid ${job.gateway.pid}）在它自己的环境里能运行，迁进 fleet 就会断开，因此保持原样。`
          + `在带有 ${variable} 的环境里执行 \`botmux restart\`，或把配置改为凭据文件后，再迁移。`);
        summary.remaining.push(configId);
        continue;
      }
      live.push({ connection, path, job, gateway: inspection.attestation });
    } else {
      gone.push({ connection, path, job });
    }
  }

  if (live.length > 0) {
    try {
      if (deps.markRunningIfAllowed) {
        const keptStopped = deps.markRunningIfAllowed(
          live.map(candidate => ({
            configId: candidate.connection.configId,
            ...(candidate.job.createdAt !== undefined ? { createdAt: candidate.job.createdAt } : {}),
          })),
        );
        for (const candidate of live) {
          if (keptStopped.has(candidate.connection.configId)) candidate.keepStopped = true;
        }
      } else {
        const records = deps.readDesired();
        const toRecord: string[] = [];
        for (const candidate of live) {
          const intent = laterIntent(records.get(candidate.connection.configId), candidate.job);
          if (intent === 'stopped') candidate.keepStopped = true;
          else if (intent !== 'running') toRecord.push(candidate.connection.configId);
        }
        if (toRecord.length > 0) deps.markRunning(toRecord);
      }
    } catch (err) {
      deps.warn(`⚠️  未能把 ${live.map(c => c.connection.memberName).join(', ')} 记为运行（${(err as Error).message}）；`
        + '旧 Dashboard 拉起的网关保持原样，下一次 `botmux start` / `botmux restart` 再迁移。');
      summary.remaining.push(...live.map(candidate => candidate.connection.configId));
      live = [];
    }
  }
  deps.afterStep?.('recorded', live.map(candidate => candidate.connection.configId));

  for (const candidate of live) {
    const identification = identifyCore(candidate, deps);
    for (const birth of candidate.job.journaledCores ?? []) addCandidateCore(candidate, birth);
    if (identification.status === 'verified') {
      addFreshCandidateCore(candidate, identification.core, deps.runtime);
    } else if (identification.status === 'untrusted') {
      candidate.coreBlocked = true;
    }
    // A previous run found the descriptor blocked and persisted that evidence.
    // A later live re-entry must not let ENOENT/absent erase it, and a
    // journal-backfilled core is not fresh evidence that clears it: only a
    // descriptor verified this run may. All old identities remain in the set.
    if (!candidate.coreFresh && candidate.job.journalBlocked) candidate.coreBlocked = true;
    // The journal names a core identity that cannot be trusted. Never replace
    // that reference with a different verified core Y: Y does not discharge
    // the responsibility for the unknown X the journal recorded. Preserve the
    // original file and account for the candidate at settlement.
    if (candidate.job.journalUntrusted) continue;
    try {
      journal(candidate, deps);
    } catch (err) {
      deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：未能记录迁移进度（${(err as Error).message}），继续。`);
      // Withhold signals when the recovery evidence cannot be persisted:
      //  - the job is deterministically too large to journal on any re-run
      //    (oversized required fields), or
      //  - this run holds blocked-core evidence that would otherwise be lost, or
      //  - several identities were merged but the complete set was not persisted.
      const tooLarge = (err as Error).message === JOURNAL_TOO_LARGE_MESSAGE;
      if (tooLarge || candidate.coreBlocked || candidate.job.journalBlocked || candidateCores(candidate).length > 1) {
        candidate.journalWriteFailed = true;
        summary.remaining.push(candidate.connection.configId);
      }
    }
  }
  // Gateways already gone: a core journaled by an earlier run is checked again
  // below; otherwise look for an orphan it may have left, journal it before
  // any signal, or warn and keep the job when it cannot be proven.
  for (const candidate of gone) {
    if (candidate.job.journalUntrusted) {
      // A core reference we cannot validate may name a still-living process.
      // Do not fall through to descriptor discovery as if no core existed:
      // keep the job for the next run and tell the person why.
      candidate.unconfirmed = true;
      deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：旧迁移记录里的 core 身份无法校验（记录可能损坏或被改动），`
        + '未处理并保留迁移记录，下一次 `botmux start` / `botmux restart` 会再检查。');
      continue;
    }
    for (const birth of candidate.job.journaledCores ?? []) addCandidateCore(candidate, birth);
    if (candidate.job.journalBlocked) {
      // Historical blocked evidence must not be discharged by an older
      // journaledCore backfill. Seek a freshly verified descriptor below;
      // ENOENT/unconfirmed keeps the job via the verdict handling. Any old
      // identities stay alongside a fresh one rather than being replaced.
    } else if (candidateCores(candidate).length > 0) {
      candidate.orphan = candidate.job.journaledOrphan;
      continue;
    }
    const verdict = identifyOrphanCore(candidate, deps);
    if (verdict.kind === 'orphan') {
      addFreshCandidateCore(candidate, verdict.core, deps.runtime);
      if (candidate.job.journaledLive) {
        candidate.keepStopped = candidate.job.journaledKeptStopped;
      } else {
        candidate.orphan = true;
      }
      try {
        journal(candidate, deps);
      } catch (err) {
        deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：未能记录迁移进度（${(err as Error).message}），继续。`);
        // The verified orphan identity must be journaled before it is signaled;
        // without the write, withhold the core and retain the job.
        candidate.journalWriteFailed = true;
      }
    } else if (verdict.kind === 'unconfirmed') {
      candidate.unconfirmed = true;
      deps.warn(unconfirmedOrphanWarning(candidate.connection.memberName, verdict));
    } else if (candidate.job.journalBlocked) {
      // The descriptor was once blocked and has since disappeared. Its ENOENT
      // cannot prove the core exited (it may have been removed externally), so
      // do not silently forget the job: keep it for manual confirmation.
      candidate.unconfirmed = true;
      deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：core 描述符此前未通过安全校验，现在又找不到它，无法证明 core 已退出；`
        + '迁移记录保留，请人工确认该 core 进程后再清理，下一次 `botmux start` / `botmux restart` 会再检查。');
    }
  }
  const signalableLive = live.filter(candidate => !candidate.journalWriteFailed);
  const gatewayStop = await stopAll(signalableLive.map(candidate => candidate.gateway!), LEGACY_GATEWAY_STOP_GRACE_MS, deps);
  const gatewaySurvivors = new Set(gatewayStop.survivors.map(target => birthKey(target)));
  deps.afterStep?.('gateways-stopped', signalableLive.map(candidate => candidate.connection.configId));

  const settled: Candidate[] = [];
  for (const candidate of live) {
    if (candidate.journalWriteFailed) continue;
    if (gatewaySurvivors.has(birthKey(candidate.gateway!))) {
      deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：旧网关（pid ${candidate.gateway!.pid}）`
        + '强制结束后仍未退出，保留其记录，下一次 `botmux start` / `botmux restart` 再处理。');
      summary.remaining.push(candidate.connection.configId);
    } else {
      settled.push(candidate);
    }
  }
  for (const candidate of gone) {
    if (candidate.unconfirmed) {
      summary.remaining.push(candidate.connection.configId);
      continue;
    }
    if (candidate.journalWriteFailed) {
      summary.remaining.push(candidate.connection.configId);
      continue;
    }
    settled.push(candidate);
  }

  const coreTargets = new Map<Candidate, FleetProcessAttestation[]>();
  const unverifiedCores = new Set<Candidate>();
  for (const candidate of settled) {
    for (const birth of candidateCores(candidate)) {
      const inspection = inspect(birth, deps.runtime);
      if (inspection.status === 'exact') {
        const targets = coreTargets.get(candidate) ?? [];
        targets.push(inspection.attestation);
        coreTargets.set(candidate, targets);
      }
      if (inspection.status === 'unverifiable') {
        deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：无法核验旧 core（pid ${birth.pid}）的出生身份，`
          + '未处理，保留其记录，下一次 `botmux start` / `botmux restart` 再检查。');
        unverifiedCores.add(candidate);
      }
    }
  }
  const coreStop = await stopAll([...coreTargets.values()].flat(), LEGACY_CORE_STOP_GRACE_MS, deps);
  const coreSurvivors = new Set(coreStop.survivors.map(target => birthKey(target)));
  deps.afterStep?.('cores-stopped', settled.map(candidate => candidate.connection.configId));

  for (const candidate of settled) {
    const cores = coreTargets.get(candidate) ?? [];
    const survivingCores = cores.filter(core => coreSurvivors.has(birthKey(core)));
    if (survivingCores.length > 0) {
      deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：旧 core（pid ${survivingCores.map(core => core.pid).join(', ')}）`
        + '强制结束后仍未退出，保留其记录，下一次 `botmux start` / `botmux restart` 再处理。');
      summary.remaining.push(candidate.connection.configId);
      continue;
    }
    if (unverifiedCores.has(candidate)) {
      summary.remaining.push(candidate.connection.configId);
      continue;
    }
    // The journal carries an unusable core reference X. A different verified
    // core Y was stopped, but that does not prove X exited: the job (which was
    // left untouched) must survive for manual recovery of X.
    if (candidate.job.journalUntrusted) {
      summary.remaining.push(candidate.connection.configId);
      deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：旧迁移记录里的 core 身份无法校验，无法确认它已退出；`
        + '迁移记录保留，下一次 `botmux start` / `botmux restart` 再检查。');
      continue;
    }
    // The descriptor was blocked and no replacement core was freshly verified
    // this run (a journal-backfilled core is not such evidence): the gateway's
    // own shutdown is not proof that the blocked descriptor's core exited, so
    // without independent core-gone evidence the job must survive for a later run.
    if (candidate.coreBlocked && !candidate.coreFresh) {
      summary.remaining.push(candidate.connection.configId);
      deps.warn(`⚠️  企业微信连接 ${candidate.connection.memberName}：core 描述符未通过安全校验，无法确认 core 已退出；`
        + '迁移记录保留，下一次 `botmux start` / `botmux restart` 再检查。');
      continue;
    }
    try {
      const dirCheck = checkRegularDirectory(jobsDir);
      if (!dirCheck.ok) {
        if (dirCheck.kind !== 'enoent') {
          deps.warn(`⚠️  未能删除 ${candidate.path}（${dirCheck.message}）；下一次启动会再清理。`);
        }
      } else {
        const st = lstatSync(candidate.path);
        if (st.isSymbolicLink() || !st.isFile()) {
          deps.warn(`⚠️  未能删除 ${candidate.path}（目标不是普通文件，拒绝删除）；下一次启动会再清理。`);
        } else {
          unlinkSync(candidate.path);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        deps.warn(`⚠️  未能删除 ${candidate.path}（${(err as Error).message}）；下一次启动会再清理。`);
      }
    }
    const signalledCores = cores.filter(core => coreStop.signalled.has(birthKey(core)));
    const member = candidate.connection.memberName;
    if (candidate.gateway && candidate.keepStopped) {
      summary.keptStopped.push(candidate.connection.configId);
      deps.info(`企业微信连接 ${member}：已停下旧版 Dashboard 拉起的网关（pid ${candidate.gateway.pid}）；`
        + '按之后记下的「停止」保持停止，需要时执行 `botmux wecom start`。');
    } else if (candidate.gateway) {
      summary.migrated.push(candidate.connection.configId);
      deps.info(`企业微信连接 ${member}：已停下旧版 Dashboard 拉起的网关（pid ${candidate.gateway.pid}），改由 fleet 管理。`);
    } else if (candidate.job.journaledLive) {
      // An earlier run recorded this connection and stopped its gateway, then
      // was interrupted: this run only finished the work.
      const kept = candidate.job.journaledKeptStopped === true;
      (kept ? summary.keptStopped : summary.migrated).push(candidate.connection.configId);
      deps.info(`企业微信连接 ${member}：完成了上一次中断的迁移（旧版 Dashboard 拉起的网关 pid ${candidate.job.gateway.pid} 已停下）`
        + (kept ? '；按之后记下的「停止」保持停止，需要时执行 `botmux wecom start`。' : '，改由 fleet 管理。'));
    } else if (candidate.orphan && signalledCores.length > 0) {
      summary.orphansStopped.push(candidate.connection.configId);
      deps.info(`企业微信连接 ${member}：旧网关此前已不在，已停下它留下的 core（pid ${signalledCores.map(core => core.pid).join(', ')}）；`
        + `该连接当前未运行，需要时执行 \`botmux wecom start ${candidate.connection.configId}\`。`);
    } else {
      // Nothing of it was running any more (a core journaled by an earlier run
      // included): the job file was all that was left.
      summary.forgotten.push(candidate.connection.configId);
    }
  }
  return summary;
}

/** Parent pid, from /proc on Linux and `ps` elsewhere. */
export function readParentPid(
  pid: number,
  options?: {
    platform?: NodeJS.Platform;
    readProcStat?: (pid: number) => string;
    readPsPpid?: (pid: number) => string;
  },
): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const platform = options?.platform ?? process.platform;
  if (platform === 'linux') {
    try {
      const statText = options?.readProcStat
        ? options.readProcStat(pid)
        : readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = procStatFieldsAfterComm(statText);
      return parseStrictPositivePid(fields?.[1]);
    } catch {
      return undefined;
    }
  }
  if (options?.readPsPpid) {
    try {
      return parseStrictPositivePid(options.readPsPpid(pid));
    } catch {
      return undefined;
    }
  }
  const ps = ['/usr/bin/ps', '/bin/ps'].find(candidate => existsSync(candidate));
  if (!ps) return undefined;
  try {
    const out = execFileSync(ps, ['-o', 'ppid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    });
    return parseStrictPositivePid(out);
  } catch {
    return undefined;
  }
}

/**
 * When this boot began: Linux `/proc/stat` `btime` (whole seconds). Elsewhere
 * not needed — process start identities there are absolute times (`ps lstart`),
 * which a process of a later boot cannot repeat.
 */
export function readBootTime(
  platform: NodeJS.Platform = process.platform,
  readProcStat: () => string = () => readFileSync('/proc/stat', 'utf8'),
): { kind: 'known'; ms: number } | { kind: 'unknown' } | { kind: 'not-needed' } {
  if (platform !== 'linux') return { kind: 'not-needed' };
  try {
    const line = readProcStat().split('\n').find(entry => entry.startsWith('btime '));
    const seconds = Number(line?.slice('btime '.length).trim());
    return Number.isSafeInteger(seconds) && seconds > 0 ? { kind: 'known', ms: seconds * 1000 } : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

export function productionLegacyMigrationDeps(
  log: { warn(line: string): void; info(line: string): void },
  options?: { root?: string },
): LegacyGatewayMigrationDeps {
  const root = options?.root ?? wecomRoot();
  const runtime = fleetProcessIdentityRuntime;
  return {
    root,
    listConnections: () => listWecomFleetConnections(root),
    readDesired: () => {
      const snapshot = readWecomFleetDesiredState(root);
      if (snapshot.status !== 'ok') throw new Error(snapshot.reason);
      return snapshot.connections;
    },
    markRunning: configIds => {
      updateWecomFleetDesiredState(connections => {
        // Stamped inside the file's lock, like every other writer: record times follow write order.
        const updatedAt = new Date().toISOString();
        for (const configId of configIds) connections.set(configId, { desired: 'running', updatedAt });
      }, { root });
    },
    markRunningIfAllowed: entries => {
      const keptStopped = new Set<string>();
      if (entries.length === 0) return keptStopped;
      updateWecomFleetDesiredState(connections => {
        const toWrite: string[] = [];
        for (const entry of entries) {
          const intent = laterIntentForCreatedAt(connections.get(entry.configId), entry.createdAt);
          if (intent === 'stopped') keptStopped.add(entry.configId);
          else if (intent !== 'running') toWrite.push(entry.configId);
        }
        if (toWrite.length === 0) return false;
        // Stamped inside the file's lock, like every other writer: record times follow write order.
        const updatedAt = new Date().toISOString();
        for (const configId of toWrite) connections.set(configId, { desired: 'running', updatedAt });
      }, { root });
      return keptStopped;
    },
    runtime,
    readStartIdentity: readProcessStartIdentity,
    readParentPid: pid => readParentPid(pid),
    readBootId: readLinuxBootIdentity,
    readBootTime: () => readBootTime(),
    fileWrittenAt: path => {
      if (hasNulByte(path)) return undefined;
      try {
        const st = lstatSync(path);
        return !st.isSymbolicLink() && st.isFile() ? st.mtimeMs : undefined;
      } catch {
        return undefined;
      }
    },
    env: process.env,
    isZombie: isLinuxZombie,
    signal: (target, signal) => signalAttestedFleetProcess(target, signal, runtime),
    now: Date.now,
    sleep: ms => new Promise(done => setTimeout(done, ms)),
    warn: line => log.warn(line),
    info: line => log.info(line),
  };
}
