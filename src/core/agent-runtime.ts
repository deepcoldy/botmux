import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic0600 } from '../services/cli-credential-source.js';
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
  backendType: 'pty' | 'tmux';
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
const runtimePluginLoads = new Map<string, Promise<LoadedRuntimePlugin>>();
const runtimePluginPoisoned = new Set<string>();

async function loadRuntimePluginModule(modulePath: string): Promise<LoadedRuntimePlugin> {
  if (!isAbsolute(modulePath)) throw new Error('Runtime plugin requires an absolute module path');
  if (runtimePluginPoisoned.has(modulePath)) {
    throw new Error('Runtime plugin file changed while loading earlier; refusing to start until the daemon restarts');
  }
  const existing = runtimePluginLoads.get(modulePath);
  if (existing) return existing;

  const load = (async (): Promise<LoadedRuntimePlugin> => {
    // Read the exact bytes we will certify and import in one coherent buffer.
    // A torn concurrent write either yields a syntax error (refused) or a
    // complete version; the certificate below always matches the snapshot.
    let bytes: Buffer;
    try {
      bytes = readFileSync(modulePath);
    } catch (cause) {
      throw new Error('Runtime plugin load failed; launch refused', { cause });
    }
    // Generation identity of the original used by the fail-closed drift check.
    const before = captureRuntimePluginBinding(modulePath);
    const fingerprint = hashPluginBytes(modulePath, bytes);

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
    let snapshotPath: string | undefined;
    try {
      const realEntry = realpathSync(modulePath);
      const realDir = dirname(realEntry);
      const ext = extname(realEntry) || '.mjs';
      const base = basename(realEntry, ext) || 'plugin';
      const tag = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      snapshotPath = join(realDir, `.${base}.botmux-snap-${tag}${ext}`);
      writeFileAtomic0600(snapshotPath, bytes.toString('utf8'));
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
      // Keep the underlying load error (missing file / syntax / permission).
      throw new Error('Runtime plugin load failed; launch refused', { cause });
    }

    // Fail closed on any detectable change to the original across the load
    // window (content hash OR file generation). The snapshot already guarantees
    // certificate==execution even if a sub-quantum race defeats this comparison,
    // but rejecting visible drift preserves the conservative contract.
    const after = captureRuntimePluginBinding(modulePath);
    const drifted = before.fingerprint !== after.fingerprint || before.generation !== after.generation;
    if (drifted) {
      runtimePluginPoisoned.add(modulePath);
      throw new Error('Runtime plugin file changed while loading; refusing to start (let the file settle, then restart the daemon)');
    }
    return { fingerprint, mod };
  })();

  // A plain load failure is retryable; evict the rejected entry. Drift rejects
  // too but the poison set keeps the path locked regardless of eviction.
  load.catch(() => {
    if (runtimePluginLoads.get(modulePath) === load) runtimePluginLoads.delete(modulePath);
  });
  runtimePluginLoads.set(modulePath, load);
  return load;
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
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      deadlineFired = true;
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    timer.unref?.();
  });

  let result: { plan: Command; loadedFingerprint: string | undefined };
  try {
    const work = (async (): Promise<{ plan: Command; loadedFingerprint: string | undefined }> => {
      const { fingerprint, mod } = await loadRuntimePluginModule(modulePath);
      if (deadlineFired) throw new Error(timeoutMessage);
      const { beforeAgentSpawn } = mod;
      if (typeof beforeAgentSpawn !== 'function') throw new Error('Missing beforeAgentSpawn hook');
      const plan = await (beforeAgentSpawn as BeforeAgentSpawn)(launch);
      return { plan, loadedFingerprint: fingerprint };
    })();
    // `work` keeps a rejection handler via the race even if the deadline wins,
    // so a later post-deadline rejection does not become unhandled.
    result = await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const { plan, loadedFingerprint } = result;
  if (!plan || typeof plan.bin !== 'string' || !isAbsolute(plan.bin) || hasNul(plan.bin)
    || typeof plan.cwd !== 'string' || !isAbsolute(plan.cwd) || hasNul(plan.cwd)
    || !Array.isArray(plan.args)
    || !plan.env || Object.getPrototypeOf(plan.env) !== Object.prototype
    || Object.entries(plan.env).some(([key, value]) => !validEnvKey(key) || typeof value !== 'string' || hasNul(value))) {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  // Materialize first: spreading a sparse array turns holes into `undefined`,
  // which `.some()` on the original would skip. Validate the materialized copy.
  const args = [...plan.args];
  if (args.some(arg => typeof arg !== 'string' || hasNul(arg))) {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  // Own copies: the worker stamps and scrubs the env afterwards, and must not
  // write into an object the plugin may share across launches.
  return { bin: plan.bin, args, cwd: plan.cwd, env: { ...plan.env }, fingerprint: loadedFingerprint };
}

function hashPluginBytes(modulePath: string, content: Buffer | string): string {
  return createHash('sha256').update(modulePath).update('\0').update(content).digest('hex');
}

/**
 * Identity of the configured plugin for persistent-pane reuse: the module path
 * plus the entry file's content. Undefined when the file cannot be read, which
 * callers treat as "cannot confirm" (cold start).
 */
export function runtimePluginFingerprint(modulePath: string): string | undefined {
  try {
    return hashPluginBytes(modulePath, readFileSync(modulePath));
  } catch {
    return undefined;
  }
}

/**
 * Content hash plus a file-generation token. The generation catches edits that
 * restore identical bytes (A→B→A): every write/rename changes ctime/mtime (and
 * an atomic replace changes inode), even when the final content hash matches.
 * Undefined when the file cannot be stat/read; callers treat that as unreadable.
 */
function captureRuntimePluginBinding(modulePath: string): { fingerprint: string | undefined; generation: string | undefined } {
  try {
    const content = readFileSync(modulePath);
    const fingerprint = createHash('sha256').update(modulePath).update('\0').update(content).digest('hex');
    // bigint nanosecond timestamps avoid the ~1ms quantization of mtimeMs/ctimeMs
    // under a tight rewrite burst. No generation token can be perfect against a
    // concurrent writer that already owns write access to this trusted plugin
    // path (that writer can run arbitrary code anyway); this closes ordinary
    // editor/deploy A→B→A rollback windows.
    const st = statSync(modulePath, { bigint: true });
    const generation = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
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
 * Stamps are only ever a 64-hex fingerprint or one of the short sentinels
 * (~40 chars). Anything larger is corruption/tampering; reject it before
 * reading so an oversized regular file cannot turn the synchronous read into a
 * resource stall.
 */
const MAX_RUNTIME_PLUGIN_STAMP_BYTES = 256;

function assertSafeSessionSegment(sessionId: string): void {
  // Session ids are randomUUIDs in the plugin launch path; reject anything that
  // could escape the sessions/ stamp directory or be a path traversal.
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[\\/\0]/.test(sessionId)) {
    throw new Error('Invalid runtime plugin stamp session id');
  }
}

function runtimePluginStampPath(dataDir: string, sessionId: string): string {
  assertSafeSessionSegment(sessionId);
  return join(dataDir, 'sessions', sessionId + '.runtime-plugin');
}

/**
 * Ensure `<dataDir>/sessions` is a REAL directory before any stamp leaf is
 * created or removed. A symlinked/non-directory `sessions` must never be used as
 * the parent of a recursive delete: `rm -r` through that path would erase a
 * victim outside `dataDir`. Instead the abnormal `sessions` entry itself (a
 * symlink, file or other node) is removed with `unlink`, which never follows it
 * to its target, and replaced with a private real directory. Returns false when
 * the parent cannot be made safe; callers must then NOT touch any leaf.
 */
function ensureRealSessionsDir(dataDir: string): boolean {
  const dir = join(dataDir, 'sessions');
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  }
  if (st.isDirectory() && !st.isSymbolicLink()) return true;
  // The entry itself is a symlink (possibly to a directory) or a non-directory
  // node. unlink removes only this entry, never the target it points at.
  try {
    unlinkSync(dir);
  } catch {
    return false;
  }
  try {
    mkdirSync(dir, { mode: 0o700 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove one stamp leaf without ever following a symlink. A symlink/non-directory
 * leaf is unlinked itself; only a genuine directory leaf (the self-heal case for
 * an atomic-rename EISDIR) is removed recursively, and its parent has already
 * been verified as a real directory inside `dataDir`.
 */
function removeStampLeafSafely(path: string): void {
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

export function readRuntimePluginStamp(dataDir: string, sessionId: string): string | undefined {
  let path: string;
  let sessionsDir: string;
  try {
    path = runtimePluginStampPath(dataDir, sessionId);
    sessionsDir = join(dataDir, 'sessions');
  } catch {
    return RUNTIME_PLUGIN_STAMP_UNREADABLE;
  }
  // The writer (writeFileAtomic0600) requires `sessions` to be a real directory,
  // never a symlink. Verify the parent the same way: a symlinked/dangling parent
  // must not masquerade as an absent stamp when the plugin is off. Only a
  // genuinely missing sessions dir means "no stamp yet".
  let parentStat: ReturnType<typeof lstatSync>;
  try {
    parentStat = lstatSync(sessionsDir);
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? undefined
      : RUNTIME_PLUGIN_STAMP_UNREADABLE;
  }
  if (!parentStat.isDirectory()) return RUNTIME_PLUGIN_STAMP_UNREADABLE;

  // Bind identity to ONE file object: open O_NOFOLLOW (rejects symlinks, so a
  // dangling/valid link can never be read as a stamp), fstat the opened fd, and
  // read from that same fd. A regular→symlink swap between an identity check
  // and the read therefore cannot change what is read. ENOENT from this open is
  // the authoritative absence at open time. O_NONBLOCK makes opening a
  // writerless FIFO return immediately instead of blocking the worker forever;
  // such an fd is then rejected by the isFile() check below.
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return undefined;
    // ELOOP (symlink), EACCES, etc. → unconfirmable.
    return RUNTIME_PLUGIN_STAMP_UNREADABLE;
  }
  let raw: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return RUNTIME_PLUGIN_STAMP_UNREADABLE;
    if (st.size > MAX_RUNTIME_PLUGIN_STAMP_BYTES) return RUNTIME_PLUGIN_STAMP_UNREADABLE;
    raw = readFileSync(fd, 'utf8');
  } catch {
    return RUNTIME_PLUGIN_STAMP_UNREADABLE;
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
  }
  const trimmed = raw.trim();
  // We only ever write a 64-hex fingerprint, the pending sentinel, or remove the
  // file, so blank content is corruption/tampering, not an intentional record.
  return trimmed || RUNTIME_PLUGIN_STAMP_UNREADABLE;
}

/**
 * Mark a fresh generation as not-yet-confirmed BEFORE the pane is created. This
 * replaces the old "delete the stamp up front" behaviour, which could leave a
 * plugin-wrapped pane with no stamp when a later publication failed and pane
 * cleanup was best-effort; deleting the stamp then let a plugin-disabled restart
 * reattach it as a plain pane.
 */
export function markRuntimePluginStampPending(dataDir: string, sessionId: string): void {
  const path = runtimePluginStampPath(dataDir, sessionId);
  // Pin a real `sessions` parent BEFORE any removal: a symlinked parent must be
  // replaced as the link entry itself, never recursively cleared through it
  // (which would delete victims outside dataDir).
  if (!ensureRealSessionsDir(dataDir)) {
    throw new Error('runtime plugin stamp directory is not safe');
  }
  // Self-heal an abnormal directory/symlink at the stamp leaf: the atomic rename
  // cannot replace a directory (EISDIR) and a failed first write would wedge
  // every retry. The session-segment guard keeps this inside the stamp dir, and
  // the leaf helper never follows a symlink to its target.
  removeStampLeafSafely(path);
  writeFileAtomic0600(path, RUNTIME_PLUGIN_STAMP_PENDING);
}

/** Record which plugin a freshly launched generation ran under (none removes it). */
export function writeRuntimePluginStamp(dataDir: string, sessionId: string, fingerprint: string | undefined): void {
  const path = runtimePluginStampPath(dataDir, sessionId);
  if (!fingerprint) {
    // Clear is best-effort and must never delete through an unverified parent:
    // if `sessions` is a symlink/non-directory, leave the leaf untouched (the
    // reader classifies it UNREADABLE and forces a cold start). Only remove a
    // leaf inside a verified real directory.
    let parent: ReturnType<typeof lstatSync>;
    try {
      parent = lstatSync(join(dataDir, 'sessions'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      return;
    }
    if (!parent.isDirectory() || parent.isSymbolicLink()) return;
    removeStampLeafSafely(path);
    return;
  }
  if (!ensureRealSessionsDir(dataDir)) {
    throw new Error('runtime plugin stamp directory is not safe');
  }
  writeFileAtomic0600(path, fingerprint);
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
