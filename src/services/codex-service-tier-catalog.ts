import { execFile, spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseDebugModelCapabilitiesJson, type DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';
import { parseWrapperCli, selectionKeyForBot } from '../setup/cli-selection.js';
import type { CodexServiceTier } from './codex-service-tier.js';
import { loadTtadkCodexReasoningCatalog, ttadkToolForWrapper } from './ttadk-model-catalog.js';
import { locateExecutable } from '../utils/executable.js';

export type CodexServiceTierCheck =
  | { ok: true }
  | { ok: false; error: 'model_required' | 'catalog_unavailable' | 'not_supported_by_model' };

export const CODEX_SERVICE_TIER_CATALOG_TTL_MS = 10 * 60 * 1000;

const catalogCache = new Map<string, { at: number; catalog: readonly DebugModelCapabilities[] }>();
// These per-session routing values cannot select a model provider. Keep other
// environment differences in the cache key so custom runtimes fail closed
// instead of sharing a capability result across contexts.
const CACHE_IRRELEVANT_ENV = new Set([
  'BOTMUX_SESSION_ID',
  'BOTMUX_CHAT_ID',
  'BOTMUX_CHAT_TYPE',
  'BOTMUX_LARK_APP_ID',
  'BOTMUX_ROOT_MESSAGE_ID',
  'BOTMUX_SESSION_SCOPE',
  '__OWNER_OPEN_ID',
  'SESSION_DATA_DIR',
]);

export function catalogExecutableIdentity(cliBin: string): string {
  try {
    const canonicalPath = realpathSync(cliBin);
    const stat = statSync(canonicalPath);
    return `${canonicalPath}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    // Preserve fail-soft behavior for mocked or temporarily unavailable paths;
    // execFile below remains the authority on whether the probe can run.
    return cliBin;
  }
}

/**
 * Identity of the Codex config the catalogue is read under. `codex debug models`
 * follows CODEX_HOME/config.toml (provider, `model_catalog_json`), so an edit
 * there must not be answered from a catalogue cached before it.
 */
export function codexConfigIdentity(env: NodeJS.ProcessEnv): string {
  const home = env.CODEX_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.codex');
  try {
    const stat = statSync(join(home, 'config.toml'));
    return `${home}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${home}:absent`;
  }
}

function cacheKey(cliBin: string, env: NodeJS.ProcessEnv): string {
  const stableEnv = Object.keys(env)
    .filter(key => !CACHE_IRRELEVANT_ENV.has(key))
    .sort()
    .map(key => `${key}=${env[key] ?? ''}`)
    .join('\n');
  return `${catalogExecutableIdentity(cliBin)}\0${codexConfigIdentity(env)}\0${stableEnv}`;
}

export function clearCodexServiceTierCatalogCache(): void {
  catalogCache.clear();
}

/** A launcher can fork or ignore TERM; settle at the deadline without waiting for its pipes. */
function runLauncherCatalog(bin: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise(resolve => {
    const child = spawn(bin, args, { env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let output = '', settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* already exited */ }
      child.stdout?.destroy(); child.stderr?.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 8_000);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', data => {
      output += data;
      if (Buffer.byteLength(output) > 16 * 1024 * 1024) finish(null);
    });
    child.stderr?.resume();
    child.on('error', () => finish(null));
    child.on('close', code => finish(code === 0 ? output : null));
  });
}

export async function loadCodexServiceTierCatalog(
  input: { cliBin: string; env?: NodeJS.ProcessEnv; wrapperCli?: string; model?: string },
): Promise<readonly DebugModelCapabilities[] | null> {
  const env = input.wrapperCli ? { ...(input.env ?? process.env) } : input.env ?? process.env;
  try {
    let bin = input.cliBin, args = ['debug', 'models'];
    if (input.wrapperCli) {
      const { parseWrapperCli, buildWrappedLaunch, wrapperLaunchEnv, isTtadkWrapper } = await import('../setup/cli-selection.js');
      const command = parseWrapperCli(input.wrapperCli)[0];
      if (!command) return null;
      let resolved = locateExecutable(command, env);
      if (!resolved) {
        const { resolveCommandAsync } = await import('../adapters/cli/registry.js');
        const result = await resolveCommandAsync(command, { env, timeoutMs: 250 });
        resolved = result.inconclusive ? null : locateExecutable(result.resolved, env);
      }
      if (!resolved) return null;
      const { detectTtadkSupportsDefaultModel } = await import('./ttadk-model-catalog.js');
      const ttadkUseDefaultModelFlag = isTtadkWrapper(input.wrapperCli) && !(input.model ?? '').trim()
        ? await detectTtadkSupportsDefaultModel(resolved!, env)
        : false;
      const launch = buildWrappedLaunch(input.wrapperCli,
        [...(input.model && !isTtadkWrapper(input.wrapperCli) ? ['--model', input.model] : []), 'debug', 'models'],
        () => resolved!, { ttadkModel: input.model, ttadkUseDefaultModelFlag });
      bin = launch.bin; args = launch.args;
      Object.assign(env, wrapperLaunchEnv(input.wrapperCli));
    }
    const key = `${cacheKey(bin, env)}\0${JSON.stringify(args)}`;
    const cached = catalogCache.get(key);
    if (cached && Date.now() - cached.at < CODEX_SERVICE_TIER_CATALOG_TTL_MS) return cached.catalog;
    catalogCache.delete(key);
    const stdout = input.wrapperCli
      ? await runLauncherCatalog(bin, args, env)
      : (await promisify(execFile)(bin, args, { env, timeout: 8_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true })).stdout;
    if (stdout === null) return null;
    let catalog = parseDebugModelCapabilitiesJson(stdout);
    // Launchers may print a status banner before the CLI's complete JSON body.
    if (!catalog.length && input.wrapperCli) {
      for (const match of String(stdout).matchAll(/^\s*\{/gm)) {
        catalog = parseDebugModelCapabilitiesJson(String(stdout).slice(match.index));
        if (catalog.length) break;
      }
    }
    if (catalog.length === 0) return null;
    catalogCache.set(key, { at: Date.now(), catalog });
    return catalog;
  } catch {
    return null;
  }
}

export function checkCodexServiceTierSupport(
  catalog: readonly DebugModelCapabilities[] | null,
  model: string | undefined,
  serviceTier: CodexServiceTier,
): CodexServiceTierCheck {
  if (serviceTier === 'default') return { ok: true };
  const modelName = model?.trim().toLowerCase();
  if (!modelName) return { ok: false, error: 'model_required' };
  if (!catalog) return { ok: false, error: 'catalog_unavailable' };
  return catalog.some(item => item.slug.toLowerCase() === modelName && item.serviceTiers.includes(serviceTier))
    ? { ok: true }
    : { ok: false, error: 'not_supported_by_model' };
}

export async function validateCodexServiceTier(input: {
  cliBin: string;
  env?: NodeJS.ProcessEnv;
  model?: string;
  serviceTier?: CodexServiceTier;
  wrapperCli?: string;
}): Promise<CodexServiceTierCheck> {
  if (!input.serviceTier || input.serviceTier === 'default') return { ok: true };
  const catalog = await loadCodexServiceTierCatalog(input);
  return checkCodexServiceTierSupport(catalog, input.model, input.serviceTier);
}

/**
 * Select the live catalogue loader for the worker's Codex launch-time reasoning
 * effort gate. TTADK Codex loads the same `ttadk models -t codex -f json`
 * catalogue that Dashboard advertises and save preflight validates against;
 * profiles, remote backends and other registered gateways retain null.
 */
export function createCodexLaunchReasoningCatalogLoader(input: {
  cliId: string;
  cliBin: string;
  env: NodeJS.ProcessEnv;
  wrapperCli?: string;
  model?: string;
  codexProfile?: string;
  remoteBackend?: boolean;
  resolveWrapperBin?: (bin: string, env: NodeJS.ProcessEnv) => string | null | undefined;
}): (() => Promise<readonly DebugModelCapabilities[] | null>) | null {
  if (input.codexProfile || input.remoteBackend) return null;
  const ttadkTool = ttadkToolForWrapper(input.wrapperCli);
  if (ttadkTool && input.wrapperCli) {
    const token = parseWrapperCli(input.wrapperCli)[0] ?? 'ttadk';
    const bin = input.resolveWrapperBin?.(token, input.env) ?? locateExecutable(token, input.env) ?? token;
    return () => loadTtadkCodexReasoningCatalog({ wrapperCli: input.wrapperCli, env: input.env, bin });
  }
  const customWrapper = Boolean(input.wrapperCli && selectionKeyForBot(input.cliId, input.wrapperCli) === input.cliId);
  if (input.wrapperCli && !customWrapper) return null;
  return () => loadCodexServiceTierCatalog({
    cliBin: input.cliBin,
    env: input.env,
    ...(customWrapper ? { wrapperCli: input.wrapperCli, model: input.model } : {}),
  });
}
