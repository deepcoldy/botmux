import type { BotConfig } from '../bot-registry.js';
import { normalizeCliRuntimeConfig, type CliRuntimeConfig } from '../adapters/cli/runtime.js';
import { resolveCliSelection, selectionKeyForBot } from '../setup/cli-selection.js';
import { botOneShotProbeEnv } from '../core/session-env-resolve.js';
import { checkCliAvailabilityAsync, type CliAvailabilityProbe } from '../setup/cli-availability.js';
import { normalizeLauncherCommand, supportsLocalLauncher } from '../core/cli-launcher-command.js';
import { antigravityTransport } from '../services/antigravity-transport.js';
import { doubaoTransport } from '../services/doubao-transport.js';
import { codexConfigIdentity } from '../services/codex-service-tier-catalog.js';

export class AgentSaveProbeError extends Error {
  constructor(readonly code: string) { super(code); }
}

export interface AgentSaveProbePlan {
  selection: ReturnType<typeof resolveCliSelection>;
  runtime?: CliRuntimeConfig;
  legacyPath?: string;
  env: NodeJS.ProcessEnv;
  fingerprint: string;
  dshTui: boolean;
}

export function resolveAgentSaveSelection(
  entry: BotConfig, key: string,
  body: { cliRuntime?: unknown; replaceCliSelection?: unknown; wrapperCli?: unknown },
): ReturnType<typeof resolveCliSelection> {
  const changed = body.replaceCliSelection === true
    || key !== selectionKeyForBot(entry.cliId, entry.wrapperCli, entry.cliLaunchMode);
  const requested = resolveCliSelection(key);
  const selection = !changed && !Object.hasOwn(body, 'cliRuntime')
    ? { cliId: requested.cliId, wrapperCli: entry.wrapperCli, cliLaunchMode: entry.cliLaunchMode }
    : requested;
  if (Object.hasOwn(body, 'wrapperCli')) {
    let wrapperCli: string | undefined;
    try { wrapperCli = normalizeLauncherCommand(body.wrapperCli); }
    catch { throw new AgentSaveProbeError('invalid_wrapper_cli'); }
    const transport = selection.cliId === 'antigravity' ? antigravityTransport(entry.env) : 'terminal';
    const dbTransport = selection.cliId === 'doubao' ? doubaoTransport(entry.env) : 'terminal';
    if (wrapperCli && !supportsLocalLauncher(selection.cliId, transport, dbTransport)) throw new AgentSaveProbeError('wrapper_cli_unsupported');
    if (wrapperCli && selection.cliLaunchMode) throw new AgentSaveProbeError('wrapper_launch_mode_conflict');
    return { ...selection, wrapperCli };
  }
  return selection;
}

/** Derive exactly the launch shape preserved by same-Agent legacy saves.
 * Re-evaluate against the locked disk entry before accepting a preflight. */
export function agentSaveProbePlan(
  entry: BotConfig, key: string, body: { cliRuntime?: unknown; replaceCliSelection?: unknown; wrapperCli?: unknown; dshRuntime?: unknown; reasoningEffort?: unknown; modelBackendVariant?: unknown; traexAutoModel?: unknown; serviceTier?: unknown },
  baseEnv: NodeJS.ProcessEnv,
): AgentSaveProbePlan {
  const runtimePresent = Object.prototype.hasOwnProperty.call(body, 'cliRuntime');
  const changed = body.replaceCliSelection === true
    || key !== selectionKeyForBot(entry.cliId, entry.wrapperCli, entry.cliLaunchMode);
  const selection = resolveAgentSaveSelection(entry, key, body);
  if (runtimePresent && body.cliRuntime !== null) {
    if (selection.cliId !== 'codex') throw new AgentSaveProbeError('runtime_requires_codex');
    if (selection.wrapperCli) throw new AgentSaveProbeError('runtime_wrapper_conflict');
    if (selection.cliLaunchMode) throw new AgentSaveProbeError('runtime_launch_mode_conflict');
  }
  const runtime = runtimePresent
    ? body.cliRuntime === null ? undefined : normalizeCliRuntimeConfig(body.cliRuntime, 'cliRuntime')
    : changed ? undefined : entry.cliRuntime;
  const legacyPath = runtimePresent || changed || runtime ? undefined : entry.cliPathOverride;
  const probe = botOneShotProbeEnv(baseEnv, entry);
  const dshRuntime = Object.prototype.hasOwnProperty.call(body, 'dshRuntime') ? body.dshRuntime : entry.dshRuntime;
  const dshTui = selection.cliId === 'dsh' && dshRuntime === 'tui';
  return {
    selection, runtime, legacyPath, env: probe.env, dshTui,
    fingerprint: JSON.stringify([selection.cliId, selection.wrapperCli ?? '', selection.cliLaunchMode ?? '',
      runtime?.executable ?? legacyPath ?? '', probe.fingerprint, dshTui,
      // A newer save/human edit must not be hidden by explicit requested values.
      entry.cliId, entry.wrapperCli ?? '', entry.cliLaunchMode ?? '', entry.cliRuntime ?? null, entry.cliPathOverride ?? '', entry.env?.AGY_BOTMUX_TRANSPORT ?? '', entry.env?.DOUBAO_BOTMUX_TRANSPORT ?? '',
      selection.cliId === 'codex' ? codexConfigIdentity(probe.env) : '',
      ...['reasoningEffort', 'modelBackendVariant', 'traexAutoModel', 'serviceTier'].map(field =>
        Object.prototype.hasOwnProperty.call(body, field) ? (body as Record<string, unknown>)[field] : (entry as unknown as Record<string, unknown>)[field])]),
  };
}

export async function probeAgentSaveAvailability(plan: AgentSaveProbePlan): Promise<{
  availability: CliAvailabilityProbe; dshTuiAvailability?: CliAvailabilityProbe;
}> {
  const opts = { env: plan.env, timeoutMs: 1_000, shellFallback: true };
  const [availability, dshTuiAvailability] = await Promise.all([
    checkCliAvailabilityAsync({ ...plan.selection, cliPathOverride: plan.runtime?.executable ?? plan.legacyPath }, opts),
    plan.dshTui ? checkCliAvailabilityAsync({ cliId: 'dsh-tui' }, opts) : undefined,
  ]);
  return { availability, dshTuiAvailability };
}
