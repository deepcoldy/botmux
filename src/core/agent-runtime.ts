import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, lstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic0600 } from '../services/cli-credential-source.js';
import { persistentBackendTargetKey } from './persistent-backend.js';
import type { PersistentBackendTarget } from '../adapters/backend/types.js';
import {
  BOTMUX_INJECTED_ENV_KEYS,
  GIT_CONFIG_PAIR_ENV_KEY,
  WORKFLOW_WORKER_ENV_KEYS,
} from '../utils/child-env.js';

type Launch = {
  cliId: string;
  bin: string;
  args: readonly string[];
  cwd: string;
  /**
   * The effective environment botmux has composed for this launch (inherited
   * boundary + session/host stamps + policy-filtered per-bot env), so a normal
   * wrapper can forward it (`env: input.env`) instead of rebuilding it. The
   * plugin's returned `env` is still the FINAL child environment: an allowlist
   * sandbox may return a subset. Host identity/routing keys are re-pinned by
   * {@link freezeRuntimeHostEnv} after the hook returns.
   */
  env: Readonly<Record<string, string>>;
  /** Launch shape facts. The hook only runs for a fresh local PTY/tmux launch,
   *  so adoptMode/remote are false and existingAppServerEndpoint is absent;
   *  they are passed so a plugin can assert that instead of assuming it. */
  adoptMode: boolean;
  existingAppServerEndpoint?: string;
  remote: boolean;
  backendType: 'tmux' | 'hc';
};
type Command = { bin: string; args: string[]; cwd: string; env: Record<string, string> };
/** The validated launch plus the fingerprint of the module actually executed
 *  in this process (see {@link loadRuntimePluginModule}). */
export type ResolvedRuntimeCommand = Command & { fingerprint: string | undefined };
export type BeforeAgentSpawn = (input: Readonly<Launch>) => Command | Promise<Command>;

/** How long a hook may take before the launch is refused. */
export const RUNTIME_PLUGIN_HOOK_TIMEOUT_MS = 30_000;

/**
 * Process-local binding of a plugin path to the module actually executed.
 *
 * Two races make a bare "hash disk, then import" unsafe for the persistent
 * fingerprint stamp:
 *  - Overlapping first loads both miss the cache and hash at different moments;
 *    ESM hands both the same in-flight module but they can return different
 *    fingerprints. Sharing one in-flight promise binds every caller to one
 *    module + one fingerprint.
 *  - The hash/import window can straddle an edit, so the hashed content and the
 *    imported module differ. Re-hashing after import detects the drift; the
 *    path is then poisoned for this process because ESM's own cache may keep
 *    serving the drifted module even after the file is rolled back. A daemon
 *    restart clears the poison.
 *
 * The cross-process reattach gate still reads the current disk hash, so after a
 * daemon restart any real drift forces a cold start. Rejected loads (missing
 * file / syntax) are evicted so a later launch can retry once the file is fixed;
 * drift poisoning is permanent for the worker generation.
 */
type LoadedRuntimePlugin = { fingerprint: string | undefined; mod: { beforeAgentSpawn?: unknown } };
type RuntimePluginLoadEntry = { promise: Promise<LoadedRuntimePlugin>; settled: boolean };
export type RuntimePluginBinding = {
  fingerprint: string | undefined;
  generation: string | undefined;
};
const runtimePluginLoads = new Map<string, RuntimePluginLoadEntry>();
const runtimePluginPoisoned = new Set<string>();

/** Fail-closed drift check: missing/unreadable binding on either side counts as drifted. */
export function hasRuntimePluginBindingDrifted(
  before: RuntimePluginBinding,
  after: RuntimePluginBinding,
): boolean {
  return !before.fingerprint
    || !before.generation
    || !after.fingerprint
    || !after.generation
    || before.fingerprint !== after.fingerprint
    || before.generation !== after.generation;
}

function loadRuntimePluginModule(modulePath: string): RuntimePluginLoadEntry {
  if (!isAbsolute(modulePath)) throw new Error('Runtime plugin requires an absolute module path');
  if (runtimePluginPoisoned.has(modulePath)) {
    throw new Error('Runtime plugin file changed while loading earlier; refusing to start until the daemon restarts');
  }
  const existing = runtimePluginLoads.get(modulePath);
  if (existing) return existing;

  const entry: RuntimePluginLoadEntry = {
    promise: undefined as unknown as Promise<LoadedRuntimePlugin>,
    settled: false,
  };
  const load = (async (): Promise<LoadedRuntimePlugin> => {
    let snapshotPath: string | undefined;
    let createdSnapshot = false;
    const cleanupOrphanSnapshot = (): void => {
      if (createdSnapshot && snapshotPath) {
        try { unlinkSync(snapshotPath); } catch { /* best effort */ }
      }
    };
    try {
      // Read the exact bytes, content hash, and file generation from ONE opened
      // fd so a concurrent edit cannot split the buffer from its binding identity.
      let before: RegularEntrySnapshot;
      try {
        // Non-blocking + regular-file fstat: a FIFO/socket entry must fail fast
        // instead of parking the synchronous read past the 30s deadline.
        before = readRegularEntrySnapshot(modulePath);
      } catch (cause) {
        throw new Error('Runtime plugin load failed; launch refused', { cause });
      }
      const { bytes, fingerprint } = before;

      // Race-free byte binding: import an immutable snapshot of these bytes. ESM
      // would otherwise read the entry itself in the gap between our read and its
      // import, so an A→B→A concurrent rewrite could execute B while we certify A.
      //
      // The snapshot lives next to the REAL entry (realpath resolves symlinks) so
      // relative imports and import.meta.url directory resolution keep working.
      // It is content-addressed and retained for the worker lifetime: deleting it
      // would break a hook that re-reads its own import.meta.url / derives
      // resources from it. Same content reuses one file; a plugin update adds one
      // hidden snapshot per content version.
      let importPath = modulePath;
      try {
        const realEntry = realpathSync(modulePath);
        const realDir = dirname(realEntry);
        const ext = extname(realEntry) || '.mjs';
        const base = basename(realEntry, ext) || 'plugin';
        const tag = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
        snapshotPath = join(realDir, `.${base}.botmux-snap-${tag}${ext}`);
        const existed = existsSync(snapshotPath);
        writeFileAtomic0600(snapshotPath, bytes.toString('utf8'));
        createdSnapshot = !existed;
        importPath = snapshotPath;
      } catch (cause) {
        // Cannot establish an immutable byte binding (e.g. read-only plugin dir
        // and no writable snapshot location). A direct import cannot rule out a
        // same-quantum ABA rewrite, so fail closed rather than certify unverified
        // bytes. Operators should make the plugin directory writable or install
        // the plugin in a user-writable location.
        throw new Error('Runtime plugin cannot create an immutable load snapshot; refusing to start (make the plugin directory writable)', { cause });
      }

      let mod: { beforeAgentSpawn?: unknown };
      try {
        mod = await import(pathToFileURL(importPath).href);
      } catch (cause) {
        cleanupOrphanSnapshot();
        // Keep the underlying load error (missing file / syntax / permission).
        throw new Error('Runtime plugin load failed; launch refused', { cause });
      }

      // Fail closed on any detectable change or unreadability across the load
      // window (content hash OR file generation). The snapshot already guarantees
      // certificate==execution even if a sub-quantum race defeats this comparison,
      // but rejecting visible drift preserves the conservative contract.
      const after = captureRuntimePluginBinding(modulePath);
      if (hasRuntimePluginBindingDrifted(before, after)) {
        cleanupOrphanSnapshot();
        runtimePluginPoisoned.add(modulePath);
        throw new Error('Runtime plugin file changed while loading; refusing to start (let the file settle, then restart the daemon)');
      }
      return { fingerprint, mod };
    } finally {
      entry.settled = true;
    }
  })();

  entry.promise = load;
  // A plain load failure is retryable; evict the rejected entry. Drift rejects
  // too but the poison set keeps the path locked regardless of eviction.
  load.catch(() => {
    if (runtimePluginLoads.get(modulePath) === entry) runtimePluginLoads.delete(modulePath);
  });
  runtimePluginLoads.set(modulePath, entry);
  return entry;
}

const GIT_CONFIG_COUNT_KEY = 'GIT_CONFIG_COUNT';
// Legacy shell-quoted `-c` channel. Git gives it precedence over the numbered
// GIT_CONFIG_* pairs when both are present, so it must be rebuilt from the host
// exactly like the numbered channel.
const GIT_CONFIG_PARAMETERS_KEY = 'GIT_CONFIG_PARAMETERS';

