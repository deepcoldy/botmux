import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { promisify } from 'node:util';
import type { DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';
import { isTtadkWrapper, ttadkAcceptsModel, wrapperIdentityTokens } from '../setup/cli-selection.js';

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
export async function detectTtadkModels(tool: string, env?: NodeJS.ProcessEnv): Promise<TtadkDetectedCatalog | null> {
  try {
    const { stdout } = await promisify(execFile)('ttadk', ['models', '-t', tool, '-f', 'json'], {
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

export function resetTtadkDefaultModelSupportCache(): void {
  defaultModelSupportCache.clear();
  defaultModelSupportInFlight.clear();
}
