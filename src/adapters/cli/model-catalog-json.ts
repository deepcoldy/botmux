import { isCodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import { QODER_STATIC_FALLBACK_MARKER } from '../../services/qoder-model-catalog.js';

/**
 * 共享的 `xxx debug models` JSON 目录解析。
 *
 * traex / codex / coco（codex 家族，coco 与 traex 共用同一 traecli 二进制）
 * 的 `debug models` 子命令输出同构 JSON：
 * `{"models":[{"slug":"...","visibility":"list",...]}`。
 * 各适配器的 detectModels 复用本解析，过滤逻辑保持一致。
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * 解析 `debug models` 的 JSON 输出为模型能力列表。
 * 过滤：slug 必须为非空字符串，且 visibility === 'list'（隐藏内部模型）。
 * 容错：JSON 非法 / 顶层结构不符 / models 不是数组 → 返回 []；
 * 单个元素缺 slug、slug 非字符串或 visibility 非 'list' 则跳过该元素
 * （一条坏数据不影响其余模型，避免整个目录因单条异常而不可选）。
 */
export interface DebugModelCapabilities {
  slug: string;
  /** Human-readable label; slug remains the authoritative launch value. */
  displayName?: string;
  /** Retained name evidence when one launch value has conflicting labels. */
  aliases?: string[];
  /** False when named rows lack IDs, so name-to-ID uniqueness is unproven. */
  nameAliasesComplete?: boolean;
  serviceTiers: string[];
  reasoningEfforts?: string[];
  /** Parsed for future default-selection UX; deliberately not sent to Dashboard clients yet. */
  defaultReasoningEffort?: string;
  contextWindow?: number;
  contextVariants?: Array<{
    id: 'standard' | 'max';
    contextWindow: number;
    reasoningEfforts?: string[];
  }>;
  /**
   * Optional per-variant reasoning effort lists parsed from
   * `business_metadata.variants` (`standard_key` / `max_key`) for structured
   * remote runners whose models expose separate backend variants.
   */
  backendVariants?: {
    standard?: { reasoningEfforts: string[] };
    max?: { reasoningEfforts: string[] };
  };
}

function variantEfforts(value: unknown): string[] {
  return Array.isArray(value)
    ? value
      .map(level => (typeof level === 'object' && level !== null ? (level as { effort?: unknown }).effort : level))
      .filter(isCodexReasoningEffort)
    : [];
}

function parseBackendVariants(metadata: unknown): DebugModelCapabilities['backendVariants'] {
  const variants = typeof metadata === 'object' && metadata !== null
    ? (metadata as { variants?: unknown }).variants
    : undefined;
  if (typeof variants !== 'object' || variants === null) return undefined;
  const record = variants as Record<string, unknown>;
  const out: NonNullable<DebugModelCapabilities['backendVariants']> = {};
  if (typeof record.standard_key === 'string' && record.standard_key) {
    out.standard = { reasoningEfforts: variantEfforts(record.standard_supported_reasoning_levels) };
  }
  if (typeof record.max_key === 'string' && record.max_key) {
    out.max = { reasoningEfforts: variantEfforts(record.max_supported_reasoning_levels) };
  }
  return out.standard || out.max ? out : undefined;
}

const MODEL_NAME_PHRASE_MARKER = /[ ·•\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * Normalize a CLI-reported human model label. It is presentation-only: the slug
 * remains the authoritative persistence / `--model` value. Dirty catalog rows
 * (surrounding whitespace, control bytes, ANSI escapes, Unicode line
 * separators) must not leak into picker labels or card Markdown, so escape
 * sequences are removed and whitespace/control characters are folded. Returns
 * `''` when nothing usable remains.
 */
export function sanitizeCatalogDisplayName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    // Strip complete OSC and CSI escape sequences before deleting the raw
    // control bytes, otherwise their printable intermediates (`[31m`) remain.
    // Cover both the 7-bit ESC forms and the 8-bit C1 introducers (U+009D OSC /
    // U+009C ST, U+009B CSI) some CLI encodings emit.
    // OSC terminators may be BEL, 7-bit ST (ESC \) or C1 ST (U+009C) and can
    // be mixed with either introducer; content stops at the first terminator
    // byte so text after the sequence is not swallowed.
    .replace(/\x1b\][^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?/g, '')
    .replace(/\u009d[^\x07\u009c\x1b]*(?:\x07|\u009c|\x1b\\)?/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u009b[0-?]*[ -/]*[@-~]/g, '')
    // Zero-width / bidi / soft-hyphen format characters (General Category Cf)
    // are invisible and must not produce a visually blank label.
    .replace(/\p{Cf}/gu, '')
    // Control / line-break whitespace becomes a normal space so adjacent words
    // are not concatenated when the bytes are removed.
    .replace(/[\t\n\v\f\r\u0085\u2028\u2029]/g, ' ')
    // Remove every remaining C0 / DEL / C1 control byte.
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    // Fold runs of whitespace (including NBSP) and trim the ends.
    .replace(/\s+/g, ' ')
    .trim()
    // Canonicalize Unicode so NFD/NFC spellings of the same visible name
    // (e.g. `e` + combining acute vs `é`) disambiguate as one label.
    .normalize('NFC');
}

/**
 * TraeX uses `config_name` for both custom-model labels and standard-catalog
 * routing aliases. Promote only an unmistakably phrase-like custom name over a
 * machine-like slug; standard aliases such as `gpt-6.2-astra-ap` must not
 * replace the product-facing `GPT-6.2-Astra` slug in pickers.
 */
function preferredConfigNameLabel(slug: string, value: unknown): string {
  const configName = typeof value === 'string' ? value.trim() : '';
  if (!configName || configName === slug) return '';
  return MODEL_NAME_PHRASE_MARKER.test(configName) && !MODEL_NAME_PHRASE_MARKER.test(slug)
    ? configName : '';
}

/**
 * Resolve the presentation label for one catalog row.
 *
 * `display_name` is Codex's dedicated human-readable field (standard rows such
 * as `gpt-5.5-…` → `GPT-5.5`, and custom Flux rows → the user's name), so a
 * clean value that is not merely the slug wins. Catalogs that only carry
 * TraeX's overloaded `config_name` fall back to the conservative phrase
 * heuristic from PR #5964. The returned label is never the launch value.
 */
function resolveCatalogDisplayName(slug: string, record: {
  display_name?: unknown;
  config_name?: unknown;
}): string {
  const displayName = sanitizeCatalogDisplayName(record.display_name);
  if (displayName && displayName !== slug) return displayName;
  return preferredConfigNameLabel(slug, record.config_name);
}

export function parseDebugModelCapabilitiesJson(stdout: string): DebugModelCapabilities[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null) return [];
  const models = (parsed as { models?: unknown }).models;
  if (!Array.isArray(models)) return [];
  const capabilities: DebugModelCapabilities[] = [];
  for (const entry of models) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as {
      slug?: unknown;
      display_name?: unknown;
      config_name?: unknown;
      visibility?: unknown;
      service_tiers?: unknown;
      supported_reasoning_levels?: unknown;
      default_reasoning_level?: unknown;
      context_window?: unknown;
      business_metadata?: { variants?: Record<string, unknown> };
    };
    const slug = record.slug;
    const visibility = record.visibility;
    if (typeof slug !== 'string' || slug.length === 0) continue;
    if (visibility !== 'list') continue;
    const displayName = resolveCatalogDisplayName(slug, record);
    const serviceTiers = Array.isArray(record.service_tiers)
      ? record.service_tiers
        .map(tier => (typeof tier === 'object' && tier !== null
          ? (tier as { id?: unknown }).id
          : undefined))
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
      : [];
    const reasoningEfforts = Array.isArray(record.supported_reasoning_levels)
      ? record.supported_reasoning_levels
        .map(level => (typeof level === 'object' && level !== null
          ? (level as { effort?: unknown }).effort
          : undefined))
        .filter(isCodexReasoningEffort)
      : [];
    const contextWindow = Number.isSafeInteger(record.context_window) && (record.context_window as number) > 0
      ? record.context_window as number : undefined;
    const variants = record.business_metadata?.variants;
    const contextVariants: NonNullable<DebugModelCapabilities['contextVariants']> = [];
    for (const id of ['standard', 'max'] as const) {
      const capacity = variants?.[`${id}_context_window`];
      if (!Number.isSafeInteger(capacity) || (capacity as number) <= 0) continue;
      const levels = variants?.[`${id}_supported_reasoning_levels`];
      const efforts = Array.isArray(levels)
        ? levels.flatMap(level => level && typeof level === 'object'
          && isCodexReasoningEffort(level.effort) ? [level.effort] : [])
        : undefined;
      contextVariants.push({ id, contextWindow: capacity as number,
        ...(efforts ? { reasoningEfforts: efforts } : {}) });
    }
    const backendVariants = parseBackendVariants(record.business_metadata);
    capabilities.push({
      slug,
      ...(displayName && displayName !== slug ? { displayName } : {}),
      serviceTiers,
      ...(contextWindow ? { contextWindow } : {}),
      ...(contextVariants.length ? { contextVariants } : {}),
      ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
      ...(backendVariants ? { backendVariants } : {}),
      ...(isCodexReasoningEffort(record.default_reasoning_level)
        ? { defaultReasoningEffort: record.default_reasoning_level }
        : {}),
    });
  }
  return capabilities;
}