/** The worker-owned git command-line config channel (numbered pairs + legacy). */
function isGitConfigChannelKey(key: string): boolean {
  return key === GIT_CONFIG_COUNT_KEY
    || key === GIT_CONFIG_PARAMETERS_KEY
    || GIT_CONFIG_PAIR_ENV_KEY.test(key);
}

/**
 * Every host-owned launch contract the plugin must not forge: the
 * general botmux injection set plus the v3 workflow/goal worker set (the latter
 * is deliberately NOT part of BOTMUX_INJECTED_ENV_KEYS).
 */
const HOST_CONTROL_ENV_KEYS: readonly string[] = [
  ...BOTMUX_INJECTED_ENV_KEYS,
  ...WORKFLOW_WORKER_ENV_KEYS,
];

/**
 * The minimal, non-secret identity/routing subset of {@link HOST_CONTROL_ENV_KEYS}
 * that botmux restores even when the plugin drops it: the CLI cannot reach
 * botmux, prove readiness or be attributed to the right owner without these,
 * and none of them is a credential or a host path.
 */
export const RUNTIME_ROUTING_ENV_KEYS: readonly string[] = [
  'BOTMUX',
  'BOTMUX_SESSION_ID',
  'BOTMUX_SESSION_SCOPE',
  'BOTMUX_CHAT_ID',
  'BOTMUX_CHAT_TYPE',
  'BOTMUX_ROOT_MESSAGE_ID',
  'BOTMUX_LARK_APP_ID',
  'BOTMUX_OWNER_OPEN_ID',
  '__OWNER_OPEN_ID',
  'BOTMUX_TURN_ID',
  'BOTMUX_DISPATCH_ATTEMPT',
  'BOTMUX_DAEMON_IPC_PORT',
  'BOTMUX_RUNTIME_BINDING_ID',
  'BOTMUX_WORKFLOW',
  'BOTMUX_WORKFLOW_RUN_ID',
  'BOTMUX_WORKFLOW_NODE_ID',
  'BOTMUX_WORKFLOW_NODE_SESSION',
  'BOTMUX_V3_GOAL',
  // Per-spawn, non-secret Pi startup proof nonce. An allowlist plugin that
  // withholds it leaves the Pi extension unable to emit the submit-ready marker,
  // so the first prompt stays queued forever; restore it like the routing keys.
  'BOTMUX_PI_SUBMIT_READY_NONCE',
  // tmux session identity binding: the fresh pane records this from the filtered
  // env and the next reattach re-derives the expected binding from host env; an
  // allowlist dropping it makes assertInstanceIdentity refuse the reattach even
  // when the plugin fingerprint matches. Control-plane correlation id, not a
  // credential, so it is unconditionally restored.
  'BOTMUX_CODEX_INSTANCE_BINDING',
  // Pi / Oh-My-Pi routing rules are appended by the turn-boundary extension from
  // this inline text during before_agent_start. An allowlist withholding it makes
  // the extension return early with no Botmux routing rules, so the model may not
  // know to call `botmux send` and the reply never reaches the user. Non-secret
  // host-composed prompt text (never a credential or host path); an explicit
  // empty value from zero-injection is a string and is preserved as empty. The
  // companion *_FILE is a host path and stays optional on purpose.
  'BOTMUX_APPEND_SYSTEM_PROMPT',
];
const ROUTING_KEYS = new Set(RUNTIME_ROUTING_ENV_KEYS);

/**
 * Return the adapter-lifecycle env keys that the host composed (non-empty) but
 * the plugin's final env dropped. A runtime allowlist can withhold host-path
 * lifecycle commands such as dsh-tui's ready/turn-idle hooks; silently running
 * without them stalls the first prompt (ready timeout) or later messages
 * (turn-idle is the only idle edge for a blinking-cursor TUI). The worker uses
 * this to refuse the launch instead of delivering into a broken lifecycle.
 */
export function runtimePluginWithheldEnvKeys(input: {
  runtimePluginActive: boolean;
  requiredKeys: readonly string[];
  hostEnv: NodeJS.ProcessEnv;
  finalEnv: Record<string, string | undefined>;
}): string[] {
  if (!input.runtimePluginActive) return [];
  return input.requiredKeys.filter((key) => {
    const hostValue = input.hostEnv[key];
    return typeof hostValue === 'string' && hostValue.length > 0 && !input.finalEnv[key];
  });
}

function hasNul(value: string): boolean {
  return value.includes('\0');
}

function validEnvKey(key: string): boolean {
  return key.length > 0 && !key.includes('=') && !hasNul(key);
}

