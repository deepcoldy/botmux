import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import { locateExecutable } from '../utils/executable.js';
import type { DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';
import { isTtadkWrapper, parseWrapperCli, ttadkAcceptsModel, wrapperIdentityTokens } from '../setup/cli-selection.js';

export interface TtadkDetectedCatalog {
  readonly models: readonly string[];
  readonly defaultModel?: string;
  readonly modelCapabilities?: readonly DebugModelCapabilities[];
}

export function ttadkToolForWrapper(wrapperCli: string | undefined): string | null {
  if (!isTtadkWrapper(wrapperCli) || !ttadkAcceptsModel(wrapperCli)) return null;
  return wrapperIdentityTokens(wrapperCli)[1] ?? null;
}

export function parseTtadkModelsJson(stdout: string): TtadkDetectedCatalog | null {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const { models: entries, defaultModel: configuredDefault } = payload as Record<string, unknown>;
  if (!Array.isArray(entries)) return null;

  const seen = new Set<string>();
  const modelCapabilities: DebugModelCapabilities[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const { id, displayName: name, supportedReasoningLevels } = entry as Record<string, unknown>;
    const slug = typeof id === 'string' ? id.trim() : '';
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    const displayName = typeof name === 'string' ? name.trim() : '';
    const reasoningEfforts = Array.isArray(supportedReasoningLevels)
      ? [...new Set(supportedReasoningLevels.flatMap(level =>
          typeof level === 'string' && level.trim() ? [level.trim()] : [],
        ))]
      : undefined;
    modelCapabilities.push({
      slug,
      ...(displayName && displayName !== slug ? { displayName } : {}),
      serviceTiers: [],
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
    });
  }
  if (seen.size === 0) return null;

  const models = [...seen];
  const explicitDefault = typeof configuredDefault === 'string' ? configuredDefault.trim() : '';
  const defaultModel = seen.has(explicitDefault) ? explicitDefault : models[0];
  return { models, defaultModel, modelCapabilities };
}

/** Query the gateway's authenticated, tool-specific catalog. */
export async function detectTtadkModels(
  tool: string,
  env?: NodeJS.ProcessEnv,
  bin = 'ttadk',
): Promise<TtadkDetectedCatalog | null> {
  try {
    const { stdout } = await promisify(execFile)(bin, ['models', '-t', tool, '-f', 'json'], {
      ...(env ? { env } : {}),
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return parseTtadkModelsJson(stdout);
  } catch {
    return null;
  }
}

/** Shared TTADK Codex catalogue loader retained for the launch-loader factory. */
export async function loadTtadkCodexReasoningCatalog(input: {
  wrapperCli: string | undefined;
  env?: NodeJS.ProcessEnv;
  bin?: string;
  detector?: (tool: string, env?: NodeJS.ProcessEnv, bin?: string) => Promise<TtadkDetectedCatalog | null>;
}): Promise<readonly DebugModelCapabilities[] | null> {
  if (ttadkToolForWrapper(input.wrapperCli) !== 'codex') return null;
  const catalog = await (input.detector ?? detectTtadkModels)('codex', input.env, input.bin ?? 'ttadk');
  return catalog?.modelCapabilities?.length ? catalog.modelCapabilities : null;
}

/** Codex reasoning validation for the exact TTADK wrapper/environment used by
 * Dashboard save preflight and worker launch. Other gateways return null. */
export async function detectTtadkCodexCapabilities(
  wrapperCli: string | undefined,
  env?: NodeJS.ProcessEnv,
  detector: (
    tool: string,
    env?: NodeJS.ProcessEnv,
    bin?: string,
  ) => Promise<TtadkDetectedCatalog | null> = detectTtadkModels,
): Promise<readonly DebugModelCapabilities[] | null> {
  const bin = wrapperCli ? parseWrapperCli(wrapperCli)[0] : undefined;
  return loadTtadkCodexReasoningCatalog({ wrapperCli, env, bin, detector });
}

export function parseTtadkCodeHelpSupportsDefaultModel(stdout: string): boolean {
  // 后向边界排除同前缀的其它选项（如 --default-model-extra）；`\b` 在字母与
  // `-` 之间也成立，会把这种前缀选项误判成目标开关。
  return /(?:^|[\s,])--default-model(?![\w-])/m.test(stdout);
}

const defaultModelSupportCache = new Map<string, boolean>();
const defaultModelSupportInFlight = new Map<string, Promise<boolean>>();

function ttadkBinaryIdentity(bin: string, env?: NodeJS.ProcessEnv): string {
  try {
    const resolved = realpathSync(bin);
    const stat = statSync(resolved);
    return `${resolved}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${bin}\0${env?.PATH ?? ''}`;
  }
}

function resolveTtadkExecutable(bin: string, env?: NodeJS.ProcessEnv): string {
  const executable = bin.trim() || 'ttadk';
  // realpathSync('ttadk') resolves against cwd, not PATH. Resolve bare command
  // names first so cache identity follows the actual binary and its replacement.
  if (executable.includes('/') || executable.includes('\\')) return executable;
  return locateExecutable(executable, env) ?? executable;
}

/**
 * Offline, fail-soft check for whether the host `ttadk` binary accepts
 * `--default-model` (added alongside `models -f json` `defaultModel`).
 * Cached per binary fingerprint so worker launches pay this check at most once.
 */
export async function detectTtadkSupportsDefaultModel(
  bin = 'ttadk',
  env?: NodeJS.ProcessEnv,
  runner?: (executable: string, args: readonly string[], env?: NodeJS.ProcessEnv) => Promise<string>,
): Promise<boolean> {
  const executable = resolveTtadkExecutable(bin, env);
  const cacheKey = ttadkBinaryIdentity(executable, env);
  const cached = defaultModelSupportCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const pending = defaultModelSupportInFlight.get(cacheKey);
  if (pending) return pending;

  const probe = (async () => {
    try {
      const stdout = runner
        ? await runner(executable, ['code', '--help'], env)
        : (await promisify(execFile)(executable, ['code', '--help'], {
            ...(env ? { env } : {}),
            timeout: 5_000,
            maxBuffer: 512 * 1024,
            windowsHide: true,
          })).stdout;
      const supported = parseTtadkCodeHelpSupportsDefaultModel(stdout);
      defaultModelSupportCache.set(cacheKey, supported);
      return supported;
    } catch {
      return false;
    } finally {
      defaultModelSupportInFlight.delete(cacheKey);
    }
  })();
  defaultModelSupportInFlight.set(cacheKey, probe);
  return probe;
}

/** Environment for an offline help parse: executable resolution only, never
 * gateway credentials or other Bot/host secrets. */
function ttadkHelpProbeEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const out: NodeJS.ProcessEnv = {};
  const path = source.PATH ?? (source as NodeJS.ProcessEnv & { Path?: string }).Path;
  if (path !== undefined) out.PATH = path;
  for (const key of ['PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR']) {
    const actual = Object.keys(source).find(candidate => candidate.toUpperCase() === key);
    if (actual && source[actual] !== undefined) out[actual] = source[actual];
  }
  return out;
}

/** Synchronous cache-only read of the model-less TTADK `--default-model`
 * decision: returns `false` when no probe is needed, the cached boolean when
 * this binary was already probed, or `undefined` when an async probe is required. */
export function cachedTtadkDefaultModelFlag(
  wrapperCli: string | undefined,
  model: string | undefined,
  env?: NodeJS.ProcessEnv,
): boolean | undefined {
  if (!ttadkAcceptsModel(wrapperCli) || (model ?? '').trim()) return false;
  const bin = wrapperCli ? parseWrapperCli(wrapperCli)[0] : undefined;
  const probeEnv = ttadkHelpProbeEnv(env);
  const executable = resolveTtadkExecutable(bin || 'ttadk', probeEnv);
  return defaultModelSupportCache.get(ttadkBinaryIdentity(executable, probeEnv));
}

/** Resolve the model-less launch/resume decision without blocking the event
 * loop. Explicit models and subcommands without managed models never probe. */
export async function probeTtadkDefaultModelFlag(
  wrapperCli: string | undefined,
  model: string | undefined,
  env?: NodeJS.ProcessEnv,
  probe: typeof detectTtadkSupportsDefaultModel = detectTtadkSupportsDefaultModel,
): Promise<boolean> {
  try {
    if (!ttadkAcceptsModel(wrapperCli) || (model ?? '').trim()) return false;
    const bin = wrapperCli ? parseWrapperCli(wrapperCli)[0] : undefined;
    return await probe(bin || 'ttadk', ttadkHelpProbeEnv(env));
  } catch {
    return false;
  }
}

export function resetTtadkDefaultModelSupportCache(): void {
  defaultModelSupportCache.clear();
  defaultModelSupportInFlight.clear();
}
