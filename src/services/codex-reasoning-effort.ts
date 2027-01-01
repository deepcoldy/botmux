import { findQoderBuiltinModel, resolveQoderModelId } from './qoder-model-catalog.js';
import { isLinboLocalModel, linboHybridCloudModel } from '../linbo-protocol.js';

export const CODEX_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
/** Common verified effort levels honored by both Antigravity terminal and ACP. */
export const ANTIGRAVITY_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high'];
/** Antigravity ids ending in `-thinking` encode the tier in the model id
 * itself (`gemini-3.1-pro-low-thinking`, `claude-opus-4-6-thinking`); agy 1.5.28
 * rejects a standalone `--effort` for them with `--effort is not supported
 * for model %q`. The launch resolver omits the flag for this suffix, and the
 * capability table reports no levels so save validation and the picker agree. */
export function isAntigravityThinkingModel(model: string | undefined): boolean {
  return /-thinking$/i.test(model?.trim() ?? '');
}
/** Antigravity display/catalog labels ending in a parenthesized tier such as
 *  `Gemini 4 Hydrogen (Low)` or `Gemini Neon (High)` encode the reasoning tier
 *  inside the model identifier itself. Passing standalone `--effort` alongside
 *  them causes `agy >= 1.6.0` to reject the override and fall back to default. */
export function isAntigravityParenthesizedTierModel(model: string | undefined): boolean {
  return /\((?:low|medium|high|xhigh|max|ultra)\)\s*$/i.test(model?.trim() ?? '');
}
/** Antigravity catalog slugs ending in a hyphenated tier token such as
 *  `gemini-4-neon-high`, `gemini-4-neon-xhigh`, or `claude-opus-5-5-medium`
 *  encode the tier in the model id itself; agy hard-rejects any disagreeing
 *  `--effort` and ignores a matching one as redundant. */
export function isAntigravityHyphenatedTierModel(model: string | undefined): boolean {
  return /-(?:low|medium|high|xhigh|max|ultra)$/i.test(model?.trim() ?? '');
}
/** Antigravity orchestrator models (`gemini-pro-orchestrator`,
 *  `gemini-pro-orchestrator-neon`, `Orchestrator (Carbon)`, and native display
 *  labels such as `Gemini Orchestrator` / `Native Orchestrator`) do not accept
 *  a standalone `--effort` flag (`--effort is not supported for model %q`). The
 *  left boundary accepts whitespace because display labels separate the family
 *  word with a space rather than a hyphen. */
export function isAntigravityOrchestratorModel(model: string | undefined): boolean {
  return /(?:^|[\s\-/])orchestrator(?:$|[-(\s])/i.test(model?.trim() ?? '');
}
/** Whether `agy` rejects or drops a standalone `--effort` flag for `model`. */
export function antigravityModelDisallowsEffortFlag(model: string | undefined): boolean {
  return isAntigravityThinkingModel(model)
    || isAntigravityParenthesizedTierModel(model)
    || isAntigravityHyphenatedTierModel(model)
    || isAntigravityOrchestratorModel(model);
}
/** Doubao's model-independent CLI flag accepts these BotMux levels; the
 * selected provider decides how to honour them. `ultra` is rejected by the CLI. */
export const DOUBAO_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Pi's `--thinking` parses off|minimal|low|medium|high|xhigh|max regardless of
 *  model; BotMux's public vocabulary intersects it at these five (`ultra` is
 *  not a Pi level, and off/minimal stay out of the shared enum). Per-model
 *  narrowing stays Pi's own native behavior — no BotMux capability table. */
export const PI_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CODEX_COMMON_REASONING_EFFORTS = CODEX_REASONING_EFFORTS.slice(0, 4);
export const GROK_REASONING_EFFORTS = CODEX_REASONING_EFFORTS.slice(0, 4);
export const GROK_COMMON_REASONING_EFFORTS = GROK_REASONING_EFFORTS.slice(0, 3);
export const TRAEX_COMMON_REASONING_EFFORTS = CODEX_REASONING_EFFORTS.slice(0, 3);
/** Remote providers validate what they support. BotMux transports its generic
 * reasoning vocabulary without borrowing any one provider's model catalog. */
