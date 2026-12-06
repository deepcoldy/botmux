import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DebugModelCapabilities } from '../adapters/cli/model-catalog-json.js';

/** Global `--reasoning-effort` CLI enum verified from `qodercli 1.1.103`. */
export const QODER_REASONING_EFFORTS = [
  'auto',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultracode',
] as const;

export type QoderReasoningEffort = (typeof QODER_REASONING_EFFORTS)[number];

const QODER_REASONING_EFFORT_SET: ReadonlySet<string> = new Set(QODER_REASONING_EFFORTS);

export function isQoderReasoningEffort(value: unknown): value is QoderReasoningEffort {
  return typeof value === 'string' && QODER_REASONING_EFFORT_SET.has(value);
}

/** One model entry returned by ACP `session/new` (`models.availableModels`). */
export interface QoderAcpModelInfo {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
}

/** Static metadata for a verified built-in `qodercli` model. */
export interface QoderBuiltinModel extends QoderAcpModelInfo {
  readonly description: string;
  /** Whether the model advertises reasoning capability in Qoder's catalog. */
  readonly supportsReasoning: boolean;
  /**
   * Empirically verified ACP `reasoning_effort` values for this model when
   * known; `[]` means verified non-reasoning (ACP omits `reasoning_effort`).
   * `undefined` means reasoning-capable, with the exact subset determined
   * dynamically from ACP `configOptions` / `config_option_update`.
   */
  readonly verifiedReasoningEfforts?: readonly QoderReasoningEffort[];
  /** Empirically verified default `reasoning_effort` reported by ACP. */
  readonly defaultReasoningEffort?: QoderReasoningEffort;
}

/** Verified 18 built-in models from `qodercli 1.1.103` (`--acp` & `--list-models`). */
export const QODER_BUILTIN_MODELS: readonly QoderBuiltinModel[] = [
  {
    modelId: 'auto',
    name: 'Auto',
    description: 'Vision · 0.30x Credit',
    supportsReasoning: false,
    verifiedReasoningEfforts: [],
  },
  {
    modelId: 'ultimate',
    name: 'Ultimate',
    description: 'Reasoning · Vision · 2.00x Credit',
    supportsReasoning: true,
    verifiedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    defaultReasoningEffort: 'xhigh',
  },
  {
    modelId: 'fast',
    name: 'Fast',
    description: 'Vision · 0.60x Credit',
    supportsReasoning: false,
    verifiedReasoningEfforts: [],
  },
  {
    modelId: 'efficient',
    name: 'Efficient',
    description: 'Vision · 0.00x Credit',
    supportsReasoning: false,
    verifiedReasoningEfforts: [],
  },
  {
    modelId: 'smodel',
    name: 'Sonus',
    description: 'Reasoning · Vision · 8.00x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'cmodel',
    name: 'Cantus',
    description: 'Reasoning · Vision · 4.00x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'qmodel_latest',
    name: 'Qwen4-Max',
    description: 'Reasoning · Vision · 0.40x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'qmodel_38max',
    name: 'Qwen3.8-Max',
    description: 'Reasoning · Vision · 0.50x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'qfmodel',
    name: 'Qwen3.8-Flash',
    description: 'Reasoning · Vision · 0.10x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'jmodel',
    name: 'Step-5',
    description: 'Reasoning · Vision · 0.18x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'kmodel_latest',
    name: 'Kimi-K3.1-Pro',
    description: 'Reasoning · Vision · 1.00x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'kmodel',
    name: 'Kimi-K2.8-Preview',
    description: 'Reasoning · Vision · 0.80x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'gmodel_latest',
    name: 'GLM-5.4',
    description: 'Reasoning · Vision · 0.80x Credit',
    supportsReasoning: true,
    verifiedReasoningEfforts: ['none', 'low', 'high', 'max'],
    defaultReasoningEffort: 'high',
  },
  {
    modelId: 'gmodel',
    name: 'GLM-5.3',
    description: 'Reasoning · Vision · 0.80x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'gfmodel',
    name: 'GLM-5.3-Flash',
    description: 'Reasoning · Vision · 0.10x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'dmodel',
    name: 'DeepSeek-V4-Pro',
    description: 'Reasoning · Vision · 0.50x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'dfmodel',
    name: 'DeepSeek-Flash',
    description: 'Reasoning · Vision · 0.10x Credit',
    supportsReasoning: true,
  },
  {
    modelId: 'mmodel',
    name: 'MiniMax-M3.1-Flash',
    description: 'Reasoning · Vision · 0.10x Credit',
    supportsReasoning: true,
  },
] as const;

/** Static model choices for `CLI_MODEL_CHOICES` and `CliAdapter.modelChoices`
 *  (canonical `modelId` slugs in verified catalog order). */