export async function resolveAgentRuntime(
  modulePath: string,
  launch: Launch,
  options: { timeoutMs?: number } = {},
): Promise<ResolvedRuntimeCommand> {
  const timeoutMs = options.timeoutMs ?? RUNTIME_PLUGIN_HOOK_TIMEOUT_MS;
  const timeoutMessage = `Runtime plugin timed out after ${timeoutMs}ms; launch refused`;
  // The deadline covers module loading (including top-level await) and the hook.
  // `deadlineFired` is read by the load continuation so a hook whose load only
  // finished after the deadline never starts (Promise.race cannot cancel it).
  let deadlineFired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeLoadEntry: RuntimePluginLoadEntry | undefined;
  const startedAt = Date.now();
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      deadlineFired = true;
      // If module loading itself is still hung (e.g. a stalled top-level await),
      // evict the unsettled entry so fixing the plugin allows in-process recovery
      // instead of permanently deadlocking every later launch. A settled entry is
      // kept to preserve the process-local module binding.
      if (activeLoadEntry && !activeLoadEntry.settled && runtimePluginLoads.get(modulePath) === activeLoadEntry) {
        runtimePluginLoads.delete(modulePath);
      }
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    timer.unref?.();
  });

  let result: { plan: Command; loadedFingerprint: string | undefined };
  try {
    const work = (async (): Promise<{ plan: Command; loadedFingerprint: string | undefined }> => {
      const loadEntry = loadRuntimePluginModule(modulePath);
      activeLoadEntry = loadEntry;
      const { fingerprint, mod } = await loadEntry.promise;
      if (deadlineFired || Date.now() - startedAt >= timeoutMs) {
        // A synchronous module evaluation can finish after the deadline before
        // the timer gets a turn. Do not invoke the hook in that case either.
        throw new Error(timeoutMessage);
      }
      const { beforeAgentSpawn } = mod;
      if (typeof beforeAgentSpawn !== 'function') throw new Error('Missing beforeAgentSpawn hook');
      const plan = await (beforeAgentSpawn as BeforeAgentSpawn)(launch);
      return { plan, loadedFingerprint: fingerprint };
    })();
    // `work` keeps a rejection handler via the race even if the deadline wins,
    // so a later post-deadline rejection does not become unhandled.
    result = await Promise.race([work, deadline]);
    // The timer cannot preempt a synchronous block (e.g. a finite busy-wait):
    // it only runs after the block yields, by which time `work` may already
    // have won the race with a plan. Re-check the actual elapsed time so a
    // finite overrun is still rejected. A true infinite synchronous loop
    // cannot be interrupted from this process and needs process isolation.
    if (deadlineFired || Date.now() - startedAt >= timeoutMs) {
      throw new Error(timeoutMessage);
    }
  } finally {
    if (timer) clearTimeout(timer);
  }

  const { plan, loadedFingerprint } = result;
  if (!plan || typeof plan !== 'object') {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  // Extract each property once to prevent getter/Proxy TOCTOU between validation
  // and returning the launch command.
  const bin = plan.bin;
  const cwd = plan.cwd;
  const rawArgs = plan.args;
  const rawEnv = plan.env;
  if (typeof bin !== 'string' || !isAbsolute(bin) || hasNul(bin)
    || typeof cwd !== 'string' || !isAbsolute(cwd) || hasNul(cwd)
    || !Array.isArray(rawArgs)
    || !rawEnv || typeof rawEnv !== 'object' || Object.getPrototypeOf(rawEnv) !== Object.prototype) {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  // Materialize once: spreading a sparse array turns holes into `undefined`,
  // which `.some()` on the original would skip, and validating the materialized
  // copy guarantees the returned array contains only the checked strings.
  const args = [...rawArgs];
  if (args.some(arg => typeof arg !== 'string' || hasNul(arg))) {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  // Materialize env entries once and define onto a fresh plain object via
  // Object.defineProperty (avoids __proto__ setter side effects and prevents
  // property-getter TOCTOU between Object.entries() and returning the copy).
  const envEntries = Object.entries(rawEnv);
  const env: Record<string, string> = {};
  for (const [key, value] of envEntries) {
    if (!validEnvKey(key) || typeof value !== 'string' || hasNul(value)) {
      throw new Error('Invalid runtime plugin launch; refusing to start');
    }
    Object.defineProperty(env, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  // Own copies: the worker stamps and scrubs the env afterwards, and must not
  // write into an object the plugin may share across launches.
  return { bin, args, cwd, env, fingerprint: loadedFingerprint };
}

function hashPluginBytes(modulePath: string, content: Buffer | string): string {
  return createHash('sha256').update(modulePath).update('\0').update(content).digest('hex');
}

type RegularEntrySnapshot = {
  bytes: Buffer;
  fingerprint: string;
  generation: string;
};

/**
 * Atomically read a plugin ENTRY's bytes, content fingerprint, and file
 * generation from ONE opened fd without ever blocking on a special file. Open
 * O_NONBLOCK so a FIFO/socket returns immediately, fstat the opened fd with
 * bigint nanosecond timestamps and require a regular file, then read from that
 * same fd. O_NOFOLLOW is deliberately absent: a symlinked entry to a regular
 * plugin is a supported setup (the loader realpaths it and snapshots the target).
 */
function readRegularEntrySnapshot(modulePath: string): RegularEntrySnapshot {
  const fd = openSync(
    modulePath,
    fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new Error(`runtime plugin entry is not a regular file: ${modulePath}`);
    }
    const bytes = readFileSync(fd);
    const fingerprint = hashPluginBytes(modulePath, bytes);
    // bigint nanosecond timestamps avoid the ~1ms quantization of mtimeMs/ctimeMs
    // under a tight rewrite burst.
    const generation = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    return { bytes, fingerprint, generation };
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
  }
}

/**
 * Identity of the configured plugin for persistent-pane reuse: the module path
 * plus the entry file's content. Undefined when the file cannot be read, which
 * callers treat as "cannot confirm" (cold start).
 */
export function runtimePluginFingerprint(modulePath: string): string | undefined {
  try {
    return readRegularEntrySnapshot(modulePath).fingerprint;
  } catch {
    return undefined;
  }
}

/**
 * Content hash plus a file-generation token from one fd. The generation catches
 * edits that restore identical bytes (A→B→A): every write/rename changes
 * ctime/mtime (and an atomic replace changes inode), even when the final content
 * hash matches. Undefined when the file cannot be stat/read; callers treat that
 * as unreadable.
 */
function captureRuntimePluginBinding(modulePath: string): RuntimePluginBinding {
  try {
    const { fingerprint, generation } = readRegularEntrySnapshot(modulePath);
    return { fingerprint, generation };
  } catch {
    return { fingerprint: undefined, generation: undefined };
  }
}

/**
 * Sentinel for a stamp that exists but cannot be read as a usable fingerprint
 * (blank content, a directory at the path, permission error other than ENOENT).
 * It is never a legal sha256 hex fingerprint, so it cannot collide with one.
 * Callers must treat it as "provenance unconfirmable" → cold start.
 */
export const RUNTIME_PLUGIN_STAMP_UNREADABLE = '\u0000runtime-plugin-stamp-unreadable';

/**
 * A fresh generation has started but has not yet published its final fingerprint
 * (the pane may already exist). If the launch fails or best-effort pane cleanup
 * cannot kill that pane, this marker survives and must force a cold start on the
 * next attempt — even after the operator switches the plugin off, because the
 * surviving pane may still run a wrapper. Never a legal sha256 hex fingerprint.
 */
export const RUNTIME_PLUGIN_STAMP_PENDING = '\u0000runtime-plugin-stamp-pending';

/**
 * In-flight marker of a plain (non-plugin) fresh launch. It invalidates any older
 * plugin fingerprint before the pane exists and keeps generation ownership for
 * the final compare-and-delete, but it only describes a pane that never ran a
 * wrapper: a plugin-off restart may reattach it (a worker killed between pane
 * creation and the final clear must not lose its pane), while a plugin-on
 * restart still cold-starts it.
 */
export const RUNTIME_PLUGIN_STAMP_PLAIN_PENDING = '\u0000runtime-plugin-stamp-plain-pending';

/**
 * Stamps are only ever a 64-hex fingerprint or one of the short sentinels
 * (~40 chars). Anything larger is corruption/tampering; reject it before
 * reading so an oversized regular file cannot turn the synchronous read into a
 * resource stall.
 */
const MAX_RUNTIME_PLUGIN_STAMP_BYTES = 256;
// Tombstones carry a full generation and exact backend target, so they need a
// separate (still strictly bounded) record limit; the 256/257-byte stamp rule
// remains unchanged.
const MAX_RUNTIME_PLUGIN_RETIREMENT_BYTES = 4096;

function assertSafeSessionSegment(sessionId: string): void {
  // Session ids are randomUUIDs in the plugin launch path; reject anything that
  // could escape the sessions/ stamp directory or be a path traversal.
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[\\/\0]/.test(sessionId)) {
    throw new Error('Invalid runtime plugin stamp session id');
  }
}

export interface RuntimePluginLaunchGeneration {
  /** Unique per fresh launch, not a per-worker counter (workers restart). */
  id: string;
  /** Wall-clock start used only to reject stale publication; never an ownership proof. */
  startedAtMs: number;
  /** Exact backend target (socket/name/agent descriptor), not just backendType. */
  target?: PersistentBackendTarget;
}

export function createRuntimePluginLaunchGeneration(
  startedAtMs: number,
  target?: PersistentBackendTarget,
): RuntimePluginLaunchGeneration {
  return { id: randomUUID(), startedAtMs, ...(target ? { target } : {}) };
}

// Fixed positional target tuple keeps a UUID + fingerprint + full target below
// the existing 256-byte stamp cap for normal tmux socket paths. Empty strings
// preserve positions across all backend variants.
type PackedRuntimePluginTarget = [
  backendType: string, sessionName: string,
  tmuxSocketName: string, tmuxSocketRoot: string,
  herdrAgentName: string, herdrSessionId: string,
  zmxSocketDir: string, hcSession: string, hcSocket: string,
];

function packRuntimePluginTarget(target: PersistentBackendTarget): PackedRuntimePluginTarget {
  return [
    target.backendType, target.sessionName,
    target.backendType === 'tmux' ? target.socketName ?? '' : '',
    target.backendType === 'tmux' ? target.socketRoot ?? '' : '',
    target.backendType === 'herdr' ? target.agentName ?? '' : '',
    target.backendType === 'herdr' ? target.sessionId ?? '' : '',
    target.backendType === 'zmx' ? target.socketDir ?? '' : '',
    target.backendType === 'hc' ? target.hcSession : '',
    target.backendType === 'hc' ? target.socket : '',
  ];
}

function unpackRuntimePluginTarget(value: unknown): PersistentBackendTarget | undefined {
  if (!Array.isArray(value) || value.length !== 9 || value.some((part) => typeof part !== 'string')) return undefined;
  const [backendType, sessionName, tmuxSocketName, tmuxSocketRoot, herdrAgentName, herdrSessionId, zmxSocketDir, hcSession, hcSocket] = value as PackedRuntimePluginTarget;
  if (!sessionName) return undefined;
  switch (backendType) {
    case 'tmux':
      return {
        backendType, sessionName,
        ...(tmuxSocketName ? { socketName: tmuxSocketName } : {}),
        ...(tmuxSocketRoot ? { socketRoot: tmuxSocketRoot } : {}),
      };
    case 'zellij': return { backendType, sessionName };
    case 'zmx': return { backendType, sessionName, ...(zmxSocketDir ? { socketDir: zmxSocketDir } : {}) };
    case 'herdr':
      return {
        backendType, sessionName,
        ...(herdrAgentName ? { agentName: herdrAgentName } : {}),
        ...(herdrSessionId ? { sessionId: herdrSessionId } : {}),
      };
    case 'hc': return hcSession && hcSocket ? { backendType, sessionName, hcSession, socket: hcSocket } : undefined;
    default: return undefined;
  }
}

export function runtimePluginTargetKey(target: PersistentBackendTarget | undefined): string {
  return target ? persistentBackendTargetKey(target) : '';
}

export type RuntimePluginPaneProbe = 'missing' | 'exists' | 'unknown';

/**
 * Retire a fresh pane without ever converting an ambiguous creation-identity
 * result into a name/target kill. Only a genuinely absent creation hook may use
 * the caller's exact-target fallback.
 */
export function retireRuntimePluginFreshPane(input: {
  retireCreated?: () => boolean;
  killTarget: () => void;
  probe: () => RuntimePluginPaneProbe;
  onRetireError?: (error: unknown) => void;
  onKillError?: (error: unknown) => void;
}): { confirmed: boolean; creationHookPresent: boolean; probe: RuntimePluginPaneProbe } {
  const creationHookPresent = typeof input.retireCreated === 'function';
  if (creationHookPresent) {
    try {
      input.retireCreated!();
    } catch (error) {
      input.onRetireError?.(error);
    }
    // False and throw are intentionally indistinguishable here from true: an
    // existing same-named pane may be a healthy replacement, so never name-kill.
    const probe = input.probe();
    return { confirmed: probe === 'missing', creationHookPresent, probe };
  }
  try {
    input.killTarget();
  } catch (error) {
    input.onKillError?.(error);
  }
  const probe = input.probe();
  return { confirmed: probe === 'missing', creationHookPresent, probe };
}

/** One idempotent failure settlement for every post-PENDING/pre-finalize error. */
export function settleRuntimePluginLaunchFailure(input: {
  generationCurrent: boolean;
  pendingWritten: boolean;
  finalized: boolean;
  retire: () => { confirmed: boolean };
  writeTombstone: () => void;
  onTombstoneError?: (error: unknown) => void;
}): { attempted: false } | { attempted: true; confirmed: boolean; tombstoneRecorded: boolean } {
  // Missing/false is fail-closed: a late stale attempt must never settle against
  // its successor's backend, target, or durable evidence.
  if (input.generationCurrent !== true || !input.pendingWritten || input.finalized) return { attempted: false };
  const retirement = input.retire();
  if (retirement.confirmed) return { attempted: true, confirmed: true, tombstoneRecorded: false };
  try {
    input.writeTombstone();
    return { attempted: true, confirmed: false, tombstoneRecorded: true };
  } catch (error) {
    input.onTombstoneError?.(error);
    return { attempted: true, confirmed: false, tombstoneRecorded: false };
  }
}

function sameRuntimePluginGeneration(
  existing: RuntimePluginLaunchGeneration | undefined,
  current: RuntimePluginLaunchGeneration | undefined,
): boolean {
  // Compare-and-delete is strict whenever either side is generation-owned. In
  // particular, a legacy clear (no generation) must not delete a newer record.
  if (!existing || !current) return existing === undefined && current === undefined;
  return existing.id === current.id;
}

function generationCanBeReplacedBy(
  existing: RuntimePluginLaunchGeneration | undefined,
  current: RuntimePluginLaunchGeneration,
): boolean {
  if (!existing) return true;
  if (existing.startedAtMs > current.startedAtMs) return false;
  if (existing.startedAtMs === current.startedAtMs) return existing.id === current.id;
  return true;
}

function stampLeafName(sessionId: string): string {
  assertSafeSessionSegment(sessionId);
  return sessionId + '.runtime-plugin';
}

/**
 * Pin `<dataDir>/sessions` as a real directory inode before any leaf operation.
 *
 * A symlinked/non-directory `sessions` is the SHARED metadata root (other
 * sessions' env-policy stamps, manifests and transcripts live behind it), so we
 * must NOT unlink/replace it: doing so silently hides that state from its normal
 * path. It is reported as `unsafe-root`; the read path returns UNREADABLE and
 * forces a cold start, plain writes skip, and plugin-required pending writes
 * throw (refuse before pane creation). A missing root is `missing`: the reader
 * also treats it as UNREADABLE (the old stamp may be in a moved-away root),
 * while `create=true` fresh launches create the directory. Only a leaf ENOENT
 * after a successful pin of a real directory is genuine "no stamp".
 *
 * On Linux the returned `base` is `/proc/self/fd/<fd>`, so every subsequent
 * leaf open/unlink/rename/rm resolves through the pinned directory inode rather
 * than the mutable pathname. A concurrent swap of the `sessions` entry between
 * the check and the syscall therefore cannot redirect an operation outside
 * `dataDir`. Other platforms have no `/proc/self/fd`; they use the absolute
 * path after the same lstat guard (the residual same-UID swap race there is the
 * accepted trust domain; production/CI run Linux).
 */
/**
 * Result of pinning the shared `sessions` root:
 * - `ok`: a real directory was opened and identity-verified; use fd/base and
 *   close `fd` when done.
 * - `unsafe-root`: the path is a symlink/non-directory. Callers must NOT
 *   create/delete through it. The read path maps this to UNREADABLE (the
 *   enforcement point); write paths skip the stamp rather than abort the
 *   launch, because the read gate still forces a cold start and this only
 *   affects a non-default relocated layout.
 * - `missing`: the directory does not exist (only returned for create=false).
 *   The read path treats a missing PARENT as UNREADABLE too: its absence cannot
 *   be distinguished from a root that was just moved away with the old stamp
 *   inside, so it must not be misread as a stable legacy "no stamp". Only a
 *   leaf ENOENT after a successful pin of a real directory is genuine absent.
 */
type PinnedDataDir =
  | { kind: 'ok'; fd: number; base: string }
  | { kind: 'unsafe-root' }
  | { kind: 'missing' };

/**
 * Pin `<dataDir>/<dirName>` as a real directory inode before any leaf op.
 * Shared by the `sessions` stamp root and the sibling retirement-tombstone
 * root so both get the same symlink/identity containment guarantees.
 */
function openPinnedDataDir(dataDir: string, dirName: string, create: boolean): PinnedDataDir {
  const dir = join(dataDir, dirName);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dir, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    if (!create) return { kind: 'missing' };
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir, { bigint: true });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    // Never unlink/replace the shared root (would hide other sessions' state).
    return { kind: 'unsafe-root' };
  }
  const fd = openSync(
    dir,
    fsConstants.O_RDONLY
      | (fsConstants.O_DIRECTORY ?? 0)
      | (fsConstants.O_NOFOLLOW ?? 0),
  );
  // Close the lstat→open identity gap: O_DIRECTORY|O_NOFOLLOW rejects symlinks
  // but a concurrent rename can replace real directory A with a DIFFERENT real
  // directory B in that window, so open would land on B. The opened fd must be
  // the exact inode we lstat'd; otherwise close and fail closed. Once matched,
  // the fd pins that inode and later pathname swaps cannot redirect leaf ops.
  try {
    verifyPinnedDirIdentity(fd, { dev: st.dev, ino: st.ino });
  } catch (error) {
    try { closeSync(fd); } catch { /* best effort */ }
    throw error;
  }
  const base = existsSync('/proc/self/fd') ? join('/proc/self/fd', String(fd)) : dir;
  return { kind: 'ok', fd, base };
}