export const REMOTE_RUNNER_REASONING_EFFORTS = CODEX_REASONING_EFFORTS;
/** Claude Code's `--effort` flag parses exactly low|medium|high|xhigh|max —
 *  `ultra` is codex/traex-only and Claude answers it with an unknown-value
 *  warning. Spelled out rather than sliced off CODEX_REASONING_EFFORTS: the two
 *  lists agree today by coincidence, and a level inserted mid-list upstream
 *  would silently drop `max` here and admit a level Claude rejects.
 *
 *  Flag parsing is model-independent (opus-5 / sonnet-5 / haiku-4.5 all print
 *  the same `Valid values:`), but *honouring* a level is not — the Claude docs'
 *  effort page lists no Haiku model at all. See claudeReasoningEffortsForModel. */
const CLAUDE_ALL_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Exported for the adapter's arg filter: the widest set any Claude model takes. */
export const CLAUDE_REASONING_EFFORTS = CLAUDE_ALL_REASONING_EFFORTS;

/** MCode's thinkingEffort option advertises these levels for M4 and M3.1-Flash.
 * `default` means no BotMux override; `ultra` is not an advertised level. */
const MINIMAX_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** AtomCode's ACP reasoning_effort select accepts off (unset), high, and max. */
export const ATOMCODE_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['high', 'max'];
export const ONLYLOOPS_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high'];
/** Linbo's `--thinking` parses off|minimal|low|medium|high|xhigh|max; BotMux's shared enum intersects at these five. */
export const LINBO_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** ArkLoop's ACP reasoning_effort supports none|minimal|low|medium|high|xhigh|max; BotMux's shared enum intersects at these five. */
export const ARKLOOP_BOTMUX_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** CodeBuddy Code `--effort` levels shared with botmux's vocabulary (its own
 *  `minimal` has no botmux name; botmux's `ultra` has no CodeBuddy level). */
export const CODEBUDDY_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Qoder CLI's ACP reasoning_effort config option supports standard effort levels per model. */
export const QODERCLI_REASONING_EFFORTS: readonly CodexReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Only Haiku is withheld: it takes no effort parameter at all, yet the adapter
 *  lists it in `modelChoices` (both `haiku` and the pinned `claude-haiku-4-5-…`),
 *  so it is the one selectable pairing that would be accepted and never honoured.
 *
 *  Everything else — including gateway-mapped names such as `model_hub/…` that
 *  cannot be matched to a row, and models released after this table — gets the
 *  full set. Withholding levels from an unrecognised name would silently cap
 *  relay users at `high` on a model that may well honour `max`, and an
 *  unsupported level costs only a warning on the CLI, while a missing one is
 *  unrecoverable from config. */
export function claudeReasoningEffortsForModel(model: string | undefined): readonly CodexReasoningEffort[] {
  if (model?.trim().toLowerCase().includes('haiku')) return [];
  return CLAUDE_ALL_REASONING_EFFORTS;
}

export type CodexReasoningEffort = typeof CODEX_REASONING_EFFORTS[number];

/** One model row of a runtime catalogue (`codex debug models`), reduced to what
 *  the reasoning judgment reads. `DebugModelCapabilities` satisfies it. */
export interface ReasoningCatalogEntry {
  readonly slug: string;
  readonly reasoningEfforts?: readonly string[];
}
export type ReasoningCatalog = readonly ReasoningCatalogEntry[];

