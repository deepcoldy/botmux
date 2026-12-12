import { buildEffectiveChildEnv } from '../adapters/backend/mojo-types.js';
import { applyCodexInstanceEnv, resolveSessionFrozenCodexHome, type SessionCliInstanceBindingV1 } from './codex-instance-pool.js';

/**
 * Environment for the worker's launch-time `codex debug models`, assembled the
 * way the child's own env is (session env, then bot env, then the read-isolation
 * CODEX_HOME, then the instance-pool binding), so the catalogue is read under
 * the CODEX_HOME — and therefore the config.toml / provider — the CLI starts on.
 */
export function codexLaunchCatalogEnv(input: {
  base: NodeJS.ProcessEnv;
  botEnv: NodeJS.ProcessEnv;
  isolatedCodexHome?: string;
  instanceBinding?: SessionCliInstanceBindingV1;
  frozenCodexHome?: string;
}): NodeJS.ProcessEnv {
  const env = buildEffectiveChildEnv({ base: input.base, botEnv: input.botEnv });
  if (input.isolatedCodexHome) env.CODEX_HOME = input.isolatedCodexHome;
  // Re-resolve through the same gate so an embedded CR/LF in a corrupted frozen
  // dir can never be written straight into CODEX_HOME here.
  const safeFrozenHome = input.frozenCodexHome
    ? resolveSessionFrozenCodexHome({ cliConfigDir: input.frozenCodexHome })
    : undefined;
  applyCodexInstanceEnv(
    env,
    input.instanceBinding,
    safeFrozenHome ? { cliConfigDir: safeFrozenHome } : undefined,
  );
  if (safeFrozenHome && (!input.instanceBinding || input.instanceBinding.source === 'legacy')) {
    env.CODEX_HOME = safeFrozenHome;
  }
  return env;
}