type PinnedSessionsDir = PinnedDataDir;

function openPinnedSessionsDir(dataDir: string, create: boolean): PinnedSessionsDir {
  return openPinnedDataDir(dataDir, 'sessions', create);
}

/** Require an opened directory fd to be the same device/inode as a prior stat. */
export function verifyPinnedDirIdentity(
  fd: number,
  expected: { dev: bigint; ino: bigint },
): void {
  const opened = fstatSync(fd, { bigint: true });
  if (opened.dev !== expected.dev || opened.ino !== expected.ino) {
    throw new Error('runtime plugin stamp sessions directory was replaced while opening');
  }
}

/**
 * Remove one stamp leaf through a pinned directory base. A symlink/non-directory
 * leaf is unlinked itself (never followed); only a genuine directory leaf (the
 * self-heal case for an atomic-rename EISDIR) is removed recursively.
 */
function removePinnedLeaf(base: string, name: string): void {
  const path = join(base, name);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    unlinkSync(path);
    return;
  }
  rmSync(path, { force: true, recursive: true });
}

/**
 * Reconcile a crash in the quarantine/publication sequence BEFORE any reader
 * interprets canonical ENOENT. A lone quarantine is the old authoritative
 * record and must be restored; an initial publication's lone temporary is
 * recovered and validated by the normal bounded parser. If the canonical leaf
 * exists, publication won and other artifacts are superseded. Multiple possible
 * sources with no canonical leaf are ambiguous and fail closed.
 */
