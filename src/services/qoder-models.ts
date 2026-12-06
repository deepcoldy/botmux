import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';

export * from './qoder-model-catalog.js';
import {
  BUILTIN_BY_ID_LOWER,
  QODER_BUILTIN_MODELS,
  extractCustomProviderModels,
  isRecord,
  nonEmptyString,
  normalizeEffortList,
  resolveQoderModelId,
  validModelEntries,
  type BuildQoderModelCapabilitiesOptions,
  type QoderAcpModelInfo,
} from './qoder-model-catalog.js';

const MAX_SETTINGS_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;

function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

function expandHomeDir(pathValue: string, env: NodeJS.ProcessEnv = process.env): string {
  if (pathValue === '~') return resolveHome(env);
  if (pathValue.startsWith('~/')) return resolve(resolveHome(env), pathValue.slice(2));
  return resolve(pathValue);
}

/** Resolve Qoder CLI's user-level config root (`QODER_CONFIG_DIR` or `~/.qoder`),
 *  treating blank env values as unset so they never resolve to cwd. */
export function qoderConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.QODER_CONFIG_DIR?.trim();
  if (configured) {
    return expandHomeDir(configured, env);
  }
  return join(resolveHome(env), '.qoder');
}

/** Safely read `<configDir>/settings.json` with `O_NOFOLLOW` + regular-file + bounded-read checks. */
function readQoderSettingsJson(configDir: string): Record<string, unknown> | null {
  const settingsPath = join(configDir, 'settings.json');
  const flags = fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW ?? 0)
    | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(settingsPath, flags);
  } catch {
    return null;
  }
  let raw: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return null;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (true) {
      const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
      const bytesRead = readSync(fd, buf, 0, READ_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_SETTINGS_BYTES) return null;
      chunks.push(bytesRead === READ_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
    }
    raw = Buffer.concat(chunks, totalBytes).toString('utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Safely read `<configDir>/settings.json` `model.name` using `O_NOFOLLOW`.
 * Defaults to `qoderConfigDir()` (`QODER_CONFIG_DIR` or `~/.qoder`) when
 * `configDir` is omitted. Returns `undefined` on any missing/malformed/symlink
 * file.
 */
export function readQoderConfiguredDefaultModel(configDir?: string): string | undefined {
  const rawDir = configDir !== undefined ? configDir.trim() : undefined;
  const dir = rawDir !== undefined
    ? (rawDir ? expandHomeDir(rawDir) : '')
    : qoderConfigDir();
  if (!dir) return undefined;
  const settings = readQoderSettingsJson(dir);
  if (!settings || !isRecord(settings.model)) return undefined;
  return nonEmptyString(settings.model.name);
}

/**
 * Build BotMux `DebugModelCapabilities[]` entries for Qoder models by combining:
 * 1. Live ACP `dynamicModels` (or static `QODER_BUILTIN_MODELS` fallback),
 * 2. Optional custom BYOK / configured default models from `<configDir>/settings.json`,
 * 3. Per-model dynamic `effortByModel` (preferred) or empirically verified static efforts.
 */
export function buildQoderModelCapabilities(
  options?: BuildQoderModelCapabilitiesOptions,
): DebugModelCapabilities[] {
  const dynamic = validModelEntries(options?.dynamicModels);
  const baseModels: QoderAcpModelInfo[] = dynamic.length > 0
    ? [...dynamic]
    : [...QODER_BUILTIN_MODELS];

  const orderedSlugs: string[] = [];
  const seenSlugs = new Set<string>();
  const addSlug = (rawSlug: string): void => {
    const slug = rawSlug.trim();
    const key = slug.toLowerCase();
    if (!slug || seenSlugs.has(key)) return;
    seenSlugs.add(key);
    orderedSlugs.push(slug);
  };

  for (const model of baseModels) {
    addSlug(model.modelId);
  }

  const customModels: QoderAcpModelInfo[] = [];
  let configuredDefault: string | undefined;
  const explicitConfigDir = options?.configDir?.trim();
  if (explicitConfigDir) {
    const settings = readQoderSettingsJson(expandHomeDir(explicitConfigDir));
    if (settings) {
      customModels.push(...extractCustomProviderModels(settings));
      configuredDefault = isRecord(settings.model) ? nonEmptyString(settings.model.name) : undefined;
    }
  }

  const knownModels = customModels.length > 0 ? [...dynamic, ...customModels] : dynamic;
  for (const customModel of customModels) {
    addSlug(resolveQoderModelId(customModel.modelId, knownModels));
  }
  if (configuredDefault) {
    addSlug(resolveQoderModelId(configuredDefault, knownModels));
  }

  // Normalize effortByModel and defaultEffortByModel keys to canonical lowercase slugs.
  const dynamicEfforts = new Map<string, string[]>();
  if (options?.effortByModel) {
    for (const [key, levels] of options.effortByModel.entries()) {
      const resolved = resolveQoderModelId(key, knownModels);
      if (!resolved) continue;
      dynamicEfforts.set(resolved.toLowerCase(), normalizeEffortList(levels));
    }
  }

  const dynamicDefaults = new Map<string, string>();
  if (options?.defaultEffortByModel) {
    for (const [key, level] of options.defaultEffortByModel.entries()) {
      const resolved = resolveQoderModelId(key, knownModels);
      const normalizedLevel = nonEmptyString(level)?.toLowerCase();
      if (!resolved || !normalizedLevel) continue;
      dynamicDefaults.set(resolved.toLowerCase(), normalizedLevel);
    }
  }

  return orderedSlugs.map((slug): DebugModelCapabilities => {
    const key = slug.toLowerCase();
    const builtin = BUILTIN_BY_ID_LOWER.get(key);

    let reasoningEfforts: string[] | undefined;
    if (dynamicEfforts.has(key)) {
      const observed = dynamicEfforts.get(key)!;
      if (observed.length > 0) reasoningEfforts = observed;
    } else if (builtin?.verifiedReasoningEfforts && builtin.verifiedReasoningEfforts.length > 0) {
      reasoningEfforts = [...builtin.verifiedReasoningEfforts];
    }

    let defaultReasoningEffort: string | undefined;
    const observedDefault = dynamicDefaults.get(key);
    if (observedDefault && (!reasoningEfforts || reasoningEfforts.includes(observedDefault))) {
      if (reasoningEfforts && reasoningEfforts.length > 0) {
        defaultReasoningEffort = observedDefault;
      }
    } else if (
      builtin?.defaultReasoningEffort
      && reasoningEfforts?.includes(builtin.defaultReasoningEffort)
    ) {
      defaultReasoningEffort = builtin.defaultReasoningEffort;
    }

    return {
      slug,
      serviceTiers: [],
      ...(reasoningEfforts ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
    };
  });
}
