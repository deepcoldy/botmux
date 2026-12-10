import { execFile, execFileSync } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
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
    const executable = bin.trim() || 'ttadk';
    const { stdout } = await promisify(execFile)(executable, ['models', '-t', tool, '-f', 'json'], {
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

/**
 * Load the TTADK gateway's per-model reasoning capability list for save
 * preflight and worker launch validation, matching what Dashboard advertises.
 */
export async function loadTtadkCodexReasoningCatalog(input: {
  wrapperCli: string | undefined;
  env?: NodeJS.ProcessEnv;
  bin?: string;
  detector?: (tool: string, env?: NodeJS.ProcessEnv, bin?: string) => Promise<TtadkDetectedCatalog | null>;
}): Promise<readonly DebugModelCapabilities[] | null> {
  const tool = ttadkToolForWrapper(input.wrapperCli);
  if (!tool) return null;
  const catalog = await (input.detector ?? detectTtadkModels)(tool, input.env, input.bin);
  return catalog?.modelCapabilities?.length ? catalog.modelCapabilities : null;
}

export function parseTtadkCodeHelpSupportsDefaultModel(stdout: string): boolean {
  // 后向边界排除同前缀的其它选项（如 --default-model-extra）；`\b` 在字母与
  // `-` 之间也成立，会把这种前缀选项误判成目标开关。
  return /(?:^|[\s,])--default-model(?![\w-])/m.test(stdout);
}

const defaultModelSupportCache = new Map<string, boolean>();
const defaultModelSupportInFlight = new Map<string, Promise<boolean>>();

function resolveExecutableForIdentity(bin: string, env?: NodeJS.ProcessEnv): string {
  if (bin.includes('/') || bin.includes('\\')) return bin;
  const pathValue = env?.PATH ?? process.env.PATH ?? '';
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* try next PATH entry */ }
  }
  return bin;
}

function ttadkBinaryIdentity(bin: string, env?: NodeJS.ProcessEnv): string {
  const candidate = resolveExecutableForIdentity(bin, env);
  try {
    const resolved = realpathSync(candidate);
    const stat = statSync(resolved);
    return `${resolved}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${bin}\0${env?.PATH ?? ''}`;
  }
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
  const executable = bin.trim() || 'ttadk';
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

/**
 * Synchronous counterpart of {@link detectTtadkSupportsDefaultModel} sharing
 * the same per-binary cache, for synchronous resume command builders (closed
 * session cards and local terminal openers).
 */
export function detectTtadkSupportsDefaultModelSync(
  bin = 'ttadk',
  env?: NodeJS.ProcessEnv,
  runner?: (executable: string, args: readonly string[], env?: NodeJS.ProcessEnv) => string,
): boolean {
  const executable = bin.trim() || 'ttadk';
  const cacheKey = ttadkBinaryIdentity(executable, env);
  const cached = defaultModelSupportCache.get(cacheKey);
  if (cached !== undefined) return cached;
  try {
    const stdout = runner
      ? runner(executable, ['code', '--help'], env)
      : execFileSync(executable, ['code', '--help'], {
          ...(env ? { env } : {}),
          encoding: 'utf8',
          timeout: 5_000,
          maxBuffer: 512 * 1024,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
    const supported = parseTtadkCodeHelpSupportsDefaultModel(stdout);
    defaultModelSupportCache.set(cacheKey, supported);
    return supported;
  } catch {
    return false;
  }
}

/**
 * Resolve whether a synchronous TTADK launch/resume surface should emit
 * `--default-model`: only when the wrapper is a model-accepting TTADK command,
 * no explicit model is configured, and the target binary advertises the flag.
 */
export function ttadkSupportsDefaultModelForWrapperSync(
  wrapperCli: string | undefined,
  model: string | undefined,
  env?: NodeJS.ProcessEnv,
): boolean {
  if (!wrapperCli || !isTtadkWrapper(wrapperCli) || !ttadkAcceptsModel(wrapperCli) || (model ?? '').trim()) {
    return false;
  }
  const bin = parseWrapperCli(wrapperCli)[0] ?? 'ttadk';
  return detectTtadkSupportsDefaultModelSync(bin, env);
}

export function resetTtadkDefaultModelSupportCache(): void {
  defaultModelSupportCache.clear();
  defaultModelSupportInFlight.clear();
}