function recoverPinnedStampUpdate(
  base: string,
  name: string,
  read: (path: string) => PinnedUpdateRecord = readPinnedStampFile,
): void {
  const entries = readdirSync(base);
  const quarantines = entries.filter((leaf) => leaf.startsWith(`${name}.update-`));
  const temporaries = entries.filter((leaf) => leaf.startsWith(`${name}.tmp-`));
  if (quarantines.length === 0 && temporaries.length === 0) return;
  const canonical = join(base, name);
  const discardSupersededQuarantine = (quarantineName: string): void => {
    // A concurrent canonical publication wins only if it is at least as new as
    // the quarantined authoritative record. Never delete a newer/unknown record.
    const current = read(canonical);
    const old = read(join(base, quarantineName));
    if (current.unreadable || old.unreadable
      || (old.generation && (!current.generation
        || !generationCanBeReplacedBy(old.generation, current.generation)))) {
      throw new Error('runtime plugin provenance has an ambiguous concurrent recovery winner');
    }
    removePinnedLeaf(base, quarantineName);
  };
  const restoreNoClobber = (leaf: string, authoritative: boolean): void => {
    try {
      // link(2) publishes only while canonical is absent. Unlike rename(), it
      // can never overwrite a generation that won after our lstat(ENOENT).
      linkSync(join(base, leaf), canonical);
      try { unlinkSync(join(base, leaf)); } catch { /* canonical + old hard link are identical */ }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      if (authoritative) discardSupersededQuarantine(leaf);
      else removePinnedLeaf(base, leaf); // an unlinked temporary was never authoritative
    }
  };
  let originalPresent = true;
  try {
    lstatSync(canonical);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    originalPresent = false;
  }
  if (originalPresent) {
    for (const quarantine of quarantines) discardSupersededQuarantine(quarantine);
    for (const temporary of temporaries) removePinnedLeaf(base, temporary);
    return;
  }
  if (quarantines.length === 1) {
    // The quarantined old record is authoritative; an unlinked temporary is a
    // never-published replacement attempt (possibly partial).
    restoreNoClobber(quarantines[0], true);
    for (const temporary of temporaries) removePinnedLeaf(base, temporary);
    return;
  }
  if (quarantines.length === 0 && temporaries.length === 1) {
    // Initial publication has no old quarantine. Recover the temporary inode and
    // let the normal bounded parser decide whether its bytes are complete.
    restoreNoClobber(temporaries[0], false);
    return;
  }
  throw new Error('runtime plugin provenance has ambiguous crash-recovery state');
}

