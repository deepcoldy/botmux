import { cliSupportsConfigDir } from '../../core/cli-config-dir.js';
import { resolveSessionLaunchModel, resolveSessionModelPinView } from '../../core/session-model.js';
import { modelPinText } from '../../core/model-pin.js';
import { isCodexReasoningEffort, isConfigurableReasoningCliId, reasoningEffortsForCliModel } from '../../services/codex-reasoning-effort.js';
/** Model catalogue and picker shared by /models and the optional reply menu. */
import type { DaemonSession } from '../../core/types.js';
import { getBot, type BotConfig } from '../../bot-registry.js';
import { CONFIG_UNSET } from './card-builder.js';
import { botAcceptsLaunchModel } from '../../core/launch-model-capability.js';
import { createCliAdapterSync } from '../../adapters/cli/registry.js';
import { staticModelChoices, mergeModelChoices, detectModelCatalog } from '../../services/model-catalog.js';
import { modelCatalogProbeContext, type ModelCatalogProbeContext } from '../../dashboard/model-catalog-request.js';
import { freshClaudeStrictModels } from '../../services/claude-replace-policy.js';
import { isTtadkWrapper, lookupCliSelection, lookupCliSelectionForBotShape, selectionKeyForBot, ttadkAcceptsModel } from '../../setup/cli-selection.js';
import { buildQoderModelChoiceLabels } from '../../services/qoder-model-catalog.js';
import { t, type Locale } from '../../i18n/index.js';
import { cliSupportsSessionModelAction } from '../../core/passthrough-commands.js';
import { canOperate } from './event-dispatcher.js';
import { deliverEphemeralOrReply, isSessionTransferring, sessionReasoningControl, sessionUsesClaudeCode, supportsClaudeSessionSettings, topicReasoningControl } from '../../core/worker-pool.js';
import { readTraexModelLoads } from '../../services/traex-model-load.js';
import { isRemoteBackendId } from '../../core/remote-cli-ids.js';
import { runtimePathOverride } from '../../adapters/cli/runtime.js';
import { DEFAULT_MODEL_VALUE_PATTERN, MODEL_SLUG_PATTERN, isSessionModelPickerValue, limitModelOptions, normalizeCustomModels } from '../../core/model-value-pattern.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from './turn-reply-card-size.js';
import { disambiguateModelLabels, uniquifyOptionTexts } from '../../utils/model-labels.js';

export interface ModelPickerLoad {
  /** Missing entries and an unavailable query both mean unknown, never idle. */
  loads: ReadonlyMap<string, number> | null;
  checkedAt: number | null;
}

const unknownLoad: ModelPickerLoad = Object.freeze({ loads: null, checkedAt: null });

/**
 * TraeX load query driven by a snapshotted probe context (session picker
 * convergence path). The caller has already applied the native-TraeX guard.
 */
async function pickerLoadFromProbe(probe: ModelCatalogProbeContext, cwd?: string): Promise<ModelPickerLoad> {
  try {
    const loads = await readTraexModelLoads({
      cliBin: createCliAdapterSync('traex', probe.runtimeExecutable).resolvedBin,
      env: probe.probeEnv,
      cwd,
      timeoutMs: 2_500,
    });
    return { loads, checkedAt: loads ? Date.now() : null };
  } catch { return unknownLoad; }
}

/**
 * TraeX 本地负载探针的实际启用条件，会话路径与默认菜单路径共用同一判定
 * （Kimi R3 review 6191149907：默认代际签名必须覆盖负载启用条件）：
 * 选择键为原生 traex（无 wrapper/launchMode）且运行后端不是远程后端。
 * 会话路径还需额外满足会话形态与 Bot 匹配（matchesBot）与 includeLoad。
 */
function traexNativeLoadEligible(
  key: string,
  cfg: BotConfig,
  backendType?: string,
): boolean {
  return key === 'traex'
    && !cfg.wrapperCli
    && !cfg.cliLaunchMode
    && !isRemoteBackendId(backendType ?? cfg.backendType ?? 'tmux');
}

function defaultBotCanProbe(cfg: BotConfig): boolean {
  return !cfg.codexProfile
    && (!cfg.cliConfigDir || cliSupportsConfigDir(cfg.cliId))
    && !!lookupCliSelectionForBotShape(cfg.cliId, cfg.wrapperCli, cfg.cliLaunchMode);
}

function normalizeCustomModelList(
  custom: readonly string[] | undefined,
  accepts: (model: string) => boolean,
): string[] {
  if (!custom || custom.length === 0) return [];
  const out = new Set<string>();
  for (const entry of custom) {
    if (typeof entry !== 'string' || /[\u0000-\u001f\u007f-\u009f]/.test(entry)) continue;
    const trimmed = entry.trim();
    if (accepts(trimmed)) out.add(trimmed);
  }
  return [...out];
}

/**
 * 飞书模型卡单条显示名的码点上限。仓库内置模型名都是短产品名；超长名称只可能
 * 来自异常/伪造的 CLI 输出或 settings 自定义 provider（Qoder settings 可读上限
 * 1 MiB，BYOK name/displayName 此前无长度约束）。飞书卡片请求预算为 30KB
 * （turn-reply-card-size.ts 的 TURN_REPLY_CARD_MAX_BYTES），单条标签必须有界。
 */
export const MAX_CARD_MODEL_LABEL_CHARS = 64;
/** 单条标签的 UTF-8 字节上限：64 码点限制挡不住多字节放大（64 个 emoji = 256B）。 */
export const MAX_CARD_MODEL_LABEL_BYTES = 192;

/**
 * 清理模型显示名：去掉 C0/C1 控制字符（含 ANSI 转义序列的控制字节）并 trim。
 * 清理后为空、码点数超过 {@link MAX_CARD_MODEL_LABEL_CHARS} 或 UTF-8 字节数
 * 超过 {@link MAX_CARD_MODEL_LABEL_BYTES} 时返回 null——调用方不写该标签，
 * 卡片选项回退到已通过 MODEL_SLUG_PATTERN（≤128 ASCII）校验的 modelId。
 */
export function sanitizeCardModelLabel(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F-\u009F]/g, '').trim();
  if (!cleaned) return null;
  if (Array.from(cleaned).length > MAX_CARD_MODEL_LABEL_CHARS) return null;
  if (Buffer.byteLength(cleaned, 'utf8') > MAX_CARD_MODEL_LABEL_BYTES) return null;
  return cleaned;
}

/** 按 UTF-8 字节安全截断文本（不切断多字节字符）；超长时以省略号收尾并预留其字节。 */
export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const ellipsis = '…';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, 'utf8'));
  let out = '';
  let bytes = 0;
  for (const ch of Array.from(text)) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > budget) break;
    out += ch;
    bytes += chBytes;
  }
  return out + ellipsis;
}

/** 预算测量用的代表性 chat id（`oc_` + 32 hex，与真实飞书群 id 等长）。 */
const BUDGET_PROBE_CHAT_ID = 'oc_0123456789abcdef0123456789abcdef';

/** 模型选择下拉的 action 名（区别于推理强度下拉的 `*_effort_pick`）。 */
const MODEL_PICK_ACTION_NAMES = new Set([
  'reply_model_pick',
  'session_model_pick',
  'models_default_pick',
]);

/**
 * 模型卡的整卡预算防线。单标签限长 + 重名追加完整 slug 之后，「最多 50 个选项
 * × 多字节重名标签 × 最长 161 字符 modelId/variant」的合法组合仍可能超过飞书
 * 30KB 请求预算（R3 探针实测 30,947 / 34,280 字节）。建卡后按与真实投递同一
 * 口径的 `turnReplyCardRequestBytes` 计量。
 *
 * 超限时的降级必须保住 P2-2 的可区分性：不能对 `FriendlyName (modelId)` 整串
 * 字节截断——当重名 slug 共享长公共前缀、仅末尾不同时，截断会抹掉唯一差异，
 * 让多个选项重新显示成同一个文案（R4 review 6229165219 探针 uniqueTexts=1）。
 * 因此模型下拉直接把选项文案回退为完整 modelId：option.value 本就是唯一且有
 * 长度上界（会话 ≤128、默认含 variant ≤161）的 slug，回退后文案两两不同且尺寸
 * 有界（R3 已实测全 slug 路径 ≤21KB）。其它下拉（推理强度等固定短选项）做
 * 温和字节截断；最后再用逐轮硬截断保证任意卡片形状都收敛到预算内。
 */