export const QODER_MODEL_CHOICES: readonly string[] = QODER_BUILTIN_MODELS.map(model => model.modelId);

const BUILTIN_BY_ID_LOWER = new Map<string, QoderBuiltinModel>(
  QODER_BUILTIN_MODELS.map(model => [model.modelId.toLowerCase(), model]),
);

const MAX_SETTINGS_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 16 * 1024;
const MAX_OPTION_GROUP_DEPTH = 8;
const MAX_TRAILING_ANNOTATION_PASSES = 4;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const LIST_HEADER_RE = /^(?:models?(?:\s+id|\s+name)?|name|available\s+models:?)(?:\s{2,}.*|\t.*)?$/i;
const LIST_SEPARATOR_RE = /^[-=+_:─━═│┃║┌┐└┘├┤┬┴┼╭╮╰╯╔╗╚╝╠╣╦╩╬╞╡╤╧╪╟╢╥╨╫|\s]+$/;
const LIST_TABLE_BORDER_RE = /[│┃║]|^\||\|$|\s\|\s/;
const LIST_NON_MODEL_PREFIX_RE = /^(?:error|warning|usage):|^(?:not\s+logged\s+in\b|please\s+(?:log\s*in|authenticate)\b|no\s+models?\b)/i;
const LIST_BULLET_PREFIX_RE = /^[•*✓✔▸►>-]\s+/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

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

function stripTrailingAnnotation(text: string): string | undefined {
  if (!text.endsWith(')')) return undefined;
  const openIdx = text.lastIndexOf('(');
  if (openIdx <= 0) return undefined;
  if (text.indexOf(')', openIdx) !== text.length - 1) return undefined;
  const base = text.slice(0, openIdx).trim();
  return base.length > 0 ? base : undefined;
}

function validModelEntries(models: readonly QoderAcpModelInfo[] | undefined): QoderAcpModelInfo[] {
  if (!models || models.length === 0) return [];
  const out: QoderAcpModelInfo[] = [];
  for (const entry of models) {
    if (!entry || typeof entry !== 'object') continue;
    const modelId = nonEmptyString(entry.modelId);
    if (!modelId) continue;
    const name = nonEmptyString(entry.name) ?? modelId;
    const description = nonEmptyString(entry.description);
    out.push({ modelId, name, ...(description ? { description } : {}) });
  }
  return out;
}

function matchInCatalog(
  candidate: string,
  catalog: readonly QoderAcpModelInfo[],
): QoderAcpModelInfo | undefined {
  const lower = candidate.toLowerCase();
  const exactId = catalog.find(entry => entry.modelId === candidate);
  if (exactId) return exactId;
  const ciId = catalog.find(entry => entry.modelId.toLowerCase() === lower);
  if (ciId) return ciId;
  const exactName = catalog.find(entry => entry.name === candidate);
  if (exactName) return exactName;
  return catalog.find(entry => entry.name.toLowerCase() === lower);
}

function lookupModelEntry(
  input: string,
  dynamicModels?: readonly QoderAcpModelInfo[],
): QoderAcpModelInfo | undefined {
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  const dynamic = validModelEntries(dynamicModels);
  const catalogs: readonly (readonly QoderAcpModelInfo[])[] = dynamic.length > 0
    ? [dynamic, QODER_BUILTIN_MODELS]
    : [QODER_BUILTIN_MODELS];

  for (const catalog of catalogs) {
    const matched = matchInCatalog(trimmed, catalog);
    if (matched) return matched;
  }

  let candidate = trimmed;
  for (let pass = 0; pass < MAX_TRAILING_ANNOTATION_PASSES; pass += 1) {
    const base = stripTrailingAnnotation(candidate);
    if (!base) break;
    for (const catalog of catalogs) {
      const matched = matchInCatalog(base, catalog);
      if (matched) return matched;
    }
    candidate = base;
  }
  return undefined;
}

/** Look up a built-in model entry by canonical `modelId` or display name. */
export function findQoderBuiltinModel(input: string): QoderBuiltinModel | undefined {
  const matched = lookupModelEntry(input);
  return matched ? BUILTIN_BY_ID_LOWER.get(matched.modelId.toLowerCase()) : undefined;
}

/**
 * Resolve a model identifier or display name (case-insensitively) to Qoder's
 * canonical `modelId`. Live ACP `dynamicModels` take priority over the static
 * built-in table. Unrecognized inputs (e.g. BYOK custom provider model IDs or
 * future Qoder models) pass through trimmed so they are never rejected.
 */
export function resolveQoderModelId(
  input: string,
  dynamicModels?: readonly QoderAcpModelInfo[],
): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  return lookupModelEntry(trimmed, dynamicModels)?.modelId ?? trimmed;
}

