import { normalizeReadOnlyToolOptions, effectiveReadOnlyToolOptions, type ReadOnlyToolOptions } from '../core/read-only-tool-options.js';
import { normalizeOncallSelfImprovementConfig, type OncallSelfImprovementConfig } from '../services/oncall-improvement/policy.js';

function oncallImprovementConfig(raw: unknown): OncallSelfImprovementConfig | null {
  try { return normalizeOncallSelfImprovementConfig(raw) ?? null; }
  catch { return null; }
}
import { GUEST_TOOL_POLICIES } from '../core/guest-tool-policy.js';
import type { GuestGuardSupport } from '../core/guest-guard/support.js';

function guestGuardForClient(raw: any): GuestGuardSupport | null {
  if (raw?.ok === true && (raw.enforcement === 'hook' || raw.enforcement === 'sandbox')) return { ok: true, enforcement: raw.enforcement };
  if (raw?.ok === false && (raw.reason === 'remote_backend' || raw.reason === 'shared_server')) return { ok: false, reason: raw.reason };
  return null;
}
import { defaultSummaryRangePrefs, summaryRangeFromLegacyContentTriggers } from '../services/summary-range-store.js';
import { selectionKeyForBot } from '../setup/cli-selection.js';
import { normalizeReplyFooter, type ReplyFooterPreferences } from '../services/reply-footer.js';
import { normalizeDocCommentEditPolicy, parseDocCommentEditPolicy, type DocCommentEditPolicy } from '../core/doc-comment-edit-authority.js';
import { normalizeDocCommentDefaultChatId } from '../core/doc-comment-routing.js';
import { readReactionEmoji } from '../core/reaction-emoji.js';
import { normalizeReactionEventTriggerConfig, type ReactionEventTriggerConfig } from '../im/lark/reaction-event.js';
import { DEFAULT_COST_DISPLAY, normalizeCostDisplay, normalizeUsageDisplay, normalizeCotEnabled, type BotConfig, type CostDisplayMode } from '../bot-registry.js';
import { normalizeHiddenStreamingCardButtons, resolveStreamingCardFoldedLayout } from '../im/lark/streaming-card-buttons.js';
import type { CliRuntimeConfig } from '../adapters/cli/runtime.js';
import { normalizeHerdrBackendConfig, type HerdrBackendConfig } from '../adapters/backend/types.js';
import type { CliLaunchMode } from '../core/cli-launch-mode.js';
import { GRANT_DURATION_OPTIONS } from '../services/grant-policy.js';
import { normalizeSparseReplyStyleConfig } from './reply-style.js';
import { normalizeAskOptionLayout } from '../im/lark/ask-option-layout.js';
import { parseTriggerUserAuthConfig, capabilitiesOf, type TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import type { NativeSubagentRuntimePolicy } from '../services/native-subagent-runtime-policy.js';
import type { CodexServiceTier } from '../services/codex-service-tier.js';
import { normalizeQuotaFallbackBotConfig } from '../services/quota-fallback.js';
import { normalizeLongTaskReminderConfig } from '../services/long-task-reminder-policy.js';
import { normalizeSessionTagConfig } from '../services/session-tag-config-validation.js';
import { normalizeEnvPolicy, type EnvPolicy } from '../core/env-policy.js';
import type { TraexAutoModelConfig } from '../services/traex-auto-model.js';
import { readGlobalConfig } from '../global-config.js';
import { resolveBotToBotSerialInput } from '../core/bot-to-bot-serial-input.js';
import { resolveBotLoopBreaker } from '../core/bot-loop-breaker-config.js';
import { normalizeGroupChatPolicyConfig, type GroupChatPolicyConfig } from '../core/group-chat-policy.js';
import { normalizeNativeOwnerSendEnabled } from '../core/native-owner-send-policy.js';
import { resolveBotCodexRpcInput } from '../services/codex-rpc-input-policy.js';
import { mermaidSettings } from '../services/reply-mermaid-settings.js';
import { replyCardRecapDefaultOn, resolveReplyCardRecap } from '../services/reply-card-recap-policy.js';
import { normalizeBotTaskRoutingConfig } from '../core/task-routing/model.js';
import { normalizeSuperAgentConfig } from '../core/superagent/model.js';
import { normalizeSessionOwnerReminderConfig } from '../core/session-owner-reminder.js';
import type { SessionOwnerReminderConfig } from '../core/session-owner-reminder-config.js';
import {
  normalizeQoderPermissionMode,
  type QoderPermissionMode,
} from '../services/qoder-permission-mode.js';
import {
  normalizeCompiledWikiConfig,
  type CompiledWikiConfig,
} from '../core/wiki/index.js';

function readOnlyToolsForClient(raw: unknown): ReadOnlyToolOptions {
  try { return effectiveReadOnlyToolOptions(normalizeReadOnlyToolOptions(raw)); }
  catch { return effectiveReadOnlyToolOptions(undefined); }
}

/** Shared parser so a malformed payload can't reach the selector half-shaped;
 *  anything invalid degrades to the registry default (`inherit`). */
function envPolicyForClient(raw: unknown): EnvPolicy {
  try { return normalizeEnvPolicy(raw) ?? { mode: 'inherit' }; }
  catch { return { mode: 'inherit' }; }
}

export interface DashboardBotDescriptor {
  larkAppId: string;
  botName?: string | null;
  botAvatarUrl?: string;
  cliId?: string;
  /** True for local/core-only bots with no Feishu transport. */
  apiOnly?: boolean;
  /** 租户品牌（bots.json 的 BotConfig.brand）。决定飞书后台深链 host。
   *  缺省 → 前端 normalizeBrand 兜底 feishu，向后兼容旧 payload。 */
  brand?: string;
  /** Private Bot Defaults only: controls hosted-to-direct recovery UI without exposing credentialRef. */
  transportMode?: 'direct' | 'hosted';
  /** A one-way direct handoff needs retry; never expose its operation/credential metadata. */
  revertDirectPending?: boolean;
  cliRuntime?: CliRuntimeConfig;
  /** Legacy executable override. Private Bot Defaults payload only. */
  cliPathOverride?: string;
  wrapperCli?: string;
  cliLaunchMode?: CliLaunchMode;
  model?: string;
  traexAutoModel?: TraexAutoModelConfig;
  codexRpcInput?: boolean;
  modelBackendVariant?: 'standard' | 'max';
  reasoningEffort?: string;
  codexProfile?: string | null;
  serviceTier?: CodexServiceTier;
  nativeSubagentRuntime?: NativeSubagentRuntimePolicy;
  /** dsh / MiniMax runner turn budget (ms). */
  turnTimeoutMs?: number;
  /** Opt-in quiet-time inactivity watchdog (ms) for CLIs without a native timeout. */
  turnInactivityTimeoutMs?: number;
  /** dsh runtime variant ('official' | 'tui'); dashboard exposes it for the dsh CLI only. */
  dshRuntime?: 'official' | 'tui' | null;
  /** Qoder CLI startup permission mode; dashboard exposes it for qodercli only. */
  qoderPermissionMode?: QoderPermissionMode | null;
  /** When true, CLI approval/sandbox bypass flags (and Qoder 'yolo') are forbidden. */
  disableCliBypass?: boolean;
  /** dsh profile name; dashboard exposes it for the dsh CLI only. */
  dshProfile?: string | null;
  /** CLI config profile dir (claude-code: CLAUDE_CONFIG_DIR). */
  cliConfigDir?: string | null;
  codexAdoptHistoryDir?: string | null;
  /** Saved zero-injection mode from bots.json; offline recovery rows rely on it
   *  because the daemon oncall payload (`j`) is unavailable. */
  promptInjection?: 'none' | 'default';
  /** Resolved opt-in transport for the configured Doubao CLI. */
  doubaoTransport?: 'terminal' | 'acp';
  /** Saved Compiled Wiki L1 index configuration from bots.json (private admin
   *  Bot Defaults payload only — never emitted on summary/status projections). */
  compiledWiki?: CompiledWikiConfig;
}

/**
 * per-bot brand（feishu / lark）按 larkAppId 的映射,供 dashboard 前端派生飞书
 * 后台深链 host。brand 只在 bots.json 里(DaemonRegistry 的心跳态不带它),而
 * 配置加载在 BOTS_CONFIG 缺失 / bots.json 尚未创建 / 临时不可读时会抛——这里
 * 用 try/catch 兜底返回空 Map（与 dashboard 的 configuredCliIds /
 * configuredBotAgentFields 同款失败语义）,保证冷缓存 /api/groups 与 /api/bots
 * 仍能基于 DaemonRegistry 走降级 roster（前端拿不到 brand → normalizeBrand
 * 兜底 feishu),不因缺配置而 500。`load` 注入配置源便于单测。
 */
export function brandMapByAppId(
  load: () => ReadonlyArray<{ larkAppId: string; brand?: string }>,
): Map<string, string | undefined> {
  try {
    return new Map(load().map(b => [b.larkAppId, b.brand]));
  } catch {
    return new Map();
  }
}

/**
 * Trigger-user CLI auth policy for the private Bot Defaults payload.
 *
 * A daemon that predates the field simply omits it, and an unregistered bot
 * reports null — both mean "off", which is what the dashboard toggle renders as
 * unchecked. A malformed value (hand-edited bots.json reaching an older daemon
 * that echoed it verbatim) degrades to off rather than throwing: this aggregate
 * builds every bot row, so one bad policy must not take the whole page down.
 */
function normalizeTriggerUserAuthForClient(raw: unknown): TriggerUserAuthConfig | null {
  try {
    const parsed = parseTriggerUserAuthConfig(raw);
    // The page edits capabilities, whichever form the config was stored in; `legacyCapabilities`
    // says they were derived from `tools`, so the page does not describe them as an explicit choice.
    return parsed && {
      ...parsed,
      capabilities: parsed.capabilities ?? [...capabilitiesOf({ ...parsed, enabled: true })],
      ...(parsed.capabilities ? {} : { legacyCapabilities: true }),
    };
  } catch { return null; }
}

export function botSummaryPayload(bot: DashboardBotDescriptor) {
  return {
    larkAppId: bot.larkAppId,
    botName: bot.botName,
    ...(bot.botAvatarUrl ? { botAvatarUrl: bot.botAvatarUrl } : {}),
    ...(bot.cliId ? { cliId: bot.cliId } : {}),
    ...(bot.brand ? { brand: bot.brand } : {}),
  };
}

/**
 * Positive allow-list for the scoped `status:read` `/api/bots` projection.
 * Applied to the ALREADY-AGGREGATED online + offline rows so neither path can
 * leak Bot Defaults. Keep this to identity/roster and runtime counts: working
 * directories, prompts, startup commands, sandbox/network rules and env key
 * names all remain in the legacy management payload below.
 */
export function botStatusPayload(bot: DashboardBotDescriptor & {
  botIndex?: number;
  online?: boolean;
  logicalSessionCount?: number;
  residentSessionCount?: number;
  dormantSessionCount?: number;
}) {
  const count = (value: number | undefined): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  const logicalSessionCount = count(bot.logicalSessionCount);
  const residentSessionCount = count(bot.residentSessionCount);
  const dormantSessionCount = count(bot.dormantSessionCount);
  return {
    ...botSummaryPayload(bot),
    apiOnly: bot.apiOnly === true,
    online: bot.online === true,
    ...(typeof bot.botIndex === 'number' && Number.isFinite(bot.botIndex) ? { botIndex: bot.botIndex } : {}),
    ...(logicalSessionCount !== undefined ? { logicalSessionCount } : {}),
    ...(residentSessionCount !== undefined ? { residentSessionCount } : {}),
    ...(dormantSessionCount !== undefined ? { dormantSessionCount } : {}),
  };
}

export interface BotPayloadAudience {
  /** Only the local legacy Dashboard owner may read executable session-tag command lines. */
  hostOwner: boolean;
}

/** Fail closed when no audience was supplied; owner projection keeps the validated config verbatim. */
function sessionTagForPayload(raw: unknown, audience?: BotPayloadAudience) {
  if (audience?.hostOwner !== true) return null;
  return normalizeSessionTagConfig(raw) ?? null;
}

export function botDefaultsPayload(bot: DashboardBotDescriptor, j?: any, error?: string, audience?: BotPayloadAudience) {
  const rpcOverride = typeof j?.codexRpcInput === 'boolean' ? j.codexRpcInput
    : j && Object.prototype.hasOwnProperty.call(j, 'codexRpcInput') ? undefined : bot.codexRpcInput;
  const rpcDefault = typeof j?.codexRpcInputDefault === 'boolean'
    ? j.codexRpcInputDefault : readGlobalConfig().dashboard?.codexRpcInput === true;
  const auto = j && Object.prototype.hasOwnProperty.call(j, 'traexAutoModel') ? j.traexAutoModel : bot.traexAutoModel;
  const rpcCliId = j?.cliId ?? bot.cliId;
  const recapCfg = {
    cliId: rpcCliId,
    sandbox: j?.sandbox,
    readIsolation: j?.readIsolation,
    credentialsSourceDir: j?.credentialsSourceDir,
    replyCardRecap: j?.replyCardRecap,
  };
  const resolvedDisableCliBypass = j && Object.prototype.hasOwnProperty.call(j, 'disableCliBypass')
    ? j.disableCliBypass === true
    : bot.disableCliBypass === true;
  const resolvedQoderPermissionMode = j && Object.prototype.hasOwnProperty.call(j, 'qoderPermissionMode')
    ? (normalizeQoderPermissionMode(j.qoderPermissionMode) ?? null)
    : (normalizeQoderPermissionMode(bot.qoderPermissionMode) ?? null);
  // Daemon oncall value wins when present; error/offline rows have no usable `j`,
  // so fall back to the saved bots.json mode. Computed once and placed in `base`
  // so the `error` early-return (IPC non-2xx / fetch throw) carries it too.
  const resolvedPromptInjection: 'none' | 'default' = j?.promptInjection === 'none' || j?.promptInjection === 'default'
    ? j.promptInjection
    : bot.promptInjection === 'none' ? 'none' : 'default';
  const resolvedCompiledWiki: CompiledWikiConfig | null = j && Object.prototype.hasOwnProperty.call(j, 'compiledWiki')
    ? (normalizeCompiledWikiConfig(j.compiledWiki) ?? null)
    : (normalizeCompiledWikiConfig(bot.compiledWiki) ?? null);
  const base = {
    larkAppId: bot.larkAppId,
    botName: bot.botName,
    apiOnly: bot.apiOnly === true || j?.apiOnly === true,
    ...(bot.cliId ? { cliId: bot.cliId } : {}),
    ...(bot.brand ? { brand: bot.brand } : {}),
    ...(bot.transportMode ? { transportMode: bot.transportMode } : {}),
    ...(bot.revertDirectPending === true ? { revertDirectPending: true } : {}),
    ...(bot.cliRuntime ? { cliRuntime: bot.cliRuntime } : {}),
    ...(bot.cliPathOverride ? { cliPathOverride: bot.cliPathOverride } : {}),
    ...(bot.wrapperCli ? { wrapperCli: bot.wrapperCli } : {}),
    localLauncherConfigSupported: j?.localLauncherConfigSupported === true,
    antigravityTransport: j?.antigravityTransport === 'acp' ? 'acp' : 'terminal',
    doubaoTransport: j?.doubaoTransport === 'acp' || (!j && bot.doubaoTransport === 'acp') ? 'acp' : 'terminal',
    ...(bot.cliLaunchMode ? { cliLaunchMode: bot.cliLaunchMode } : {}),
    ...(bot.model ? { model: bot.model } : {}),
    ...(bot.traexAutoModel ? { traexAutoModel: bot.traexAutoModel } : {}),
    codexRpcInput: rpcOverride ?? null,
    codexRpcInputDefault: rpcDefault,
    codexRpcInputEffective: resolveBotCodexRpcInput({
      cliId: rpcCliId, model: j?.model ?? bot.model, traexAutoModel: auto, codexRpcInput: rpcOverride,
      wrapperCli: j && Object.prototype.hasOwnProperty.call(j, 'wrapperCli') ? j.wrapperCli : bot.wrapperCli,
      cliLaunchMode: j && Object.prototype.hasOwnProperty.call(j, 'cliLaunchMode') ? j.cliLaunchMode : bot.cliLaunchMode,
    }, rpcDefault),
    traexAutoModelBlockedReason: null,
    ...(bot.modelBackendVariant ? { modelBackendVariant: bot.modelBackendVariant } : {}),
    ...(bot.reasoningEffort ? { reasoningEffort: bot.reasoningEffort } : {}),
    ...(bot.codexProfile ? { codexProfile: bot.codexProfile } : {}),
    ...(bot.serviceTier ? { serviceTier: bot.serviceTier } : {}),
    ...(bot.nativeSubagentRuntime ? { nativeSubagentRuntime: bot.nativeSubagentRuntime } : {}),
    ...(typeof bot.turnTimeoutMs === 'number' ? { turnTimeoutMs: bot.turnTimeoutMs } : {}),
    ...(typeof bot.turnInactivityTimeoutMs === 'number' ? { turnInactivityTimeoutMs: bot.turnInactivityTimeoutMs } : {}),
    ...(bot.dshRuntime ? { dshRuntime: bot.dshRuntime } : {}),
    ...(resolvedQoderPermissionMode ? { qoderPermissionMode: resolvedQoderPermissionMode } : {}),
    ...(resolvedDisableCliBypass ? { disableCliBypass: true } : {}),
    ...(bot.dshProfile ? { dshProfile: bot.dshProfile } : {}),
    ...(bot.cliConfigDir ? { cliConfigDir: bot.cliConfigDir } : {}),
    ...(bot.cliId === 'codex' && bot.codexAdoptHistoryDir ? { codexAdoptHistoryDir: bot.codexAdoptHistoryDir } : {}),
    // 「修改 CLI」下拉的当前选中项（cliId+wrapperCli → 选择键），wrapper 网关形态
    // （aiden×claude / ttadk×codex 等）据此才能高亮回对应选项，否则前端回落到裸
    // cliId、丢失 wrapper 语义（重载后下拉复位、再保存会把 wrapper 剥掉）。
    ...(bot.cliId ? { agentSelectionKey: selectionKeyForBot(bot.cliId, bot.wrapperCli, bot.cliLaunchMode) } : {}),
    online: true,
    promptInjection: resolvedPromptInjection,
    compiledWiki: resolvedCompiledWiki,
  };
  if (error) return { ...base, error };
  return {
    ...base,
    // 展示名编辑框：displayName = 自定义备注名（null = 跟随飞书名称）；
    // larkBotName = 飞书探测到的应用名（placeholder / 恢复默认提示）。
    displayName: typeof j?.displayName === 'string' ? j.displayName : null,
    larkBotName: typeof j?.larkBotName === 'string' ? j.larkBotName : null,
    defaultOncall: j?.defaultOncall,
    scheduleWorkingDir: typeof j?.scheduleWorkingDir === 'string' && j.scheduleWorkingDir.trim()
      ? j.scheduleWorkingDir
      : null,
    schedulePreconditionFileRoot: typeof j?.schedulePreconditionFileRoot === 'string'
      && j.schedulePreconditionFileRoot.trim()
      ? j.schedulePreconditionFileRoot
      : null,
    defaultWorkingDir: typeof j?.defaultWorkingDir === 'string' ? j.defaultWorkingDir : null,
    // 「仓库选择卡片」形态的工作目录。与 defaultWorkingDir 互斥（见 BotConfig）。
    // 克隆弹窗要用它判断源 Bot 是哪种目录形态，才能预填出与克隆结果一致的表单。
    workingDir: typeof j?.workingDir === 'string' ? j.workingDir : null,
    defaultWorkingDirAutoWorktree: j?.defaultWorkingDirAutoWorktree === true,
    defaultWorkingDirAutoWorktreeNotify: j?.defaultWorkingDirAutoWorktreeNotify !== false,
    defaultWorkingDirAutoWorktreeFailClosed: j?.defaultWorkingDirAutoWorktreeFailClosed === true,
    // Older daemons omit these fields: preserve unknown so modified-only can fail open.
    commandTriggersConfigured: typeof j?.commandTriggersConfigured === 'boolean' ? j.commandTriggersConfigured : undefined,
    blockedUsersConfigured: typeof j?.blockedUsersConfigured === 'boolean' ? j.blockedUsersConfigured : undefined,
    autoboundChatCount: j?.autoboundChatCount ?? 0,
    // 当前 oncall 绑定数。旧 daemon 不回这个字段 → null，页面只显示自动绑定过的数量。
    oncallChatCount: typeof j?.oncallChatCount === 'number' ? j.oncallChatCount : null,
    // Shared-bot sandbox advice inputs (daemon computes; old daemon → null).
    allowedUsersCount: typeof j?.allowedUsersCount === 'number' ? j.allowedUsersCount : null,
    oncallSharedChatCount: typeof j?.oncallSharedChatCount === 'number' ? j.oncallSharedChatCount : null,
    allowedChatGroupsCount: typeof j?.allowedChatGroupsCount === 'number' ? j.allowedChatGroupsCount : null,
    localSandboxApplies: typeof j?.localSandboxApplies === 'boolean' ? j.localSandboxApplies : null,
    sandboxCapable: typeof j?.sandboxCapable === 'boolean' ? j.sandboxCapable : null,
    sandboxEnvForce: j?.sandboxEnvForce === 'oncall' || j?.sandboxEnvForce === 'scratch' ? j.sandboxEnvForce : null,
    effectiveSandboxMode: j?.effectiveSandboxMode === 'off' || j?.effectiveSandboxMode === 'readonly' || j?.effectiveSandboxMode === 'oncall' || j?.effectiveSandboxMode === 'scratch'
      ? j.effectiveSandboxMode
      : null,
    brandLabel: j?.brandLabel ?? null,
    // Private Bot Defaults payload only. Keep the persisted shape sparse and
    // drop malformed hand edits field-by-field before they reach form state.
    replyStyle: normalizeSparseReplyStyleConfig(j?.replyStyle).config ?? null,
    // 同上：非法手改值 fail-soft 丢掉，缺省（compact）以 null 表达。
    askOptionLayout: normalizeAskOptionLayout(j?.askOptionLayout).layout ?? null,
    sandbox: j?.sandbox === true || j?.sandbox === 'readonly' || j?.sandbox === 'oncall' || j?.sandbox === 'scratch',
    sandboxMode: j?.sandboxMode === 'off' || j?.sandboxMode === 'readonly' || j?.sandboxMode === 'oncall' || j?.sandboxMode === 'scratch'
      ? j.sandboxMode
      : (j?.sandbox === 'scratch' ? 'scratch' : j?.sandbox === 'readonly' ? 'readonly' : j?.sandbox === true || j?.sandbox === 'oncall' ? 'oncall' : 'off'),
    guestToolPolicy: typeof j?.guestToolPolicy === 'string'
      && [...GUEST_TOOL_POLICIES, 'tiered'].includes(j.guestToolPolicy)
      ? { mode: j.guestToolPolicy === 'tiered' ? 'readonly' : j.guestToolPolicy, source: 'configured' }
      : j?.guestToolPolicy && typeof j.guestToolPolicy === 'object'
        && [...GUEST_TOOL_POLICIES, 'tiered'].includes(j.guestToolPolicy.mode)
        ? {
            mode: j.guestToolPolicy.mode === 'tiered' ? 'readonly' : j.guestToolPolicy.mode,
            source: ['configured', 'legacy-substitute', 'legacy-sandbox', 'default'].includes(j.guestToolPolicy.source)
              ? j.guestToolPolicy.source : 'default',
          }
        : null,
    /** How this Bot can hold visitors on the approval mode; null from older daemons. */
    guestGuard: guestGuardForClient(j?.guestGuard),
    readOnlyTools: readOnlyToolsForClient(j?.readOnlyTools),
    scratchStorage: j?.scratchStorage === 'disk' || j?.scratchStorage === 'tmpfs' ? j.scratchStorage : null,
    // tmpfs-vs-disk selection exists only on Linux (full-root overlay). On
    // macOS scratch is always APFS clonefile COW (disk-backed, swap-backed);
    // the UI hides the storage segmented control there.
    scratchStorageSelectable: process.platform === 'linux',
    scratchTmpfsSizeMb: typeof j?.scratchTmpfsSizeMb === 'number' ? j.scratchTmpfsSizeMb : null,
    scratchDenyPaths: Array.isArray(j?.scratchDenyPaths) ? j.scratchDenyPaths.filter((x: unknown) => typeof x === 'string') : null,
    scratchSupported: j?.scratchSupported === true,
    // Older daemons do not send it → null (the page shows no capability note).
    scratchCapability: j?.scratchCapability && typeof j.scratchCapability === 'object' ? j.scratchCapability : null,
    sandboxNetworkPolicy: j?.sandboxNetworkPolicy ?? null,
    sandboxNetworkPolicyPlatform: j?.sandboxNetworkPolicyPlatform ?? null,
    sandboxNetworkHostDns: Array.isArray(j?.sandboxNetworkHostDns) ? j.sandboxNetworkHostDns.filter((ip: unknown) => typeof ip === 'string') : [],
    sandboxNetworkProxyEnv: Array.isArray(j?.sandboxNetworkProxyEnv) ? j.sandboxNetworkProxyEnv.filter((key: unknown) => typeof key === 'string') : [],
    sandboxPaths: (j?.sandboxPaths && typeof j.sandboxPaths === 'object' && !Array.isArray(j.sandboxPaths))
      ? {
          readWrite: Array.isArray(j.sandboxPaths.readWrite) ? j.sandboxPaths.readWrite.filter((x: unknown) => typeof x === 'string') : [],
          readOnly: Array.isArray(j.sandboxPaths.readOnly) ? j.sandboxPaths.readOnly.filter((x: unknown) => typeof x === 'string') : [],
          deny: Array.isArray(j.sandboxPaths.deny) ? j.sandboxPaths.deny.filter((x: unknown) => typeof x === 'string') : [],
        }
      : null,
    readIsolation: j?.readIsolation === true,
    sandboxPathsForbiddenReadWrite: Array.isArray(j?.sandboxPathsForbiddenReadWrite)
      ? j.sandboxPathsForbiddenReadWrite
        .filter((x: any) => x && typeof x.path === 'string')
        .map((x: any) => String(x.path))
      : [],
    sandboxPathsReadOnlyRoot: Array.isArray(j?.sandboxPathsReadOnlyRoot)
      ? j.sandboxPathsReadOnlyRoot.filter((x: unknown) => typeof x === 'string')
      : [],
    readIsolationSupported: j?.readIsolationSupported === true,
    backendType: typeof j?.backendType === 'string' ? j.backendType : null,
    hcHerdrTabs: j?.hcHerdrTabs === true,
    defaultBackendType: typeof j?.defaultBackendType === 'string' && j.defaultBackendType ? j.defaultBackendType : null,
    ...normalizeReplyFooter(j),
    showReplyTiming: j?.showReplyTiming === true,
    usageDisplay: normalizeUsageDisplay(j ?? {}),
    showUsageQuota: j?.showUsageQuota !== false,
    costDisplay: normalizeCostDisplay(j ?? {}),
    replyFooterCostSupported: j?.replyFooterCostSupported === true,
    costDisplaySupported: j?.costDisplaySupported === true,
    usageSupported: j?.usageSupported === true,
    usageQuotaSupported: typeof j?.usageQuotaSupported === 'boolean' ? j.usageQuotaSupported : undefined,
    disableStreamingCard: j?.disableStreamingCard === true || j?.replyCardMode === 'final-only',
    ...(typeof j?.replyCardMermaid === 'boolean' ? mermaidSettings(j) : {}),
    replyCardMode: j?.replyCardMode === 'unified' || j?.replyCardMode === 'final-only' ? 'unified' : 'legacy',
    hiddenStreamingCardButtons: normalizeHiddenStreamingCardButtons(j?.hiddenStreamingCardButtons) ?? [],
    streamingCardFoldedLayout: resolveStreamingCardFoldedLayout(j ?? {}),
    claudeEffortApplyNow: j?.claudeEffortApplyNow === true,
    claudeAdvisorButton: j?.claudeAdvisorButton === true,
    streamingCardAutoTitle: j?.streamingCardAutoTitle === true,
    streamingCardSharedTopicAiTitle: j?.streamingCardSharedTopicAiTitle === true,
    pinStreamingCard: j?.pinStreamingCard === true,
    silentTurnReactions: j?.silentTurnReactions === true,
    // Default ON: only an explicit false from the daemon is off; an older daemon
    // omits the key and the toggle still renders its default-on state.
    silentTurnReceipt: j?.silentTurnReceipt !== false,
    // Default-off opt-in; only an explicit true is exposed.
    silentTurnRecheck: j?.silentTurnRecheck === true,
    // An older daemon omits these fields. Only explicit null means the default.
    receivedReactionEmoji: j?.receivedReactionEmoji === undefined ? undefined : readReactionEmoji(j.receivedReactionEmoji),
    doneReactionEmoji: j?.doneReactionEmoji === undefined ? undefined : readReactionEmoji(j.doneReactionEmoji),
    reactionEventTrigger: normalizeReactionEventTriggerConfig(j?.reactionEventTrigger) ?? null,
    suppressResumeSuccessNotice: j?.suppressResumeSuccessNotice === true,
    hideClosedCardWorkingDir: j?.hideClosedCardWorkingDir === true,
    hideClosedCardResumeCommand: j?.hideClosedCardResumeCommand === true,
    cardVisibilityWritePending: typeof j?.cardVisibilityWritePending === 'boolean' ? j.cardVisibilityWritePending : undefined,
    codexAppCleanInput: j?.codexAppCleanInput === true,
    codexBrowser: j?.codexBrowser === true
      || (typeof j?.codexBrowser === 'object' && j.codexBrowser?.enabled === true),
    codexBrowserAutoApproveOrigins: j?.codexBrowserAutoApproveOrigins === true,
    writableTerminalLinkInCard: j?.writableTerminalLinkInCard === true,
    sessionHistoryLinkInCard: j?.sessionHistoryLinkInCard === true,
    goalStatusCard: j?.goalStatusCard === true,
    followUpReply: j?.followUpReply === true,
    foldBackgroundUpdates: j?.foldBackgroundUpdates !== false,
    privateCard: j?.privateCard === true,
    adaptiveReplies: j?.adaptiveReplies === true,
    replyCardActions: j?.replyCardActions === true,
    // Next step defaults ON everywhere. Recap preserves the legacy opt-in
    // default for isolated sessions; the daemon supplies both resolved values.
    replyCardNextStep: j?.replyCardNextStep !== false,
    replyCardRecap: resolveReplyCardRecap(recapCfg),
    replyCardRecapDefault: typeof j?.replyCardRecapDefault === 'boolean'
      ? j.replyCardRecapDefault : replyCardRecapDefaultOn(recapCfg),
    taskProgressInCard: typeof j?.taskProgressInCard === 'boolean' ? j.taskProgressInCard : null,
    taskProgressInCardDefault: readGlobalConfig().dashboard?.taskProgressInCard === true,
    taskProgressMinSteps: typeof j?.taskProgressMinSteps === 'number'
      && Number.isFinite(j.taskProgressMinSteps)
      && j.taskProgressMinSteps >= 2 && j.taskProgressMinSteps <= 10
      ? Math.round(j.taskProgressMinSteps)
      : null,
    taskProgressMinStepsDefault: readGlobalConfig().dashboard?.taskProgressMinSteps ?? 3,
    // Tri-state bot-to-bot serial queue: explicit per-bot boolean or null
    // (inherit); the default shown in the inherit option is the resolved
    // global effective value (global key absent ⇒ ON).
    botToBotSerialInput: typeof j?.botToBotSerialInput === 'boolean' ? j.botToBotSerialInput : null,
    botToBotSerialInputDefault: resolveBotToBotSerialInput(undefined, readGlobalConfig()),
    // Resolved inherited value for the per-bot breaker control (global config +
    // env + built-in default); the editor shows this when the bot has no override.
    botLoopBreakerDefault: resolveBotLoopBreaker({ global: readGlobalConfig().botLoopBreaker }),
    cotEnabled: normalizeCotEnabled(j),
    cotShowThinking: j?.cotShowThinking !== false,
    replyCardShowTools: j?.replyCardShowTools !== false,
    replyCardNativeCot: j?.replyCardNativeCot === true,
    senderTag: j?.senderTag !== false,
    senderTagHideEmail: j?.senderTagHideEmail === true,
    hideLocalAddresses: j?.hideLocalAddresses === true,
    overloadAlert: j?.overloadAlert === true,
    botToBotSameDir: j?.botToBotSameDir !== false,
    quotaFallbackBot: normalizeQuotaFallbackBotConfig(j?.quotaFallbackBot, bot.larkAppId).config ?? null,
    quotaFallbackChain: j?.quotaFallbackChain ?? null,
    autoInviteOwnerOnGroupAdd: j?.autoInviteOwnerOnGroupAdd !== false,
    autoStartOnGroupJoin: j?.autoStartOnGroupJoin === true,
    groupJoinStatusCard: j?.groupJoinStatusCard === true,
    groupJoinStatusCardBody: typeof j?.groupJoinStatusCardBody === 'string' ? j.groupJoinStatusCardBody : '',
    groupJoinStatusCardBodyDefault: typeof j?.groupJoinStatusCardBodyDefault === 'string' ? j.groupJoinStatusCardBodyDefault : '',
    autoStartOnGroupJoinPrompt: typeof j?.autoStartOnGroupJoinPrompt === 'string' ? j.autoStartOnGroupJoinPrompt : '',
    autoStartOnGroupJoinSeed: typeof j?.autoStartOnGroupJoinSeed === 'string' ? j.autoStartOnGroupJoinSeed : '',
    autoStartOnGroupJoinSeedDefault: typeof j?.autoStartOnGroupJoinSeedDefault === 'string' ? j.autoStartOnGroupJoinSeedDefault : '',
    groupJoinCommandEnabled: j?.groupJoinCommandEnabled === true,
    groupJoinCommand: typeof j?.groupJoinCommand === 'string' ? j.groupJoinCommand : '',
    autoStartOnNewTopic: j?.autoStartOnNewTopic === true,
    topicStartConfirm: j?.topicStartConfirm === true,
    chatManagerEnabled: j?.chatManagerEnabled === true,
    chatManagerSharedTopic: j?.chatManagerSharedTopic === true,
    autoStartExcludedChats: Array.isArray(j?.autoStartExcludedChats) ? j.autoStartExcludedChats : [],
    summaryRange: j?.summaryRange
      ?? summaryRangeFromLegacyContentTriggers(j?.contentTriggers)
      ?? defaultSummaryRangePrefs(),
    summaryMemory: j?.summaryMemory === true,
    summaryMemoryPath: typeof j?.summaryMemoryPath === 'string' && j.summaryMemoryPath.trim() ? j.summaryMemoryPath.trim() : 'summary.md',
    regularGroupReplyMode: (j?.regularGroupReplyMode === 'chat' || j?.regularGroupReplyMode === 'new-topic' || j?.regularGroupReplyMode === 'shared')
      ? j.regularGroupReplyMode
      : 'chat-topic',
    regularGroupMentionMode: (j?.regularGroupMentionMode === 'topic' || j?.regularGroupMentionMode === 'never' || j?.regularGroupMentionMode === 'ambient')
      ? j.regularGroupMentionMode
      : 'always',
    docSubscribeDefaultMode: j?.docSubscribeDefaultMode === 'all' ? 'all' : 'mention-only',
    docCommentDefaultChatId: normalizeDocCommentDefaultChatId(j?.docCommentDefaultChatId) ?? '',
    substituteMode: j?.substituteMode && typeof j.substituteMode === 'object' ? j.substituteMode : null,
    substituteIntentPlugin: typeof j?.substituteIntentPlugin === 'string' && j.substituteIntentPlugin.trim()
      ? j.substituteIntentPlugin
      : null,
    substituteTopicSessions: j?.substituteTopicSessions === true,
    codexAppSubstituteSteer: j?.codexAppSubstituteSteer === true,
    codexAppMixedSubstituteSteer: j?.codexAppMixedSubstituteSteer === true,
    codexAppPublicConversation: j?.codexAppPublicConversation === true,
    feedback: j?.feedback && typeof j.feedback === 'object' ? j.feedback : null,
    oncallGroup: j?.oncallGroup && typeof j.oncallGroup === 'object' ? j.oncallGroup : null,
    steward: j?.steward && typeof j.steward === 'object' ? j.steward : null,
    taskRouting: (() => {
      const parsed = normalizeBotTaskRoutingConfig(j?.taskRouting);
      return parsed.ok ? parsed.value : null;
    })(),
    oncallSelfImprovement: oncallImprovementConfig(j?.oncallSelfImprovement),
    superAgent: (() => {
      const parsed = normalizeSuperAgentConfig(j?.superAgent);
      return parsed.ok ? parsed.value : null;
    })(),
    ownerGroupFollow: j?.ownerGroupFollow && typeof j.ownerGroupFollow === 'object' ? j.ownerGroupFollow : null,
    noProgressNotify: j?.noProgressNotify && typeof j.noProgressNotify === 'object' ? j.noProgressNotify : null,
    executionConcurrency: j?.executionConcurrency && typeof j.executionConcurrency === 'object' ? j.executionConcurrency : null,
    promptCache: j?.promptCache && typeof j.promptCache === 'object' ? j.promptCache : null,
    providerRecovery: j?.providerRecovery && typeof j.providerRecovery === 'object' ? j.providerRecovery : null,
    botLoopBreaker: j?.botLoopBreaker && typeof j.botLoopBreaker === 'object' ? j.botLoopBreaker : null,
    groupChatPolicy: normalizeGroupChatPolicyConfig(j?.groupChatPolicy) ?? null,
    nativeOwnerSendEnabled: normalizeNativeOwnerSendEnabled(j?.nativeOwnerSendEnabled) ?? null,
    restrictGrantCommands: j?.restrictGrantCommands === true,
    autoGrantRequestCards: j?.autoGrantRequestCards !== false,
    p2pOpen: j?.p2pOpen === true,
    allowArbitraryMention: j?.allowArbitraryMention === true,
    scheduleCreateByTalkers: j?.scheduleCreateByTalkers === true,
    workflowAutoApproveHumanGates: j?.workflowAutoApproveHumanGates === true,
    autoApprovePermissionRequests: j?.autoApprovePermissionRequests === true,
    grantRequestToOwnerDm: j?.grantRequestToOwnerDm === true,
    p2pDeniedReply: typeof j?.p2pDeniedReply === 'string' ? j.p2pDeniedReply : null,
    trustSameOwnerBots: j?.trustSameOwnerBots !== false,
    grantDelegateBots: Array.isArray(j?.grantDelegateBots)
      ? j.grantDelegateBots.filter((x: unknown): x is string => typeof x === 'string')
      : [],
    grantDefaultDurationMs: typeof j?.grantDefaultDurationMs === 'number'
      && GRANT_DURATION_OPTIONS.includes(j.grantDefaultDurationMs as (typeof GRANT_DURATION_OPTIONS)[number])
      ? j.grantDefaultDurationMs
      : null,
    messageQuotaDefaultLimit: typeof j?.messageQuotaDefaultLimit === 'number' ? j.messageQuotaDefaultLimit : null,
    p2pMode: j?.p2pMode === 'thread' ? 'thread' : j?.p2pMode === 'group' ? 'group' : 'chat',
    // Pi 连续私聊受控 /new 重置开关（默认关）；仅 Pi + p2pMode=chat 下生效。
    piDmReset: j?.piDmReset === true,
    // Read-only compatibility field for stale Dashboard chunks: hook injection is now default-on.
    envelopeInjection: 'auto',
    topicUnavailablePolicy: j?.topicUnavailablePolicy === 'stop' ? 'stop' : 'legacy',
    replyDelivery: j?.replyDelivery === 'transcript' ? 'transcript' : 'send',
    promptInjection: resolvedPromptInjection,
    replyDeliveryDefault: j?.replyDeliveryDefault === 'transcript' ? 'transcript' : 'send',
    replyDeliverySupported: j?.replyDeliverySupported === true,
    codexAuthSync: j?.codexAuthSync === 'isolated' ? 'isolated' : 'shared',
    // Per-bot 关闭/清理时原生归档 Codex 的覆盖：null = 继承全局。全局当前值随行下发，
    // 页面在「跟随全局」里直接写出它，避免看不出本 Bot 实际会不会归档。
    archiveCodex: typeof j?.archiveCodex === 'boolean' ? j.archiveCodex : null,
    archiveCodexDefault: readGlobalConfig().sessionCleanup?.archiveCodex === true,
    // Trigger-user CLI auth policy. No secrets in it — just which tools it
    // covers and what to do when the sender has not authorized. Run through the
    // SHARED parser so this door cannot drift from bots.json / /botconfig: a
    // malformed hand edit degrades to null (feature off) instead of reaching
    // form state as a half-shaped policy the toggle would misrender.
    triggerUserAuth: normalizeTriggerUserAuthForClient(j?.triggerUserAuth),
    larkToolBinding: j?.larkToolBinding !== false,
    larkBotDocumentDelivery: j?.larkBotDocumentDelivery === true,
    larkUserOwnerFallback: j?.larkUserOwnerFallback !== false,
    autoAvoidApproval: j?.autoAvoidApproval !== false,
    docCommentEditPolicy: normalizeDocCommentEditPolicy(j?.docCommentEditPolicy),
    docCommentNotifyOwner: j?.docCommentNotifyOwner !== false,
    sessionKeyProof: j?.sessionKeyProof === true,
    skillInjection: (j?.skillInjection === 'global' || j?.skillInjection === 'prompt' || j?.skillInjection === 'off') ? j.skillInjection : null,
    skillInjectionDefault: (j?.skillInjectionDefault === 'global' || j?.skillInjectionDefault === 'off') ? j.skillInjectionDefault : 'prompt',
    skillInjectionSupport: (j?.skillInjectionSupport === 'dynamic' || j?.skillInjectionSupport === 'global') ? j.skillInjectionSupport : 'none',
    maxLiveWorkers: typeof j?.maxLiveWorkers === 'number' ? j.maxLiveWorkers : null,
    idleSuspendMinutes: typeof j?.idleSuspendMinutes === 'number' ? j.idleSuspendMinutes : null,
    logicalSessionCount: typeof j?.logicalSessionCount === 'number' ? j.logicalSessionCount : 0,
    residentSessionCount: typeof j?.residentSessionCount === 'number' ? j.residentSessionCount : 0,
    dormantSessionCount: typeof j?.dormantSessionCount === 'number' ? j.dormantSessionCount : 0,
    sessionOwnerReminder: j?.sessionOwnerReminder && typeof j.sessionOwnerReminder === 'object'
      ? j.sessionOwnerReminder
      : null,
    longTaskReminder: normalizeLongTaskReminderConfig(j?.longTaskReminder) ?? null,
    sessionTag: sessionTagForPayload(j?.sessionTag, audience),
    startupCommands: typeof j?.startupCommands === 'string' ? j.startupCommands : '',
    customPassthroughCommands: typeof j?.customPassthroughCommands === 'string' ? j.customPassthroughCommands : '',
    disabledPassthroughCommands: typeof j?.disabledPassthroughCommands === 'string' ? j.disabledPassthroughCommands : '',
    defaultPassthroughCommands: Array.isArray(j?.defaultPassthroughCommands)
      ? j.defaultPassthroughCommands.filter((command: unknown): command is string => typeof command === 'string' && command.startsWith('/'))
      : undefined,
    canTalkDaemonCommands: typeof j?.canTalkDaemonCommands === 'string' ? j.canTalkDaemonCommands : '',
    bareRenamePassthrough: j?.bareRenamePassthrough === true,
    launchShell: typeof j?.launchShell === 'string' ? j.launchShell : '',
    env: typeof j?.env === 'string' ? j.env : '',
    // env 值只写不读，变量名是刷新后唯一能证明「已保存」的信号——漏掉它，
    // 页面刷新即显示 ∅，看起来像没存上（而空白再保存会真的清掉）。
    envRevision: typeof j?.envRevision === 'string' ? j.envRevision : undefined,
    envKeys: Array.isArray(j?.envKeys) ? j.envKeys.filter((k: unknown): k is string => typeof k === 'string') : [],
    envPolicy: envPolicyForClient(j?.envPolicy),
    riff: j?.riff && typeof j.riff === 'object' ? j.riff : null,
    remoteRunner: j?.remoteRunner && typeof j.remoteRunner === 'object' ? j.remoteRunner : null,
    herdr: j?.herdr && typeof j.herdr === 'object' && !Array.isArray(j.herdr) ? j.herdr : null,
    skills: j?.skills && typeof j.skills === 'object' ? j.skills : null,
  };
}

/**
 * Sparse `botDefaultsPayload` overrides lifted verbatim from a raw bots.json
 * entry, used by the offline recovery rows (configuredBotDefaultsRecoveryRows
 * in dashboard.ts): when the bot's daemon is down the dashboard cannot GET
 * /api/bot-default-oncall, so fields whose saved value would otherwise be
 * misread as their default have to come from disk here. Only fields that need
 * that fidelity belong in this map; everything else keeps the payload layer's
 * normalization. `larkToolBinding` in particular is default-on, so an explicit
 * `false` dropped here renders a disabled binding back as enabled.
 */
export function sparseOverridesFromRawBotConfig(rawEntry: any, audience?: BotPayloadAudience): ReplyFooterPreferences & {
  sandbox: BotConfig['sandbox'];
  guestToolPolicy: BotConfig['guestToolPolicy'];
  readOnlyTools: ReadOnlyToolOptions | undefined;
  defaultWorkingDirAutoWorktreeNotify: boolean;
  quotaFallbackBot: any;
  autoInviteOwnerOnGroupAdd: any;
  apiOnly: boolean;
  larkToolBinding: boolean | undefined;
  larkBotDocumentDelivery: boolean | undefined;
  larkUserOwnerFallback: boolean | undefined;
  autoAvoidApproval: boolean | undefined;
  piDmReset: boolean | undefined;
  docCommentEditPolicy: DocCommentEditPolicy | undefined;
  docCommentNotifyOwner: boolean | undefined;
  docCommentDefaultChatId: string | undefined;
  sessionKeyProof: boolean | undefined;
  allowArbitraryMention: boolean;
  autoApprovePermissionRequests: boolean | undefined;
  adaptiveReplies: boolean;
  cotEnabled: boolean | undefined;
  thinkingCard: boolean | undefined;
  disableStreamingCard: boolean;
  costDisplay: CostDisplayMode | undefined;
  replyCardMode: 'legacy' | 'unified';
  replyCardRecap: boolean;
  replyCardRecapDefault: boolean;
  streamingCardFoldedLayout: boolean | undefined;
  streamingCardAutoTitle: boolean | undefined;
  streamingCardSharedTopicAiTitle: boolean | undefined;
  cotShowThinking: boolean | undefined;
  foldBackgroundUpdates: boolean | undefined;
  suppressResumeSuccessNotice: boolean | undefined;
  /** Default-on opt-out: an explicit false must survive offline aggregation. */
  silentTurnReceipt: boolean | undefined;
  /** Default-off opt-in: an explicit true must survive offline aggregation. */
  silentTurnRecheck: boolean | undefined;
  topicStartConfirm: boolean | undefined;
  receivedReactionEmoji: string | null;
  doneReactionEmoji: string | null;
  reactionEventTrigger: ReactionEventTriggerConfig | null;
  hideClosedCardWorkingDir: boolean | undefined;
  hideClosedCardResumeCommand: boolean | undefined;
  askOptionLayout: any;
  trustSameOwnerBots: boolean | undefined;
  grantDelegateBots: string[] | undefined;
  archiveCodex: boolean | undefined;
  taskProgressInCard: boolean | undefined;
  taskProgressMinSteps: number | undefined;
  botToBotSerialInput: boolean | undefined;
  botLoopBreaker: { enabled?: boolean; limit?: number } | null;
  groupChatPolicy: GroupChatPolicyConfig | null;
  nativeOwnerSendEnabled: boolean | null;
  taskRouting: unknown;
  oncallSelfImprovement: OncallSelfImprovementConfig | null;
  superAgent: unknown;
  sessionOwnerReminder: SessionOwnerReminderConfig | null;
  sessionTag: ReturnType<typeof normalizeSessionTagConfig> | null;
  compiledWiki: CompiledWikiConfig | null;
  herdr: HerdrBackendConfig | null;
} {
  return {
    ...normalizeReplyFooter(rawEntry),
    // Offline Bot Defaults must not turn a saved readonly mode or its sparse
    // deny choices back into the all-enabled defaults while the daemon is down.
    sandbox: rawEntry?.sandbox,
    guestToolPolicy: rawEntry?.guestToolPolicy,
    readOnlyTools: rawEntry?.readOnlyTools,
    defaultWorkingDirAutoWorktreeNotify: rawEntry?.defaultWorkingDirAutoWorktreeNotify !== false,
    quotaFallbackBot: rawEntry?.quotaFallbackBot,
    autoInviteOwnerOnGroupAdd: rawEntry?.autoInviteOwnerOnGroupAdd,
    apiOnly: rawEntry?.apiOnly === true,
    larkToolBinding: typeof rawEntry?.larkToolBinding === 'boolean' ? rawEntry.larkToolBinding : undefined,
    larkBotDocumentDelivery: typeof rawEntry?.larkBotDocumentDelivery === 'boolean' ? rawEntry.larkBotDocumentDelivery : undefined,
    // 默认开：显式 false 必须从这里带回，否则离线行会把已关闭的主人回退显示成开启。
    larkUserOwnerFallback: typeof rawEntry?.larkUserOwnerFallback === 'boolean' ? rawEntry.larkUserOwnerFallback : undefined,
    autoAvoidApproval: typeof rawEntry?.autoAvoidApproval === 'boolean' ? rawEntry.autoAvoidApproval : undefined,
    piDmReset: typeof rawEntry?.piDmReset === 'boolean' ? rawEntry.piDmReset : undefined,
    docCommentEditPolicy: (() => {
      const p = parseDocCommentEditPolicy(rawEntry?.docCommentEditPolicy);
      return p && p !== 'owner' ? p : undefined;
    })(),
    docCommentNotifyOwner: typeof rawEntry?.docCommentNotifyOwner === 'boolean' ? rawEntry.docCommentNotifyOwner : undefined,
    docCommentDefaultChatId: normalizeDocCommentDefaultChatId(rawEntry?.docCommentDefaultChatId),
    sessionKeyProof: typeof rawEntry?.sessionKeyProof === 'boolean' ? rawEntry.sessionKeyProof : undefined,
    allowArbitraryMention: rawEntry?.allowArbitraryMention === true,
    autoApprovePermissionRequests: typeof rawEntry?.autoApprovePermissionRequests === 'boolean'
      ? rawEntry.autoApprovePermissionRequests : undefined,
    // The privacy controls depend on this master switch, including offline
    // rows. Match the loader's migration of the retired final-only mode.
    adaptiveReplies: rawEntry?.adaptiveReplies === true,
    // Explicit CoT choices are no longer redundant once adaptive replies change
    // the default; preserve both canonical and legacy values for offline rows.
    cotEnabled: typeof rawEntry?.cotEnabled === 'boolean' ? rawEntry.cotEnabled : undefined,
    thinkingCard: typeof rawEntry?.thinkingCard === 'boolean' ? rawEntry.thinkingCard : undefined,
    disableStreamingCard: rawEntry?.disableStreamingCard === true || rawEntry?.replyCardMode === 'final-only',
    costDisplay: normalizeCostDisplay(rawEntry ?? {}) === DEFAULT_COST_DISPLAY
      ? undefined
      : normalizeCostDisplay(rawEntry ?? {}),
    replyCardMode: rawEntry?.replyCardMode === 'unified' || rawEntry?.replyCardMode === 'final-only' ? 'unified' : 'legacy',
    // Offline rows need the same context-dependent effective/default pair as
    // the live daemon, including a preserved isolated explicit true.
    replyCardRecap: resolveReplyCardRecap(rawEntry ?? {}),
    replyCardRecapDefault: replyCardRecapDefaultOn(rawEntry ?? {}),
    streamingCardFoldedLayout: typeof rawEntry?.streamingCardFoldedLayout === 'boolean'
      ? rawEntry.streamingCardFoldedLayout : undefined,
    streamingCardAutoTitle: typeof rawEntry?.streamingCardAutoTitle === 'boolean'
      ? rawEntry.streamingCardAutoTitle : undefined,
    streamingCardSharedTopicAiTitle: typeof rawEntry?.streamingCardSharedTopicAiTitle === 'boolean'
      ? rawEntry.streamingCardSharedTopicAiTitle : undefined,
    cotShowThinking: typeof rawEntry?.cotShowThinking === 'boolean'
      ? rawEntry.cotShowThinking : undefined,
    foldBackgroundUpdates: typeof rawEntry?.foldBackgroundUpdates === 'boolean'
      ? rawEntry.foldBackgroundUpdates : undefined,
    // 静默恢复回执是默认关的 opt-in 布尔：离线稀疏聚合必须原样带回，否则已保存的 true
    // 在 Dashboard 离线行/读回里被显示成关闭（复审 R2 阻断）。
    suppressResumeSuccessNotice: typeof rawEntry?.suppressResumeSuccessNotice === 'boolean'
      ? rawEntry.suppressResumeSuccessNotice : undefined,
    // 默认开的 opt-out：显式 false 必须原样带回，否则离线行会显示成默认开。
    silentTurnReceipt: typeof rawEntry?.silentTurnReceipt === 'boolean'
      ? rawEntry.silentTurnReceipt : undefined,
    // 默认关的 opt-in：显式 true 必须原样带回，否则离线行会显示成默认关。
    silentTurnRecheck: typeof rawEntry?.silentTurnRecheck === 'boolean'
      ? rawEntry.silentTurnRecheck : undefined,
    // Offline rows must retain this opt-in just like the live card-prefs projection.
    topicStartConfirm: typeof rawEntry?.topicStartConfirm === 'boolean'
      ? rawEntry.topicStartConfirm : undefined,
    receivedReactionEmoji: readReactionEmoji(rawEntry?.receivedReactionEmoji),
    doneReactionEmoji: readReactionEmoji(rawEntry?.doneReactionEmoji),
    reactionEventTrigger: normalizeReactionEventTriggerConfig(rawEntry?.reactionEventTrigger) ?? null,
    hideClosedCardWorkingDir: typeof rawEntry?.hideClosedCardWorkingDir === 'boolean'
      ? rawEntry.hideClosedCardWorkingDir : undefined,
    hideClosedCardResumeCommand: typeof rawEntry?.hideClosedCardResumeCommand === 'boolean'
      ? rawEntry.hideClosedCardResumeCommand : undefined,
    askOptionLayout: rawEntry?.askOptionLayout,
    // 默认开：显式 false 必须从这里带回，否则离线行会把已关闭的同机信任显示成开启。
    trustSameOwnerBots: typeof rawEntry?.trustSameOwnerBots === 'boolean' ? rawEntry.trustSameOwnerBots : undefined,
    // 默认空：已配置的名单不从这里带回，离线行会显示成「未配置」。
    grantDelegateBots: Array.isArray(rawEntry?.grantDelegateBots)
      ? rawEntry.grantDelegateBots.filter((x: unknown): x is string => typeof x === 'string')
      : undefined,
    // 显式开/关原样带回（否则 daemon 离线时会显示成「跟随全局」）；缺省或非法值不带，按跟随全局显示。
    archiveCodex: typeof rawEntry?.archiveCodex === 'boolean' ? rawEntry.archiveCodex : undefined,
    taskProgressInCard: typeof rawEntry?.taskProgressInCard === 'boolean' ? rawEntry.taskProgressInCard : undefined,
    taskProgressMinSteps: typeof rawEntry?.taskProgressMinSteps === 'number'
      && Number.isFinite(rawEntry.taskProgressMinSteps)
      && rawEntry.taskProgressMinSteps >= 2 && rawEntry.taskProgressMinSteps <= 10
      ? Math.round(rawEntry.taskProgressMinSteps)
      : undefined,
    // 离线 bot 也原样带回显式三态值（true/false）；缺省/非法不带，按跟随全局显示。
    botToBotSerialInput: typeof rawEntry?.botToBotSerialInput === 'boolean'
      ? rawEntry.botToBotSerialInput
      : undefined,
    // 离线 bot 也带回已保存的 Bot↔Bot 熔断覆盖，缺省保持 null（跟随全局）。
    botLoopBreaker: rawEntry?.botLoopBreaker && typeof rawEntry.botLoopBreaker === 'object'
      ? rawEntry.botLoopBreaker
      : null,
    groupChatPolicy: normalizeGroupChatPolicyConfig(rawEntry?.groupChatPolicy) ?? null,
    nativeOwnerSendEnabled: normalizeNativeOwnerSendEnabled(rawEntry?.nativeOwnerSendEnabled) ?? null,
    // 离线 bot 也带回已保存的任务分配画像，避免 daemon 离线时 Bot 配置页把画像显示为空。
    taskRouting: rawEntry?.taskRouting,
    oncallSelfImprovement: oncallImprovementConfig(rawEntry?.oncallSelfImprovement),
    superAgent: rawEntry?.superAgent,
    // 离线 Bot 也带回已保存的主人提醒；缺省/非法值保持 null，由编辑器使用共享默认值。
    sessionOwnerReminder: normalizeSessionOwnerReminderConfig(rawEntry?.sessionOwnerReminder) ?? null,
    sessionTag: sessionTagForPayload(rawEntry?.sessionTag, audience),
    compiledWiki: normalizeCompiledWikiConfig(rawEntry?.compiledWiki) ?? null,
    // herdr 放置块同样要在 daemon 离线时从 bots.json 带回（#4994）：否则离线恢复行
    // 会把已保存的放置配置显示成空草稿，用户再保存即覆盖。走与注册表解析同一个归一器，
    // 手改的非法键/空白在这里被裁掉；缺省或全空 → null（与在线投影的缺省形状一致）。
    herdr: normalizeHerdrBackendConfig(rawEntry?.herdr) ?? null,
  };
}

export type ConfiguredBotAgentFields = Partial<Pick<BotConfig,
  'cliRuntime' | 'cliPathOverride' | 'wrapperCli' | 'cliLaunchMode' | 'model'
  | 'modelBackendVariant' | 'reasoningEffort' | 'codexProfile' | 'serviceTier' | 'nativeSubagentRuntime'
  | 'traexAutoModel' | 'turnTimeoutMs' | 'dshRuntime' | 'dshProfile' | 'qoderPermissionMode' | 'disableCliBypass' | 'cliConfigDir' | 'apiOnly'
  | 'codexAdoptHistoryDir'
>> & { cliId?: string };

/** Merge registry descriptors with config fallbacks without losing transport identity. */
export function withConfiguredCliId<T extends { larkAppId: string } & ConfiguredBotAgentFields>(
  bot: T,
  ids: Map<string, string> | Map<string, ConfiguredBotAgentFields>,
): T & ConfiguredBotAgentFields {
  const raw = ids.get(bot.larkAppId);
  const fallback: ConfiguredBotAgentFields | undefined = typeof raw === 'string' ? { cliId: raw } : raw;
  return {
    ...bot,
    cliId: bot.cliId || fallback?.cliId,
    apiOnly: bot.apiOnly ?? fallback?.apiOnly,
    cliRuntime: bot.cliRuntime || fallback?.cliRuntime,
    cliPathOverride: bot.cliPathOverride || fallback?.cliPathOverride,
    wrapperCli: bot.wrapperCli || fallback?.wrapperCli,
    cliLaunchMode: bot.cliLaunchMode || fallback?.cliLaunchMode,
    model: bot.model || fallback?.model,
    traexAutoModel: bot.traexAutoModel ?? fallback?.traexAutoModel,
    modelBackendVariant: bot.modelBackendVariant ?? fallback?.modelBackendVariant,
    reasoningEffort: bot.reasoningEffort || fallback?.reasoningEffort,
    codexProfile: bot.codexProfile ?? fallback?.codexProfile,
    serviceTier: bot.serviceTier || fallback?.serviceTier,
    nativeSubagentRuntime: bot.nativeSubagentRuntime ?? fallback?.nativeSubagentRuntime,
    turnTimeoutMs: bot.turnTimeoutMs ?? fallback?.turnTimeoutMs,
    dshRuntime: bot.dshRuntime ?? fallback?.dshRuntime,
    dshProfile: bot.dshProfile ?? fallback?.dshProfile,
    qoderPermissionMode: bot.qoderPermissionMode ?? fallback?.qoderPermissionMode,
    disableCliBypass: bot.disableCliBypass ?? fallback?.disableCliBypass,
    cliConfigDir: bot.cliConfigDir ?? fallback?.cliConfigDir,
    codexAdoptHistoryDir: bot.codexAdoptHistoryDir ?? fallback?.codexAdoptHistoryDir,
  };
}

/**
 * Merge a live daemon's `/api/bot-default-oncall` JSON (`j`) over the registry
 * descriptor (`d`) for GET /api/bots. Presence-sensitive fields honor an
 * explicit null from a new daemon; when the key is absent (old daemon) the
 * bots.json value survives. codexProfile MUST follow the same rule — a missing
 * key must not erase a saved profile into "no profile" on page reload.
 */
export function mergeBotOncallFields(d: DashboardBotDescriptor, j: Record<string, any>): DashboardBotDescriptor {
  const own = (key: string) => Object.prototype.hasOwnProperty.call(j, key);
  return {
    ...d,
    botName: d.botName ?? j.botName,
    apiOnly: own('apiOnly') ? j.apiOnly === true : d.apiOnly === true,
    cliId: (j.cliId || d.cliId) as DashboardBotDescriptor['cliId'],
    cliRuntime: own('cliRuntime') ? j.cliRuntime ?? undefined : d.cliRuntime,
    cliPathOverride: own('cliPathOverride') ? j.cliPathOverride ?? undefined : d.cliPathOverride,
    wrapperCli: j.wrapperCli || d.wrapperCli,
    cliLaunchMode: own('cliLaunchMode') ? j.cliLaunchMode ?? undefined : d.cliLaunchMode,
    model: j.model || d.model,
    traexAutoModel: own('traexAutoModel') ? j.traexAutoModel ?? undefined : d.traexAutoModel,
    modelBackendVariant: own('modelBackendVariant') ? j.modelBackendVariant ?? undefined : d.modelBackendVariant,
    reasoningEffort: (j.reasoningEffort || d.reasoningEffort) as DashboardBotDescriptor['reasoningEffort'],
    codexProfile: own('codexProfile') ? (j.codexProfile ?? undefined) as DashboardBotDescriptor['codexProfile'] : d.codexProfile,
    serviceTier: (j.serviceTier || d.serviceTier) as DashboardBotDescriptor['serviceTier'],
    nativeSubagentRuntime: own('nativeSubagentRuntime') ? j.nativeSubagentRuntime ?? undefined : d.nativeSubagentRuntime,
    turnTimeoutMs: typeof j.turnTimeoutMs === 'number' ? j.turnTimeoutMs : d.turnTimeoutMs,
    dshRuntime: (typeof j.dshRuntime === 'string' ? j.dshRuntime : d.dshRuntime) as DashboardBotDescriptor['dshRuntime'],
    qoderPermissionMode: own('qoderPermissionMode')
      ? (normalizeQoderPermissionMode(j.qoderPermissionMode) ?? null)
      : d.qoderPermissionMode,
    disableCliBypass: own('disableCliBypass') ? j.disableCliBypass === true : d.disableCliBypass,
    compiledWiki: own('compiledWiki')
      ? normalizeCompiledWikiConfig(j.compiledWiki)
      : d.compiledWiki,
  };
}