export function fitModelPickerCardToBudget(card: unknown): string {
  const measure = (value: unknown): number =>
    turnReplyCardRequestBytes(JSON.stringify(value), BUDGET_PROBE_CHAT_ID);
  if (measure(card) <= TURN_REPLY_CARD_MAX_BYTES) return JSON.stringify(card);

  const cloned: any = JSON.parse(JSON.stringify(card));
  const walkSelects = (fn: (select: any) => void): void => {
    for (const element of cloned.elements ?? []) {
      for (const action of element.actions ?? []) {
        if (action?.tag === 'select_static') fn(action);
      }
    }
  };

  // 第一降级档：模型下拉文案整体回退完整 modelId（保留「CLI 默认」哨兵文案）。
  walkSelects((select) => {
    if (!MODEL_PICK_ACTION_NAMES.has(select.value?.action)) return;
    for (const option of select.options ?? []) {
      if (option?.value != null && option.value !== CONFIG_UNSET) {
        option.text = { tag: 'plain_text', content: String(option.value) };
      }
    }
    if (
      typeof select.initial_option === 'string'
      && select.initial_option !== CONFIG_UNSET
      && select.placeholder?.content
    ) {
      select.placeholder.content = select.initial_option;
    }
  });
  // 非模型下拉（推理强度等固定短选项）：一次温和字节截断兜底。
  walkSelects((select) => {
    if (MODEL_PICK_ACTION_NAMES.has(select.value?.action)) return;
    if (select.placeholder?.content) {
      select.placeholder.content = truncateUtf8Bytes(select.placeholder.content, 96);
    }
    for (const option of select.options ?? []) {
      if (option?.text?.content) option.text.content = truncateUtf8Bytes(option.text.content, 96);
    }
  });
  if (measure(cloned) <= TURN_REPLY_CARD_MAX_BYTES) return JSON.stringify(cloned);

  // 最终兜底：所有下拉文案逐轮硬截断（模型下拉回退 slug 后理论上已必然达标）。
  for (const maxTextBytes of [220, 160, 96, 64, 40]) {
    walkSelects((select) => {
      if (select.placeholder?.content) {
        select.placeholder.content = truncateUtf8Bytes(select.placeholder.content, maxTextBytes);
      }
      for (const option of select.options ?? []) {
        if (option?.text?.content) option.text.content = truncateUtf8Bytes(option.text.content, maxTextBytes);
      }
    });
    if (measure(cloned) <= TURN_REPLY_CARD_MAX_BYTES) return JSON.stringify(cloned);
  }
  return JSON.stringify(cloned);
}

