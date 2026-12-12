import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';

type Launch = { cliId: string; bin: string; args: readonly string[]; cwd: string };
type Command = { bin: string; args: string[]; cwd: string; env: Record<string, string> };
export type BeforeAgentSpawn = (input: Readonly<Launch>) => Command | Promise<Command>;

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
 * Combine botmux's composed child environment with the plugin's returned env.
 *
 * The plugin's env is an OVERRIDE layer, never a wholesale replacement: the
 * composed base carries the session routing anchors, frozen owner identity,
 * the pinned BOTS_CONFIG registry and other host-owned values the wrapped CLI
 * needs to talk back to botmux. A sandbox/observability wrapper must not
 * silently drop those just because it returned its own env map. Plugin keys
 * win on collision. Per-bot env is layered separately by the backend and wins
 * over this merge.
 */
export function composeRuntimeChildEnv(
  base: NodeJS.ProcessEnv,
  pluginEnv: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) merged[key] = value;
  }
  return { ...merged, ...pluginEnv };
}
