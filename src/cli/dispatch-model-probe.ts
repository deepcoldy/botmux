import type { BotConfig } from '../bot-registry.js';
import type { CliAdapter } from '../adapters/cli/types.js';
import { CLAUDE_STATIC_FALLBACK_MARKER } from '../adapters/cli/claude-model-catalog.js';
import type { DispatchModelProbeOutcome } from '../core/dispatch-launch-spec.js';
import { modelCatalogProbeContext } from '../dashboard/model-catalog-request.js';
import { detectModelCatalog, type ModelCatalog } from '../services/model-catalog.js';
import { selectionKeyForBot } from '../setup/cli-selection.js';

/** These values belong to the CALLER's CLI session, not the dispatch target. */
const CLAUDE_CALLER_IDENTITY_ENV = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CONFIG_DIR',
] as const;

/**
 * Structured caller-side dispatch model probe that keeps actively skipped
 * probes (credential isolation, wrapper launcher, redirected root) distinct
 * from offline static fallbacks and runtime probe failures.
 */
export function createDispatchModelProbe(input: {
  target: BotConfig;
  callerEnv: NodeJS.ProcessEnv;
  adapter: CliAdapter;
  catalog?: ModelCatalog;
}): () => Promise<DispatchModelProbeOutcome> {
  const { target, callerEnv, adapter } = input;
  const isClaude = target.cliId === 'claude-code';
  // Claude gateways own their model set; the native detector must never run.
  if (isClaude && target.wrapperCli) {
    return async () => ({ status: 'unprobed', reason: 'claude_wrapper' });
  }

  let baseEnv = callerEnv;
  if (isClaude) {
    baseEnv = { ...callerEnv };
    for (const key of CLAUDE_CALLER_IDENTITY_ENV) delete baseEnv[key];
  }
  const key = selectionKeyForBot(target.cliId, target.wrapperCli, target.cliLaunchMode);
  const probe = modelCatalogProbeContext(key, target, baseEnv);
  if (!probe.canProbe) {
    return async () => ({ status: 'unprobed', reason: 'probe_disabled' });
  }

  if (isClaude) {
    const hasExplicitRoot = Boolean(probe.configDir?.trim());
    const overlay = probe.probeSettingsEnv ?? {};
    const token = (overlay.ANTHROPIC_AUTH_TOKEN ?? overlay.ANTHROPIC_API_KEY)?.trim();
    const hasTrustedEndpoint = Boolean(overlay.ANTHROPIC_BASE_URL?.trim() && token);
    if (!hasExplicitRoot && !hasTrustedEndpoint) {
      return async () => ({ status: 'unprobed', reason: 'claude_credential_isolation' });
    }
    return async () => {
      try {
        const models = await adapter.detectModels?.({
          env: probe.probeEnv,
          settingsEnv: overlay,
          allowImplicitConfigRoot: hasExplicitRoot,
        });
        if (!models) return { status: 'failed' };
        if ((models as unknown as Record<string, unknown>)[CLAUDE_STATIC_FALLBACK_MARKER] === true) {
          return { status: 'static_fallback' };
        }
        return { status: 'live', models };
      } catch (error) {
        return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
      }
    };
  }

  // Route non-Claude adapters through the shared cached model catalog so
  // dispatch benefits from TTL caching, in-flight deduplication, config-file
  // identity rotation checks, and static-fallback non-poisoning. Degraded
  // offline static fallbacks stay explicitly classified as `static_fallback`
  // so callers fail closed instead of confusing them with `unprobed`.
  const detect = input.catalog
    ? input.catalog.detectModelCatalog
    : detectModelCatalog;
  return async () => {
    try {
      const detected = await detect(key, {
        runtimeContext: probe.runtimeContext,
        probeEnv: probe.probeEnv,
        probeSettingsEnv: probe.probeSettingsEnv,
        probeConfigDir: probe.configDir,
        runtimeExecutable: probe.runtimeExecutable,
        adapterFactory: () => adapter,
      });
      if (!detected) return { status: 'failed' };
      if (detected.staticFallback) return { status: 'static_fallback' };
      return { status: 'live', models: detected.models };
    } catch (error) {
      return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
  };
}

/**
 * Legacy array-or-null projection over {@link createDispatchModelProbe}.
 * Returns confirmed live model slugs or `null` whenever a live catalog is not
 * available (unprobed, static fallback, or failure).
 */
export function createDispatchModelDetector(input: {
  target: BotConfig;
  callerEnv: NodeJS.ProcessEnv;
  adapter: CliAdapter;
  catalog?: ModelCatalog;
}): () => Promise<readonly string[] | null> {
  const probe = createDispatchModelProbe(input);
  return async () => {
    const outcome = await probe();
    return outcome.status === 'live' ? outcome.models : null;
  };
}