/**
 * Format a canonical Qoder `modelId` (or display name) into its human-friendly
 * display name. Live ACP `dynamicModels` take priority over built-in entries;
 * unknown custom model IDs are returned trimmed as-is.
 */
export function formatQoderModelDisplayName(
  modelId: string,
  dynamicModels?: readonly QoderAcpModelInfo[],
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  return lookupModelEntry(trimmed, dynamicModels)?.name ?? trimmed;
}

/** Build a `modelId -> displayName` label map suitable for BotMux picker cards. */
export function buildQoderModelChoiceLabels(
  models: readonly string[] = QODER_MODEL_CHOICES,
  dynamicModels?: readonly QoderAcpModelInfo[],
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const model of models) {
    const trimmed = model.trim();
    if (!trimmed) continue;
    Object.defineProperty(labels, trimmed, {
      value: formatQoderModelDisplayName(trimmed, dynamicModels),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return labels;
}

export interface QoderReasoningEffortConfig {
  readonly current?: string;
  readonly supported: string[];
}

function collectOptionValues(
  rawOptions: unknown,
  out: string[],
  seen: Set<string>,
  depth = 0,
): void {
  if (depth > MAX_OPTION_GROUP_DEPTH || !Array.isArray(rawOptions)) return;
  for (const item of rawOptions) {
    if (typeof item === 'string') {
      const normalized = item.trim().toLowerCase();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
      continue;
    }
    if (!isRecord(item)) continue;
    if (typeof item.value === 'string') {
      const normalized = item.value.trim().toLowerCase();
      if (normalized && !seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
      continue;
    }
    // Support ACP grouped select config options (`{ group, name, options: [...] }`).
    if (Array.isArray(item.options)) {
      collectOptionValues(item.options, out, seen, depth + 1);
    }
  }
}

/**
 * Safely extract the active model's `reasoning_effort` config option from an
 * ACP `configOptions` array (`session/new` or `config_option_update`).
 * Returns `null` when `configOptions` is invalid or omits `reasoning_effort`
 * (e.g. non-reasoning models like `fast` or `efficient`).
 */
export function extractQoderReasoningEffortConfig(
  configOptions: unknown,
): QoderReasoningEffortConfig | null {
  if (!Array.isArray(configOptions)) return null;
  const records = configOptions.filter(isRecord);
  const entry = records.find(option => option.id === 'reasoning_effort')
    ?? records.find(option => option.category === 'thought_level' || option.id === 'thought_level');
  if (!entry) return null;

  const supported: string[] = [];
  const seen = new Set<string>();
  collectOptionValues(entry.options, supported, seen);

  const current = nonEmptyString(entry.currentValue)?.toLowerCase();
  return current ? { current, supported } : { supported };
}

export type QoderReasoningEffortValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; reason: string; supported: string[] };

function normalizeEffortList(values: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const normalized = raw.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/**
 * Validate a requested `reasoning_effort` level against either the active
 * model's ACP-reported `supported` list or Qoder's global CLI enum when
 * `supported` is omitted. Passing an empty `supported` array rejects all levels
 * because the active model does not support reasoning effort.
 */
export function validateQoderReasoningEffort(
  effort: string,
  supported?: readonly string[],
): QoderReasoningEffortValidationResult {
  const normalized = effort.trim().toLowerCase();
  const allowed = supported !== undefined
    ? normalizeEffortList(supported)
    : [...QODER_REASONING_EFFORTS];

  if (allowed.length === 0) {
    return {
      ok: false,
      reason: 'This model does not support reasoning_effort.',
      supported: [],
    };
  }

  if (!normalized) {
    return {
      ok: false,
      reason: `Reasoning effort must be non-empty. Supported values: ${allowed.join(', ')}.`,
      supported: allowed,
    };
  }

  if (allowed.includes(normalized)) {
    return { ok: true, normalized };
  }

  const reason = supported !== undefined && isQoderReasoningEffort(normalized)
    ? `Reasoning effort "${normalized}" is not supported by this model. Supported values: ${allowed.join(', ')}.`
    : `Invalid reasoning effort "${normalized}". Supported values: ${allowed.join(', ')}.`;

  return { ok: false, reason, supported: allowed };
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

function extractCustomProviderModels(settings: Record<string, unknown>): QoderAcpModelInfo[] {
  const providersRaw = settings.providers;
  const providerList: Record<string, unknown>[] = [];
  if (Array.isArray(providersRaw)) {
    for (const item of providersRaw) {
      if (isRecord(item)) providerList.push(item);
    }
  } else if (isRecord(providersRaw)) {
    for (const value of Object.values(providersRaw)) {
      if (isRecord(value)) providerList.push(value);
    }
  }

  const models: QoderAcpModelInfo[] = [];
  for (const provider of providerList) {
    const rawModels = provider.models;
    if (Array.isArray(rawModels)) {
      for (const entry of rawModels) {
        if (typeof entry === 'string') {
          const id = entry.trim();
          if (id) models.push({ modelId: id, name: id });
          continue;
        }
        if (!isRecord(entry)) continue;
        const id = nonEmptyString(entry.modelId) ?? nonEmptyString(entry.id) ?? nonEmptyString(entry.name);
        if (!id) continue;
        const name = nonEmptyString(entry.name) ?? nonEmptyString(entry.displayName) ?? id;
        const description = nonEmptyString(entry.description);
        models.push({ modelId: id, name, ...(description ? { description } : {}) });
      }
    } else if (isRecord(rawModels)) {
      for (const [key, value] of Object.entries(rawModels)) {
        if (value === false || value === null) continue;
        const rec = isRecord(value) ? value : undefined;
        const id = (rec ? nonEmptyString(rec.modelId) ?? nonEmptyString(rec.id) : undefined) ?? nonEmptyString(key);
        if (!id) continue;
        const name = (rec ? nonEmptyString(rec.name) ?? nonEmptyString(rec.displayName) : nonEmptyString(value)) ?? id;
        const description = rec ? nonEmptyString(rec.description) : undefined;
        models.push({ modelId: id, name, ...(description ? { description } : {}) });
      }
    }
  }
  return models;
}

/**
 * Parse `qodercli --list-models` stdout into canonical `modelId` slugs
 * (deduplicated, preserving order). Unrecognized custom/BYOK model names pass
 * through trimmed.
 */
export function parseQoderListModelsOutput(stdout: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const lines = stdout.replace(ANSI_ESCAPE_RE, '').split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (LIST_SEPARATOR_RE.test(trimmed)) continue;

    // Extract first cell when output is rendered inside box-drawing or pipe tables.
    const cell = LIST_TABLE_BORDER_RE.test(trimmed)
      ? (trimmed.split(/[│┃║|]/).map(part => part.trim()).find(Boolean) ?? '')
      : trimmed;
    if (!cell) continue;
    if (LIST_SEPARATOR_RE.test(cell)) continue;
    if (LIST_HEADER_RE.test(cell)) continue;
    if (LIST_NON_MODEL_PREFIX_RE.test(cell)) continue;

    const cleaned = cell.replace(LIST_BULLET_PREFIX_RE, '').trim();
    if (!cleaned) continue;
    if (LIST_HEADER_RE.test(cleaned)) continue;
    if (LIST_NON_MODEL_PREFIX_RE.test(cleaned)) continue;

    // Tabular output separates extra metadata columns by 2+ spaces or tabs.
    const primaryColumn = cleaned.split(/\s{2,}|\t/)[0]?.trim() ?? '';
    if (!primaryColumn) continue;
    if (LIST_HEADER_RE.test(primaryColumn)) continue;

    const modelId = resolveQoderModelId(primaryColumn);
    // Reject unrecognized multi-word prose/diagnostics (e.g. unauthenticated CLI hints).
    if (!modelId || /\s|`/.test(modelId)) continue;
    const dedupKey = modelId.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(modelId);
  }
  return out;
}

/** Parse ACP `session/new` `models` payload (or `availableModels` array) safely. */
export function parseQoderAcpAvailableModels(modelsPayload: unknown): QoderAcpModelInfo[] {
  const rawList = Array.isArray(modelsPayload)
    ? modelsPayload
    : isRecord(modelsPayload) && Array.isArray(modelsPayload.availableModels)
      ? modelsPayload.availableModels
      : [];
  const out: QoderAcpModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    if (!isRecord(entry)) continue;
    const modelId = nonEmptyString(entry.modelId);
    const dedupKey = modelId?.toLowerCase();
    if (!modelId || !dedupKey || seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const name = nonEmptyString(entry.name) ?? modelId;
    const description = nonEmptyString(entry.description);
    out.push({ modelId, name, ...(description ? { description } : {}) });
  }
  return out;
}

export interface BuildQoderModelCapabilitiesOptions {
  /** Optional Qoder config directory to inspect `settings.json` for custom/default models. */
  readonly configDir?: string;
  /** Live models reported by ACP `session/new` (`models.availableModels`). */
  readonly dynamicModels?: readonly QoderAcpModelInfo[];
  /**
   * Dynamically observed `reasoning_effort` values per model (keyed by
   * `modelId` or display name). An empty array `[]` explicitly marks a model
   * as non-reasoning (overriding any static default).
   */
  readonly effortByModel?: ReadonlyMap<string, readonly string[]>;
  /** Optional dynamically observed default/current `reasoning_effort` per model. */
  readonly defaultEffortByModel?: ReadonlyMap<string, string>;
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
