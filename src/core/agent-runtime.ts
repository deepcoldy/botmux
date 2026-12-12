import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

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

/**
 * Host-authenticated identity and routing anchors the wrapped CLI must not be
 * able to forge or drop through the plugin's returned env. These are stamped by
 * the worker after the generic config/env merge and re-pinned once more after
 * the runtime hook (the hook is the last env-producing layer).
 */
export const RUNTIME_FROZEN_HOST_ENV_KEYS = [
  '__OWNER_OPEN_ID',
  'BOTMUX_OWNER_OPEN_ID',
  'BOTMUX_SESSION_ID',
  'BOTMUX_CHAT_ID',
  'BOTMUX_CHAT_TYPE',
  'BOTMUX_LARK_APP_ID',
  'BOTMUX_SESSION_SCOPE',
  'BOTMUX_ROOT_MESSAGE_ID',
  'BOTS_CONFIG',
] as const;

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
      if (typeof value === 'string') out[key] = value;
    }
  }
  return out;
}

/**
 * Re-pin the host-authenticated keys onto the plugin's FINAL env. A key present
 * on the host baseline is forced back to the host value; a key absent on the
 * host (e.g. an ownerless session) is removed even if the plugin invented it.
 * Returns a new object and never mutates either input.
 */
export function freezeRuntimeHostEnv(
  finalEnv: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv,
): Record<string, string> {
  const frozen: Record<string, string> = { ...finalEnv };
  for (const key of RUNTIME_FROZEN_HOST_ENV_KEYS) {
    const value = hostEnv[key];
    if (typeof value === 'string') frozen[key] = value;
    else delete frozen[key];
  }
  return frozen;
}
