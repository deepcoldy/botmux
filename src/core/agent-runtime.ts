import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BOTMUX_INJECTED_ENV_KEYS, GIT_CONFIG_PAIR_ENV_KEY } from '../utils/child-env.js';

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
};
type Command = { bin: string; args: string[]; cwd: string; env: Record<string, string> };
export type BeforeAgentSpawn = (input: Readonly<Launch>) => Command | Promise<Command>;

const GIT_CONFIG_COUNT_KEY = 'GIT_CONFIG_COUNT';

/** The turn-authored git command-line config channel (numbered pairs). */
function isGitConfigChannelKey(key: string): boolean {
  return key === GIT_CONFIG_COUNT_KEY || GIT_CONFIG_PAIR_ENV_KEY.test(key);
}

export async function resolveAgentRuntime(modulePath: string, launch: Launch): Promise<Command> {
  if (!isAbsolute(modulePath)) throw new Error('Runtime plugin requires an absolute module path');
  let mod: { beforeAgentSpawn?: unknown };
  try {
    mod = await import(pathToFileURL(modulePath).href);
  } catch (cause) {
    // Keep the underlying load error (missing file / syntax / permission) so the
    // operator can diagnose a broken plugin instead of seeing only a generic line.
    throw new Error('Runtime plugin load failed; launch refused', { cause });
  }
  const { beforeAgentSpawn } = mod;
  if (typeof beforeAgentSpawn !== 'function') throw new Error('Missing beforeAgentSpawn hook');
  const plan = await (beforeAgentSpawn as BeforeAgentSpawn)(launch);
  if (!plan || typeof plan.bin !== 'string' || !isAbsolute(plan.bin)
    || typeof plan.cwd !== 'string' || !isAbsolute(plan.cwd)
    || !Array.isArray(plan.args) || plan.args.some(arg => typeof arg !== 'string')
    || !plan.env || Object.getPrototypeOf(plan.env) !== Object.prototype
    || Object.values(plan.env).some(value => typeof value !== 'string')) {
    throw new Error('Invalid runtime plugin launch; refusing to start');
  }
  return plan;
}

/**
 * Build the baseline environment handed to the hook: the worker-composed child
 * env plus the policy-filtered per-bot env. Per-bot values win on collision,
 * matching the normal backend layering (injectEnv applied after env).
 *
 * The per-bot git command-line config channel is excluded exactly as the PTY/
 * tmux backends exclude it from `injectEnv`: `GIT_CONFIG_COUNT` /
 * `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` are owned by the worker's
 * turn-authored block already present in `base`. Letting a bots.json env entry
 * through here would let it override this turn's git attribution once the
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
 * the point of an allowlist sandbox), but it must not forge or drop botmux's
 * own control plane: every key in {@link BOTMUX_INJECTED_ENV_KEYS} (owner
 * identity, session/chat routing, runtime binding, MCP gateway capability,
 * registry pin, …) is forced back to the worker-composed host value when
 * present, and removed when the host did not set it (e.g. an ownerless or
 * non-sandboxed session). The turn-authored git config channel is rebuilt from
 * the host env the same way. Returns a new object; inputs are not mutated.
 */
export function freezeRuntimeHostEnv(
  finalEnv: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const frozen: Record<string, string> = { ...finalEnv };
  for (const key of BOTMUX_INJECTED_ENV_KEYS) {
    const value = hostEnv[key];
    if (typeof value === 'string') frozen[key] = value;
    else delete frozen[key];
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