/** Atomically publish a stamp leaf inside a pinned directory (same-dir rename or no-clobber hard link). */
function writePinnedAtomic(base: string, name: string, body: string, linkOnly = false): void {
  const tmpName = `${name}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = join(base, tmpName);
  const fd = openSync(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600,
  );
  const unlinkTmp = () => { try { unlinkSync(tmpPath); } catch { /* best effort */ } };
  try {
    let off = 0;
    const buf = Buffer.from(body, 'utf8');
    while (off < buf.length) {
      const n = writeSync(fd, buf, off, buf.length - off, null);
      if (n <= 0) throw new Error('short write while publishing runtime plugin stamp');
      off += n;
    }
    try { fchmodSync(fd, 0o600); } catch { /* umask cannot widen 0600 */ }
  } catch (error) {
    try { closeSync(fd); } catch { /* best effort */ }
    unlinkTmp();
    throw error;
  }
  // A close failure (e.g. EIO) must still remove the tmp file; preserve the
  // original close error as the thrown classification.
  try {
    closeSync(fd);
  } catch (error) {
    unlinkTmp();
    throw error;
  }
  try {
    if (linkOnly) {
      linkSync(tmpPath, join(base, name));
      // link() leaves the temporary name as a second hard link. Publication is
      // already durable, so removing that extra name is best-effort only.
      try { unlinkSync(tmpPath); } catch { /* best effort */ }
    } else {
      renameSync(tmpPath, join(base, name));
    }
  } catch (error) {
    // A directory leaf / EBUSY can make the rename fail; never leave the temp
    // file behind (it would accumulate on every retry).
    unlinkTmp();
    throw error;
  }
}

export type PinnedUpdateRecord = {
  generation?: RuntimePluginLaunchGeneration;
  unreadable?: true;
  /** A symlink/non-directory cannot be a legitimate generation-owned file. */
  disposable?: true;
};

export function readPinnedStampFile(path: string): RuntimePluginStampRecord & PinnedUpdateRecord {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
      return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE, unreadable: true, disposable: true };
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE, unreadable: true, disposable: true };
    }
    if (st.size > MAX_RUNTIME_PLUGIN_STAMP_BYTES) {
      return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE, unreadable: true };
    }
    const { overflow, text } = readCappedStamp(fd);
    if (overflow) return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE, unreadable: true };
    const record = parseRuntimePluginStampText(text);
    return record.fingerprint === RUNTIME_PLUGIN_STAMP_UNREADABLE
      ? { ...record, unreadable: true }
      : record;
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
  }
}

/**
 * Read/compare/publish as one generation-aware transition. The old leaf is first
 * moved aside, so a newer writer can publish at the original path without being
 * overwritten by this transition. Publication and rollback both use no-clobber
 * hard links (EEXIST when a concurrent generation already won) instead of
 * rename-overwrite.
 */
export function withPinnedStampUpdate(
  base: string,
  name: string,
  action:
    | { kind: 'clear'; generation?: RuntimePluginLaunchGeneration; read?: (path: string) => PinnedUpdateRecord }
    | { kind: 'write'; body: string; generation?: RuntimePluginLaunchGeneration; requireProvenance?: boolean; read?: (path: string) => PinnedUpdateRecord },
): void {
  const read = action.read ?? readPinnedStampFile;
  recoverPinnedStampUpdate(base, name, read);
  const original = join(base, name);
  const quarantineName = `${name}.update-${process.pid}-${randomBytes(6).toString('hex')}`;
  const quarantine = join(base, quarantineName);
  let moved = false;
  try {
    renameSync(original, quarantine);
    moved = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
  const restoreOrDiscard = (): void => {
    if (!moved) return;
    try {
      // No-clobber rollback: link(2) restores only while original is absent,
      // matching recoverPinnedStampUpdate so a concurrent winner is never overwritten.
      linkSync(quarantine, original);
      try { unlinkSync(quarantine); } catch { /* original + quarantine hard link are identical */ }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }
    // EEXIST: a concurrent publication now occupies `original`. Discard the
    // quarantined record only when both records are readable and `original`
    // legitimately supersedes `quarantine`; otherwise keep `quarantine` so a
    // newer or unreadable authoritative record is never silently dropped.
    let current: PinnedUpdateRecord;
    let old: PinnedUpdateRecord;
    try {
      current = read(original);
      old = read(quarantine);
    } catch {
      return;
    }
    if (!current.unreadable && !old.unreadable
      && (!old.generation || (current.generation && generationCanBeReplacedBy(old.generation, current.generation)))) {
      try { removePinnedLeaf(base, quarantineName); } catch { /* best effort */ }
    }
  };
  if (action.kind === 'clear') {
    if (moved) {
      let existing: PinnedUpdateRecord;
      try {
        existing = read(quarantine);
      } catch {
        restoreOrDiscard();
        return;
      }
      const disposableLegacyLeaf = existing.disposable === true && !existing.generation && !action.generation;
      if ((!disposableLegacyLeaf && existing.unreadable)
        || !sameRuntimePluginGeneration(existing.generation, action.generation)) {
        restoreOrDiscard();
        return;
      }
      removePinnedLeaf(base, quarantineName);
    }
    return;
  }

  if (moved) {
    let existing: PinnedUpdateRecord;
    try {
      existing = read(quarantine);
    } catch (error) {
      restoreOrDiscard();
      if (action.requireProvenance) {
        throw new Error('Runtime plugin could not read the existing launch generation', { cause: error });
      }
      return;
    }
    const unreadable = existing.unreadable === true && existing.disposable !== true;
    const stale = !!existing.generation && (!action.generation
      || !generationCanBeReplacedBy(existing.generation, action.generation));
    if (unreadable || stale) {
      restoreOrDiscard();
      if (action.requireProvenance) {
        throw new Error(unreadable
          ? 'Runtime plugin cannot replace unreadable existing provenance'
          : 'Runtime plugin launch generation is stale; refusing to overwrite a newer record');
      }
      return;
    }
  }

  try {
    writePinnedAtomic(base, name, action.body, true);
  } catch (error) {
    restoreOrDiscard();
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      if (action.requireProvenance) {
        throw new Error('Runtime plugin launch generation was already finalized by a newer launch', { cause: error });
      }
      return;
    }
    throw error;
  }
  if (moved) {
    try { removePinnedLeaf(base, quarantineName); } catch { /* publication already won */ }
  }
}

/**
 * Read at most MAX+1 bytes from an already-open stamp fd. The bound is the
 * authoritative guard against a writer that grows the file after fstat.size:
 * the read never pulls an unbounded EOF stream. Returns overflow when more than
 * MAX bytes are present.
 */
export function readCappedStamp(fd: number, maxBytes = MAX_RUNTIME_PLUGIN_STAMP_BYTES): { overflow: boolean; text: string } {
  const cap = maxBytes + 1;
  const buf = Buffer.alloc(cap);
  let total = 0;
  while (total < cap) {
    const n = readSync(fd, buf, total, cap - total, null);
    if (n <= 0) break;
    total += n;
  }
  return { overflow: total > maxBytes, text: buf.toString('utf8', 0, total) };
}

export type RuntimePluginStampRecord = {
  fingerprint: string;
  generation?: RuntimePluginLaunchGeneration;
};

function parseRuntimePluginStampText(text: string): RuntimePluginStampRecord {
  const trimmed = text.trim();
  if (!trimmed) return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  if (!trimmed.startsWith('[')) return { fingerprint: trimmed };
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(value) || (value.length !== 4 && value.length !== 5)
      || value[0] !== 1 || typeof value[1] !== 'string'
      || typeof value[2] !== 'string' || !value[2]
      || typeof value[3] !== 'number' || !Number.isFinite(value[3])) {
      return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
    }
    const target = value.length === 5 ? unpackRuntimePluginTarget(value[4]) : undefined;
    if (value.length === 5 && !target) return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
    return {
      fingerprint: value[1],
      generation: {
        id: value[2],
        startedAtMs: value[3],
        ...(target ? { target } : {}),
      },
    };
  } catch {
    return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  }
}

export function readRuntimePluginStampRecord(dataDir: string, sessionId: string): RuntimePluginStampRecord | undefined {
  let name: string;
  try {
    name = stampLeafName(sessionId);
  } catch {
    return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  }
  // Pin the parent inode first: a missing or symlinked/non-directory shared
  // `sessions` root is unconfirmable (never a stable "absent"), and a concurrent
  // parent swap cannot redirect the leaf open. Only a leaf ENOENT under a
  // successfully pinned real directory means "no stamp".
  let dir: PinnedSessionsDir;
  try {
    dir = openPinnedSessionsDir(dataDir, false);
  } catch {
    return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  }
  if (dir.kind === 'missing' || dir.kind === 'unsafe-root') {
    // A missing/redirected PARENT is not a stable legacy absence: the old stamp
    // may live in a moved-away directory. Force cold; only a leaf ENOENT under a
    // successfully pinned real dir (below) is genuine "no stamp".
    return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  }

  try {
    recoverPinnedStampUpdate(dir.base, name);
  } catch {
    try { closeSync(dir.fd); } catch { /* best effort */ }
    return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  }

  // Bind identity to ONE file object: open O_NOFOLLOW (rejects symlinks, so a
  // dangling/valid link can never be read as a stamp), fstat the opened fd, and
  // read from that same fd. O_NONBLOCK makes opening a writerless FIFO return
  // immediately instead of blocking the worker; such an fd is rejected by the
  // isFile() check. ENOENT is the authoritative absence at open time.
  let fd: number;
  try {
    fd = openSync(join(dir.base, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    try { closeSync(dir.fd); } catch { /* best effort: preserve classification */ }
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return undefined;
    // ELOOP (symlink), EACCES, etc. → unconfirmable.
    return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
    // Cheap early reject; the capped read below is authoritative against a
    // file that grows after this fstat.
    if (st.size > MAX_RUNTIME_PLUGIN_STAMP_BYTES) return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
    const { overflow, text } = readCappedStamp(fd);
    if (overflow) return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
    // We only ever write a 64-hex fingerprint, the pending sentinel, or remove
    // the file, so blank content is corruption/tampering, not an intentional record.
    return parseRuntimePluginStampText(text);
  } catch {
    return { fingerprint: RUNTIME_PLUGIN_STAMP_UNREADABLE };
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
    try { closeSync(dir.fd); } catch { /* best effort */ }
  }
}

export function readRuntimePluginStamp(dataDir: string, sessionId: string): string | undefined {
  return readRuntimePluginStampRecord(dataDir, sessionId)?.fingerprint;
}

function serializeRuntimePluginStamp(
  fingerprint: string,
  generation?: RuntimePluginLaunchGeneration,
  allowTargetOmission = false,
): string {
  if (!generation) return fingerprint;
  const encode = (fp: string, includeTarget: boolean): string => JSON.stringify([
    1, fp, generation.id, generation.startedAtMs,
    ...(includeTarget && generation.target ? [packRuntimePluginTarget(generation.target)] : []),
  ]);
  let includeTarget = generation.target !== undefined;
  let body = encode(fingerprint, includeTarget);
  // PENDING is shorter than a real fingerprint. Reserve the final 64-hex size
  // now so an over-cap target is rejected BEFORE the wrapper pane is created.
  let sizedBody = fingerprint === RUNTIME_PLUGIN_STAMP_PENDING ? encode('0'.repeat(64), includeTarget) : body;
  if (Buffer.byteLength(sizedBody) > MAX_RUNTIME_PLUGIN_STAMP_BYTES && allowTargetOmission && includeTarget) {
    // Best-effort plain launches may omit the optional target tuple; generation
    // id/start still make their PENDING + clear a matching ownership pair.
    includeTarget = false;
    body = encode(fingerprint, includeTarget);
    sizedBody = fingerprint === RUNTIME_PLUGIN_STAMP_PENDING ? encode('0'.repeat(64), includeTarget) : body;
  }
  if (Buffer.byteLength(sizedBody) > MAX_RUNTIME_PLUGIN_STAMP_BYTES) {
    throw new Error('Runtime plugin launch generation and exact target exceed the 256-byte stamp limit');
  }
  return body;
}

/**
 * Mark a fresh generation as not-yet-confirmed BEFORE the pane is created. This
 * replaces the old "delete the stamp up front" behaviour, which could leave a
 * plugin-wrapped pane with no stamp when a later publication failed and pane
 * cleanup was best-effort; deleting the stamp then let a plugin-disabled restart
 * reattach it as a plain pane.
 *
 * `requireProvenance` is true for a plugin-enabled launch. On an unsafe/missing
 * `sessions` root that cannot persist PENDING/fingerprint provenance, such a
 * launch MUST refuse before creating the pane: otherwise the wrapped pane would
 * later be indistinguishable from a plain host pane once the root is repaired
 * to an empty real directory and the plugin switched off. A plain non-plugin
 * launch passes false and may skip the bookkeeping (the read-side UNREADABLE
 * gate still forces a cold start for an abnormal root), so default/relocated
 * layouts are not bricked.
 */
export function markRuntimePluginStampPending(
  dataDir: string,
  sessionId: string,
  options: { requireProvenance?: boolean; generation?: RuntimePluginLaunchGeneration } = {},
): void {
  const name = stampLeafName(sessionId);
  const dir = openPinnedSessionsDir(dataDir, true);
  if (dir.kind !== 'ok') {
    if (options.requireProvenance) {
      throw new Error(
        'Runtime plugin cannot persist its launch stamp in the sessions directory; refusing to start the plugin-wrapped session',
      );
    }
    // Plain launch on an unsafe/absent root: skip stamp bookkeeping. The read
    // side maps an abnormal root to UNREADABLE and forces a cold start.
    return;
  }
  try {
    // Self-heal an abnormal directory/symlink at the stamp leaf: the atomic rename
    // cannot replace a directory (EISDIR) and a failed first write would wedge
    // every retry. The leaf helper never follows a symlink to its target, and the
    // pinned base prevents a parent flip from redirecting the removal outside.
    withPinnedStampUpdate(dir.base, name, {
      kind: 'write',
      body: serializeRuntimePluginStamp(
        options.requireProvenance ? RUNTIME_PLUGIN_STAMP_PENDING : RUNTIME_PLUGIN_STAMP_PLAIN_PENDING,
        options.generation,
        !options.requireProvenance,
      ),
      generation: options.generation,
      requireProvenance: options.requireProvenance,
    });
  } finally {
    try { closeSync(dir.fd); } catch { /* best effort */ }
  }
}

/**
 * Record which plugin a freshly launched generation ran under (none removes
 * it). The fingerprint publication is the final provenance: for a plugin launch
 * `requireProvenance` makes an unusable root fail closed (throw) instead of
 * silently skipping, so the worker can retire the pane that already exists.
 * The clear (`fingerprint === undefined`) path stays best-effort for plain
 * launches.
 */
export function writeRuntimePluginStamp(
  dataDir: string,
  sessionId: string,
  fingerprint: string | undefined,
  options: { requireProvenance?: boolean; generation?: RuntimePluginLaunchGeneration } = {},
): void {
  const name = stampLeafName(sessionId);
  if (!fingerprint) {
    // Clear is best-effort and must never delete through an unsafe/swappable
    // parent. If the sessions root is a symlink/non-directory, skip: the reader
    // classifies it UNREADABLE and forces a cold start, and the shared state
    // behind the link is left exactly where it is.
    let dir: PinnedSessionsDir;
    try {
      dir = openPinnedSessionsDir(dataDir, false);
    } catch {
      return;
    }
    if (dir.kind !== 'ok') return; // missing or unsafe-root: nothing safe to clear
    try {
      withPinnedStampUpdate(dir.base, name, { kind: 'clear', generation: options.generation });
    } finally {
      try { closeSync(dir.fd); } catch { /* best effort */ }
    }
    return;
  }
  const dir = openPinnedSessionsDir(dataDir, true);
  if (dir.kind !== 'ok') {
    if (options.requireProvenance) {
      throw new Error(
        'Runtime plugin cannot finalize its launch fingerprint in the sessions directory; retiring the unprovenanced pane',
      );
    }
    return; // plain launch: read-side gate enforces cold start
  }
  try {
    withPinnedStampUpdate(dir.base, name, {
      kind: 'write',
      body: serializeRuntimePluginStamp(fingerprint, options.generation),
      generation: options.generation,
      requireProvenance: options.requireProvenance,
    });
  } finally {
    try { closeSync(dir.fd); } catch { /* best effort */ }
  }
}

/**
 * Durable "this session's fresh plugin pane was unprovenanced and its
 * retirement was not confirmed" marker. It lives in a SIBLING directory of
 * `sessions/` (`<dataDir>/runtime-plugin-retirement/`), so swapping/repairing
 * the `sessions` root (the exact root the stamp lives in) cannot erase it.
 * The reattach gate treats it as a forced cold start until the exact backend
 * target is probed missing and the marker is cleared.
 */
const RUNTIME_PLUGIN_RETIREMENT_DIR = 'runtime-plugin-retirement';

function runtimePluginRetirementLeaf(sessionId: string): string {
  assertSafeSessionSegment(sessionId);
  return `${sessionId}.json`;
}

export type RuntimePluginRetirementRecord = {
  sessionId: string;
  reason: string;
  backendType?: string;
  createdAt: string;
  generation?: RuntimePluginLaunchGeneration;
};

export type RuntimePluginRetirementEvidence = RuntimePluginRetirementRecord | { unreadable: true } | undefined;

/**
 * A successful fresh replacement consumes only the older tombstone for the same
 * exact target. Unreadable, newer, or target-mismatched evidence stays active.
 */
export function runtimePluginRetirementGenerationToClear(
  evidence: RuntimePluginRetirementEvidence,
  currentTarget: PersistentBackendTarget | undefined,
  currentStartedAtMs: number,
): RuntimePluginLaunchGeneration | undefined {
  if (!evidence || 'unreadable' in evidence || !evidence.generation) return undefined;
  if (evidence.generation.startedAtMs >= currentStartedAtMs) return undefined;
  if (runtimePluginTargetKey(evidence.generation.target) !== runtimePluginTargetKey(currentTarget)) return undefined;
  return evidence.generation;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validatePersistentBackendTarget(raw: unknown): PersistentBackendTarget | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const keys = Object.keys(raw);
  const { backendType, sessionName } = raw;
  if (!isNonEmptyString(sessionName)) return undefined;
  switch (backendType) {
    case 'tmux': {
      for (const key of keys) {
        if (key !== 'backendType' && key !== 'sessionName' && key !== 'socketName' && key !== 'socketRoot') return undefined;
      }
      if (raw.socketName !== undefined && !isNonEmptyString(raw.socketName)) return undefined;
      if (raw.socketRoot !== undefined && !isNonEmptyString(raw.socketRoot)) return undefined;
      return {
        backendType,
        sessionName,
        ...(raw.socketName !== undefined ? { socketName: raw.socketName } : {}),
        ...(raw.socketRoot !== undefined ? { socketRoot: raw.socketRoot } : {}),
      };
    }
    case 'zellij': {
      for (const key of keys) {
        if (key !== 'backendType' && key !== 'sessionName') return undefined;
      }
      return { backendType, sessionName };
    }
    case 'zmx': {
      for (const key of keys) {
        if (key !== 'backendType' && key !== 'sessionName' && key !== 'socketDir') return undefined;
      }
      if (raw.socketDir !== undefined && !isNonEmptyString(raw.socketDir)) return undefined;
      return {
        backendType,
        sessionName,
        ...(raw.socketDir !== undefined ? { socketDir: raw.socketDir } : {}),
      };
    }
    case 'herdr': {
      for (const key of keys) {
        if (key !== 'backendType' && key !== 'sessionName' && key !== 'agentName' && key !== 'sessionId') return undefined;
      }
      if (raw.agentName !== undefined && !isNonEmptyString(raw.agentName)) return undefined;
      if (raw.sessionId !== undefined && !isNonEmptyString(raw.sessionId)) return undefined;
      return {
        backendType,
        sessionName,
        ...(raw.agentName !== undefined ? { agentName: raw.agentName } : {}),
        ...(raw.sessionId !== undefined ? { sessionId: raw.sessionId } : {}),
      };
    }
    case 'hc': {
      for (const key of keys) {
        if (key !== 'backendType' && key !== 'sessionName' && key !== 'hcSession' && key !== 'socket') return undefined;
      }
      if (!isNonEmptyString(raw.hcSession) || !isNonEmptyString(raw.socket)) return undefined;
      return { backendType, sessionName, hcSession: raw.hcSession, socket: raw.socket };
    }
    default:
      return undefined;
  }
}

function readPinnedRetirementFile(
  path: string,
): RuntimePluginRetirementRecord | { unreadable: true; disposable?: true } {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ELOOP') {
      return { unreadable: true, disposable: true };
    }
    throw error;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { unreadable: true, disposable: true };
    if (st.size > MAX_RUNTIME_PLUGIN_RETIREMENT_BYTES) return { unreadable: true };
    const { overflow, text } = readCappedStamp(fd, MAX_RUNTIME_PLUGIN_RETIREMENT_BYTES);
    if (overflow) return { unreadable: true };
    const value = JSON.parse(text) as unknown;
    if (!isPlainRecord(value)) return { unreadable: true };
    if (!isNonEmptyString(value.sessionId)
      || typeof value.reason !== 'string'
      || !isNonEmptyString(value.createdAt)
      || (value.backendType !== undefined && typeof value.backendType !== 'string')) {
      return { unreadable: true };
    }
    let generation: RuntimePluginLaunchGeneration | undefined;
    if (value.generation !== undefined) {
      if (!isPlainRecord(value.generation)) return { unreadable: true };
      for (const key of Object.keys(value.generation)) {
        if (key !== 'id' && key !== 'startedAtMs' && key !== 'target') return { unreadable: true };
      }
      if (!isNonEmptyString(value.generation.id)
        || typeof value.generation.startedAtMs !== 'number'
        || !Number.isFinite(value.generation.startedAtMs)) {
        return { unreadable: true };
      }
      let target: PersistentBackendTarget | undefined;
      if (value.generation.target !== undefined) {
        target = validatePersistentBackendTarget(value.generation.target);
        if (!target) return { unreadable: true };
      }
      generation = {
        id: value.generation.id,
        startedAtMs: value.generation.startedAtMs,
        ...(target ? { target } : {}),
      };
    }
    return {
      sessionId: value.sessionId,
      reason: value.reason,
      createdAt: value.createdAt,
      ...(value.backendType !== undefined ? { backendType: value.backendType } : {}),
      ...(generation ? { generation } : {}),
    };
  } catch {
    return { unreadable: true };
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
  }
}

export function writeRuntimePluginRetirementTombstone(
  dataDir: string,
  sessionId: string,
  detail: { reason: string; backendType?: string; generation?: RuntimePluginLaunchGeneration },
): void {
  const leaf = runtimePluginRetirementLeaf(sessionId);
  // Pin/create the retirement parent as a REAL directory. A symlink/non-dir
  // parent must make this throw rather than write through it (the worker then
  // honestly reports that no durable evidence was recorded).
  const dir = openPinnedDataDir(dataDir, RUNTIME_PLUGIN_RETIREMENT_DIR, true);
  if (dir.kind !== 'ok') {
    throw new Error('runtime plugin retirement directory is not a real directory');
  }
  try {
    withPinnedStampUpdate(dir.base, leaf, {
      kind: 'write',
      body: JSON.stringify({
        v: 1,
        sessionId,
        reason: detail.reason,
        backendType: detail.backendType,
        generation: detail.generation,
        createdAt: new Date().toISOString(),
      }),
      generation: detail.generation,
      requireProvenance: true,
      read: readPinnedRetirementFile,
    });
  } finally {
    try { closeSync(dir.fd); } catch { /* best effort */ }
  }
}

/**
 * Whether a retirement tombstone is active. FAIL-CLOSED: a missing retirement
 * directory (the normal never-failed state) means no tombstone; but an
 * unsafe/dangling parent, a stat/open error, or an unexpected leaf type means
 * absence cannot be proven, so return true to keep forcing a cold start.
 */
export function readRuntimePluginRetirementRecord(dataDir: string, sessionId: string): RuntimePluginRetirementEvidence {
  try {
    const leaf = runtimePluginRetirementLeaf(sessionId);
    let dir: PinnedDataDir;
    try {
      dir = openPinnedDataDir(dataDir, RUNTIME_PLUGIN_RETIREMENT_DIR, false);
    } catch {
      return { unreadable: true };
    }
    if (dir.kind === 'missing') return undefined;
    if (dir.kind !== 'ok') return { unreadable: true };
    try {
      try {
        recoverPinnedStampUpdate(dir.base, leaf, readPinnedRetirementFile);
        const record = readPinnedRetirementFile(join(dir.base, leaf));
        return 'unreadable' in record ? { unreadable: true } : record;
      } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? undefined : { unreadable: true };
      }
    } finally {
      try { closeSync(dir.fd); } catch { /* best effort */ }
    }
  } catch {
    // Invalid id / any unexpected failure: cannot prove absence → cold start.
    return { unreadable: true };
  }
}

export function readRuntimePluginRetirementTombstone(dataDir: string, sessionId: string): boolean {
  return readRuntimePluginRetirementRecord(dataDir, sessionId) !== undefined;
}

/**
 * Remove the tombstone only through a pinned REAL parent and the safe leaf
 * deleter (a symlink leaf is unlinked, never followed). An unsafe/missing parent
 * is skipped rather than deleted through, preserving the isolation evidence.
 */
export function clearRuntimePluginRetirementTombstone(
  dataDir: string,
  sessionId: string,
  options: { generation?: RuntimePluginLaunchGeneration } = {},
): void {
  const leaf = runtimePluginRetirementLeaf(sessionId);
  let dir: PinnedDataDir;
  try {
    dir = openPinnedDataDir(dataDir, RUNTIME_PLUGIN_RETIREMENT_DIR, false);
  } catch {
    return;
  }
  if (dir.kind !== 'ok') return; // missing: nothing; unsafe-root: preserve evidence
  try {
    withPinnedStampUpdate(dir.base, leaf, {
      kind: 'clear',
      generation: options.generation,
      read: readPinnedRetirementFile,
    });
  } finally {
    try { closeSync(dir.fd); } catch { /* best effort */ }
  }
}

/**
 * A surviving persistent pane may be reattached only when it was launched
 * under the same plugin state as configured now: same fingerprint, or no
 * plugin on either side. A pending generation, an unreadable/corrupt stamp, or
 * an unreadable plugin cannot be confirmed, so each always forces a cold start
 * — even when the plugin has since been switched off (the pane may still run
 * the old wrapper).
 *
 * Migration contract: when the plugin is currently OFF and there is NO stamp,
 * the pane is treated as a plain host pane and reattached (`stamp !== undefined`
 * is false). This preserves zero-breakchange tmux recovery for the large
 * non-plugin installed base. A stamp-free pane can also originate from
 * v3.70.0, which shipped the runtime plugin hook (#5118) without the fingerprint
 * stamp and hard-refused plugin reattach; such a pane may still carry the old
 * wrapper. Keeping the OFF+absent behavior avoids breaking ordinary recovery,
 * and operators moving off the plugin are advised to restart those pre-existing
 * sessions. Every plugin launch by this code writes PENDING then a fingerprint,
 * so new plugin panes always carry a stamp.
 */
export function runtimePluginRequiresColdStart(stamp: string | undefined, fingerprint: string | undefined, active: boolean): boolean {
  if (stamp === RUNTIME_PLUGIN_STAMP_UNREADABLE || stamp === RUNTIME_PLUGIN_STAMP_PENDING) return true;
  if (stamp === RUNTIME_PLUGIN_STAMP_PLAIN_PENDING) return active;
  if (!active) return stamp !== undefined;
  return fingerprint === undefined || stamp !== fingerprint;
}

/**
 * Build the baseline environment handed to the hook: the worker-composed child
 * env plus the policy-filtered per-bot env. Per-bot values win on collision,
 * matching the normal backend layering (injectEnv applied after env).
 *
 * The per-bot git command-line config channel is excluded from the baseline
 * (numbered `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>`
 * plus the legacy `GIT_CONFIG_PARAMETERS`), mirroring the git-channel ownership
 * the PTY/tmux backends enforce on `injectEnv`: the worker's turn-authored
 * block already present in `base` is authoritative. Letting a bots.json env
 * entry through would let it override this turn's git attribution once the
 * plugin forwards the baseline.
 */
export function composeRuntimeHookEnv(
  base: NodeJS.ProcessEnv,
  botEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === 'string') out[key] = value;
  }
  if (botEnv) {
    for (const [key, value] of Object.entries(botEnv)) {
      if (typeof value !== 'string') continue;
      if (isGitConfigChannelKey(key)) continue;
      out[key] = value;
    }
  }
  return out;
}

/**
 * Re-pin the host-owned launch contract onto the plugin's FINAL env.
 *
 * The plugin may remove or change ordinary ambient/credential variables (that is
 * the point of an allowlist sandbox), but it must not forge botmux's own
 * control plane. Every key in {@link HOST_CONTROL_ENV_KEYS} (the
 * {@link BOTMUX_INJECTED_ENV_KEYS} set plus {@link WORKFLOW_WORKER_ENV_KEYS})
 * is removed when the host did not set it (e.g. an ownerless or non-workflow
 * session). When the host did set it:
 *  - {@link RUNTIME_ROUTING_ENV_KEYS} (identity/routing) are always restored;
 *  - every other control key (MCP capabilities that may carry tokens, host
 *    paths, …) keeps the host value only if the plugin kept the key, so an
 *    allowlist plugin can withhold it from the sandbox but never alter it.
 * The git command-line
 * config channel — numbered pairs and the legacy `GIT_CONFIG_PARAMETERS`,
 * which Git prefers over numbered pairs — is rebuilt from the host env the
 * same way. Returns a new object; inputs are not mutated.
 */
export function freezeRuntimeHostEnv(
  finalEnv: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const frozen: Record<string, string> = { ...finalEnv };
  for (const key of HOST_CONTROL_ENV_KEYS) {
    const value = hostEnv[key];
    if (typeof value !== 'string') delete frozen[key];
    else if (ROUTING_KEYS.has(key) || Object.prototype.hasOwnProperty.call(finalEnv, key)) frozen[key] = value;
  }
  // Rebuild the authoritative git channel: drop whatever the plugin carried and
  // copy the worker's turn block.
  for (const key of Object.keys(frozen)) {
    if (isGitConfigChannelKey(key)) delete frozen[key];
  }
  for (const [key, value] of Object.entries(hostEnv)) {
    if (isGitConfigChannelKey(key) && typeof value === 'string') frozen[key] = value;
  }
  return frozen;
}