function capabilitiesModelLabels(
  capabilities: readonly { readonly slug: string; readonly displayName?: string }[] | undefined,
): Record<string, string> | undefined {
  if (!capabilities || capabilities.length === 0) return undefined;
  const labels: Record<string, string> = {};
  let count = 0;
  for (const entry of capabilities) {
    const slug = entry.slug.trim();
    const displayName = sanitizeCardModelLabel(entry.displayName);
    if (!slug || !displayName || displayName === slug) continue;
    Object.defineProperty(labels, slug, {
      value: displayName,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    count += 1;
  }
  return count > 0 ? labels : undefined;
}

/**
 * 同一批选项里不同 modelId 可能声明相同显示名（多个 BYOK provider 都叫 GPT-5）。
 * 与 Dashboard `catalogModelLabels` 同语义：重名显示名追加 ` (slug)`，让飞书
 * 下拉里每个选项可区分（底层 value 本就是不同 slug，但文案不可见）。返回只覆盖
 * 传入 models 的新 map；labels 缺省时按 slug 自身作为显示名计数。
 */
export function disambiguateCardModelLabels(
  models: readonly string[],
  labels: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!labels) return undefined;
  const effectiveName = (slug: string): string =>
    Object.prototype.hasOwnProperty.call(labels, slug) ? labels[slug]! : slug;
  // 多轮消歧保证不同 slug 的可见文案永不相撞（含原始名恰好等于生成后缀的情况）。
  return disambiguateModelLabels(models, effectiveName);
}

function resolveModelChoiceLabels(
  cliId: string | undefined,
  models: readonly string[],
  extra?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> | undefined {
  if (cliId !== 'qodercli') {
    if (!extra) return extra;
    // 非 Qoder 的 live 标签同样过控制字符/长度边界；非法条目丢弃后回退 slug。
    // null 原型避免 __proto__/constructor 等键写入时落到原型上。
    const sanitized: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [slug, raw] of Object.entries(extra)) {
      const label = sanitizeCardModelLabel(raw);
      if (label && label !== slug) sanitized[slug] = label;
    }
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }
  const labels = buildQoderModelChoiceLabels(models);
  if (!extra) return labels;
  for (const [slug, raw] of Object.entries(extra)) {
    const trimmed = sanitizeCardModelLabel(raw);
    // 超长/含控制字符的 live 名称不覆盖：保留静态内置表标签（若有）或 slug。
    if (!trimmed) continue;
    Object.defineProperty(labels, slug, {
      value: trimmed,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return labels;
}

function displayModelName(
  model: string,
  labels?: Readonly<Record<string, string>>,
): string {
  return labels && Object.prototype.hasOwnProperty.call(labels, model)
    ? labels[model]!
    : model;
}

function modelOptionLabel(
  model: string,
  load: ModelPickerLoad | undefined,
  loc: Locale,
  labels?: Readonly<Record<string, string>>,
): string {
  const display = displayModelName(model, labels);
  if (!load) return display;
  const percent = load.loads?.get(model.trim().toLowerCase());
  const label = percent === undefined
    ? t('card.models.load_unknown', undefined, loc)
    : t('card.models.load_percent', { percent }, loc);
  return `${display} · ${label}`;
}

function modelLoadNote(load: ModelPickerLoad | undefined, loc: Locale) {
  if (!load) return [];
  return [{ tag: 'div', text: { tag: 'plain_text', content: load.checkedAt === null
    ? t('card.models.load_unavailable', undefined, loc)
    : t('card.models.load_snapshot', { time: new Date(load.checkedAt).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' }, loc),
  } }];
}

function sessionCliId(ds: DaemonSession) {
  return ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId ?? getBot(ds.larkAppId).config.cliId;
}

function sessionModelCatalogueContext(ds: DaemonSession, bot: BotConfig) {
  const session = ds.session;
  const snapshot = session.cliLaunchSnapshot;
  const launch = snapshot ?? session;
  const cliId = launch.cliId ?? bot.cliId;
  const inheritsLaunchShape = !snapshot && !session.agentFrozen && cliId === bot.cliId;
  const wrapper = launch.wrapperCli ?? (inheritsLaunchShape ? bot.wrapperCli : undefined);
  const launchMode = launch.cliLaunchMode ?? (inheritsLaunchShape ? bot.cliLaunchMode : undefined);
  const botExecutable = bot.cliRuntime?.executable ?? bot.cliPathOverride;
  const executable = launch.cliRuntime ? runtimePathOverride(launch.cliRuntime)
    : launch.cliPathOverride ?? (inheritsLaunchShape ? botExecutable : undefined);
  const configDir = session.cliConfigDir ?? (inheritsLaunchShape ? bot.cliConfigDir : undefined);
  const adopted = !!(ds.adoptedFrom || session.adoptedFrom || ds.initConfig?.adoptMode);
  const key = selectionKeyForBot(cliId, wrapper, launchMode);
  const matchesBot = !adopted && !snapshot && !session.cliInstanceBinding && !session.existingAppServerEndpoint && !session.sharedServer && cliId === bot.cliId
    && (wrapper?.trim() || '') === (bot.wrapperCli?.trim() || '') && launchMode === bot.cliLaunchMode
    && (!!wrapper || executable === botExecutable) && configDir === bot.cliConfigDir
    && (session.codexProfile ?? undefined) === bot.codexProfile;
  // A one-shot probe cannot target a per-session account/profile or an
  // externally launched adopt target. Unknown launchers must not substitute
  // the host's native CLI catalogue either.
  const canProbe = !adopted && !session.cliInstanceBinding && !session.existingAppServerEndpoint && !session.sharedServer
    && !session.codexProfile && (!configDir || (matchesBot && cliSupportsConfigDir(cliId)))
    && !!lookupCliSelectionForBotShape(cliId, wrapper, launchMode)
    && (matchesBot || !executable);
  // configDir 是本次探测实际读取的配置根：探测在途时管理员切换 Bot 的
  // cliConfigDir，前后两次上下文的 configDir 不同，旧 live 结果必须判为不兼容。
  return { key, matchesBot, canProbe, configDir };
}

export { DEFAULT_MODEL_VALUE_PATTERN, MODEL_SLUG_PATTERN };

/**
 * Resolve the model-catalogue selection for THIS session's frozen CLI shape.
 * The catalogue functions take a "selection key" (cliId + wrapperCli +
 * launchMode), not a bare cliId — probing a `ttadk codex` session with the
 * bare 'codex' key returns the native codex list instead of the gateway's.
 * Probe inputs (custom executable, injected env, runtime cache identity) are
 * derived through the same helper as the dashboard endpoint so the menu sees
 * exactly the runtime the session is running.
 */

/** 最终选择器目录：models 是可渲染选项；replaceBuiltIn 表示 Claude 替换目录的严格代际。 */
export interface ResolvedPickerCatalogue {
  readonly models: readonly string[];
  /**
   * true 时 models 是 settings modelPicker 声明的独占权威集合：
   * configured/custom/active/pinned/静态内置都不得回灌为选项，当前值只作占位状态。
   */
  readonly replaceBuiltIn: boolean;
  /** Optional `modelId -> displayName` labels from live/static capabilities. */
  readonly modelLabels?: Readonly<Record<string, string>>;
}

/**
 * 探测模型选择键对应的 live 目录，并带回与模型列表同源的目录元数据。
 * `replaceBuiltIn` 来自 Claude settings 的 `modelPicker.replaceBuiltInOptions`
 * （服务层让标记与 models 共用同一次 settings 快照与缓存条目）。任何失败
 * fail-soft 为「无 live、非严格」，由调用方回退静态/既有合并逻辑。
 */
interface LiveCatalogueResult {
  models: readonly string[] | null;
  replaceBuiltIn: boolean;
  modelLabels?: Readonly<Record<string, string>>;
}

const emptyLiveCatalogue: LiveCatalogueResult = Object.freeze({ models: null, replaceBuiltIn: false });

async function detectPickerCatalogueWithProbe(
  key: string,
  probe: ModelCatalogProbeContext,
): Promise<LiveCatalogueResult> {
  try {
    const catalog = await detectModelCatalog(key, {
      runtimeContext: probe.runtimeContext,
      probeEnv: probe.probeEnv,
      probeSettingsEnv: probe.probeSettingsEnv,
      probeConfigDir: probe.configDir,
      runtimeExecutable: probe.runtimeExecutable,
      adapterFactory: requestedCliId => createCliAdapterSync(
        requestedCliId,
        requestedCliId === probe.cliId ? probe.runtimeExecutable : undefined,
        requestedCliId === probe.cliId && probe.configDir ? { configDir: probe.configDir } : undefined,
      ),
    });
    const modelLabels = capabilitiesModelLabels(catalog?.modelCapabilities);
    return {
      models: catalog?.models ?? null,
      replaceBuiltIn: catalog?.claudePickerReplace === true,
      ...(modelLabels ? { modelLabels } : {}),
    };
  } catch {
    return { models: null, replaceBuiltIn: false };
  }
}

async function detectPickerCatalogue(
  key: string,
  botConfig: BotConfig | undefined,
): Promise<{
  models: readonly string[] | null;
  replaceBuiltIn: boolean;
  modelLabels?: Readonly<Record<string, string>>;
}> {
  try {
    const probe = modelCatalogProbeContext(key, botConfig, process.env);
    if (!probe.canProbe) return { models: null, replaceBuiltIn: false };
    return await detectPickerCatalogueWithProbe(key, probe);
  } catch {
    return { models: null, replaceBuiltIn: false };
  }
}

function pickerUsesBotModels(config: BotConfig, matchesBot: boolean): boolean {
  return matchesBot && botAcceptsLaunchModel(config)
    && (!isTtadkWrapper(config.wrapperCli) || ttadkAcceptsModel(config.wrapperCli));
}

function sessionHasCustomOnlyCatalogue(ds: DaemonSession): boolean {
  try {
    const config = getBot(ds.larkAppId).config;
    return config.customModelsOnly === true
      && pickerUsesBotModels(config, sessionModelCatalogueContext(ds, config).matchesBot);
  } catch {
    return false;
  }
}

/**
 * 空模型目录时卡片该显示哪条指引。
 *
 * - `customModelsOnly` 下候选被配置收敛为空：指引去更新 Bot 配置（既有文案）。
 * - 普通受管 Relay 话题没有内置候选（Relay 是 Claude Code 分支，模型由网关
 *   公布，适配器不提供 modelChoices）：给出话题内 `/modelpin <模型 ID>` 的
 *   固定路径，而不是让用户去终端找原生 `/model`——飞书话题里的用户不接触 TTY。
 * - 接管（/adopt）或独立启动的会话与 Bot 配置形态不匹配（matchesBot=false），
 *   customModels 不继承，仍提示终端内原生 `/model`，切换逻辑不变。
 */
export function resolveEmptyModelHintKey(ds: DaemonSession): string {
  if (sessionHasCustomOnlyCatalogue(ds)) {
    return 'card.reply_actions.custom_models_empty';
  }
  if (sessionCliId(ds) === 'relay') {
    try {
      const config = getBot(ds.larkAppId).config;
      if (sessionModelCatalogueContext(ds, config).matchesBot) {
        return 'card.reply_actions.model_empty_relay_pin';
      }
    } catch {
      // 配置读取异常时回退通用指引，卡片仍可渲染。
    }
  }
  return 'card.reply_actions.model_empty';
}

/**
 * Bot 默认菜单的单次目录解析（默认菜单另有 defaultModelPickerData 的多轮
 * 代际重试与 resolveConsistentDefaultPickerData 最终收敛）。
 */
async function resolvedPickerCatalogue(
  appId: string, session?: DaemonSession,
): Promise<ResolvedPickerCatalogue> {
  const context = (config: BotConfig) => session ? sessionModelCatalogueContext(session, config) : {
    key: selectionKeyForBot(config.cliId, config.wrapperCli, config.cliLaunchMode),
    matchesBot: true,
    canProbe: defaultBotCanProbe(config),
    // 与 sessionModelCatalogueContext 返回的有效配置根对齐，供 compatible 比对。
    configDir: config.cliConfigDir,
  };
  const before = getBot(appId).config;
  const launch = context(before);
  const customOnly = before.customModelsOnly && pickerUsesBotModels(before, launch.matchesBot);
  const liveCatalogue = launch.canProbe && !customOnly
    ? await detectPickerCatalogue(launch.key, launch.matchesBot ? before : undefined)
    : { models: null, replaceBuiltIn: false };
  const config = getBot(appId).config;
  const current = context(config);
  // 探测在途时配置可能变化（例如管理员开启 readIsolation，使共享 probe 上下文
  // 对当前配置判定禁探）。await 后用同一个 modelCatalogProbeContext 对当前配置
  // 重新判定可探测性；禁探或身份变化时丢弃旧 live 结果，回退静态候选。
  // 未知/已移除的恢复 CLI 会让 probe 上下文解析抛错，这里 fail-soft 按不可探测处理。
  let probeStillAllowed = true;
  try {
    const currentProbe = modelCatalogProbeContext(
      launch.key,
      current.matchesBot ? config : undefined,
      process.env,
    );
    probeStillAllowed = currentProbe.canProbe;
  } catch {
    probeStillAllowed = false;
  }
  const useConfigured = pickerUsesBotModels(config, current.matchesBot);
  const custom = useConfigured ? config.customModels ?? [] : [];
  const accepts = session ? isSessionModelPickerValue : (model: string) => DEFAULT_MODEL_VALUE_PATTERN.test(model);
  if (useConfigured && config.customModelsOnly) {
    return { models: normalizeCustomModelList(custom, accepts), replaceBuiltIn: false };
  }
  const compatible = launch.key === current.key && launch.matchesBot === current.matchesBot
    && launch.configDir === current.configDir && current.canProbe && probeStillAllowed;
  // R13：Claude settings 的 replaceBuiltInOptions 是「替换内置目录」语义——
  // 声明 options 是该配置代际下唯一权威集合。只有探测上下文代际兼容、标记与
  // models 同源时才走严格分支；configured/custom/active/pinned/静态内置一律不
  // 回灌为选项（当前值由卡片 placeholder 作状态文本展示）。代际不兼容时丢弃
  // 旧 live，落到下方既有合并/回退逻辑。
  if (compatible && liveCatalogue.replaceBuiltIn) {
    return {
      models: [...new Set((liveCatalogue.models ?? []).filter(accepts))],
      replaceBuiltIn: true,
    };
  }
  const models = mergeModelChoices(staticModelChoices(current.key), compatible ? liveCatalogue.models : null).models;
  const activeModel = session?.activeModel?.trim() || session?.session.model?.trim();
  const fallback = [useConfigured ? config.model : undefined, activeModel, session?.session.modelPin?.model]
    .filter((model): model is string => !!model && !models.includes(model));
  const safeCustom = normalizeCustomModelList(custom, accepts);
  return {
    models: [...new Set([...safeCustom, ...fallback, ...models].filter(accepts))],
    replaceBuiltIn: false,
    ...(compatible && liveCatalogue.modelLabels ? { modelLabels: liveCatalogue.modelLabels } : {}),
  };
}

async function resolvedPickerModels(
  appId: string, session?: DaemonSession,
): Promise<readonly string[]> {
  return (await resolvedPickerCatalogue(appId, session)).models;
}

/* ------------------------------------------------------------------ */
/* Session picker convergence layer (PR #4075): snapshot the exact     */
/* query inputs before the async catalogue/load reads, re-read after,   */
/* retry once on drift, and expose isCurrent/canApply gates for the    */
/* card delivery and callback paths.                                   */
/* ------------------------------------------------------------------ */

interface PickerSourceSnapshot {
  key: string;
  config: BotConfig;
  useConfigured: boolean;
  customModelsOnly: boolean;
  modelProbe: ModelCatalogProbeContext | undefined;
  loadProbe: ModelCatalogProbeContext | undefined;
  cwd: string | undefined;
  queryKey: string;
  choiceKey: string;
}

function pickerSource(appId: string, session: DaemonSession | undefined, includeLoad: boolean): PickerSourceSnapshot {
  const config = getBot(appId).config;
  const ctx = session ? sessionModelCatalogueContext(session, config) : {
    key: selectionKeyForBot(config.cliId, config.wrapperCli, config.cliLaunchMode),
    matchesBot: true,
    canProbe: defaultBotCanProbe(config),
    configDir: config.cliConfigDir,
  };
  const { key, matchesBot, canProbe, configDir } = ctx;
  const useConfigured = pickerUsesBotModels(config, matchesBot);
  const customModelsOnly = useConfigured && config.customModelsOnly === true;
  const nativeLoad = includeLoad && matchesBot
    && traexNativeLoadEligible(key, config, session?.session.backendType);
  let probe: ModelCatalogProbeContext | undefined;
  if (canProbe && (!customModelsOnly || nativeLoad)) {
    try {
      const context = modelCatalogProbeContext(key, matchesBot ? config : undefined, process.env);
      if (context.canProbe) probe = context;
    } catch { /* A failed probe setup leaves the configured/static catalogue available. */ }
  }
  const modelProbe = customModelsOnly ? undefined : probe;
  const loadProbe = nativeLoad && probe?.runtimeContext ? probe : undefined;
  const cwd = loadProbe ? session?.session.workingDir : undefined;
  // Only inputs used by the asynchronous queries belong here. The configured
  // list, active model and pin are read again when assembling the result.
  const queryKey = JSON.stringify([
    key, configDir ?? '', !!modelProbe, !!loadProbe,
    probe?.runtimeContext, probe?.runtimeExecutable, probe?.fingerprint, probe?.configDir, cwd,
  ]);
  const choiceKey = JSON.stringify([
    queryKey, customModelsOnly, useConfigured && config.customModels, useConfigured && config.model,
    config.cliConfigDir ?? '',
  ]);
  return { key, config, useConfigured, customModelsOnly, modelProbe, loadProbe, cwd, queryKey, choiceKey };
}

function pickerModels(
  source: PickerSourceSnapshot,
  live: {
    models: readonly string[] | null;
    replaceBuiltIn: boolean;
    modelLabels?: Readonly<Record<string, string>>;
  } | null,
  session?: DaemonSession,
): ResolvedPickerCatalogue {
  const { config, useConfigured } = source;
  const custom = useConfigured ? config.customModels ?? [] : [];
  const accepts = session ? isSessionModelPickerValue : (model: string) => DEFAULT_MODEL_VALUE_PATTERN.test(model);
  if (source.customModelsOnly) {
    return { models: normalizeCustomModelList(custom, accepts), replaceBuiltIn: false };
  }
  // The convergence loop only accepts a live reply when the query-input
  // snapshot matched before/after the reads; the replaceBuiltIn flag shares
  // the catalogue call's settings snapshot, so the strict exclusive set is
  // generation-consistent. On drift/exhaustion or probe failure (live null /
  // models null), native probeable Claude sessions must still enforce any
  // active settings replaceBuiltIn strict list instead of leaking built-in
  // or fallback models.
  if (live?.replaceBuiltIn) {
    return {
      models: [...new Set((live.models ?? []).filter(accepts))],
      replaceBuiltIn: true,
    };
  }
  if ((!live || live.models === null) && source.key === 'claude-code' && source.modelProbe) {
    const strict = session
      ? readSessionStrictModels(session)
      : freshClaudeStrictModels(source.config, source.key, process.env);
    if (strict !== null) {
      return {
        models: [...new Set(strict.filter(accepts))],
        replaceBuiltIn: true,
      };
    }
  }
  const models = mergeModelChoices(staticModelChoices(source.key), live?.models ?? null).models;
  const activeModel = session?.activeModel?.trim() || session?.session.model?.trim();
  const fallback = [useConfigured ? config.model : undefined, activeModel, session?.session.modelPin?.model]
    .filter((model): model is string => !!model && !models.includes(model));
  const safeCustom = normalizeCustomModelList(custom, accepts);
  return {
    models: [...new Set([...safeCustom, ...fallback, ...models].filter(accepts))],
    replaceBuiltIn: false,
    ...(live?.modelLabels ? { modelLabels: live.modelLabels } : {}),
  };
}

export interface ResolvedPickerData extends ResolvedPickerCatalogue {
  load: ModelPickerLoad;
  customModelsOnly: boolean;
  cliConfigDir: string;
  /** True when the assembled result still matches the current bot config. */
  isCurrent: () => boolean;
  /** True when at least one query pass converged and the config is still current. */
  canApply: () => boolean;
}

async function resolvePickerData(
  appId: string, session: DaemonSession | undefined, includeLoad: boolean,
): Promise<ResolvedPickerData> {
  let source = pickerSource(appId, session, includeLoad);
  const initialKey = source.key;
  let live: {
    models: readonly string[] | null;
    replaceBuiltIn: boolean;
    modelLabels?: Readonly<Record<string, string>>;
  } | null = null;
  let load: ModelPickerLoad = unknownLoad;
  let stable = false;
  let cliSwitched = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const previous = source;
    const [catalogue, metadata] = await Promise.all([
      previous.modelProbe
        ? detectPickerCatalogueWithProbe(previous.key, previous.modelProbe)
        : Promise.resolve({ models: null, replaceBuiltIn: false }),
      previous.loadProbe ? pickerLoadFromProbe(previous.loadProbe, previous.cwd) : Promise.resolve(unknownLoad),
    ]);
    source = pickerSource(appId, session, includeLoad);
    // The initiating card is bound to its CLI selection. Its caller discards
    // the card on a CLI switch, so don't launch a probe for a different CLI.
    if (source.key !== previous.key) {
      cliSwitched = true;
      break;
    }
    if (source.queryKey === previous.queryKey) {
      live = catalogue;
      load = metadata;
      stable = true;
      break;
    }
  }
  // After repeated changes display only the current configured/static choices.
  // A card callback can wait for the bot mutation gate after this read.
  const choiceKey = source.choiceKey;
  const isCurrent = () => {
    if (cliSwitched) return false;
    const latest = pickerSource(appId, session, includeLoad);
    return latest.key === initialKey && latest.choiceKey === choiceKey;
  };
  const catalogue = pickerModels(source, stable ? live : null, session);
  return {
    models: catalogue.models,
    replaceBuiltIn: catalogue.replaceBuiltIn,
    ...(catalogue.modelLabels ? { modelLabels: catalogue.modelLabels } : {}),
    load,
    customModelsOnly: source.customModelsOnly,
    cliConfigDir: source.config.cliConfigDir ?? '',
    isCurrent,
    canApply: () => stable && isCurrent(),
  };
}

/** The picker and callback resolve the same session-specific catalogue. */
export function sessionModelPickerData(
  ds: DaemonSession,
  { includeLoad = true }: { includeLoad?: boolean } = {},
): Promise<ResolvedPickerData> {
  return resolvePickerData(ds.larkAppId, ds, includeLoad);
}

export function sessionModelChoices(ds: DaemonSession): Promise<readonly string[]> {
  return resolvePickerData(ds.larkAppId, ds, false).then(data => data.models);
}

/**
 * 写话题 modelPin 前的新鲜 replace 名单复核（R18）：点击时的
 * `sessionModelChoices` 可能在 mutation 锁等待期间过期——settings 从 append
 * 翻到 replace 后，旧名单里的内置模型不应再落 pin。复用会话自己的 probe
 * 上下文边界（canProbe=false 的隔离/重定向根不读源 profile；显式网关
 * override 由 helper 禁用 picker）。返回当前生效的严格声明名单；
 * 非 replace / 不可探测 / 任何异常均返回 null（调用方回退既有校验）。
 */
export function readSessionStrictModels(ds: DaemonSession): readonly string[] | null {
  try {
    const config = getBot(ds.larkAppId).config;
    const ctx = sessionModelCatalogueContext(ds, config);
    // R20 边界收口：只对原生 Claude 选择键生效（Codex/ttadk 等不得套用
    // Claude settings 名单）；会话自身的 canProbe 已编码 adopt/绑定/端点/
    // codexProfile/会话与 Bot 的 cliConfigDir 匹配/readIsolation 等边界，
    // 不满足时绝不回退读宿主 ~/.claude 或其它 profile。
    if (ctx.key !== 'claude-code' || !ctx.canProbe) return null;
    // R19：Bot 级 customModelsOnly 独占轴优先（与 resolvedPickerCatalogue
    // 的 custom-only 早返回同源）。
    if (config.customModelsOnly === true && pickerUsesBotModels(config, ctx.matchesBot)) {
      return null;
    }
    // R26：读写配置根必须与卡片读侧同源（resolvedPickerCatalogue 用
    // `launch.matchesBot ? before : undefined` 构造 probe）。会话冻结形态
    // 与 Bot 不匹配但仍可探测时（典型：agentFrozen 的原生 /cli 会话未继承
    // Bot 的 cliConfigDir，ctx={matchesBot:false, canProbe:true,
    // configDir:undefined}），选择器读宿主默认根；这里若仍传 Bot config，
    // 会读到 Bot profile 的另一份 replace 名单——卡片列出的会话根模型被误拒、
    // Bot profile 的模型反被放行（Kimi R25 review 6163394352 阻断 1）。
    const probeBotConfig = ctx.matchesBot ? config : undefined;
    // 共享 helper 内部再走 probe 上下文与显式网关/快照边界。
    return freshClaudeStrictModels(probeBotConfig, ctx.key, process.env);
  } catch {
    return null;
  }
}

/**
 * 会话 modelPin 写入的统一授权（R24）：供 /modelpin 直接命令与卡片路径复用。
 * 严格遵循会话自身的 adopt/绑定/冻结 profile 形态——customModelsOnly 是 Bot
 * 级独占名单轴，卡片目录（pickerModels）对所有 CLI 选择键都只给 customModels，
 * 命令写入必须同源约束（Relay/Cursor 等非 Claude 键此前在原生 Claude 分支前
 * 直接放行，可绕过管理员配置的候选名单）；该轴只在会话形态与 Bot 匹配时生效，
 * 避免对 adopt 会话误约束。原生 Claude 键在此之外还过 settings modelPicker
 * 严格名单。任何配置读取异常 fail-open 给 pin 写入器既有的语法/能力校验。
 * 返回 null 表示放行，否则返回拒绝原因。
 */
export function authorizeSessionPinModel(
  ds: DaemonSession,
  model: string,
): { reason: 'model_not_in_custom_picker' | 'config_selection_changed' } | null {
  let config: BotConfig;
  let ctx: ReturnType<typeof sessionModelCatalogueContext>;
  try {
    config = getBot(ds.larkAppId).config;
    ctx = sessionModelCatalogueContext(ds, config);
  } catch {
    return null;
  }
  const customOnlyMatchesBot = config.customModelsOnly === true
    && pickerUsesBotModels(config, ctx.matchesBot);
  const candidate = typeof model === 'string' && !/[\u0000-\u001f\u007f-\u009f]/.test(model) && model === model.trim()
    ? model
    : '';
  if (customOnlyMatchesBot) {
    // Bot customModelsOnly 已确认生效：原生 Claude 与非 Claude 统一走无外部 I/O 的
    // 归一化白名单校验，拒绝空串与非白名单值；若读取 customModels 异常则 fail-closed。
    if (!candidate || !isSessionModelPickerValue(candidate)) {
      return { reason: 'model_not_in_custom_picker' };
    }
    try {
      const allowedCustom = normalizeCustomModels(config.customModels);
      return allowedCustom?.includes(candidate) ? null : { reason: 'model_not_in_custom_picker' };
    } catch {
      return { reason: 'model_not_in_custom_picker' };
    }
  }
  if (ctx.key !== 'claude-code' || !ctx.canProbe) return null;
  const strict = readSessionStrictModels(ds);
  if (strict && (!candidate || !strict.includes(candidate))) {
    return { reason: 'config_selection_changed' };
  }
  return null;
}

type ModelPickerAction = 'reply_model_pick' | 'session_model_pick';

export function claudeSettingsPickerVersion(ds: DaemonSession): string {
  const effort = sessionReasoningControl(ds);
  return JSON.stringify([
    ds.workerGeneration, ds.cliReadyGeneration, ds.session.modelPin?.setAt, ds.session.modelPin?.model,
    ds.activeModel, ds.session.model, resolveSessionLaunchModel(ds, getBot(ds.larkAppId).config), effort?.selected,
  ]);
}

export function buildSessionModelPickerCard(
  ds: DaemonSession,
  rootId: string,
  models: readonly string[],
  currentModel: string | undefined,
  loc: Locale,
  action: ModelPickerAction = 'reply_model_pick',
  load?: ModelPickerLoad,
  privateRecipient?: string,
  modelLabels?: Readonly<Record<string, string>>,
): string {
  // Only render slugs the inject path would accept: a live-detected catalogue
  // entry with exotic characters must not render into a dead option.
  const cliId = sessionCliId(ds);
  const claude = sessionUsesClaudeCode(ds);
  const claudeEffort = claude ? sessionReasoningControl(ds) : undefined;
  const botConfig = claude || ds.session.modelPin ? getBot(ds.larkAppId).config : undefined;
  const pin = ds.session.modelPin;
  const pinView = pin ? resolveSessionModelPinView(ds, botConfig) : undefined;
  const selection = claude ? pin?.model ?? resolveSessionLaunchModel(ds, botConfig) : currentModel;
  const observedModel = claude ? ds.activeModel : currentModel;
  const observationIsCurrent = !claude || (!ds.session.suspendedColdResume && !ds.statuslineActiveModelStale && !ds.activeModelFromSeed);
  const observedEffort = ds.activeModelFromSeed ? undefined : ds.activeReasoningEffort;
  const startupModelOverride = claude && (ds.session.cliLaunchSnapshot?.startupCommands ?? botConfig?.startupCommands)
    ?.some(command => /^\/model\s+\S/i.test(command.trim()));
  const safeModels = limitModelOptions(models.filter(model => MODEL_SLUG_PATTERN.test(model)), selection, false, observedModel);
  // 重名显示名（多个 BYOK provider 同名）在选项与占位符里统一追加 slug 消歧；
  // 当前选择不在选项集时把它纳入消歧范围，保证占位符与选项文案一致。
  const labelScope = selection && !safeModels.includes(selection) ? [selection, ...safeModels] : safeModels;
  const resolvedLabels = resolveModelChoiceLabels(cliId, labelScope, modelLabels);
  const labels = disambiguateCardModelLabels(labelScope, resolvedLabels) ?? resolvedLabels;
  const effort = !claude && action === 'session_model_pick' ? topicReasoningControl(ds) : undefined;
  // 最终文案（含「当前」标记）再做一轮唯一性保证，避免装饰后缀与某个原始名相撞。
  const currentSuffix = observationIsCurrent ? ` ${t('card.reply_actions.model_current', undefined, loc)}` : '';
  const sessionOptions = uniquifyOptionTexts(safeModels.map(model => ({
    value: model,
    text: modelOptionLabel(model, load, loc, labels) + (observationIsCurrent && model === observedModel ? currentSuffix : ''),
  })));
  const binding = {
    session_id: ds.session.sessionId, root_id: rootId, lark_app_id: ds.larkAppId, chat_id: ds.chatId,
    ...(claude ? { claude_settings_version: claudeSettingsPickerVersion(ds), picker_action: action,
      ...(privateRecipient ? { private_recipient: privateRecipient } : {}) } : {}),
  };
  const effortBinding = {
    ...binding,
    expected_model: currentModel ?? '',
    expected_effort: ds.session.topicReasoningEffort?.effort ?? '',
    expected_effort_model: ds.session.topicReasoningEffort?.model ?? '',
    worker_generation: String(ds.workerGeneration ?? 0), cli_generation: String(ds.cliReadyGeneration ?? 0),
  };
  const effortElements = effort && effort.choices.length ? [
    { tag: 'div', text: { tag: 'plain_text', content: t('card.topic_effort.title', undefined, loc) } },
    { tag: 'action', actions: [{ tag: 'select_static',
      placeholder: { tag: 'plain_text', content: effort.selected ?? t('card.topic_effort.title', undefined, loc) },
      ...(effort.selected && effort.choices.includes(effort.selected) ? { initial_option: effort.selected } : {}),
      options: effort.choices.map(level => ({ text: { tag: 'plain_text', content: level }, value: level })),
      value: { action: 'session_effort_pick', ...effortBinding },
    }] },
    { tag: 'div', text: { tag: 'plain_text', content: t('card.topic_effort.state', { active: effort.active ?? '—', selected: effort.selected ?? '—' }, loc) } },
    ...(effort.pending ? [
      { tag: 'div', text: { tag: 'plain_text', content: t('card.topic_effort.reload_note', undefined, loc) } },
      { tag: 'action', actions: [{ tag: 'button', type: 'primary',
        text: { tag: 'plain_text', content: t('card.topic_effort.apply', undefined, loc) },
        value: { action: 'session_effort_apply', effort: effort.selected, ...effortBinding },
      }] },
    ] : []),
  ] : [];
  return fitModelPickerCardToBudget({
    config: { wide_screen_mode: true },
    elements: [
      { tag: 'markdown', content: `**${t(claude ? 'card.session_settings.title' : 'card.reply_actions.model_title', undefined, loc)}**` },
      ...(claude ? [
        { tag: 'div', text: { tag: 'plain_text', content: t('card.session_settings.active', {
          model: !ds.activeModelFromSeed ? ds.activeModel ?? '—' : '—',
          effort: observedEffort && isCodexReasoningEffort(observedEffort)
            ? t(`card.effort.${observedEffort}`, undefined, loc) : observedEffort ?? '—',
        }, loc) } },
        { tag: 'div', text: { tag: 'plain_text', content: t('card.session_settings.scope', undefined, loc) } },
        { tag: 'div', text: { tag: 'plain_text', content: t('card.session_settings.model', undefined, loc) } },
      ] : [{ tag: 'div', text: { tag: 'plain_text', content: loc === 'en'
        ? 'Choosing a model saves a topic pin. Higher-priority launch overrides remain in effect; otherwise the CLI restarts with conversation history and background terminal tasks stop.'
        : '选择模型会保存话题固定；存在更高优先级覆盖时保留覆盖，否则重启 CLI 并保留对话上下文，后台终端任务会停止。' } }]),
      ...(safeModels.length ? [{
        tag: 'action',
        actions: [{
          tag: 'select_static',
          placeholder: { tag: 'plain_text', content: selection ? displayModelName(selection, labels) : t(claude ? 'card.models.cli_default' : 'card.reply_actions.model', undefined, loc) },
          ...(selection && safeModels.includes(selection) ? { initial_option: selection } : {}),
          options: sessionOptions.map(option => ({ text: { tag: 'plain_text', content: option.text }, value: option.value })),
          value: { action, ...binding },
        }],
      }] : [{ tag: 'markdown', content: t(resolveEmptyModelHintKey(ds), undefined, loc) }]),
      ...(startupModelOverride ? [{ tag: 'div', text: { tag: 'plain_text',
        content: t('card.session_settings.startup_model_override', undefined, loc) } }] : []),
      ...(pin ? [
        ...(!claude ? [{ tag: 'div', text: { tag: 'plain_text', content: modelPinText(pinView) } }]
          : pinView?.shadowedBy ? [{ tag: 'div', text: { tag: 'plain_text',
            content: t('card.session_settings.launch_override', { model: pinView.launchModel ?? '—' }, loc) } }] : []),
        { tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: t('card.session_settings.unpin', undefined, loc) },
          value: { action: 'session_model_unpin', expected_pin_set_at: pin.setAt, ...binding } }] },
      ] : []),
      ...(claudeEffort?.choices.length ? [
        { tag: 'div', text: { tag: 'plain_text', content: t('card.session_settings.effort', undefined, loc) } },
        { tag: 'action', actions: [{ tag: 'select_static',
          placeholder: { tag: 'plain_text', content: t('card.effort.select', undefined, loc) },
          ...(claudeEffort.selected ? { initial_option: claudeEffort.selected } : {}),
          ...(claudeEffort.claude?.disabledBy ? { disabled: true } : {}),
          options: claudeEffort.choices.map(level => ({ text: { tag: 'plain_text', content: t(`card.effort.${level}`, undefined, loc) }, value: level })),
          value: { action: 'session_effort_pick', ...binding },
        }] },
        ...(claudeEffort.claude?.disabledBy ? [{ tag: 'div', text: { tag: 'plain_text',
          content: t(`card.effort.claude_${claudeEffort.claude.disabledBy}_override`, undefined, loc) } }] : []),
      ] : []),
      ...modelLoadNote(claude ? undefined : load, loc),
      ...effortElements,
    ],
  });
}

export async function deliverSessionModelPicker(
  ds: DaemonSession, rootId: string, operator: string, action: ModelPickerAction, loc: Locale,
  data: Awaited<ReturnType<typeof sessionModelPickerData>>,
  reply: (rootId: string, content: string, msgType?: string) => Promise<string>,
  canDeliver?: () => boolean,
): Promise<void> {
  const render = (recipient?: string) => buildSessionModelPickerCard(ds, rootId, data.models,
    ds.activeModel?.trim() || ds.session.model?.trim() || undefined, loc, action, data.load, recipient, data.modelLabels);
  const changed = () => reply(rootId, t('card.models.changed', undefined, loc));
  const deliveryAllowed = () => data.isCurrent() && (!canDeliver || canDeliver());
  if (!deliveryAllowed()) { await changed(); return; }
  const privateRecipient = sessionUsesClaudeCode(ds) && ds.scope === 'chat' && ds.chatType !== 'p2p'
    ? operator : undefined;
  // A failed private send can yield before the visible fallback is attempted.
  await deliverEphemeralOrReply(ds, operator, render(privateRecipient), 'interactive',
    () => deliveryAllowed() ? reply(rootId, render(), 'interactive') : changed());
}

function sessionModelPickerBlockReason(
  ds: DaemonSession,
  operatorOpenId: string,
  operatorUnionId: string | undefined,
  loc: Locale,
): string | undefined {
  if (!canOperate(ds.larkAppId, ds.chatId, operatorOpenId, operatorUnionId)) {
    return t('daemon.cmd_allowed_users_only', { cmd: '/models' }, loc);
  }
  if (isSessionTransferring(ds)) {
    return t('cmd.session.transfer_in_progress', undefined, loc);
  }
  if (sessionUsesClaudeCode(ds) && (!supportsClaudeSessionSettings(ds) || ds.session.principalLane)) {
    return t('card.session_settings.unsupported', undefined, loc);
  }
  if ((!ds.worker || ds.worker.killed) && !(supportsClaudeSessionSettings(ds) && ds.session.suspendedColdResume)) {
    return t('daemon.cmd_needs_active_cli', { cmd: '/models' }, loc);
  }
  if (!cliSupportsSessionModelAction(sessionCliId(ds), { dshRuntime: getBot(ds.larkAppId).config.dshRuntime })) {
    return t('card.reply_actions.model_unsupported', undefined, loc);
  }
  return undefined;
}

/** Read-only shortcut: a short-lived catalogue helper creates no conversation
 * and never changes the model of the running CLI. */
export async function showSessionModelPicker(
  ds: DaemonSession,
  rootId: string,
  operatorOpenId: string,
  operatorUnionId: string | undefined,
  reply: (rootId: string, content: string, msgType?: string) => Promise<string>,
  loc: Locale,
): Promise<void> {
  const notice = sessionModelPickerBlockReason(ds, operatorOpenId, operatorUnionId, loc);
  if (notice) { await reply(rootId, notice); return; }
  const worker = ds.worker;
  const generation = ds.workerGeneration;
  const cliReadyGeneration = ds.cliReadyGeneration;
  const cliId = sessionCliId(ds);
  const canStillDeliver = (): boolean =>
    sessionModelPickerBlockReason(ds, operatorOpenId, operatorUnionId, loc) === undefined
    && ds.worker === worker
    && ds.workerGeneration === generation
    && ds.cliReadyGeneration === cliReadyGeneration
    && sessionCliId(ds) === cliId;
  const data = await sessionModelPickerData(ds);
  if (!canStillDeliver()) {
    await reply(rootId, t('card.models.changed', undefined, loc));
    return;
  }
  await deliverSessionModelPicker(ds, rootId, operatorOpenId, 'session_model_pick', loc, data, reply, canStillDeliver);
}

export function defaultModelSelectionKey(appId: string): string {
  const cfg = getBot(appId).config;
  return selectionKeyForBot(cfg.cliId, cfg.wrapperCli, cfg.cliLaunchMode);
}

export function defaultModelChoices(appId: string): Promise<readonly string[]> {
  return resolvedPickerModels(appId);
}

/** 默认模型卡片数据；cliConfigDir 是 models 对应的配置目录代际。 */
export interface DefaultModelPickerData {
  models: readonly string[];
  modelLabels?: Readonly<Record<string, string>>;
  load: ModelPickerLoad;
  customModelsOnly: boolean;
  cliConfigDir: string;
  /** Claude settings replaceBuiltInOptions 严格目录代际（与 models 同源）。 */
  replaceBuiltIn: boolean;
  /** 完整查询/装配代际签名（启动器身份/配置目录/环境指纹/严格轴/自定义列表/当前默认模型）。 */
  generation: string;
}

/** defaultModelPickerData 内层配置稳定重试上限；耗尽返回 null 由外层处理。 */
const DEFAULT_PICKER_DATA_MAX_ATTEMPTS = 4;

interface DefaultPickerSnapshot {
  key: string;
  canProbe: boolean;
  probe: ModelCatalogProbeContext | undefined;
  useConfigured: boolean;
  customModelsOnly: boolean;
  loadEligible: boolean;
  generation: string;
}

function defaultPickerSnapshot(cfg: BotConfig): DefaultPickerSnapshot {
  const key = selectionKeyForBot(cfg.cliId, cfg.wrapperCli, cfg.cliLaunchMode);
  const canProbe = defaultBotCanProbe(cfg);
  const useConfigured = pickerUsesBotModels(cfg, true);
  const customModelsOnly = useConfigured && cfg.customModelsOnly === true;
  const loadEligible = traexNativeLoadEligible(key, cfg);
  let probe: ModelCatalogProbeContext | undefined;
  if (canProbe) {
    try {
      const context = modelCatalogProbeContext(key, cfg, process.env);
      if (context.canProbe) probe = context;
    } catch {
      probe = undefined;
    }
  }
  // 负载探针启用条件（后端代际 + 原生 TraeX 资格）与会话 queryKey 的
  // !!loadProbe 同源；后端在负载查询在途切换（tmux→remote-runner）时
  // 签名变化触发重试，旧负载结果被丢弃、负载显示未知。
  const generation = JSON.stringify([
    key,
    cfg.backendType ?? 'tmux',
    cfg.cliConfigDir ?? '',
    cfg.codexProfile ?? '',
    canProbe,
    !!probe,
    probe?.runtimeContext,
    probe?.runtimeExecutable,
    probe?.fingerprint,
    probe?.configDir,
    loadEligible,
    customModelsOnly,
    useConfigured && cfg.customModels,
    useConfigured && cfg.model,
  ]);
  return { key, canProbe, probe, useConfigured, customModelsOnly, loadEligible, generation };
}

/**
 * 默认菜单的完整代际签名，与会话路径 pickerSource 的 queryKey/choiceKey
 * 同源覆盖：CLI 选择键、配置目录、codexProfile、外层 canProbe、probe 的
 * 运行时上下文/可执行文件/环境指纹、严格轴、自定义模型列表与实际参与装配的
 * 当前默认模型。严格基于传入快照 cfg 计算，不重读全局 Bot 配置。
 */
export function defaultPickerGeneration(_appId: string, cfg: BotConfig): string {
  return defaultPickerSnapshot(cfg).generation;
}

export async function defaultModelPickerData(appId: string): Promise<DefaultModelPickerData | null> {
  const accepts = (model: string) => DEFAULT_MODEL_VALUE_PATTERN.test(model);
  for (let attempt = 0; attempt < DEFAULT_PICKER_DATA_MAX_ATTEMPTS; attempt++) {
    const cfg = getBot(appId).config;
    const snap = defaultPickerSnapshot(cfg);
    const [liveCatalogue, load] = await Promise.all([
      snap.probe && !snap.customModelsOnly
        ? detectPickerCatalogueWithProbe(snap.key, snap.probe)
        : Promise.resolve(emptyLiveCatalogue),
      snap.loadEligible && snap.probe?.runtimeContext
        ? pickerLoadFromProbe(snap.probe)
        : Promise.resolve(unknownLoad),
    ]);
    const current = getBot(appId).config;
    // 查询/负载在途期间启动器身份、配置目录、codexProfile、环境、严格轴、
    // 自定义列表或当前默认模型任一变化，都按新代际重试（最多四轮）；耗尽返回 null。
    if (snap.generation !== defaultPickerGeneration(appId, current)) {
      continue;
    }
    const useConfigured = pickerUsesBotModels(current, true);
    const customModelsOnly = useConfigured && current.customModelsOnly === true;
    const custom = useConfigured ? current.customModels ?? [] : [];
    if (customModelsOnly) {
      return {
        models: normalizeCustomModelList(custom, accepts),
        load,
        customModelsOnly: true,
        cliConfigDir: current.cliConfigDir ?? '',
        replaceBuiltIn: false,
        generation: snap.generation,
      };
    }
    if (liveCatalogue.replaceBuiltIn) {
      return {
        models: [...new Set((liveCatalogue.models ?? []).filter(accepts))],
        load,
        customModelsOnly: false,
        cliConfigDir: current.cliConfigDir ?? '',
        replaceBuiltIn: true,
        generation: snap.generation,
      };
    }
    if (liveCatalogue.models === null && snap.key === 'claude-code' && snap.probe) {
      const strict = freshClaudeStrictModels(current, snap.key, process.env);
      if (strict !== null) {
        return {
          models: [...new Set(strict.filter(accepts))],
          load,
          customModelsOnly: false,
          cliConfigDir: current.cliConfigDir ?? '',
          replaceBuiltIn: true,
          generation: snap.generation,
        };
      }
    }
    const merged = mergeModelChoices(staticModelChoices(snap.key), liveCatalogue.models).models;
    const fallback = useConfigured && current.model && !merged.includes(current.model)
      ? [current.model]
      : [];
    const safeCustom = normalizeCustomModelList(custom, accepts);
    return {
      models: [...new Set([...safeCustom, ...fallback, ...merged].filter(accepts))],
      ...(liveCatalogue.modelLabels ? { modelLabels: liveCatalogue.modelLabels } : {}),
      load,
      customModelsOnly: false,
      cliConfigDir: current.cliConfigDir ?? '',
      replaceBuiltIn: false,
      generation: snap.generation,
    };
  }
  // 预算内配置持续变化：最后一代的 cliConfigDir 不能证明 models 来自同一代
  // （configured/custom/live 可能跨代混合），返回 null 让消费方提示变更/不渲染，
  // 而不是把未验证的 last 当作一致数据。
  return null;
}

export function buildDefaultModelPickerCard(
  appId: string,
  models: readonly string[],
  currentModel: string | undefined,
  loc: Locale,
  selectionKey: string,
  reasoning?: { cliId: string; effort?: string },
  load?: ModelPickerLoad,
  customModelsOnly = false,
  /** 卡片渲染时 Bot 的 cliConfigDir 代际，随 action 值回传以在落盘前比对。 */
  cliConfigDir?: string,
  /** R13：Claude replaceBuiltInOptions 严格目录；为 true 时不把 currentModel 补成选项。 */
  replaceBuiltIn = false,
  modelLabels?: Readonly<Record<string, string>>,
): string {
  const safe = [...models].filter(model => DEFAULT_MODEL_VALUE_PATTERN.test(model));
  // replace 严格目录下当前值若不在声明 options 中，只由 placeholder 作状态展示，
  // 绝不能 unshift 回选项（否则被替换掉的内置模型仍可选可存）。
  if (!customModelsOnly && !replaceBuiltIn && currentModel && DEFAULT_MODEL_VALUE_PATTERN.test(currentModel) && !safe.includes(currentModel)) safe.unshift(currentModel);
  const cliId = reasoning?.cliId ?? lookupCliSelection(selectionKey)?.cliId;
  const limited = limitModelOptions(safe, currentModel, true);
  const labelScope = currentModel && !limited.includes(currentModel) ? [currentModel, ...limited] : limited;
  const resolvedLabels = resolveModelChoiceLabels(cliId, labelScope, modelLabels);
  const labels = disambiguateCardModelLabels(labelScope, resolvedLabels) ?? resolvedLabels;
  // 最终文案（含 CLI 默认哨兵与负载后缀）再做唯一化，哨兵在首位故保持干净。
  const choices = uniquifyOptionTexts([
    { text: t('card.models.cli_default', undefined, loc), value: CONFIG_UNSET },
    ...limited.map(model => ({ text: modelOptionLabel(model, load, loc, labels), value: model })),
  ]);
  const initial = currentModel && choices.some(c => c.value === currentModel) ? currentModel
    : (customModelsOnly || replaceBuiltIn) && currentModel ? undefined : CONFIG_UNSET;
  const efforts = reasoning ? reasoningEffortsForCliModel(reasoning.cliId, currentModel) : [];
  const effortControls = reasoning && isConfigurableReasoningCliId(reasoning.cliId) ? [
    { tag: 'div', text: { tag: 'plain_text', content: t('card.models.effort_title', undefined, loc) } },
    { tag: 'action', actions: [{ tag: 'select_static',
      initial_option: efforts.some(effort => effort === reasoning.effort) ? reasoning.effort : CONFIG_UNSET,
      placeholder: { tag: 'plain_text', content: reasoning.effort || t('card.models.effort_default', undefined, loc) },
      options: [{ text: { tag: 'plain_text', content: t('card.models.effort_default', undefined, loc) }, value: CONFIG_UNSET },
        ...efforts.map(effort => ({ text: { tag: 'plain_text', content: effort }, value: effort }))],
      value: { action: 'models_default_effort_pick', lark_app_id: appId,
        selection_key: selectionKey, expected_model: currentModel?.trim() || '', loc,
        cli_config_dir: cliConfigDir ?? '' },
    }] },
    ...(efforts.length ? [] : [{ tag: 'div', text: { tag: 'plain_text', content: t('card.models.effort_unavailable', undefined, loc) } }]),
  ] : [];

  return fitModelPickerCardToBudget({ config: { wide_screen_mode: true }, elements: [
    { tag: 'markdown', content: t('card.models.default_title', undefined, loc) },
    { tag: 'div', text: { tag: 'plain_text', content: t('card.models.default_effect', undefined, loc) } },
    { tag: 'action', actions: [{ tag: 'select_static',
      ...(initial !== undefined ? { initial_option: initial } : {}),
      placeholder: { tag: 'plain_text', content: (currentModel ? displayModelName(currentModel, labels) : undefined) || t('card.models.cli_default', undefined, loc) },
      options: choices.map(c => ({ text: { tag: 'plain_text', content: c.text }, value: c.value })),
      value: { action: 'models_default_pick', lark_app_id: appId, selection_key: selectionKey, loc,
        cli_config_dir: cliConfigDir ?? '' },
    }] },
    ...modelLoadNote(load, loc),
    ...effortControls,
  ] });
}

/**
 * 渲染前有界地重取默认卡片数据，直到数据代际（`defaultModelPickerData`
 * 返回的 cliConfigDir）与当前配置目录一致。`defaultModelPickerData` 内部已对
 * 加载期间的目录切换重试稳定，但 data 返回后、建卡前目录仍可能再次切换
 * （A→B→C 交错）；这里用注入的读取器做最终收敛，耗尽返回 null，由调用方
 * 提示卡片已变更，绝不渲染代际不一致的卡片。
 */
export async function resolveConsistentDefaultPickerData(
  appId: string,
  fetchData: () => Promise<DefaultModelPickerData | null> = () => defaultModelPickerData(appId),
  readDir: () => string = () => getBot(appId).config.cliConfigDir ?? '',
  maxAttempts = 3,
): Promise<{ data: DefaultModelPickerData; cliConfigDir: string } | null> {
  let data = await fetchData();
  let dir = readDir();
  for (let attempt = 1; attempt < maxAttempts && (!data || data.cliConfigDir !== dir); attempt++) {
    data = await fetchData();
    dir = readDir();
  }
  if (!data || data.cliConfigDir !== dir) return null;
  return { data, cliConfigDir: dir };
}

/** Bot defaults use the same strict admin gate as /botconfig, not chat grants. */
export async function showDefaultModelPicker(
  appId: string,
  rootId: string,
  operatorOpenId: string,
  reply: (rootId: string, content: string, msgType?: string) => Promise<string>,
  loc: Locale,
): Promise<void> {
  const bot = getBot(appId);
  if (!bot.resolvedAllowedUsers.length || !bot.resolvedAllowedUsers.includes(operatorOpenId)) {
    await reply(rootId, t('cmd.config.not_admin', undefined, loc));
    return;
  }
  if (!botAcceptsLaunchModel(bot.config)) {
    await reply(rootId, t('card.models.default_unsupported', undefined, loc));
    return;
  }
  const selectionKey = selectionKeyForBot(bot.config.cliId, bot.config.wrapperCli, bot.config.cliLaunchMode);
  // 渲染前最终代际校验 + 有界重取（覆盖 data 返回后、建卡前目录再次切换）。
  const resolved = await resolveConsistentDefaultPickerData(appId);
  if (!resolved) {
    await reply(rootId, t('card.models.changed', undefined, loc), 'text');
    return;
  }
  const { data, cliConfigDir } = resolved;
  // Reading the catalogue can yield; re-read defaults and permission for display.
  const current = getBot(appId);
  // helper 收敛后、建卡前最后一次 bot read 仍可能切目录；再比对一次数据代际
  // 与当前目录，不一致则提示卡片已变更，不发出代际不一致的卡片。
  if (cliConfigDir !== (current.config.cliConfigDir ?? '')) {
    await reply(rootId, t('card.models.changed', undefined, loc), 'text');
    return;
  }
  // 完整代际（启动器身份/默认模型/自定义列表/环境指纹等）在 helper 收敛后、
  // 建卡前再次变化时，同样不发出跨代卡片。
  if (data.generation !== defaultPickerGeneration(appId, current.config)) {
    await reply(rootId, t('card.models.changed', undefined, loc), 'text');
    return;
  }
  if (!current.resolvedAllowedUsers.length || !current.resolvedAllowedUsers.includes(operatorOpenId)) {
    await reply(rootId, t('cmd.config.not_admin', undefined, loc));
    return;
  }
  const currentSelectionKey = selectionKeyForBot(
    current.config.cliId,
    current.config.wrapperCli,
    current.config.cliLaunchMode,
  );
  if (currentSelectionKey !== selectionKey || !botAcceptsLaunchModel(current.config)) {
    await reply(rootId, t('card.models.changed', undefined, loc), 'text');
    return;
  }
  await reply(rootId, buildDefaultModelPickerCard(appId, data.models, current.config.model, loc, selectionKey,
    { cliId: current.config.cliId, effort: current.config.reasoningEffort }, data.load, data.customModelsOnly,
    cliConfigDir, data.replaceBuiltIn, data.modelLabels), 'interactive');
}