// Rows are copied from `codex debug models --bundled` (codex-cli 0.170.0 for
// the gpt-6.2 / gpt-6.1-terra rows), never inferred from a name. A row is the
// verified upper bound for its model: paths without a catalogue refute levels
// above it, and a catalogue may narrow it but never widen it. Only rows that
// are known to stop short of `ultra` can be capped that way, so the table
// lists max-capable models only; anything else is the catalogue's to decide.
const SIX_LEVEL_MODELS = new Set([
  'gpt-6.2-sol', 'gpt-6.2-astra',
  'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol',
  'gpt-5.6-sol', 'gpt-5.6-terra',
]);
const FIVE_LEVEL_MODELS = new Set(['gpt-6-luna', 'gpt-5.6-luna']);
// Seed Ultra is a verified Codex orchestration mode. It does not imply that the
// fixed Seed High inference supports a separate Max reasoning budget, so these
// rows add `ultra` without adding `max`.
const SEED_ULTRA_MODELS = new Set(['seed-evolving', 'seed-2.1-pro', 'seed-2.1-turbo']);
/** The common four plus `ultra`; Seed's `max` inference tier is unverified. */
const SEED_ULTRA_EFFORTS: readonly CodexReasoningEffort[] = [...CODEX_COMMON_REASONING_EFFORTS, 'ultra'];
// Grok's model catalog advertises xhigh for both 4.7 variants too.
const GROK_XHIGH_MODELS = new Set(['grok-4.6', 'grok-4.7', 'grok-4.7-build-fast']);
const TRAEX_REASONING_EFFORTS_BY_MODEL = new Map<string, readonly CodexReasoningEffort[]>([
  ['gpt-6-astra', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-6.1-sol', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-6.2-sol', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-6.2-astra', CODEX_COMMON_REASONING_EFFORTS],
  ['seed-evolving', []],
  ['doubao-seed-evolving', []],
  ['seed-2.1-pro', []],
  ['seed-2.1-turbo', []],
  ['doubao-seed-2.1-lite', []],
  ['openrouter-3o', CODEX_REASONING_EFFORTS.slice(0, 5)],
  ['openrouter-2o', CODEX_REASONING_EFFORTS.slice(0, 5)],
  ['gpt-5.6-sol', ['low', 'medium', 'high', 'xhigh', 'ultra']],
  ['gpt-5.6-terra', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-5.6-luna', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-5.5', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-5.4', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-5.4-mini', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-5.3-codex', CODEX_COMMON_REASONING_EFFORTS],
  ['gpt-5.2', CODEX_COMMON_REASONING_EFFORTS],
  ['codex-auto-review', CODEX_COMMON_REASONING_EFFORTS],
  ['deepseek-v4-pro', TRAEX_COMMON_REASONING_EFFORTS],
  ['deepseek-v4-flash', TRAEX_COMMON_REASONING_EFFORTS],
  ['deepseek-v4.1-flash', ['low', 'medium', 'high', 'max']],
  // The current 0.221 catalog lists the dated revision slug; the bare slug is
  // the 2026-12 catalog name and may appear in saved configs. Same levels.
  ['deepseek-v4.1-flash-1214', ['low', 'medium', 'high', 'max']],
  ['glm-5.4', ['low', 'medium', 'high', 'max']],
  ['seed-dogfooding-2.0', TRAEX_COMMON_REASONING_EFFORTS],
  ['seed-code', []],
  ['seed-code-ultrafast', []],
  ['openrouter-1o', ['low', 'medium', 'high', 'max']],
  ['openrouter-1', ['low', 'medium', 'high', 'max']],
  ['gemini-3.1-pro-preview', TRAEX_COMMON_REASONING_EFFORTS],
  ['gemini-3-flash-preview', TRAEX_COMMON_REASONING_EFFORTS],
]);

export function isCodexReasoningCliId(cliId: string | undefined): boolean {
  return cliId === 'codex' || cliId === 'codex-app';
}

/** Codex App restores a thread's persisted effort only when the EFFECTIVE
 * launch still resumes that thread. Worker resume-demotion probes may turn an
 * init-time resume into a fresh start; those must go through the launch gate. */
export function codexAppResumeRestoresReasoningEffort(input: {
  cliId: string | undefined;
  resume: boolean;
  cliSessionId: string | undefined;
}): boolean {
  return input.cliId === 'codex-app' && input.resume && !!input.cliSessionId;
}

/** Whether a Codex App resume overrides the thread's effort through the
 * resume-pin settings/update path (the explicit model-effort marker). Such a
 * resume does not purely restore the persisted triple, so it must run the same
 * live-catalogue launch gate as a fresh launch; a model-only pin or no pin
 * leaves the native effort untouched and keeps the historical skip. Forks are
 * excluded: the adapter never sends --resume-pin for a fork and the runner
 * never applies settings/update there, so probing/notifying would be spurious. */
export function codexAppResumeAppliesPinnedEffort(input: {
  cliId: string | undefined;
  resume: boolean;
  cliSessionId: string | undefined;
  forkSession?: boolean;
  codexAppResumePin?: 'model' | 'model-effort' | null;
}): boolean {
  return input.cliId === 'codex-app' && input.resume && !!input.cliSessionId
    && !input.forkSession && input.codexAppResumePin === 'model-effort';
}

/** Structured verdict of the worker's authoritative launch gate for a
 * resume-pin effort. Carried to the runner so the second, differently
 * configured gate there can never reverse an `unconfirmed` drop. */
export interface CodexAppPinGateDrop {
  effort: string;
  model?: string;
  supported: readonly string[];
  catalog: boolean;
  unconfirmed?: boolean;
}

/** Resume-specific downgrade notice: the pinned level was rejected by the
 * catalogue (or could not be confirmed for a custom wrapper) and the resumed
 * thread keeps its own persisted level (which may differ from the CLI
 * default). Unlike {@link codexReasoningEffortDroppedNotice} this must only be
 * shown AFTER a successful thread/resume. */
export function codexAppResumeEffortPreservedNotice(input: {
  model?: string;
  wanted: string;
  actual?: string;
  unconfirmed?: boolean;
}): string {
  const name = input.model?.trim() || '当前模型';
  const actual = input.actual?.trim();
  const preserved = actual ? `保留线程原有的思考强度 ${actual}` : '保留线程原有的思考强度';
  if (input.unconfirmed) {
    return `启动器尚未确认 ${name} 支持思考强度 ${input.wanted}，本次恢复未应用该固定值，${preserved}；固定设置未改动。`;
  }
  return `固定的思考强度 ${input.wanted} 不适用于 ${name}，本次恢复未应用该固定值，${preserved}；固定设置未改动。`;
}

/** Backend variants are a TraeX launch capability, either local or delegated
 * through the provider-neutral Remote Runner start/resume contract. */
export function isBackendVariantCliId(cliId: string | undefined): boolean {
  return cliId === 'traex' || cliId === 'remote-runner';
}

export function isConfigurableReasoningCliId(cliId: string | undefined): boolean {
  return isCodexReasoningCliId(cliId) || cliId === 'grok' || isBackendVariantCliId(cliId)
    || cliId === 'claude-code' || cliId === 'kimi' || cliId === 'minimax' || cliId === 'atomcode' || cliId === 'qodercli' || cliId === 'doubao' || cliId === 'codebuddy'
    // ZCode's per-model levels are declared in its own provider catalog and can
    // differ per model (grok-4.6 tops out at xhigh, GLM/Opus go to max, MiMo is
    // a switch). The launch path resolves the closest supported level, so the
    // whole vocabulary is offered here instead of a per-model subset.
    || cliId === 'zcode' || cliId === 'antigravity' || cliId === 'pi' || cliId === 'onlyloops' || cliId === 'linbo' || cliId === 'arkloop';
}

export function isCodexReasoningEffort(value: unknown): value is CodexReasoningEffort {
  return typeof value === 'string' && CODEX_REASONING_EFFORTS.includes(value as CodexReasoningEffort);
}

/** The capability tables key on the bare model name, while bot config carries
 *  the transport it goes through (`gateway/gpt-6-luna`, `custom.<id>/…`). Strip
 *  that routing prefix so a prefixed id is not mistaken for an unknown model
 *  and silently capped at the common four. Catalogue slugs stay untouched:
 *  those are the runtime's own names and must match verbatim. */
function modelCatalogKey(model: string | undefined): string {
  const normalized = model?.trim().toLowerCase() ?? '';
  const withoutCustom = normalized.replace(/^custom\./, '');
  const slash = withoutCustom.lastIndexOf('/');
  return slash === -1 ? withoutCustom : withoutCustom.slice(slash + 1);
}

/** The static-table verdict for a configured model name.
 *
 * `direct` is true when the trimmed/lowercased config value is itself a table
 * key: the row is verified for that exact model and stays the upper bound
 * against a catalogue. When the raw name misses but {@link modelCatalogKey}
 * strips a transport prefix and hits a row, the match is a fallback inference
 * about the bare suffix. It supplies the no-catalogue default for prefixed
 * configs, but it must not cap an exact catalogue answer for the FULL slug —
 * that slug is the runtime's own name for what it launches, and a gateway
 * catalogue may verify a wider set for it than the bare model's bundled row. */
interface CodexStaticTableVerdict {
  readonly levels: readonly CodexReasoningEffort[];
  readonly direct: boolean;
}

function codexStaticTableVerdict(model: string | undefined): CodexStaticTableVerdict | undefined {
  const raw = model?.trim().toLowerCase() ?? '';
  if (SIX_LEVEL_MODELS.has(raw)) return { levels: CODEX_REASONING_EFFORTS, direct: true };
  if (FIVE_LEVEL_MODELS.has(raw)) return { levels: CODEX_REASONING_EFFORTS.slice(0, 5), direct: true };
  if (SEED_ULTRA_MODELS.has(raw)) return { levels: SEED_ULTRA_EFFORTS, direct: true };
  const key = modelCatalogKey(model);
  if (key !== raw) {
    if (SIX_LEVEL_MODELS.has(key)) return { levels: CODEX_REASONING_EFFORTS, direct: false };
    if (FIVE_LEVEL_MODELS.has(key)) return { levels: CODEX_REASONING_EFFORTS.slice(0, 5), direct: false };
    if (SEED_ULTRA_MODELS.has(key)) return { levels: SEED_ULTRA_EFFORTS, direct: false };
  }
  return undefined;
}

/** Levels a runtime catalogue advertises for this model, in BotMux order.
 *  undefined when there is no catalogue, it does not list the model, or the row
 *  carries no level BotMux knows (`none` / missing field) — none of which says
 *  anything about max/ultra. An exact slug wins over a case-insensitive one. */
export function catalogReasoningEffortsForModel(
  model: string | undefined,
  catalog: ReasoningCatalog | null | undefined,
): readonly CodexReasoningEffort[] | undefined {
  const name = model?.trim();
  if (!name || !catalog) return undefined;
  const lower = name.toLowerCase();
  const entry = catalog.find(item => item.slug === name)
    ?? catalog.find(item => item.slug.trim().toLowerCase() === lower);
  if (!entry?.reasoningEfforts) return undefined;
  const advertised = new Set(entry.reasoningEfforts);
  const efforts = CODEX_REASONING_EFFORTS.filter(effort => advertised.has(effort));
  return efforts.length > 0 ? efforts : undefined;
}

/**
 * Codex reasoning choices for a model — the one judgment behind the Dashboard
 * chooser, save validation, `/modelpin` and the worker's launch-time check.
 *
 *  - When the live catalogue of the runtime that will launch the model lists
 *    it, the catalogue decides: a model the table has never seen gets exactly
 *    what the catalogue advertises, and a catalogue advertising fewer levels
 *    than the table (a gateway provider) narrows the choice.
 *  - A table row for the exact configured name is the upper bound for that
 *    model; a catalogue never widens a directly verified row. A row reached
 *    only after stripping a transport prefix is a fallback inference: when the
 *    catalogue answers for the full prefixed slug, that answer stays
 *    catalog-first (the pre-prefix behavior, so catalogue-verified saved levels
 *    survive an upgrade).
 *  - Without a catalogue, or when it does not list the model: the direct row,
 *    else the prefix-fallback row, else the common four every Codex model takes.
 */
export function codexReasoningEffortsForModel(
  model: string | undefined,
  catalog?: ReasoningCatalog | null,
): readonly CodexReasoningEffort[] {
  const verdict = codexStaticTableVerdict(model);
  const advertised = catalogReasoningEffortsForModel(model, catalog);
  if (advertised) {
    if (verdict?.direct) return verdict.levels.filter(effort => advertised.includes(effort));
    // Unknown model, or a prefix-mapped fallback whose full slug the catalogue
    // speaks for: the catalogue answer is the runtime's own verdict.
    return advertised;
  }
  return verdict?.levels ?? CODEX_COMMON_REASONING_EFFORTS;
}

export function codexModelSupportsReasoningEffort(
  model: string | undefined,
  effort: CodexReasoningEffort,
  catalog?: ReasoningCatalog | null,
): boolean {
  return codexReasoningEffortsForModel(model, catalog).includes(effort);
}

/**
 * Whether a path that cannot run the catalogue — config load, the daemon's
 * launch resolution, pin-effort resolution — may keep a saved level.
 *
 * Codex rows verified for the exact configured name are enforced as
 * {@link codexReasoningEffortsForModel} enforces them. A level on a model the
 * table has no direct row for cannot be refuted there: it may have been
 * verified against the live catalogue when it was saved, and dropping it would
 * undo a choice the Dashboard offered. This includes a name that only matches a
 * row after stripping a transport prefix — that stripped row is an inference
 * about the bare suffix, not a verdict on the full slug the runtime launches.
 * Such a level is kept, and the worker's launch-time check
 * ({@link resolveCodexLaunchReasoningEffort}) makes the final call with the
 * catalogue. An empty model ("whatever the CLI defaults to") keeps only the
 * common four: no catalogue row can vouch for it.
 *
 * Linbo keeps every shared legal level as a restorable preference, including
 * while a local/peer launch cannot receive it. Launch and presentation must
 * still use cliModelSupportsReasoningEffort for the current model.
 *
 * Other non-Codex CLIs keep their existing contract.
 */
export function cliModelMayKeepReasoningEffort(
  cliId: string | undefined,
  model: string | undefined,
  effort: CodexReasoningEffort,
  catalog?: ReasoningCatalog | null,
): boolean {
  if (cliId === 'linbo') return (LINBO_REASONING_EFFORTS as readonly string[]).includes(effort);
  if (cliId === 'arkloop') return (ARKLOOP_BOTMUX_REASONING_EFFORTS as readonly string[]).includes(effort);
  if (!isCodexReasoningCliId(cliId)) return cliModelSupportsReasoningEffort(cliId, model, effort, catalog);
  const verdict = codexStaticTableVerdict(model);
  if (verdict?.direct) return verdict.levels.includes(effort);
  return model?.trim()
    ? isCodexReasoningEffort(effort)
    : CODEX_COMMON_REASONING_EFFORTS.includes(effort);
}

/**
 * A launch that reuses the target bot's own saved model/effort pair unchanged
 * is judged by the keep-rule config load applied to that pair; any override of
 * either half is judged by the full capability check. Shared by external
 * triggers and both sides of dispatch so they cannot disagree.
 */
export function cliLaunchAcceptsReasoningEffort(
  cliId: string | undefined,
  model: string | undefined,
  effort: CodexReasoningEffort,
  inheritsSavedPair: boolean,
): boolean {
  return inheritsSavedPair
    ? cliModelMayKeepReasoningEffort(cliId, model, effort)
    : cliModelSupportsReasoningEffort(cliId, model, effort);
}

export interface CodexReasoningEffortDrop {
  effort: CodexReasoningEffort;
  supported: readonly CodexReasoningEffort[];
  catalog: boolean;
  unconfirmed?: true;
}

export type CodexLaunchReasoningEffort =
  | { effort?: CodexReasoningEffort; dropped?: undefined }
  | { effort?: undefined; dropped: CodexReasoningEffortDrop };

/** User-facing explanation shared by the worker's direct-launch gate and the
 * Codex App runner's signed fresh-fallback marker. The saved setting is
 * deliberately untouched in both paths. */
export function codexReasoningEffortDroppedNotice(
  model: string | undefined,
  dropped: CodexReasoningEffortDrop,
): string {
  const name = model?.trim() || '(CLI default)';
  if (dropped.unconfirmed) return `本次启动暂未使用思考强度 ${dropped.effort}：启动器尚未确认 ${name} 支持该档位，已按 CLI 默认强度启动；设置未改动。`;
  return `本次启动未使用思考强度 ${dropped.effort}：${dropped.catalog
    ? `codex 模型目录显示 ${name} 不支持该档位`
    : `拿不到可用于 ${name} 的 codex 模型目录，按内置档位表该档位不受支持`}，已按 CLI 默认强度启动；设置未改动。`;
}

/**
 * Launch-time gate for a Codex reasoning level, run by the worker with the
 * exact binary and environment it is about to launch.
 *
 * The common four are what every Codex model takes (the table's own floor), so
 * they are passed through without a probe, as before. Anything above them is
 * checked with {@link codexReasoningEffortsForModel} against the catalogue when
 * `loadCatalog` is given (null = the catalogue cannot speak for this launch, e.g.
 * a wrapper or Codex profile selects the provider). An unsupported level is
 * left out of this launch only; the saved setting is untouched, so a catalogue
 * that is briefly unreachable never erases a choice.
 */
export async function resolveCodexLaunchReasoningEffort(input: {
  cliId: string | undefined;
  model: string | undefined;
  effort: CodexReasoningEffort | undefined;
  loadCatalog: (() => Promise<ReasoningCatalog | null>) | null;
  requireCatalog?: boolean;
}): Promise<CodexLaunchReasoningEffort> {
  const { effort } = input;
  if (!effort || !isCodexReasoningCliId(input.cliId) || (!input.requireCatalog && CODEX_COMMON_REASONING_EFFORTS.includes(effort))) {
    return { effort };
  }
  let catalog: ReasoningCatalog | null = null;
  if (input.loadCatalog) {
    try { catalog = await input.loadCatalog(); } catch { catalog = null; }
  }
  const supported = input.requireCatalog && !catalogReasoningEffortsForModel(input.model, catalog)
    ? [] : codexReasoningEffortsForModel(input.model, catalog);
  if (supported.includes(effort)) return { effort };
  return {
    dropped: {
      effort,
      supported,
      catalog: catalogReasoningEffortsForModel(input.model, catalog) !== undefined,
      ...(input.requireCatalog && !catalogReasoningEffortsForModel(input.model, catalog) ? { unconfirmed: true as const } : {}),
    },
  };
}

/** Unknown Grok models get the verified catalog-wide safe intersection. */
export function grokReasoningEffortsForModel(model: string | undefined): readonly CodexReasoningEffort[] {
  const normalized = model?.trim().toLowerCase() ?? '';
  if (GROK_XHIGH_MODELS.has(normalized)) return GROK_REASONING_EFFORTS;
  return GROK_COMMON_REASONING_EFFORTS;
}

export function knownTraexReasoningEffortsForModel(model: string): readonly CodexReasoningEffort[] | undefined {
  return TRAEX_REASONING_EFFORTS_BY_MODEL.get(model.trim().toLowerCase());
}

export function traexReasoningEffortsForModel(model: string | undefined): readonly CodexReasoningEffort[] {
  const normalized = model?.trim().toLowerCase() ?? '';
  if (!normalized) return TRAEX_COMMON_REASONING_EFFORTS;
  return TRAEX_REASONING_EFFORTS_BY_MODEL.get(normalized) ?? TRAEX_COMMON_REASONING_EFFORTS;
}

/** Qoder CLI reasoning choices for a model: consults live catalog first, then
 *  verified built-in capabilities (so non-reasoning models like `fast` return
 *  `[]` and `gmodel_latest`/`GLM-5.4` returns `['low', 'high', 'max']`), and
 *  falls back to `QODERCLI_REASONING_EFFORTS` for dynamic/BYOK models. */
export function qodercliReasoningEffortsForModel(
  model: string | undefined,
  catalog?: ReasoningCatalog | null,
): readonly CodexReasoningEffort[] {
  const resolvedModel = model ? (resolveQoderModelId(model) || model) : undefined;
  const advertised = catalogReasoningEffortsForModel(resolvedModel, catalog)
    ?? (resolvedModel !== model ? catalogReasoningEffortsForModel(model, catalog) : undefined);
  if (advertised) {
    return advertised.filter(effort => QODERCLI_REASONING_EFFORTS.includes(effort));
  }
  const builtin = model ? findQoderBuiltinModel(model) : undefined;
  if (builtin?.verifiedReasoningEfforts !== undefined) {
    const supported = new Set<string>(builtin.verifiedReasoningEfforts);
    return QODERCLI_REASONING_EFFORTS.filter(effort => supported.has(effort));
  }
  return QODERCLI_REASONING_EFFORTS;
}

/** Doubao 2.41.1+ `model list --json` advertises per-model `efforts` (e.g.
 *  DeepSeek V4.1 Flash only low/high/max, GPT 6.2 Astra the full five). When a
 *  live catalogue names the model, its advertised levels decide; the result is
 *  intersected with Doubao's own accepted vocabulary (never `ultra`). Without a
 *  catalogue, a missing row, or a row with no usable levels, the static
 *  model-independent set is the smooth fallback (2.31–2.41.0). */
export function doubaoReasoningEffortsForModel(
  model: string | undefined,
  catalog?: ReasoningCatalog | null,
): readonly CodexReasoningEffort[] {
  const advertised = catalogReasoningEffortsForModel(model, catalog);
  if (advertised) {
    const allowed = new Set<string>(DOUBAO_REASONING_EFFORTS);
    const filtered = advertised.filter(effort => allowed.has(effort));
    if (filtered.length > 0) return filtered;
  }
  return DOUBAO_REASONING_EFFORTS;
}

/** Linbo `chat models --json` advertises per-model `supportedEffortLevels` and
 *  explicitly marks local Sophon models with `supportsEffort: false` (`[]`).
 *  When a live catalogue names the model (or the cloud leg of a `hybrid:` spec)
 *  with an explicit array, that array decides — including `[]` to disable effort
 *  for models that do not support it. Without a catalogue entry, local specs
 *  (`local`, `local:*`, `local@*`) statically report `[]` and other specs fall
 *  back to `LINBO_REASONING_EFFORTS`. */
export function linboReasoningEffortsForModel(
  model: string | undefined,
  catalog?: ReasoningCatalog | null,
): readonly CodexReasoningEffort[] {
  const name = model?.trim();
  if (name && catalog) {
    const lookup = (target: string) => {
      const lower = target.toLowerCase();
      return catalog.find(item => item.slug === target)
        ?? catalog.find(item => item.slug.trim().toLowerCase() === lower);
    };
    const hybridCloud = linboHybridCloudModel(name);
    const entry = lookup(name) ?? (hybridCloud ? lookup(hybridCloud) : undefined);
    if (entry && Array.isArray(entry.reasoningEfforts)) {
      const advertised = new Set(entry.reasoningEfforts);
      return LINBO_REASONING_EFFORTS.filter(effort => advertised.has(effort));
    }
  }
  if (isLinboLocalModel(name)) return [];
  return LINBO_REASONING_EFFORTS;
}

/** Reasoning choices exposed by a CLI's Botmux control plane. `catalog` is the
 *  live catalogue of the runtime that will launch the model, when the caller
 *  has one; Codex, Qoder, Doubao, and Linbo consult it when provided. */
export function reasoningEffortsForCliModel(
  cliId: string | undefined,
  model: string | undefined,
  catalog?: ReasoningCatalog | null,
): readonly CodexReasoningEffort[] {
  if (cliId === 'antigravity') {
    // `-thinking` ids and parenthesized-tier labels (`Gemini 4 Hydrogen (Low)`)
    // reject standalone --effort; report no levels so the chooser, save
    // validation, launch resolver, and shared-server snapshots all omit it.
    return antigravityModelDisallowsEffortFlag(model) ? [] : ANTIGRAVITY_REASONING_EFFORTS;
  }
  if (cliId === 'atomcode') return ATOMCODE_REASONING_EFFORTS;
  if (cliId === 'onlyloops') return ONLYLOOPS_REASONING_EFFORTS;
  if (cliId === 'arkloop') return ARKLOOP_BOTMUX_REASONING_EFFORTS;
  if (cliId === 'linbo') return linboReasoningEffortsForModel(model, catalog);
  if (cliId === 'codebuddy') return CODEBUDDY_REASONING_EFFORTS;
  if (cliId === 'qodercli') return qodercliReasoningEffortsForModel(model, catalog);
  if (cliId === 'doubao') return doubaoReasoningEffortsForModel(model, catalog);
  if (cliId === 'pi') return PI_REASONING_EFFORTS;
  if (cliId === 'grok') return grokReasoningEffortsForModel(model);
  if (cliId === 'remote-runner') return REMOTE_RUNNER_REASONING_EFFORTS;
  if (cliId === 'traex') return traexReasoningEffortsForModel(model);
  if (isCodexReasoningCliId(cliId)) return codexReasoningEffortsForModel(model, catalog);
  if (cliId === 'claude-code') return claudeReasoningEffortsForModel(model);
  // ZCode: every level is accepted here and narrowed to the model's real
  // capability at launch (services/zcode-model-config.ts), which keeps the
  // chooser model-independent while the card still shows what actually ran.
  if (cliId === 'zcode') return CODEX_REASONING_EFFORTS;
  if (cliId === 'kimi') {
    // Kimi 的 effort 环境变量只作用于 kimi provider，不猜测自定义别名的能力。
    return model?.trim() === 'kimi-code/k3' || model?.trim() === 'kimi-code/k3-256k'
      ? ['low', 'high', 'max'] : [];
  }
  if (cliId === 'minimax') {
    // Match only launchable names of the verified model/variant. An omitted
    // model follows the user's MCode default, which may be M3 or a custom
    // provider; neither an alias nor a substring proves effort support.
    // The `#variant` suffix is part of the launchable name: new ACP ad values
    // are `provider/model[#variant]`, and `#thinking` is the verified
    // thinking variant for M4 and M3.1-Flash (see minimax-acp model selection).
    // `#none-thinking` is deliberately not matched: upstream
    // @minimax-ai/code@0.8.4 declares variants["none-thinking"].thinking as
    // disabled, so ACP offers no thinkingEffort for it and a level selected
    // here would never take effect.
    return /^(?:minimax\/)?MiniMax-(?:M4|M3\.1-Flash)(?:#thinking)?$/.test(model?.trim() ?? '')
      ? MINIMAX_REASONING_EFFORTS : [];
  }
  return [];
}

export function cliModelSupportsReasoningEffort(
  cliId: string | undefined,
  model: string | undefined,
  effort: CodexReasoningEffort,
  catalog?: ReasoningCatalog | null,
): boolean {
  return reasoningEffortsForCliModel(cliId, model, catalog).includes(effort);
}
