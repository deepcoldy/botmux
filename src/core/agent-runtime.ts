import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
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
 * Process-local memo of the plugin module loaded for a path. ESM already caches
 * modules by URL per process, but the fingerprint is read from disk separately
 * and can drift after an operator edits the entry file mid-life; stamping the
 * fresh disk hash while the cached hook still runs the old code would vouch for
 * a pane the old wrapper actually launched. Memoizing the fingerprint captured
 * at first load keeps the stamp truthful for this worker generation. The
 * cross-process reattach gate still reads the current disk hash, so after a
 * daemon restart the drift forces a cold start. Failed imports are not cached.
 */
const runtimePluginLoadCache = new Map<string, { fingerprint: string | undefined; mod: { beforeAgentSpawn?: unknown } }>();

async function loadRuntimePluginModule(modulePath: string): Promise<{ fingerprint: string | undefined; mod: { beforeAgentSpawn?: unknown } }> {
  const cached = runtimePluginLoadCache.get(modulePath);
  if (cached) return cached;
  if (!isAbsolute(modulePath)) throw new Error('Runtime plugin requires an absolute module path');
  // Capture the content identity of the module this process is about to load.
  const fingerprint = runtimePluginFingerprint(modulePath);
  let mod: { beforeAgentSpawn?: unknown };
  try {
    mod = await import(pathToFileURL(modulePath).href);
  } catch (cause) {
    // Keep the underlying load error (missing file / syntax / permission) so the
    // operator can diagnose a broken plugin instead of seeing only a generic line.
    throw new Error('Runtime plugin load failed; launch refused', { cause });
  }
  const entry = { fingerprint, mod };
  runtimePluginLoadCache.set(modulePath, entry);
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
];
const ROUTING_KEYS = new Set(RUNTIME_ROUTING_ENV_KEYS);

function hasNul(value: string): boolean {
  return value.includes('\0');
}

function validEnvKey(key: string): boolean {
  return key.length > 0 && !key.includes('=') && !hasNul(key);
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Runtime plugin hook timed out after ${timeoutMs}ms; launch refused`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export async function resolveAgentRuntime(
  modulePath: string,
  launch: Launch,
  options: { timeoutMs?: number } = {},
): Promise<ResolvedRuntimeCommand> {
  const { fingerprint: loadedFingerprint, mod } = await loadRuntimePluginModule(modulePath);
  const { beforeAgentSpawn } = mod;
  if (typeof beforeAgentSpawn !== 'function') throw new Error('Missing beforeAgentSpawn hook');
  const plan = await withTimeout(
    Promise.resolve().then(() => (beforeAgentSpawn as BeforeAgentSpawn)(launch)),
    options.timeoutMs ?? RUNTIME_PLUGIN_HOOK_TIMEOUT_MS,
  );
  if (!plan || typeof plan.bin !== 'string' || !isAbsolute(plan.bin) || hasNul(plan.bin)
    || typeof plan.cwd !== 'string' || !isAbsolute(plan.cwd) || hasNul(plan.cwd)
    || !Array.isArray(plan.args) || plan.args.some(arg => typeof arg !== 'string' || hasNul(arg))
    || !plan.env || Object.getPrototypeOf(plan.env) !== Object.prototype
    || Object.entries(plan.env).some(([key, value]) => !validEnvKey(key) || typeof value !== 'string' || hasNul(value))) {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  // Own copies: the worker stamps and scrubs the env afterwards, and must not
  // write into an object the plugin may share across launches.
  return { bin: plan.bin, args: [...plan.args], cwd: plan.cwd, env: { ...plan.env }, fingerprint: loadedFingerprint };
}

/**
 * Identity of the configured plugin for persistent-pane reuse: the module path
 * plus the entry file's content. Undefined when the file cannot be read, which
 * callers treat as "cannot confirm" (cold start).
 */
export function runtimePluginFingerprint(modulePath: string): string | undefined {
  try {
    return createHash('sha256').update(modulePath).update('\0').update(readFileSync(modulePath)).digest('hex');
  } catch {
    return undefined;
  }
}

function runtimePluginStampPath(dataDir: string, sessionId: string): string {
  return join(dataDir, 'sessions', sessionId + '.runtime-plugin');
}

export function readRuntimePluginStamp(dataDir: string, sessionId: string): string | undefined {
  try { return readFileSync(runtimePluginStampPath(dataDir, sessionId), 'utf8').trim() || undefined; }
  catch { return undefined; }
}

/** Record which plugin a freshly launched generation ran under (none removes it). */
export function writeRuntimePluginStamp(dataDir: string, sessionId: string, fingerprint: string | undefined): void {
  if (!fingerprint) {
    rmSync(runtimePluginStampPath(dataDir, sessionId), { force: true });
    return;
  }
  mkdirSync(join(dataDir, 'sessions'), { recursive: true, mode: 0o700 });
  writeFileAtomic0600(runtimePluginStampPath(dataDir, sessionId), fingerprint);
}

/**
 * A surviving persistent pane may be reattached only when it was launched
 * under the same plugin state as configured now: same fingerprint, or no
 * plugin on either side. An unreadable plugin cannot be confirmed.
 */
export function runtimePluginRequiresColdStart(stamp: string | undefined, fingerprint: string | undefined, active: boolean): boolean {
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