/** Backward-compatible rich catalogue name used by callers interested in reasoning metadata. */
export const parseDebugModelCatalogJson = parseDebugModelCapabilitiesJson;

export function parseDebugModelsJson(stdout: string): string[] {
  return parseDebugModelCapabilitiesJson(stdout).map(model => model.slug);
}

/**
 * 各适配器 `detectModels` 共用的两种实现。
 *
 * 之前 coco / traex（`<bin> debug models`）与 opencode（`<bin> models`）各抄一份「lazy promisify +
 * execFile + 8s 超时 + 16MB 缓冲 + fail-soft」，codex / codex-app 各抄一份「能力目录 → slug 列表」。
 */

/**
 * 执行 `<bin> <args>` 枚举模型：仅 dashboard 在用户选中该 CLI 时按需调用，不在 daemon / worker 启动路径上；
 * 任何异常（spawn 失败 / 超时 / 输出非法或为空）一律 fail-soft 返回 null，picker 回退到适配器的 modelChoices。
 * 整包目录可达数百 KB，故 maxBuffer 给到 16MB、默认 8s 超时兜底；冷启动需要现场拉取目录的 CLI
 * （如 omp 首次 `models --json` 实测约 12s）可显式放宽 timeoutMs。
 */
export async function detectModelsViaExec<T>(
  bin: string,
  args: readonly string[],
  parse: (stdout: string) => readonly T[],
  env?: NodeJS.ProcessEnv,
  timeoutMs = 8000,
): Promise<readonly T[] | null> {
  try {
    // lazy promisify：顶层 promisify(execFile) 会在部分 mock child_process
    // 的测试 import 阶段炸（mock 无 execFile 导出）；推迟到调用时，fail-soft
    // 的 try/catch 兜住（契约：任何异常 → null）。
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(bin, [...args], {
      ...(env ? { env } : {}),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const models = parse(String(stdout));
    return models.length > 0 ? models : null;
  } catch {
    return null;
  }
}

export async function detectModelCapabilitiesViaExec(
  bin: string,
  env?: NodeJS.ProcessEnv,
): Promise<readonly DebugModelCapabilities[] | null> {
  try {
    const { stdout } = await promisify(execFile)(bin, ['debug', 'models'], {
      env, timeout: 8_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    });
    const catalog = parseDebugModelCapabilitiesJson(String(stdout));
    return catalog.length ? catalog : null;
  } catch { return null; }
}

/** 能力目录（`detectModelCapabilities` 的结果）→ `detectModels` 的 slug 列表；目录不可用时为 null。 */
export function capabilitySlugs(
  catalog: readonly DebugModelCapabilities[] | null | undefined,
): readonly string[] | null {
  if (!catalog) return null;
  const slugs = catalog.map(model => model.slug);
  if ((catalog as unknown as Record<string, unknown>)[QODER_STATIC_FALLBACK_MARKER] === true) {
    Object.defineProperty(slugs, QODER_STATIC_FALLBACK_MARKER, { value: true, enumerable: false });
  }
  return slugs;
}
