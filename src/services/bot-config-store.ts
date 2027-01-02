import { isAbsolute, win32 } from 'node:path';
import { DEFAULT_MODEL_VALUE_PATTERN, limitModelOptions, normalizeCustomModels } from '../core/model-value-pattern.js';
import { normalizeOwnerGroupFollowConfig, notifyOwnerGroupFollowChanged } from './owner-group-follow-policy.js';
import { botAcceptsLaunchModel } from '../core/launch-model-capability.js';
import { parseGroupCreationDefaults } from './group-creation-options.js';
import { parseInviteConfig } from './invite-config.js';
import { normalizeStewardConfig, type StewardConfig } from '../core/decision-board/model.js';
import { normalizeSuperAgentConfig } from '../core/superagent/model.js';
import { normalizeBotTaskRoutingConfig } from '../core/task-routing/model.js';
import { normalizeIdleSpinSuspendConfig } from '../core/idle-spin-config.js';
import { strictNormalizeBotGroupChatPolicy } from '../core/group-chat-policy.js';
import { replaceBotGroupChatPolicy } from './group-chat-policy-store.js';
import { formatZcodeModelChoice, resolveZcodeModelReference, zcodeAmbiguousModelIds } from './zcode-models.js';
import { buildQoderModelChoiceLabels } from './qoder-model-catalog.js';
import {
  QODER_PERMISSION_MODES,
  isQoderPermissionModeAllowed,
  normalizeQoderPermissionMode,
  reconcilePersistedQoderPermissionMode,
  resolveEffectiveQoderPermissionMode,
  type QoderPermissionMode,
} from './qoder-permission-mode.js';
import { parseSandboxNetworkPolicy, networkPolicySupportError } from '../core/sandbox-network-policy.js';
/**
 * `/config` 远程编辑 bot 运营字段。与 oncall-store / grant-prefs-store / brand-store
 * 同款：跨进程文件锁 + bots.json 原子写（rmwBotEntry），外加内存 registry 同步——
 * 因此 **无需重启 daemon**：读取实时配置的字段立即生效，spawn 时才读取的字段
 * （model / cliId / disableCliBypass / defaultWorkingDir）下一个新会话生效。
 *
 * 刻意只覆盖「运营字段」。secret（larkAppSecret / voice 凭证）绝不经此路径修改——
 * 聊天通道会被 IM 侧记录，引导新 bot / 换密钥仍走本机 `botmux setup`。授权额度
 * （grants / quota）由既有 `/grant` 负责，不在此重复。
 */
import { normalizeMojoConfig } from '../adapters/backend/mojo-types.js';
import { normalizeHerdrBackendConfig, resolveHerdrBackendConfig, MIN_HERDR_IDLE_POLL_MAX_MS, MAX_HERDR_IDLE_POLL_MAX_MS } from '../adapters/backend/types.js';
import { normalizeRemoteRunnerConfig } from '../adapters/backend/remote-runner-config.js';
import { parseTriggerUserAuthConfig, type TriggerUserAuthConfig } from './trigger-user-auth.js';
import { parseExternalActorAuthorizationConfig } from './external-actor-authorizer.js';
import { sharedBotSandboxAdvice, type SharedBotSandboxAdvice } from '../core/shared-bot-sandbox-advice.js';
import { resolveLocalSandboxMode, localSandboxApplies } from '../adapters/backend/sandbox.js';
import { backendSandboxCompatibilityError } from '../adapters/backend/session-backend-selector.js';
import type { BackendType } from '../adapters/backend/types.js';
import { resolveSandboxMode } from '../adapters/cli/sandbox-mode.js';
import { isSessionGroup } from './session-groups-store.js';
import type { BotConfig } from '../bot-registry.js';
import { mermaidLimits, validMermaidLimit } from './reply-mermaid-settings.js';
import { getBot, getOwnerOpenId, resolveCotConfig, loadBotConfigsCached, readBotSkillPolicy, refreshBotOpenApiTransport } from '../bot-registry.js';
import { MAX_TURN_INACTIVITY_TIMEOUT_MS } from './turn-inactivity-watchdog.js';
import { syncStewardBoardSyncHooks } from '../adapters/hook-installer.js';
import { normalizeOpenApiBaseUrl } from '../im/lark/open-api-base-url.js';
import { assertEffectiveClientAssertionCombo, normalizeBrand } from '../im/lark/lark-runtime-hosts.js';
import { normalizeLarkClientAssertionConfig } from '../im/lark/client-assertion.js';
import { republishResolvedAllowedUsersDescriptor, scheduleAllowedUsersResolveRetryFromMutation } from '../bot-registry.js';
import { config } from '../config.js';
import { resolvePairedBackendId } from '../core/remote-cli-ids.js';
import { readAllowedUsersResolveCache, writeAllowedUsersResolveCache } from '../utils/allowed-users-cache.js';
import { currentBotConfigInvariantContext, rmwBotEntry } from './config-store.js';
import { resolveReplyCardRecap } from './reply-card-recap-policy.js';
import { resolveAllowedUsersWithMap } from '../im/lark/client.js';
import { detectUnusableOwnerEntries } from '../setup/owner-identity.js';
import { CLI_SELECT_OPTIONS, isTtadkWrapper, resolveCliSelection, selectionKeyForBot, ttadkAcceptsModel } from '../setup/cli-selection.js';
import { cliSupportsConfigDir, normalizeCliConfigDir } from '../core/cli-config-dir.js';
import { dropConfiguredCliRuntime } from '../adapters/cli/runtime.js';
import { claudeConfigIdentity } from '../adapters/cli/claude-model-catalog.js';
import { freshClaudeStrictModels } from './claude-replace-policy.js';
import { expandHomePath } from '../utils/working-dir.js';
import { resolveTeamRoleFile } from '../core/role-resolver.js';
import { existsSync, statSync } from 'node:fs';
import { sendCredFilePath, sendCredUpdateLockTarget, updateSendCredFile } from '../adapters/cli/read-isolation.js';
import { logger } from '../utils/logger.js';
import { parseCustomPassthroughInput, parseCanTalkDaemonCommandsInput } from '../core/passthrough-commands.js';
import { parseStartupCommandsInput } from '../core/startup-commands.js';
import { isReservedPerBotEnvKey, nextPerBotEnv, parsePerBotEnvText, sanitizePerBotEnv, sessionEnvLock } from '../core/per-bot-env.js';
import { applyEnvOps, botEnvLayer, envLayerWithinBudget, isSessionEnvName, parseEnvOps, type EnvLayer, type EnvOp, type EnvOpsError } from '../core/session-env.js';
import { botOneShotEnv, sessionEnvLockContextForBot } from '../core/session-env-resolve.js';
import { normalizeEnvPolicy } from '../core/env-policy.js';
import { normalizeFeedbackPolicy } from './feedback-policy.js';
import { normalizeFeedbackPresentation } from './feedback-presentation.js';
import { normalizeOncallGroupPolicy } from './oncall-group-policy.js';
import { normalizeNoProgressNotifyPolicy } from './no-progress-notify-policy.js';
import { normalizePromptCacheConfig } from './prompt-cache-policy.js';
import { normalizeProviderRecoveryConfig } from './provider-recovery-policy.js';
import { strictNormalizeBotLoopBreakerConfig } from '../core/bot-loop-breaker-config.js';
import { normalizeIdleAutoCompactConfig } from './idle-auto-compact-policy.js';
import { normalizeAutoCompactConfig } from './auto-compact-policy.js';
import { normalizeExecutionConcurrencyConfig } from '../core/execution-capacity-policy.js';
import { normalizeFeedbackPolicyLayer, type FeedbackPolicyLayer } from './feedback-policy-resolver.js';
import {
  notifyPinStreamingCardChanged,
  serializePinStreamingCardConfigChange,
} from './pin-streaming-card-change.js';
import { notifyFollowUpReplyChanged } from './follow-up-reply-change.js';
import { notifyFoldBackgroundUpdatesChanged } from './fold-background-updates-change.js';
import { notifyStreamingCardAutoTitleChanged } from './streaming-card-auto-title-change.js';
import {
  ANTIGRAVITY_REASONING_EFFORTS,
  LINBO_REASONING_EFFORTS,
  cliModelMayKeepReasoningEffort,
  cliModelSupportsReasoningEffort,
  isBackendVariantCliId,
  isCodexReasoningCliId,
  isCodexReasoningEffort,
  isConfigurableReasoningCliId,
  reasoningEffortsForCliModel,
  type ReasoningCatalog,
} from './codex-reasoning-effort.js';
import { isLinboLocalModel } from '../linbo-protocol.js';
import {
  formatClearedRemoteRunnerOptions,
  unsupportedRemoteRunnerModelOptions,
  type RemoteRunnerModelOptions,
} from './remote-runner-model-options.js';
import { loadBotCodexReasoningCatalog } from './codex-bot-reasoning-catalog.js';
import { isCodexServiceTier, isCodexServiceTierCliId } from './codex-service-tier.js';
import { validateCodexServiceTier } from './codex-service-tier-catalog.js';
import { checkCliAvailability } from '../setup/cli-availability.js';
import {
  MAX_CARD_ACTION_ACK_TIMEOUT_MS,
  MIN_CARD_ACTION_ACK_TIMEOUT_MS,
} from '../core/card-action-ack.js';
import { MAX_SETTLED_REPLY_CARD_PROCESS_DELAY_MS } from './settled-reply-card-process.js';
import { normalizeClaudeAdvisorButtonModel, parseHiddenStreamingCardButtonsInput, parseStreamingCardCommandButtonsConfig } from '../im/lark/streaming-card-buttons.js';
import { normalizeReplyFooterTemplate, REPLY_FOOTER_TEMPLATE_MAX_CHARS } from './reply-footer.js';
import { validateCliLaunchModeConfig } from '../core/cli-launch-mode.js';
import { defaultReplyDeliveryFor, openCodeTranscriptEnvironmentForBot, supportsTranscriptReplyDeliveryForBot } from '../core/reply-delivery.js';
import {
  doubaoTransportForEntry,
  zeroPromptCandidateError,
  type BotConfigInvariantContext,
  type ZeroPromptCandidateEntry,
} from './bot-config-invariants.js';
import { normalizeBotActorOwnerBindings } from '../core/bot-actor-owner-binding.js';
import { P2P_DENIED_REPLY_MAX_CHARS } from './p2p-denied-reply.js';
import { bumpPermissionAutoApproveEpoch } from './permission-auto-approve-store.js';

/**
 * 生效时机：
 *   • immediate     — 运行时读取实时 `bot.config`，热更新后下一条消息/事件即生效。
 *   • next-session  — spawn CLI 时才读取，当前运行中的会话需 `/restart` 重启才换新值；
 *                     新会话直接用新值。
 *   • daemon-restart — 仅 daemon 启动装配读取，必须重启 daemon；新会话不生效。
 *   • mixed         — 同一字段在不同 CLI/路径上时机不同（部分路径经配置推送实时生效，
 *                     其余沿用 spawn 时配置）；成功回执使用字段专属的混合提示文案。
 */
export type ConfigEffect = 'immediate' | 'next-session' | 'mixed' | 'daemon-restart';

export type ConfigFieldKind = 'string' | 'stringList' | 'boolean' | 'number' | 'enum' | 'cli' | 'dir' | 'allowedUsers' | 'json';

export interface ConfigFieldSpec {
  /** 用户面命令里用的字段名（大小写不敏感匹配，见 {@link findConfigField}）。 */
  key: string;
  /** bots.json / 内存 BotConfig 上的实际字段。 */
  configKey: keyof BotConfig;
  kind: ConfigFieldKind;
  effect: ConfigEffect;
  /** 是否支持 `/config unset <field>`（清回默认）。boolean 字段用 `set off` 即可，无需 unset。 */
  clearable: boolean;
  /** kind==='boolean' 且默认值为 ON 的字段：持久化取反（只写显式 false，true
   *  删 key），展示时缺省渲染为 on。缺省（undefined）保持默认 OFF 语义。 */
  defaultOn?: boolean;
  /** kind==='enum' 时的合法取值（已小写）。 */
  enumValues?: readonly string[];
  /** kind==='enum' 且缺省即某个取值的字段：未设置时 `/config get` 显示该值而非 ∅。
   *  缺省随 bot 其它配置变化（如按 cliId）时给函数，展示时按当前 config 求值。 */
  enumDefault?: string | ((cfg: BotConfig) => string);
  /** kind==='string' 的最大长度（trim 后计），超出 coerce 报 too_long。缺省不限。 */
  maxLen?: number;
  /** kind==='number' 的闭区间下界；缺省仍只要求正整数。 */
  min?: number;
  /** kind==='number' 的闭区间上界；缺省不设上限。 */
  max?: number;
  /** kind==='stringList' 的自定义解析器（自由文本 → 归一化数组）。缺省用
   *  customPassthroughCommands 的分隔解析（逗号/换行或“空格+/”分隔，名字内
   *  空格归一为连字符）；带参数的命令行字段（如 startupCommands）须指定按
   *  逗号/换行分隔、保留内部空格的解析器。 */
  parseList?: (raw: string) => string[];
  /** 一句话说明，进 `/config help` / `/config get`。 */
  hint: string;
}

/**
 * Phase 1 可编辑的运营字段。**不含** allowedUsers 之外的权限字段、secret、brand
 * （绑定租户、需重启重建 client）、name（pm2 进程名，启动期绑定）。allowedUsers
 * 在此登记但走 {@link setBotAllowedUsers} 的专用异步路径（重解析 + 防自锁）。
 */
export const CONFIG_FIELDS: readonly ConfigFieldSpec[] = [
  { key: 'displayName', configKey: 'displayName', kind: 'string', effect: 'immediate', clearable: true, maxLen: 64, hint: '自定义展示名（dashboard 名册/会话列表用，≤64 字符）；不改飞书群内应用名；unset 回飞书名称' },
  { key: 'openApiBaseUrl', configKey: 'openApiBaseUrl', kind: 'string', effect: 'immediate', clearable: true, hint: '单 Bot OpenAPI origin（仅 HTTPS；回环可 HTTP）；保存后立即热切 Client/WSClient，不中断会话；unset 跟随环境变量/全局/平台默认' },
  { key: 'model', configKey: 'model', kind: 'string', effect: 'next-session', clearable: true, hint: 'CLI 模型名（如 opus）；unset 回 CLI 默认' },
  { key: 'codexRpcInput', configKey: 'codexRpcInput', kind: 'boolean', effect: 'next-session', clearable: true, hint: 'Codex/TraeX RPC 输入 on|off；off 显式使用终端输入，unset 跟随全局；Auto 启用时自动使用终端输入' },
  { key: 'archiveCodex', configKey: 'archiveCodex', kind: 'boolean', effect: 'immediate', clearable: true, hint: '关闭/清理会话时同步归档原生 Codex on|off；unset 继承全局 sessionCleanup.archiveCodex；不影响已有归档的恢复和标题同步' },
  { key: 'reasoningEffort', configKey: 'reasoningEffort', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], hint: '支持的 CLI 上新会话默认思考强度 low|medium|high|xhigh|max|ultra；unset 回 CLI 默认' },
  { key: 'modelBackendVariant', configKey: 'modelBackendVariant', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['standard', 'max'], hint: '支持的 CLI / Remote Runner 新会话后端档位 standard|max；模型不支持的档位会被拒绝，改模型时自动清掉；unset 跟随默认' },
  { key: 'serviceTier', configKey: 'serviceTier', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['default', 'priority', 'ultrafast'], hint: 'Codex 新会话速度档位 default|priority|ultrafast；default 显式覆盖原生加速配置；unset 回 Codex 原生配置' },
  { key: 'qoderPermissionMode', configKey: 'qoderPermissionMode', kind: 'enum', effect: 'next-session', clearable: true, enumValues: QODER_PERMISSION_MODES, enumDefault: cfg => resolveEffectiveQoderPermissionMode({ disableCliBypass: cfg.disableCliBypass === true }), hint: 'Qoder CLI 新会话默认权限模式 default|acceptEdits|auto|dontAsk|yolo；disableCliBypass 开启时禁止 yolo，缺省按 disableCliBypass 解析为 default/yolo；unset 回默认' },
  { key: 'cli', configKey: 'cliId', kind: 'cli', effect: 'next-session', clearable: false, hint: 'CLI 适配器（序号 1-16 或 id，如 claude-code）' },
  { key: 'launchShell', configKey: 'launchShell', kind: 'string', effect: 'next-session', clearable: true, hint: '启动 CLI 用的 shell（zsh|bash|fish|sh 或绝对路径），覆盖 $SHELL；用于 .bashrc/.zshrc 里 exec 切到别的 shell 导致会话起不来的场景；fish 用户把 PATH/nvm 放进 ~/.config/fish/config.fish，无需回填 bash/zsh；unset 回 $SHELL' },
  { key: 'lang', configKey: 'lang', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['zh', 'en'], hint: '机器人 UI 语言 zh|en；unset 回全局默认' },
  { key: 'skillInjection', configKey: 'skillInjection', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['global', 'prompt', 'off'], hint: 'botmux skills 注入方式（仅影响 codex/opencode 等全局 skills 目录的 CLI）：prompt=注入会话不落全局盘(默认)｜global=装进 CLI 全局目录(会被独立 CLI 看到)｜off=只留提示+botmux --help；切到/离开 global 需重启 daemon 才完全生效；unset 回机器级默认' },
  { key: 'defaultWorkingDir', configKey: 'defaultWorkingDir', kind: 'dir', effect: 'next-session', clearable: true, hint: '新话题默认工作目录（跳过仓库选择卡片）' },
  { key: 'defaultWorkingDirAutoWorktreeFailClosed', configKey: 'defaultWorkingDirAutoWorktreeFailClosed', kind: 'boolean', effect: 'immediate', clearable: true, hint: '自动 worktree 失败时禁止回退默认目录 on|off（默认 off）：on 时非 Git 目录、fetch、分支冲突、权限或 checkout 错误都会拒绝启动并返回失败阶段/原因；仅建议不允许在共享主仓直接执行任务的 Bot 开启；显式 /tw 的失败本来就拒绝回退' },
  { key: 'defaultWorkingDirAutoWorktreeNotify', configKey: 'defaultWorkingDirAutoWorktreeNotify', kind: 'boolean', effect: 'immediate', clearable: true, defaultOn: true, hint: '自动创建 worktree 的进度/结果提示 on|off（默认 on）：off 仅静默普通自动「创建中/创建成功」提示；创建失败、回退默认目录等异常仍会提示，显式 /tw 等命令保留操作反馈；开启 hideLocalAddresses 时群聊提示自动省略宿主绝对路径' },
  { key: 'turnInactivityTimeoutMs', configKey: 'turnInactivityTimeoutMs', kind: 'number', effect: 'next-session', clearable: true, min: 1, max: MAX_TURN_INACTIVITY_TIMEOUT_MS, hint: '无原生轮次超时的 CLI（如 Claude Code）的可选无活动硬超时（毫秒，正整数，默认关闭）：一半阈值先提醒，连续无工具事件/输出心跳达到硬阈值后将当前轮收敛为 ambiguous 并尝试中断；持续有活动的长任务会自动续期；下一次 worker fork 生效' },
  { key: 'brandLabel', configKey: 'brandLabel', kind: 'string', effect: 'immediate', clearable: true, hint: '卡片页脚品牌文案；unset 回默认 botmux 链接' },
  { key: 'replyFooterEnabled', configKey: 'replyFooterEnabled', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚总开关 on|off（默认 on）；总开关关闭时保留各信息块配置' },
  { key: 'replyFooterBrand', configKey: 'replyFooterBrand', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚品牌签名 on|off（默认 on）；总开关关闭时保留各信息块配置' },
  { key: 'replyFooterConsole', configKey: 'replyFooterConsole', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚控制台链接 on|off（默认 on）；off 隐藏平台控制台入口，保留品牌签名与远程访问终端能力' },
  { key: 'replyFooterModel', configKey: 'replyFooterModel', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚模型信息 on|off（默认 on）；总开关关闭时保留各信息块配置' },
  { key: 'replyFooterEffortSource', configKey: 'replyFooterEffortSource', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚与流式卡推理强度来源后缀 on|off（默认 on）；off 隐藏已选/最近执行，保留模型名、推理强度与后台来源数据' },
  { key: 'replyFooterUsage', configKey: 'replyFooterUsage', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚用量信息 on|off（默认 on）；总开关关闭时保留各信息块配置' },
  { key: 'replyFooterTokens', configKey: 'replyFooterTokens', kind: 'boolean', effect: 'immediate', clearable: false, hint: '回复页脚显示会话累计 token 消耗与缓存命中率 on|off（默认 off）；与 usageDisplay 独立，不泄露上下文占用或账号额度' },
  { key: 'replyFooterQuotaRemaining', configKey: 'replyFooterQuotaRemaining', kind: 'boolean', effect: 'immediate', clearable: false, hint: '回复页脚的 5h / 7d 账号额度改为显示剩余百分比（如 5h 剩98% · 7d 剩17%）on|off（默认 off，按已用百分比显示）' },
  { key: 'replyFooterQuotaReset', configKey: 'replyFooterQuotaReset', kind: 'boolean', effect: 'immediate', clearable: false, hint: '回复页脚的 5h / 7d 账号额度后追加重置倒计时（如 5h 2% (4h17m) · 7d 83% (2d)）on|off（默认 off）；需底层上报重置时间戳' },
  { key: 'replyFooterTemplate', configKey: 'replyFooterTemplate', kind: 'string', effect: 'immediate', clearable: true, maxLen: REPLY_FOOTER_TEMPLATE_MAX_CHARS, hint: '自定义回复页脚模板（≤256 字符），支持占位符 {model} {cost} {tokens} {tokensRaw} {inputTokens} {outputTokens} {cacheHit} {cacheHitPct} {context} {quota} {quotaRemaining} {quota5hPct} {quota5hRemainingPct} {quota5hReset} {quota7dPct} {quota7dRemainingPct} {quota7dReset} {credits} {extension} {waiting} {duration} {timing} {usage} {session} {contextSharing} {brand} {console} {trace} {extra}；空值段与空括号自动折叠，收件人固定在末尾；unset 恢复默认' },
  { key: 'replyFooterRecipients', configKey: 'replyFooterRecipients', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚收件人及其 @ 通知 on|off（默认 on）；总开关关闭时保留各信息块配置' },
  { key: 'replyFooterSession', configKey: 'replyFooterSession', kind: 'boolean', effect: 'immediate', clearable: false, hint: '回复页脚显示会话名，没有会话名时显示会话 ID 前 8 位 on|off（默认 off）' },
  { key: 'replyFooterContextSharing', configKey: 'replyFooterContextSharing', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚和实时状态卡是否显示本机器人在本群的漏读提示与历史查阅状态（/context-sharing 为 on/strict 时才显示，off 自动隐藏）on|off（默认 on；仅控制展示，不改变群设置）' },
  { key: 'replyFooterVoice', configKey: 'replyFooterVoice', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复页脚语音总结按钮 on|off（默认 on）；总开关关闭时保留各信息块配置' },
  { key: 'replyFooterCompact', configKey: 'replyFooterCompact', kind: 'boolean', effect: 'immediate', clearable: false, hint: '精简回复页脚 on|off（默认 off）：缩短品牌、耗时与推理强度（medium → med）、会话名排在最前、保留 @ 提醒，省去常规完成状态；开启耗时显示后仅等待超过 5 秒才显示等待时间（⏳）' },
  { key: 'usageDisplay', configKey: 'usageDisplay', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['streaming', 'footer', 'off'], hint: '用量显示位置:streaming=流式卡正文(默认)｜footer=回复卡页脚｜off=不显示' },
  { key: 'showUsageQuota', configKey: 'showUsageQuota', kind: 'boolean', effect: 'immediate', clearable: true, defaultOn: true, hint: '卡片用量行是否显示 5h / 7d 账号额度 on|off（默认 on）；仅影响卡片展示，关闭后保留上下文占用与 token 统计，不影响后台额度检测' },
  { key: 'costDisplay', configKey: 'costDisplay', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['off', 'usd', 'cny'], enumDefault: 'off', hint: '卡片会话累计费用显示:off=不显示(默认)｜usd=美元($)｜cny=人民币(¥)；流式卡与回复卡页脚均显示，未配 pricing 时回退内置价格表，不影响 Usage Ledger 记账' },
  { key: 'showReplyTiming', configKey: 'showReplyTiming', kind: 'boolean', effect: 'immediate', clearable: false, hint: '最终回复页脚分别显示等待和执行耗时 on|off（默认 off）；普通发送显示执行至回复，结束后显示最终耗时；等待含排队/准备，缺失计时则不显示' },
  { key: 'autoStartPrompt', configKey: 'autoStartOnGroupJoinPrompt', kind: 'string', effect: 'immediate', clearable: true, hint: '被拉进新群主动开工的首轮 prompt（配合 autoStartOnGroupJoin）' },
  { key: 'allowedUsers', configKey: 'allowedUsers', kind: 'allowedUsers', effect: 'immediate', clearable: false, hint: '管理员名单（邮箱/on_/ou_，逗号或空格分隔）；改后需加 确认' },
  { key: 'botActorOwnerBindings', configKey: 'botActorOwnerBindings', kind: 'json', effect: 'immediate', clearable: true, hint: 'Bot 调用者双 ID 到 Owner union/email 的严格 JSON 绑定；用于 developer_default 凭据选择，并在显式开启 triggerUserAuth.allowBotActorOwner 时用于本机 actor 与用户凭据解析' },
  { key: 'skills', configKey: 'skills', kind: 'json', effect: 'next-session', clearable: true, hint: 'bot 级 skill policy JSON；unset 回底层 CLI 默认行为' },
  { key: 'feedback', configKey: 'feedback', kind: 'json', effect: 'immediate', clearable: true, hint: '最终回答反馈 JSON；默认关闭，enabled=true 后按本 bot 启用；unset 关闭' },
  { key: 'feedbackPresentation', configKey: 'feedbackPresentation', kind: 'json', effect: 'immediate', clearable: true, hint: '反馈卡展示规则 JSON；按群和问题配置轮次、模板与动作；默认关闭' },
  { key: 'groupCreation', configKey: 'groupCreation', kind: 'json', effect: 'immediate', clearable: true, hint: '/g 默认配置 JSON：agents 名称/app ID 数组、tag 个人消息分组名、avatar=logo(默认)|name|off、autoStart=true 时 /g 正文当任务并在新群自动开工（单次可用 --start/--no-start 覆盖）、card=true 时裸 /g 弹出建群卡片选目录与分支（默认 false 直接建群；单次可用 --card/--no-card 覆盖）；unset 恢复默认' },
  { key: 'inviteConfig', configKey: 'inviteConfig', kind: 'json', effect: 'immediate', clearable: true, hint: '/invite all 默认成员 JSON：agents 名称/app ID 数组；与 /g 的 groupCreation 独立；unset 清空' },
  { key: 'oncallGroup', configKey: 'oncallGroup', kind: 'json', effect: 'immediate', clearable: true, hint: '拉起 Oncall 群按钮：enabled 开关及 chatIds 生效群，默认关闭' },
  { key: 'disableStreamingCard', configKey: 'disableStreamingCard', kind: 'boolean', effect: 'immediate', clearable: false, hint: '关闭实时流式卡片 on|off' },
  { key: 'replyCardMode', configKey: 'replyCardMode', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['legacy', 'unified'], hint: '回答展示方式（下一轮生效）：legacy=默认模式｜unified=动态单卡模式；动态单卡限 Claude Code/Codex/Grok/TraeX/Pi/Kimi 普通飞书对话（含人工触发的飞书派活），定时任务、Webhook、替身等入口沿用默认模式' },
  { key: 'hiddenStreamingCardButtons', configKey: 'hiddenStreamingCardButtons', kind: 'stringList', effect: 'immediate', clearable: true, parseList: parseHiddenStreamingCardButtonsInput, hint: '隐藏实时卡片按钮，逗号/空格分隔：output terminal writeLink compact stop close substitute；unset 恢复全部' },
  { key: 'streamingCardFoldedLayout', configKey: 'streamingCardFoldedLayout', kind: 'boolean', effect: 'immediate', clearable: true, defaultOn: true, hint: '实时卡片折叠布局 on|off（默认 on）：on 保留「更多操作」折叠面板；off 恢复经典按钮排列及终端按键' },
  { key: 'streamingCardCommandButtons', configKey: 'streamingCardCommandButtons', kind: 'json', effect: 'immediate', clearable: true, hint: '实时卡片命令按钮 JSON 数组，仅 Claude Code 会话显示：[{"label":"📊 Context","command":"/context"}]，最多 4 个；点击 = 在会话里输入该命令，会话忙时排队、空闲后再发；unset 清空' },
  { key: 'claudeEffortApplyNow', configKey: 'claudeEffortApplyNow', kind: 'boolean', effect: 'immediate', clearable: false, hint: 'Claude Code：卡片改思考强度后，空闲会话原地重载立即生效（对话保留）on|off，默认关闭（只保存，下次启动生效）' },
  { key: 'claudeAdvisorButton', configKey: 'claudeAdvisorButton', kind: 'boolean', effect: 'immediate', clearable: false, hint: 'Claude Code：实时卡片 Advisor 下拉框 on|off，默认关闭；跟随默认 / 开 / 关，只对当前会话生效、不改 Claude Code 全局设置，选完原地重载会话（对话保留）' },
  { key: 'claudeAdvisorButtonModel', configKey: 'claudeAdvisorButtonModel', kind: 'string', effect: 'immediate', clearable: true, maxLen: 64, hint: 'Advisor 下拉框里「开」用的模型（如 fable、opus、sonnet 或完整模型 id），默认 opus；unset 回默认' },
  { key: 'streamingCardAutoTitle', configKey: 'streamingCardAutoTitle', kind: 'boolean', effect: 'immediate', clearable: false, hint: '实时卡片标题优先展示 CLI 自动总结标题 on|off（默认 off）：开启后优先显示手动重命名标题或 CLI 原生自动总结标题（Antigravity / Claude Code / Codex），并随 CLI 最新总结动态更新；普通群共享会话（shared）按话题隔离，避免旧话题标题串到新话题；尚未生成时回退本轮用户输入。立即生效' },
  { key: 'streamingCardSharedTopicAiTitle', configKey: 'streamingCardSharedTopicAiTitle', kind: 'boolean', effect: 'immediate', clearable: false, hint: '共享会话新话题异步 AI 总结标题 on|off（默认 off，需先开启 streamingCardAutoTitle）：开启后，普通群共享会话（shared）每开一个新话题都会在后台通过一次轻量 CLI 调用生成短标题并按话题缓存（同话题追问与回切零重复调用）；沙箱/凭证隔离不可用时自动退回清洗后的话题首条请求。立即生效' },
  { key: 'pinStreamingCard', configKey: 'pinStreamingCard', kind: 'boolean', effect: 'immediate', clearable: false, hint: '置顶当前公开实时卡片 on|off（失败不影响会话）' },
  { key: 'cotEnabled', configKey: 'cotEnabled', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '思考过程消息 on|off（让模型选择回复格式时默认 off，其他情况默认 on）：turn 进行中把模型思考过程以飞书原生 CoT 消息（message_cot）流式展示（客户端需 PC ≥7.70 / 移动端 ≥7.74；支持 claude-code / codex / traex / pi 等适配器）。动态单卡中控制卡内执行过程，默认模式中控制原生 CoT；单个群可用 /cot off 关闭' },
  { key: 'cotShowThinking', configKey: 'cotShowThinking', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: 'CoT 过程消息是否显示内部 thinking 思考段落 on|off（默认 on）：off 时隐藏模型内部 thinking，保留工具调用/结果与中间旁白，且整轮仅有 thinking 时不创建空 CoT 气泡；对原生 CoT 与动态单卡均立即生效' },
  { key: 'thinkingCardToolResult', configKey: 'thinkingCardToolResult', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '思考气泡是否贴工具输出 on|off（默认 on）：off 时气泡只保留思考段落与工具节点标题（工具名 · 命令/路径），不再附带命令输出/文件内容代码块，与 Claude Code 自身界面一致' },
  { key: 'settledReplyCardProcess', configKey: 'settledReplyCardProcess', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['keep', 'strip', 'recall'], enumDefault: 'keep', hint: '动态单卡正常结束后的执行过程 keep|strip|recall（默认 keep）：strip=延迟后去掉卡里的执行过程区，只留答复和页脚；recall=延迟后撤回整张卡，仅当答复已作为独立消息发出或本轮无需回复，否则退化为 strip；失败、等待输入、带待操作按钮的卡不动；延迟见 settledReplyCardProcessDelayMs（默认 10 分钟），要整张撤回的卡用 settledReplyCardRecallDelayMs（默认 10 秒）；仅 replyCardMode=unified 生效' },
  { key: 'settledReplyCardProcessDelayMs', configKey: 'settledReplyCardProcessDelayMs', kind: 'number', effect: 'immediate', clearable: true, min: 0, max: MAX_SETTLED_REPLY_CARD_PROCESS_DELAY_MS, hint: '轮次结束后多久处理执行过程（毫秒，0–7 天，默认 600000 即 10 分钟）；只对 settledReplyCardProcess 为 strip/recall 时有效；unset 回默认' },
  { key: 'settledReplyCardRecallDelayMs', configKey: 'settledReplyCardRecallDelayMs', kind: 'number', effect: 'immediate', clearable: true, min: 0, max: MAX_SETTLED_REPLY_CARD_PROCESS_DELAY_MS, hint: 'recall 要整张撤回的卡（AI 判断无需回复、答复已另发）等多久（毫秒，默认 10000 即 10 秒）；其余卡仍按 settledReplyCardProcessDelayMs；unset 回默认' },
  { key: 'replyCardFinalAsNewMessageAfterMs', configKey: 'replyCardFinalAsNewMessageAfterMs', kind: 'number', effect: 'immediate', clearable: true, min: 0, max: MAX_SETTLED_REPLY_CARD_PROCESS_DELAY_MS, hint: '动态单卡：从提问到答完超过多久，最终答复就另发一条新消息（毫秒，0–7 天，如 300000 即 5 分钟；0=总是另发；unset=关闭，默认）。飞书更新已有卡片不会提醒，另发后提问人能收到提醒，原卡收成一行状态加折叠的执行过程；没超过的、失败提示仍更新在原卡里；仅 replyCardMode=unified 生效' },
  { key: 'replyCardNativeCot', configKey: 'replyCardNativeCot', kind: 'boolean', effect: 'immediate', clearable: false, hint: '动态单卡的 CoT 思考与工具过程 on|off（默认 off）：在答案卡外显示飞书原生 CoT，与卡内展示执行过程独立；/cot off 同时暂停两处过程展示，切换回答模式保留该值' },
  { key: 'replyCardMermaidMaxDiagrams', configKey: 'replyCardMermaidMaxDiagrams', kind: 'number', effect: 'immediate', clearable: true, ...mermaidLimits.replyCardMermaidMaxDiagrams, hint: '每条飞书最终答复中可转换的不同 Mermaid 图数量（1–32，默认 4）' },
  { key: 'replyCardMermaidTimeoutSeconds', configKey: 'replyCardMermaidTimeoutSeconds', kind: 'number', effect: 'immediate', clearable: true, ...mermaidLimits.replyCardMermaidTimeoutSeconds, hint: '每条答复渲染与上传的总时间（1–60 秒，默认 10）' },
  { key: 'replyCardMermaidCacheHours', configKey: 'replyCardMermaidCacheHours', kind: 'number', effect: 'immediate', clearable: true, ...mermaidLimits.replyCardMermaidCacheHours, hint: 'Mermaid 图片键缓存时长（0–720 小时，默认 168，0 关闭缓存）' },
  { key: 'replyCardMermaidMaxWidth', configKey: 'replyCardMermaidMaxWidth', kind: 'number', effect: 'immediate', clearable: true, ...mermaidLimits.replyCardMermaidMaxWidth, hint: '飞书 Mermaid 图片最大展示宽度（278–580 px，默认 360，0 为全宽）' },
  { key: 'replyCardMermaid', configKey: 'replyCardMermaid', kind: 'boolean', effect: 'immediate', clearable: false, hint: '飞书最终答复中的 Mermaid 图 on|off（默认 off）：需在 Linux 上按文档安装隔离的 Mermaid CLI 渲染环境；未安装或沙箱不可用时保留源码' },
  { key: 'replyCardShowTools', configKey: 'replyCardShowTools', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '动态单卡是否显示工具调用 on|off（默认 on）：仅 replyCardMode=unified 时生效，legacy 模式无效（切换模式保留该值）；off 时卡片隐藏工具节点、命令、结果与工具次数，思考摘要和公开进度仍显示；不影响原生思考气泡，/cot show 也不会显示被隐藏的工具' },
  { key: 'silentTurnReactions', configKey: 'silentTurnReactions', kind: 'boolean', effect: 'immediate', clearable: false, hint: '关闭无卡片消息与文档评论的状态 reaction（GoGoGo/Typing→DONE），以及 Codex App 追加指令确认回执 on|off' },
  { key: 'silentTurnReceipt', configKey: 'silentTurnReceipt', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '显式 @ 本 bot 的轮次以 BOTMUX_NOTHING_TO_SEND 静默收尾时，是否发送「本轮已处理完毕」自动回执 on|off（默认 on）：off 后不再发该文本回执（同轮重放也不发），用于 bot 互 @ 频繁的车队降噪；必答缺失的警告回执不受影响；卡片上的「已处理·判定无需回复」状态仍会更新' },
  { key: 'silentTurnRecheck', configKey: 'silentTurnRecheck', kind: 'boolean', effect: 'immediate', clearable: false, hint: '真人直接发给本 bot 的一轮（@ 或私聊）以 BOTMUX_NOTHING_TO_SEND 静默收尾、又什么都没发时，自动让模型再看一遍那条消息 on|off（默认 off）：每条消息只补一次，仍判不用回就照常静默；每次多花一轮用量' },
  { key: 'hideClosedCardWorkingDir', configKey: 'hideClosedCardWorkingDir', kind: 'boolean', effect: 'immediate', clearable: false, hint: '隐藏关闭卡工作目录 on|off（默认 off）：同时隐藏该卡清理 worktree 结果中的路径；恢复指令可能含路径，需一并隐藏' },
  { key: 'hideClosedCardResumeCommand', configKey: 'hideClosedCardResumeCommand', kind: 'boolean', effect: 'immediate', clearable: false, hint: '隐藏关闭卡终端恢复指令 on|off（默认 off）：保留恢复会话按钮和历史无法接回的提示' },
  { key: 'suppressResumeSuccessNotice', configKey: 'suppressResumeSuccessNotice', kind: 'boolean', effect: 'immediate', clearable: false, hint: '静默恢复成功回执 on|off（默认 off）：开启后，话题恢复按钮、/resume、/adopt <id> 与 Dashboard 恢复不再发送普通「会话已恢复」成功消息；恢复卡片原地更新、远端恢复进度、失败提示和历史无法接回时的新会话提醒仍会发送' },
  { key: 'writableTerminalLinkInCard', configKey: 'writableTerminalLinkInCard', kind: 'boolean', effect: 'immediate', clearable: false, hint: '卡片内嵌可写终端链接 on|off' },
  { key: 'sessionHistoryLinkInCard', configKey: 'sessionHistoryLinkInCard', kind: 'boolean', effect: 'immediate', clearable: false, hint: '状态卡显示会话工作台入口 on|off（默认 off）：仅对支持后台私聊的飞书群会话生效；链接不含登录凭证，打开后沿用 Dashboard 现有会话访问控制' },
  { key: 'goalStatusCard', configKey: 'goalStatusCard', kind: 'boolean', effect: 'next-session', clearable: false, hint: '目标状态卡 on|off（默认 off）：Codex / TRAE 设定原生目标时，在会话里发一张状态卡并原地更新进行中、完成等状态和 CLI 累计时长；新会话或会话重启后开始读取目标，关闭后已有的卡立即停止更新' },
  { key: 'followUpReply', configKey: 'followUpReply', kind: 'boolean', effect: 'mixed', clearable: false, hint: '执行中途的即时回复 on|off（默认 off）：CLI 把执行中途收到的飞书消息并入当前一轮时（Claude Code adopt 会话、Codex 同轮转向），模型一答完就引用那条消息回复，不用等整轮结束；Codex 与 Antigravity 每轮执行中途说的进展（说完接着干活的那几句）也会回复到对应消息下。关闭立即停止普通中途播报与在途重试；Antigravity 后台任务/子代理的等待汇报不受此开关影响，仍自动送达。开启后 Antigravity 与 Claude Code adopt 会话立即生效，Codex 需新会话或会话重启' },
  { key: 'foldBackgroundUpdates', configKey: 'foldBackgroundUpdates', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '折叠后台任务的等待进展 on|off（默认 on）：AI 帮你在后台盯着 CI、构建、日志等长任务时，等待期间的中间进展收进思考/进度折叠区，不再刷屏发新消息；开头的回复、原生提问卡片或带 BOTMUX_NEEDS_INPUT 尾部信号的求助、以及任务完成/失败/超时后的最终汇报照常发送；普通自然语言问句不会被猜测为求助信号；立即生效' },
  { key: 'privateCard', configKey: 'privateCard', kind: 'boolean', effect: 'immediate', clearable: false, hint: '/card 发 owner-only 私有快照 on|off' },
  { key: 'replyCardActions', configKey: 'replyCardActions', kind: 'boolean', effect: 'immediate', clearable: false, hint: '回复卡右下角操作菜单（打开终端/切换模型/关闭会话）on|off，默认关闭' },
  { key: 'replyCardNextStep', configKey: 'replyCardNextStep', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复卡「下一步」按钮 on|off（默认 on）：把 CLI 给出的下一轮推荐输入（目前是 Claude Code 输入框里的置灰提示）放在本轮最后一张回复卡签名上方，点击即以点击人身份发给本会话；不支持的 CLI 不显示；显式 off 会持久化，on 恢复默认' },
  { key: 'taskProgressInCard', configKey: 'taskProgressInCard', kind: 'boolean', effect: 'immediate', clearable: true, hint: '卡片内嵌话题任务与子会话进度 on|off；unset 跟随全局设置（默认 off）：旁路读取 CLI 步骤计划（TodoWrite/update_plan/update_steps）与关联子话题/原生 Subagent 进度，嵌入流式卡与统一回复卡。Codex App、Claude Code 家族以及开启中途回复的 Codex、Antigravity 工作卡还会自动展示公开进展并折叠历史' },
  { key: 'botToBotSerialInput', configKey: 'botToBotSerialInput', kind: 'boolean', effect: 'immediate', clearable: true, hint: 'Bot 间消息串行排队 on|off；unset 跟随全局 config.json 的 botToBotSerialInput（默认 on）：on 时其他 Bot 发来的消息在本 Bot 当前回合结束后再输入，仅正文首行显式 @steer 可插队；off 时其他 Bot 的消息与真人一样，在支持忙时输入的 CLI（Claude Code、Codex、Codex App、Remote Runner）上可直接插入当前回合；群级 groupSerialInput 仍独立生效；立即生效，无需重启' },
  { key: 'taskProgressMinSteps', configKey: 'taskProgressMinSteps', kind: 'number', effect: 'immediate', clearable: true, min: 2, max: 10, hint: '卡片内展示任务进度的最少步数阈值（2–10，unset 跟随全局默认 3）：步骤数达到阈值或存在关联子话题/子会话时自动显示' },
  { key: 'replyCardRecap', configKey: 'replyCardRecap', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '回复卡「本轮回顾」on|off（普通会话默认 on；沙箱/独立凭据目录会话默认 off，可显式 on）：Claude Code 会话每轮结束、空闲且输入框为空时，botmux 让它认为终端失焦，它约 3 分钟后自己写一段回顾，放到本轮最后一张回复卡签名上方的折叠面板里；下一条消息、打开 Web 终端或回顾写完时恢复聚焦。每轮多一次后台总结（主模型以缓存读取的方式读一遍当前上下文，输出几十 token）；Claude 跳过的回合、其它 CLI 都不出面板；显式 off 会持久化；on 也保留显式 true，避免冻结或后续隔离会话丢失 opt-in' },
  { key: 'summaryMemory', configKey: 'summaryMemory', kind: 'boolean', effect: 'immediate', clearable: false, hint: '/summary 写入当前项目 summary.md 的问题解决记录 on|off' },
  { key: 'summaryMemoryPath', configKey: 'summaryMemoryPath', kind: 'string', effect: 'immediate', clearable: true, hint: '/summary 记忆文件路径，支持相对当前项目根目录或绝对路径；unset 回 summary.md' },
  { key: 'autoStartOnGroupJoin', configKey: 'autoStartOnGroupJoin', kind: 'boolean', effect: 'immediate', clearable: false, hint: '被拉进新群即主动开工 on|off' },
  { key: 'autoInviteOwnerOnGroupAdd', configKey: 'autoInviteOwnerOnGroupAdd', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: 'bot 被拉进新群时自动把 owner 拉进群 on|off（默认 on）；off 适用于告警/oncall 批量事件群' },
  { key: 'autoStartOnNewTopic', configKey: 'autoStartOnNewTopic', kind: 'boolean', effect: 'immediate', clearable: false, hint: '话题群每个新话题自动开工 on|off' },
  { key: 'topicStartConfirm', configKey: 'topicStartConfirm', kind: 'boolean', effect: 'immediate', clearable: false, hint: '新话题启动确认表单 on|off（默认 off）：off 时无仓库直接启动、有仓库弹传统选仓卡；on 时在同一张「启动话题会话」表单确认目录/worktree 与启动模型；已暂存的确认会话不受关闭影响' },
  { key: 'ownerGroupFollow', configKey: 'ownerGroupFollow', kind: 'json', effect: 'immediate', clearable: true, hint: '主人进新群时自动邀请本机器人，默认关闭；JSON 支持 enabled、excludeChatIds、按群名或描述匹配的 includeRules / excludeRules、pollIntervalSeconds、默认 Oncall 启用时的人数上限 maxOncallChatMembers。仅使用主人本人的用户授权，首次扫描只建立基线；被移出后不再补拉；unset 关闭' },
  { key: 'steward', configKey: 'steward', kind: 'json', effect: 'immediate', clearable: true, hint: '管家（决策看板）JSON：{"enabled":true,"chatId":"oc_…","guideMode":"append|replace","guideText":"自定义规则","autoJoinNewGroups":false,"autoJoinSoloGroups":true,"closeHints":true,"decisionCards":false,"taskHints":true,"boardSyncHook":true,"taskBoardCard":true,"vars":{"键":"值"}}；默认关闭；autoJoinNewGroups=拉新群时带上管家，默认开，只在关掉时写 false；autoJoinSoloGroups=只有你和一个 bot 的新群也带，默认关；closeHints=后台巡检提示可以关 / 可以推进 / 过了复查时间的事项（只提示不改状态），默认关；decisionCards=待拍板时往管家群发拍板卡片，默认开，只在关掉时写 false；taskHints=关联群里一轮交付、举手或中断时提醒管家（只提示不改状态），默认关，只在打开时写 true；boardSyncHook=回合同步看板（重派自动改进行中 + 回合结束前防漏更新，支持 Antigravity / Claude / Seed / Relay / Codex / Codex App / Cursor / Grok），默认关；taskBoardCard=私聊任务看板卡片，默认关；vars=规则模板变量；unset 关闭（看板数据保留）' },
  { key: 'taskRouting', configKey: 'taskRouting', kind: 'json', effect: 'immediate', clearable: true, hint: '任务分配画像 JSON：{"enabled":true,"costTier":"low|medium|high","strengths":"擅长说明","limitations":"不擅长与限制"}；默认不参与分配（enabled 须显式为 true），管家与 apiOnly Bot 默认排除；unset 清除' },
  { key: 'superAgent', configKey: 'superAgent', kind: 'json', effect: 'immediate', clearable: true, hint: 'Super-Agent 全局路由 JSON：{"enabled":true,"globalScope":"allowlist|all_chats","includeDm":true,"globalChatIds":["oc_…"],"excludedChatIds":["oc_…"],"finalOnlyOriginChats":["oc_…"],"defaultWorkerChatId":"oc_…","defaultWorkerAppId":"cli_…","routerPrompt":"…","routerPromptMode":"append|replace","maxInlineTickets":12,"maxHandbacksPerMessage":2,"stickySingleActiveWindowMs":0}；allowlist=仅私聊+白名单群，all_chats=任意群（外部群仅对 Owner 生效防串漏）；finalOnlyOriginChats=只向这些来源会话交付整理后的最终结果，不发路由回执/relay 卡；routerPromptMode=append 追加、replace 替换内置静态提示（需配 routerPrompt）；默认关闭，unset 关闭' },
  { key: 'internalTaskIngress', configKey: 'internalTaskIngress', kind: 'json', effect: 'daemon-restart', clearable: true, hint: '固定群内部任务接收，默认关闭。示例 {"enabled":true,"fixedChatId":"oc_协作群","presentation":"text","peers":[{"appId":"cli_对端应用","receiverOpenId":"ou_对端","unionId":"on_可选"}]}。所有接收端升级后可将 presentation 设为 card，默认折叠协议数据。仅信任飞书事件和已配置身份。执行另需开启 internalTaskExecution。重启后生效。' },
  { key: 'internalTaskExecution', configKey: 'internalTaskExecution', kind: 'json', effect: 'daemon-restart', clearable: true, hint: '内部任务执行池，独立于 assign/taskRouting；默认关闭。配置 hostId、agents 能力与内部群 peers；需重启 daemon 生效。实验链路完整验收前不要启用业务写入；unset 关闭' },
  { key: 'chatManagerEnabled', configKey: 'chatManagerEnabled', kind: 'boolean', effect: 'immediate', clearable: false, hint: '允许本 bot 被设为普通群负责人（默认接待者）on|off（默认 off）：开启后才提供会话内群负责人工具并允许 set，关闭后不免 @ 接话；clear/status 不受影响' },
  { key: 'chatManagerSharedTopic', configKey: 'chatManagerSharedTopic', kind: 'boolean', effect: 'immediate', clearable: false, hint: '群负责人免 @ 接的顶层消息也开话题 on|off（默认 off）：仅在共享回复模式（/reply-mode shared）的普通群生效，回复挂到那条消息下面、和 @ 本 bot 一样，仍是群级同一个会话；需同时开 chatManagerEnabled' },
  { key: 'worktreeMultiPicker', configKey: 'worktreeMultiPicker', kind: 'boolean', effect: 'immediate', clearable: false, hint: 'repo 卡片 worktree 选择器默认多仓库模式 on|off（卡片「切换多仓库选择器」按钮同款）' },
  { key: 'disableCliBypass', configKey: 'disableCliBypass', kind: 'boolean', effect: 'next-session', clearable: false, hint: '不加 CLI 审批/sandbox 绕过参数 on|off' },
  { key: 'autoApprovePermissionRequests', configKey: 'autoApprovePermissionRequests', kind: 'boolean', effect: 'immediate', clearable: false, hint: '自动允许 Claude 终端权限确认 on|off（默认 off）：仅在 bypassPermissions 模式下生效，开启后跳过飞书确认卡直接放行；即时生效，无需重启' },
  { key: 'codexAppCleanInput', configKey: 'codexAppCleanInput', kind: 'boolean', effect: 'immediate', clearable: false, hint: '实验性：Codex App 用户气泡只保留真实输入，Botmux 元数据走隐藏上下文；默认 off，从下一次 turn 派发生效，不改已有历史' },
  { key: 'codexAppProgress', configKey: 'codexAppProgress', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['compact', 'detailed'], enumDefault: 'compact', hint: 'Codex CLI、Codex App、TraeX 和 Claude Code 家族的飞书执行过程 compact|detailed，默认精简，调试可切换为详细。下次启动 worker 时生效，沿用原有工具和结果显示开关。' },
  { key: 'codexCapacityRecovery', configKey: 'codexCapacityRecovery', kind: 'boolean', effect: 'immediate', clearable: true, hint: 'Codex 模型容量不足时自动续跑 on|off（默认 off）：仅明确 server_overloaded；每个任务最多注入两条续跑输入，可能留在原生上下文；非普通限流重试' },
  { key: 'codexTransientRecovery', configKey: 'codexTransientRecovery', kind: 'boolean', effect: 'immediate', clearable: true, hint: 'Codex 网关/上游 5xx（如 503）或连接中断时自动续跑 on|off（默认 off）：15/30/60/120/240 秒后最多 5 次；每个任务最多注入五条续跑输入，可能留在原生上下文；鉴权、限流、额度错误不续跑' },
  { key: 'codexListenerTransientRecovery', configKey: 'codexListenerTransientRecovery', kind: 'boolean', effect: 'immediate', clearable: true, hint: '仅 Codex CLI 自动监听的 bot 消息：网关/上游 5xx（含原生 internal_server_error）或连接中断时按原消息身份自动续跑 on|off（默认 off）：15/30/60/120/240 秒后最多 5 次；普通输入、Codex App 和定时任务不因此开启；鉴权、请求无效、限流、额度错误不续跑' },
  { key: 'suppressDeliveredFinalFailureNotice', configKey: 'suppressDeliveredFinalFailureNotice', kind: 'boolean', effect: 'next-session', clearable: true, hint: '实验性：已送达 final 后不再补发失败通知 on|off（默认 off）：同一轮同一次尝试已带回执送达显式 final 后，结构化转写（Codex 等）收尾失败只记日志、不再发「模型连接失败」；信任该 final，不比对事后续写文本；执行状态仍为失败；下个 worker 启动生效' },
  { key: 'noProgressNotify', configKey: 'noProgressNotify', kind: 'json', effect: 'immediate', clearable: true, hint: 'Codex App 默认开启，Codex CLI 用 {"cliEnabled":true} 开启。默认 90 秒仅更新原卡，5/15 分钟分级提醒，确认异常时即时告警。{"enabled":false} 静默推送并保留看板状态。{"timeoutMs":300000} 调整首次提醒（10000–3600000ms），不影响对账超时。unset 恢复默认' },
  { key: 'executionConcurrency', configKey: 'executionConcurrency', kind: 'json', effect: 'immediate', clearable: true, hint: '执行会话并发限额 JSON：enabled、defaultPerInitiator、perInitiator、totalPerBot、maxQueuedSessions、maxWaitMs、maxInputsPerSession、maxInputBytes、exemptScheduledPerCreator；默认关闭，空字段继承全局，0 拒绝新名额，null/unlimited 取消对应阈值；unset 回落全局' },
  { key: 'promptCache', configKey: 'promptCache', kind: 'json', effect: 'immediate', clearable: true, hint: 'Claude Code 提示缓存：{"ttl":"1h","keepalive":{"enabled":true,"idleMinutes":54,"maxPings":2,"activeHours":"10:00-23:00","minContextTokens":50000}}；逐字段覆盖全局 promptCache，未设的字段继承全局；ttl 下个会话生效，保活立即生效；unset 回落全局' },
  { key: 'providerRecovery', configKey: 'providerRecovery', kind: 'json', effect: 'immediate', clearable: true, hint: 'Claude Code / Antigravity 暂态模型服务故障后自动续跑（默认关）：{"enabled":true,"maxWaitMinutes":30}；Claude Code 开启后按上游给的恢复时间排期、读不到就退避，Antigravity 目前走默认退避阶梯（尚未解析原生日志的上游恢复时间）；最长从最后一次成功请求算起 maxWaitMinutes 分钟（1–240，未设时默认 15 分钟，Claude Code 配置 1 小时提示缓存时为 55 分钟）；关闭时失败直接发失败卡；逐字段覆盖全局 providerRecovery，unset 回落全局' },
  { key: 'botLoopBreaker', configKey: 'botLoopBreaker', kind: 'json', effect: 'immediate', clearable: true, hint: 'Bot↔Bot 互@熔断的单 Bot 覆盖：{"enabled":true,"limit":100}；默认开启、每发送方 30 分钟上限 100（1–10000），计数按发送方隔离；逐字段覆盖全局 config.json botLoopBreaker，unset 回落全局；关闭用 enabled:false，不用 limit:0' },
  { key: 'groupChatPolicy', configKey: 'groupChatPolicy', kind: 'json', effect: 'immediate', clearable: true, hint: '本 Bot 普通群与话题群默认自由对话与智能体往返策略：{"humans":"open"|"restricted","bots":"open"|"restricted","botRounds":{"mode":"unlimited"|"confirm"|"pause","maxRounds":10}}；单群覆盖在 Dashboard 群管理设置且优先；仅授对话权不扩管理权，不影响私聊与会话群，unset 恢复默认' },
  { key: 'idleAutoCompact', configKey: 'idleAutoCompact', kind: 'json', effect: 'immediate', clearable: true, hint: '闲置自动压缩（/idlecompact）的 bot 默认值与通知：{"enabled":true,"minutes":50,"notify":"compacted"}；enabled/minutes 只作用于没单独设置过的会话（会话里 /idlecompact on|off 或卡片按钮优先，含显式 off），minutes 1–59 默认 55；notify=all（默认，每条都发）|compacted（不发「上下文太小跳过」，压缩完成与失败照发）|none（只写日志）；逐字段覆盖全局 idleAutoCompact，unset 回落全局，都没设=默认关' },
  { key: 'autoCompact', configKey: 'autoCompact', kind: 'json', effect: 'immediate', clearable: true, hint: '空闲时按上下文百分比或绝对 token 上限自动投递 /compact（与 55 分钟闲置压缩是两条独立触发，都在空闲时执行）：{"enabled":true,"threshold":75,"maxTokens":250000,"notify":"all"}；enabled 逐字段覆盖全局 dashboard.autoCompactEnabled，threshold（1–100）覆盖 autoCompactThreshold，maxTokens（正整数）是绝对用量上限，任一触发即压缩；maxTokens 设 0 或 null 时关闭全局上限；notify=all（默认，压缩时在话题里发一张状态卡）|none（照常压缩，不发状态卡；流式卡仍由 disableStreamingCard / noCardChats 控制），覆盖 autoCompactNotify；unset 回落全局，都没设=默认关' },
  { key: 'promptInjection', configKey: 'promptInjection', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['default', 'none'], enumDefault: 'default', hint: '零 botmux 注入：none=仅传任务与附件，自动回传最终回复；default=恢复原有提示/技能配置。支持可自动获取最终回复的本地 CLI；新会话完整生效，已有历史不清除' },
  { key: 'topicUnavailablePolicy', configKey: 'topicUnavailablePolicy', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['legacy', 'stop'], enumDefault: () => 'legacy', hint: '原话题不可用时：legacy=保持原有发送和兜底行为（默认）｜stop=停止发送，查询异常暂停且不改发；unset 回 legacy' },
  { key: 'replyDelivery', configKey: 'replyDelivery', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['send', 'transcript'], enumDefault: cfg => defaultReplyDeliveryFor(cfg.cliId), hint: '最终回复投递方式：send=模型自己执行 botmux send（除 doubao 外所有 CLI 的默认）｜transcript=自动转发最终回复，由 botmux 从 CLI 会话记录自动取本轮最后一段回答发回飞书（默认关闭，需显式 set transcript 开启；仅 doubao 缺省 transcript）；支持 claude-code、atomcode、codex、traex、coco、hermes、mtr、pi、oh-my-pi、ebsd、grok、cursor、doubao、nca、codebuddy、qodercli、onlyloops、opencode、opencode2，当前沙盒读不到会话记录时运行时回落 send（scratch 下仅 claude-code、atomcode、codex、traex、qodercli、onlyloops 可用，oncall 下 hermes 回落 send）；系统提示与转发方式在 /restart 或 CLI 重新拉起后换新值，逐轮信封立即生效；unset 回该 CLI 默认' },
  { key: 'senderTagHideEmail', configKey: 'senderTagHideEmail', kind: 'boolean', effect: 'immediate', clearable: false, hint: '隐藏 <sender> 邮箱 on|off（默认 off）：开启后只省略 email，保留姓名和 ID；不影响鉴权与 --mention-back。下一次新构造的输入生效，不清理历史或用户正文中的邮箱' },
  { key: 'hideLocalAddresses', configKey: 'hideLocalAddresses', kind: 'boolean', effect: 'immediate', clearable: false, hint: '隐藏开发机地址 on|off（默认 off）：开启后模型回复发到飞书前，由确定性输出策略把开发机文件路径和本机服务地址换成仓库相对引用或「【内部文件】」，卡片按钮指向本机的整条拒发（宿主自己的终端/Dashboard 链接除外）；适合给别人用的 bot，只给自己用、要在回复里看到排障路径的保持 off。回复处理从下一条消息起生效' },
  { key: 'senderTag', configKey: 'senderTag', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '每轮注入 <sender> 发言人标签 on|off（默认 on）：标注本轮是谁在说话（open_id/姓名/邮箱）。关掉后模型看不到发言人身份，多人会话里无法区分谁说的；--mention-back 不受影响（走 daemon 侧独立记录）。代价：/adopt 少一条识别本 bot 自产会话的指纹，dashboard 洞察无法从标签判断发言人类型与 A2A 对方名字' },
  { key: 'restrictGrantCommands', configKey: 'restrictGrantCommands', kind: 'boolean', effect: 'immediate', clearable: false, hint: '被授权人仅能纯对话、拦截斜杠命令 on|off' },
  { key: 'p2pDeniedReply', configKey: 'p2pDeniedReply', kind: 'string', effect: 'immediate', clearable: true, maxLen: P2P_DENIED_REPLY_MAX_CHARS, hint: `没有对话权限的人私聊时回的一句话（≤${P2P_DENIED_REPLY_MAX_CHARS} 字符，默认不回）：只回话不放行，同一个人 24 小时最多一次；开了 grantRequestToOwnerDm 且未关 autoGrantRequestCards 时以申请回执为准；autoGrantRequestCards=false 时仍回这句；unset 恢复静默` },
  { key: 'grantRequestToOwnerDm', configKey: 'grantRequestToOwnerDm', kind: 'boolean', effect: 'immediate', clearable: false, hint: '授权申请卡转投 owner 私聊 on|off（默认 off）：会话里没有管理员（群里查不到管理员、或私聊被挡）时，申请卡发到主 owner 私聊，申请人只收到中性回执；适合 owner 不进群的用法' },
  { key: 'trustSameOwnerBots', configKey: 'trustSameOwnerBots', kind: 'boolean', effect: 'immediate', clearable: false, defaultOn: true, hint: '信任同一 owner 的同机 Bot on|off（默认 on）：本机 bots.json 里管理员都是本 bot 管理员的 bot 可执行管理命令、未认出时也免授权对话，@ 本 bot 时同条消息点名的人自动获本群对话授权（额度/有效期同授权卡）；多一个本 bot 不认的管理员就不受信任；off 则同机 bot 只能对话' },
  { key: 'grantDelegateBots', configKey: 'grantDelegateBots', kind: 'stringList', effect: 'immediate', clearable: true, parseList: parseGrantDelegateBotsInput, hint: '委托授权的外部 bot 名单（发送方在本 bot 视角的 ou_ open_id 或 cli_ app_id，逗号/空格分隔）：名单里的 bot @ 本 bot 时同条消息点名的人自动获本群对话授权（talk-only，额度/有效期同授权卡）；同机 Bot 信任之外的第二条委托来源；unset 清空（默认空，行为与现状一致）' },
  { key: 'p2pOpen', configKey: 'p2pOpen', kind: 'boolean', effect: 'immediate', clearable: false, hint: '私聊对话全开 on|off：任何能看到本 bot 的人都可私聊（只放行对话；管理操作默认仍只认 allowedUsers，被 canTalkDaemonCommands 显式降级的命令除外）；不影响群聊' },
  { key: 'assistantMode', configKey: 'assistantMode', kind: 'boolean', effect: 'immediate', clearable: false, hint: '个人助理模式 on|off：每个会话归一个 owner（私聊=发消息的人，群=拉 bot 进群的人），目录/记忆/沙盒/读接口全按 owner 隔离；必须配合 oncall 沙盒；私聊里不支持角色系统。改完要挂起活跃会话才生效' },
  { key: 'assistantGroupChat', configKey: 'assistantGroupChat', kind: 'boolean', effect: 'immediate', clearable: false, hint: '助理模式多人群 on|off（默认 off）：off 时只在真人只有 1 个的群里工作，真人 ≥2 的群不处理、被 @ 只回「助理模式不支持多人群」' },
  { key: 'assistantTemplateDir', configKey: 'assistantTemplateDir', kind: 'string', effect: 'immediate', clearable: true, hint: '助理模式人设模板目录，每次起会话覆盖同步进 owner 的 work/；缺省 = defaultWorkingDir' },
  { key: 'p2pMode', configKey: 'p2pMode', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['thread', 'chat', 'group'], hint: '私聊单聊模式 thread|chat|group；默认 chat=扁平连续会话，thread=每条 DM 独立会话，group=每条 DM 自动建专属会话群（chat/unset 回默认）' },
  { key: 'piDmReset', configKey: 'piDmReset', kind: 'boolean', effect: 'immediate', clearable: false, hint: 'Pi 连续私聊受控重置 on|off（默认 off）：开启后在 p2pMode=chat 的本地 Pi PTY 私聊里，仅当前私聊所有者本人空闲时单独发送 /new 可切换到空白 Pi 上下文，保留当前 BotMux 会话、历史索引与授权；其他 CLI、群聊和默认配置行为不变；即使通用命令透传被禁用也可单独放行；忙碌、排队、带附件/参数或其他用户/机器人发送会被拒绝' },
  { key: 'cardActionAckTimeoutMs', configKey: 'cardActionAckTimeoutMs', kind: 'number', effect: 'immediate', clearable: true, min: MIN_CARD_ACTION_ACK_TIMEOUT_MS, max: MAX_CARD_ACTION_ACK_TIMEOUT_MS, hint: '本 bot 所有卡片动作的同步 ACK 等待时长（500–2500ms，默认 2500ms）；超时先提示后台处理，插件可继续执行；unset 回默认' },
  { key: 'maxLiveWorkers', configKey: 'maxLiveWorkers', kind: 'number', effect: 'immediate', clearable: true, hint: '最大常驻会话数；超过后最久未用的会话自动休眠（退出后台进程和 CLI、回收内存，下条消息冷恢复）；unset=默认 30' },
  { key: 'idleSuspendMinutes', configKey: 'idleSuspendMinutes', kind: 'number', effect: 'immediate', clearable: true, hint: '空闲会话自动休眠超时（分钟，正整数）；会话持续空闲超过该时长即自动休眠回收内存，与最大常驻会话数互不影响；unset=关闭（默认，空闲不超时，仅受数量上限约束）' },
  { key: 'idleSpinSuspend', configKey: 'idleSpinSuspend', kind: 'json', effect: 'immediate', clearable: true, hint: 'CPU 空闲自旋回收 JSON：{"enabled":true,"cliIds":["traex"],"cpuPercent":20,"consecutiveSamples":3,"sampleIntervalSeconds":30,"minIdleMinutes":5,"maxSuspendsPerSample":8,"hostPressure":{"enabled":true,"afterSamples":3,"cooldownMinutes":10,"maxSuspendsPerPass":16,"enterCpuPercent":85,"exitCpuPercent":70}}；cpuPercent 是单核百分比（20=0.2 核）；两层都只作用于 cliIds 内的 CLI（默认只有 traex），CLI 下仍有后台任务等子进程的会话不会被挂起；unset 用保守默认值' },
  { key: 'customPassthroughCommands', configKey: 'customPassthroughCommands', kind: 'stringList', effect: 'immediate', clearable: true, hint: '额外放行透传给 CLI 的 slash 命令（逗号/换行分隔，或“空格+/”分隔，如 /goal /export；名字内空格归一为连字符，/Ultra Goal → /ultra-goal）；unset 回仅内置白名单' },
  { key: 'disabledPassthroughCommands', configKey: 'disabledPassthroughCommands', kind: 'stringList', effect: 'immediate', clearable: true, hint: '禁用透传给 CLI 的 slash 命令（逗号/换行分隔，或“空格+/”分隔，如 /usage /diff；与 customPassthroughCommands 同名时禁用优先；daemon 命令不可禁用）；unset 恢复默认' },
  { key: 'bareRenamePassthrough', configKey: 'bareRenamePassthrough', kind: 'boolean', effect: 'immediate', clearable: false, hint: '不带标题的 /rename 交给 CLI 自己起名 on|off（默认 off）：目前只对 Claude Code 生效（含 adopt 会话），把 /rename 原样送进 CLI，由它根据对话起名，Botmux 会话标题不变；off 时只回用法提示。带标题的 /rename 不受影响' },
  { key: 'canTalkDaemonCommands', configKey: 'canTalkDaemonCommands', kind: 'stringList', effect: 'immediate', clearable: true, parseList: parseCanTalkDaemonCommandsInput, hint: '把列出的 daemon 命令权限从 canOperate（仅管理员）降到 canTalk（对话放行即可用），如 /status /help；仅认 daemon 命令，透传命令无效；unset 回全部仅管理员' },
  { key: 'startupCommands', configKey: 'startupCommands', kind: 'stringList', effect: 'next-session', clearable: true, parseList: parseStartupCommandsInput, hint: '开会话后、首条消息前自动发给 CLI 的命令（逗号/换行分隔，可带参数，如 /effort ultracode）；unset 回不发' },
  { key: 'envPolicy', configKey: 'envPolicy', kind: 'json', effect: 'next-session', clearable: true, hint: '进程环境继承策略 JSON：{"mode":"strict","inherit":["HTTPS_PROXY"]}；默认 inherit 兼容旧行为。仅变量名，不填值；下次 worker 冷启动生效，旧 pane 策略不匹配时拒绝复用；unset 恢复默认' },
  { key: 'sandboxNetworkPolicy', configKey: 'sandboxNetworkPolicy', kind: 'json', effect: 'next-session', clearable: true, hint: 'Linux 本地 PTY oncall 沙箱的公网/内网目标 IP 策略；version=1，public/private 各含 mode: allow|block|allowlist|denylist 和 rules[{cidr,protocol?,ports?}]；不支持域名，宿主 MCP 仅可通过显式挂载的会话 socket；下个新会话生效，unset 恢复 sandboxNetwork' },
  { key: 'env', configKey: 'env', kind: 'json', effect: 'next-session', clearable: true, hint: 'per-bot 环境变量，接受 JSON（如 {"ANTHROPIC_BASE_URL":"…","ANTHROPIC_AUTH_TOKEN":"…"}）、{"env":{…}} settings 片段、.env / export KEY=… 行或 exec env 启动脚本（让本 bot 走 GLM/第三方服务商，或设 HTTPS_PROXY；保留键如 CLAUDE_CONFIG_DIR 会被拒绝）；注入到本 bot 的 CLI 进程，下个会话生效；值不显示（脱敏）；unset 清除' },
  { key: 'envUnset', configKey: 'envUnset', kind: 'stringList', effect: 'next-session', clearable: true, parseList: parseEnvUnsetInput, hint: '在本 bot 的会话里去掉的继承环境变量名（逗号/空格/换行分隔，如 BYTECLOUD_AUTH_AS HTTPS_PROXY）；只对新会话生效，运行中的会话重启后生效；botmux 保留变量与 PATH/HOME 不能去掉；与 Dashboard「Bot 配置 → 运行环境 → 会话环境变量」同一份配置；unset 清除' },
  { key: 'codexAuthSync', configKey: 'codexAuthSync', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['shared', 'isolated'], hint: 'Codex 鉴权策略：shared=保持旧行为（非沙箱直接使用全局 ~/.codex；沙箱冷启动同步全局 auth 到 per-bot CODEX_HOME）｜isolated=无论是否启用沙箱都使用 per-bot CODEX_HOME，绝不复制全局凭证，需在该目录单独执行 codex login --with-api-key' },
  { key: 'credentialsSourceDir', configKey: 'credentialsSourceDir', kind: 'dir', effect: 'next-session', clearable: true, hint: 'CLI 凭证来源目录（如 ~/accounts/acct-b，内按 CLI 分子目录：claude/.credentials.json）：bot 每次冷启动从这里复制凭证，而不是用本机共享登录；来源不可用即拒绝启动、绝不回退共享登录；目前仅支持 claude-code；未开沙箱的 bot 会因此改用 per-bot 数据目录（旧会话转写/记忆不迁移，全局 settings 只继承 env，CLAUDE.md/skills/plugins 等不带过去），无法重定向数据目录（wrapperCli / adapter 不支持 / 缺 SESSION_DATA_DIR）则拒绝启动；token 刷新由外部负责；unset 回共享登录' },
  { key: 'codexInstancePool', configKey: 'codexInstancePool', kind: 'json', effect: 'next-session', clearable: true, hint: '会话级 Codex 实例：显式 defaultInstanceId 与 instances[{id,codexHome,weight}]，weight默认1；scope=ordinary-feishu，strategy=random。仅新会话分配，已有会话保持绑定。使用 botmux codex-instances check 检查本机目录。' },
  { key: 'triggerUserAuth', configKey: 'triggerUserAuth', kind: 'json', effect: 'next-session', clearable: true, hint: '可选 bytecloudExecution：trigger-user（省略时的原模式）或 read-machine-write-actor（只在 enabled 且选中 ByteCloud 时启用）。新模式已审计读取用机器 profile，写入只用已核验执行人的个人授权；要求 Linux 受管 PTY/Tmux、新建冷启动、白名单文件/PID 隔离及受支持模型认证，不支持宿主 MCP、BOTMUX_AS、独立 Codebase/Bits 或 git 凭据导出。结束旧会话后新建，回退也先结束严格会话。机器 profile 在宿主 config.json 的 bytedcliBroker.machineProfile 配置，修改需新 daemon 代次。下述凭据导出与自动授权说明仅适用于原模式。按触发人身份调用 CLI（默认关闭）：开启后，勾选的能力用「发这条消息的人」自己的授权，而不是本机登录态。JSON 形如 {"enabled":true,"capabilities":["lark-user","bytecloud","meego"]}：lark-user=飞书用户身份（lark-cli --as user），bytecloud=ByteCloud（bytedcli、codebase、git push、bitscli / bits-cli，同一个开关），meego=Meego（仅 bytedcli meego，独立的 meegle 命令不受管）；bytecloud / meego 未列出时对应命令保持原生，直接用本机登录态；非法取值会被拒绝保存。省略 capabilities 时按 tools 推导（lark-cli→lark-user，bytedcli→bytecloud+meego；tools 也省略=全部）。未授权时命令一律拒绝（拒绝消息里会附授权入口，授权一次后重试即可），不会用 bot 或任何人的身份代跑；旧配置里的 fallback 字段会被忽略。可选 credentialSource：可统一设置 auto、platform 或 local，也可写 {"lark-user":"local","bytecloud":"platform"} 分别设置；对象中未指定的能力继承 default，省略 default 时用 auto。auto：未绑定平台时使用本机个人授权；绑定后使用平台，受管飞书应用优先使用已有的本应用授权。platform：只用平台，未绑定或不可达一律拒绝。local：使用本机个人授权。Meego 始终使用本机个人授权。非法取值会被拒绝保存。可选 delegateOnMention（默认 true）：本 bot 在真人直接发起的一轮里用 botmux send --mention 交接给同机 bot 时，对方以这位发起人的身份调用工具；设为 false 关闭。可选 allowSpeakerSwitch（默认 false）：设为 true 后，多人话题里可在某一条命令前加 BOTMUX_AS=<open_id> 让这一条命令用本轮另一位发言人的账号。可选 allowTalkPrincipal（默认 false）：设为 true 后，直连 Bot 允许只有对话权限的最近发言人作为后台任务、唤醒等无发送人调用的会话主体；群授权、oncall、单群授权来源每次使用前实时校验群成员，退群或查询失败即拒绝；托管接入 Bot 无需设置。可选 gitHost（如 code.example.com）让该代码平台的 git 推送也按当轮身份鉴权，并把 SSH 远端改写成 HTTPS；可选 gitTokenExchangeUrl（https）作为 bytedcli 取不到 JWT 时的兜底换取端点。可选 gitCommitIdentity（默认 false，仅 Linux 生效）：设为 true 后，会话 PATH 中的 git 包装器在 commit、commit-tree、merge、cherry-pick、revert、rebase、am、pull 时按本轮已核验触发人的邮箱署名，核验失败以退出码 77 拒绝（含快进 pull）；重放提交保留原作者，显式 -c/--author 身份仍生效，环境里的 GIT_AUTHOR_*/GIT_COMMITTER_* 身份变量会被清理，绝对路径 git 与别名不在覆盖范围；受管命令不支持 BOTMUX_AS，oncall 禁网或 slirp 隔离 loopback 的组合会在会话启动时拒绝。下个会话生效；unset 清除（关闭）' },
  { key: 'externalActorAuthorization', configKey: 'externalActorAuthorization', kind: 'json', effect: 'next-session', clearable: true, hint: '可选 per-actor 外部授权器（默认不配置=完全关闭：不启动子进程、不发卡片、不建库、不定时轮询）。JSON 形如 {"enabled":true,"command":"/absolute/path/authorizer"}：command 必须是绝对路径且带可执行位的普通文件，实现 docs/external-actor-authorization.md 的 NDJSON 协议（只收到 --app-id/--open-id/--check-only，返回一个 ≤8KiB JSON 对象）；启用时必须显式持久化 command，不使用环境变量兜底，确保 daemon/setup/doctor/restart 校验一致。可选 beginTimeoutMs(100-60000，默认15000)、checkTimeoutMs(100-60000，默认5000)、pollIntervalMs(250-60000，默认5000)、waitTimeoutMs(1000-604800000，默认86400000=24h)。enabled 必须显式为 true；配置了 enabled 但 command 缺失/不可执行/取值越界会拒绝保存与启动（不会静默关闭授权边界）。授权链接只出现在私聊卡；未授权的入站回合暂存后由本人私聊卡授权、自动复核并重放。协调器在 daemon 启动时装配，修改本字段后需重启该 bot 的 daemon 生效；unset 清除（关闭）' },
  { key: 'larkUserOwnerFallback', configKey: 'larkUserOwnerFallback', kind: 'boolean', defaultOn: true, effect: 'immediate', clearable: true, hint: '没有发起人时用主人的飞书身份 on|off（默认 on）：脚本、Webhook、平台、没有创建人的定时任务等没有真人发起的回合（以及签名派发里发起人是主人的 bot 消息）里，lark-cli --as user 使用 bot 主人对本应用的授权（主人没授权时私聊主人授权链接）；有真人发起的回合仍只用发起人自己的授权，不借主人的。off = 这类回合的 --as user 直接拒绝（原来的严格行为）。按触发人鉴权开启且勾了「飞书用户身份」时不生效。即时生效' },
  { key: 'sessionKeyProof', configKey: 'sessionKeyProof', kind: 'boolean', effect: 'immediate', clearable: true, hint: '会话密钥证明 on|off（默认 off）：开启后，内核追溯不到会话进程的调用（nohup/setsid 后台任务、被改挂父进程的子线程、进程扫描超时）可凭本会话 lark-cli 绑定文件里的访问密钥，以会话主体取 bytedcli/codebase/git 凭据、git 提交作者和 lark-cli --as user；同一 UID 的进程都能读写绑定文件，开启即把同 UID 视为同一信任域；BOTMUX_AS 指定他人仍需当前回合证明；即时生效' },
  { key: 'larkToolBinding', configKey: 'larkToolBinding', kind: 'boolean', defaultOn: true, effect: 'next-session', clearable: true, hint: 'lark-cli 绑定当前机器人应用身份 on|off（默认 on）：会话内 lark-cli 默认使用当前 bot 凭证并允许 --profile 切换宿主 profile；设为 off 则完全不注入当前 bot 凭据；需 /restart 重启或新建会话生效' },
  { key: 'larkBotDocumentDelivery', configKey: 'larkBotDocumentDelivery', kind: 'boolean', effect: 'immediate', clearable: true, hint: 'Bot 创建文档并转交发起人 on|off（默认 off）：仅混合模式、未勾选飞书用户身份且应用绑定开启时生效。无真人发起人时转交机器 lark-cli 登录用户，Bot 保留编辑权限；切换模式保留休眠选择；unset 关闭' },
  { key: 'autoAvoidApproval', configKey: 'autoAvoidApproval', kind: 'boolean', defaultOn: true, effect: 'immediate', clearable: true, hint: '飞书开放平台卡审批自动避开 on|off（默认 on）：仅在提交版本前审批预判会命中企业管理员人工审批时介入，草稿态自动二分跳过需审权限并提示手动申请链接；免审账号零改动；off 则直接按原清单提交审批' },
  { key: 'docCommentEditPolicy', configKey: 'docCommentEditPolicy', kind: 'enum', effect: 'immediate', clearable: true, enumValues: ['owner', 'allowed-users', 'doc-editors', 'always'], enumDefault: 'owner', hint: '文档评论 @ 本 bot 时谁可直接修改文档正文：owner=仅 Bot 主人（默认）｜allowed-users=允许名单成员｜doc-editors=文档编辑者（需核验评论人飞书编辑权限，核验失败默认拒绝）｜always=始终允许（任何 @ 本 bot 的评论人）；即时生效，unset 回 owner' },
  { key: 'docCommentNotifyOwner', configKey: 'docCommentNotifyOwner', kind: 'boolean', defaultOn: true, effect: 'immediate', clearable: true, hint: '非 bot owner 在云文档评论里 @ 本 bot 时是否私信通知 bot owner on|off（默认 on）：关闭后不再向 owner 发私信通知，也不会因通知失败而拒答；即时生效' },
  { key: 'backendType', configKey: 'backendType', kind: 'enum', effect: 'next-session', clearable: true, enumValues: ['tmux', 'hc', 'herdr', 'zellij', 'zmx', 'riff', 'mojo', 'remote-runner'], hint: '会话后端类型：tmux=tmux 持久会话（默认，不可用时自动兜底 hc）｜hc=集成的 herdr-core 持久会话（自动释放内嵌版本或下载固定版本）｜herdr=herdr 终端复用｜zellij=zellij 多路复用｜zmx=ZMX >=0.7.0 纯文本持久会话（无 Web TUI）｜riff=远程 riff agent 服务｜mojo=远程 mojo agent（headless mojo CLI）｜remote-runner=外置 provider；选 riff 时需配置 riff 字段，mojo/remoteRunner 字段可选；unset 回全局默认' },
  { key: 'hcHerdrTabs', configKey: 'hcHerdrTabs', kind: 'boolean', effect: 'next-session', clearable: true, hint: '自动为此 bot 的 hc 会话创建 Herdr 标签页 on|off（默认 off），从下次启动或重新接入 worker 起生效' },
  { key: 'herdrIdlePollMaxMs', configKey: 'herdrIdlePollMaxMs', kind: 'number', effect: 'next-session', clearable: true, min: MIN_HERDR_IDLE_POLL_MAX_MS, max: MAX_HERDR_IDLE_POLL_MAX_MS, hint: 'herdr 后端空闲会话读屏退避上限（毫秒，500–120000，默认 5000）；画面不变时轮询间隔逐步翻倍到此上限，新消息、输入或状态变化立即回到 500ms；会话多时可调大（如 30000）以减少 herdr 子进程；从下次启动或重新接入 worker 起生效；unset 回默认' },
  { key: 'riff', configKey: 'riff', kind: 'json', effect: 'next-session', clearable: true, hint: 'riff 后端配置 JSON（baseUrl/agent/model/jwt 等），仅 backendType=riff 时生效；多用户共享主机上，用 jwtHome 指向该 bot 归属用户的 home（绝对路径）以读到他自己的 ByteCloud 登录态；unset 清除' },
  { key: 'mojo', configKey: 'mojo', kind: 'json', effect: 'next-session', clearable: true, hint: 'mojo 后端配置 JSON，仅 backendType=mojo 时生效，全部可选：cloud/localDaemon/baseUrl/ppeEnv/workspaceId/agentId/idleTimeoutSec/busyWaitSec/stream/systemPrompt/jwt/jwtEnv/env；model 与二进制路径请用顶层 model / cliPathOverride（写在此处会被拒绝）；unset 清除' },
  { key: 'remoteRunner', configKey: 'remoteRunner', kind: 'json', effect: 'next-session', clearable: true, hint: '通用 Remote Runner 协议配置 JSON（expectedProvider/requiredCapabilities/handshakeTimeoutMs/operationTimeoutMs/delegatedSlashCommands）；delegatedSlashCommands 仅允许 /adopt、/detach、/disconnect（默认关闭，下次 provider 启动生效）；provider 可执行文件用 cliPathOverride 指定；不得写入凭据；unset 清除' },
  { key: 'herdr', configKey: 'herdr', kind: 'json', effect: 'next-session', clearable: true, hint: 'herdr 后端放置配置 JSON，仅 backendType=herdr 时生效，字段全部可选：sessionName（宿主 Herdr 会话名，默认 botmux，指向别的会话时该会话必须已在运行）/placement（workspace=每话题新工作区，默认｜tab=目标工作区新开 Tab｜split=目标 Tab 分屏）/workspace（目标工作区 id 或标签）/tab（目标 Tab id 或标签）/splitDirection（right，默认｜down）/chatTypes（group/p2p 数组，缺省对所有会话生效）；非法字段会被拒绝，空对象或 unset 清除' },
];

/** 大小写不敏感地按 key 找字段 spec。 */
export function findConfigField(key: string): ConfigFieldSpec | undefined {
  const requested = key.trim().toLowerCase();
  // [legacy-thinkingCard] 旧字段名仍可写；随 normalizeCotEnabled 一并移除（不早于 v3.33.0）。
  let k = requested === 'thinkingcard' ? 'cotenabled' : requested;
  if (k === 'bindlarkapp' || k === 'larkappbinding') k = 'larktoolbinding';
  return CONFIG_FIELDS.find(f => f.key.toLowerCase() === k);
}

/** 可设置字段名列表（用于报错提示 / help）。 */
export function settableFieldKeys(): string[] {
  return CONFIG_FIELDS.map(f => f.key);
}

/** 把 on/off 类输入解析成布尔，无法识别 → undefined。 */
export function parseBooleanValue(raw: string): boolean | undefined {
  const v = raw.trim().toLowerCase();
  if (['on', 'true', '1', 'yes', 'y', 'enable', 'enabled', '开', '是'].includes(v)) return true;
  if (['off', 'false', '0', 'no', 'n', 'disable', 'disabled', '关', '否'].includes(v)) return false;
  return undefined;
}

/** 布尔字段的当前生效值：默认 ON（defaultOn）的字段只有显式 false 才算关，
 * 其余字段只有显式 true 才算开。Recap 的缺省还取决于 bot 的隔离形态，调用方
 * 在展示/切换该字段时传入当前 cfg，由统一策略求值。 */
export function configBooleanOn(
  spec: Pick<ConfigFieldSpec, 'defaultOn'> & Partial<Pick<ConfigFieldSpec, 'configKey'>>,
  value: unknown,
  cfg?: BotConfig,
): boolean {
  if (spec.configKey === 'replyCardRecap' && cfg) return resolveReplyCardRecap(cfg);
  return spec.defaultOn ? value !== false : value === true;
}

/** 展示某字段当前值的人类可读文本。`cfg` 供 enumDefault 为函数的字段求缺省值。 */
function formatFieldValue(spec: ConfigFieldSpec, value: unknown, cfg: BotConfig): string {
  if ((spec.configKey === 'codexRpcInput' || spec.configKey === 'archiveCodex' || spec.configKey === 'taskProgressInCard' || spec.configKey === 'botToBotSerialInput') && typeof value !== 'boolean') return 'inherit';
  if (spec.kind === 'boolean') return configBooleanOn(spec, value, cfg) ? 'on' : 'off';
  if (spec.kind === 'allowedUsers' || spec.kind === 'stringList') {
    const arr = Array.isArray(value) ? value : [];
    return arr.length ? arr.join(', ') : '∅';
  }
  // env may hold secrets (e.g. ANTHROPIC_AUTH_TOKEN). NEVER render the values
  // anywhere chat-visible (/config get): show key names with masked values only.
  if (spec.configKey === 'env') {
    const obj = value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>) : null;
    const keys = obj ? Object.keys(obj) : [];
    return keys.length ? keys.map(k => `${k}=••••`).join(', ') : '∅';
  }
  // riff / mojo 配置可含 secret（jwt / env 值）。聊天可见渲染（/config get、配置卡）
  // 与 applyConfigField 的变更日志都走本函数——结构可见、值打码。
  // ⚠️ 漏掉任一个都会让它落进下面的通用 json 分支被 JSON.stringify 原样输出，
  // 即把 jwt 明文发到聊天里。新增带 secret 的后端配置块时必须同步加进来。
  if (spec.configKey === 'riff' || spec.configKey === 'mojo') {
    const obj = value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>) : null;
    if (!obj || Object.keys(obj).length === 0) return '∅';
    return Object.entries(obj).map(([k, v]) => {
      if (k === 'jwt') return 'jwt=••••';
      if (k === 'env') {
        const keys = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v as object) : [];
        return `env={${keys.map(x => `${x}=••••`).join(', ')}}`;
      }
      return `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`;
    }).join(', ');
  }
  if (spec.kind === 'json') {
    if (spec.configKey === 'codexInstancePool' && value && typeof value === 'object') {
      const pool = value as NonNullable<BotConfig['codexInstancePool']>;
      return `enabled=${pool.enabled}, default=${pool.defaultInstanceId}, instances=${pool.instances?.map(i => `${i.id}:${i.weight ?? 1}`).join(', ') ?? '?'}`;
    }
    return value === undefined || value === null ? '∅' : JSON.stringify(value);
  }
  if (value === undefined || value === null || value === '') {
    const d = typeof spec.enumDefault === 'function' ? spec.enumDefault(cfg) : spec.enumDefault;
    return d ?? '∅';
  }
  return String(value);
}

export interface ConfigSnapshotRow {
  key: string;
  value: string;
  effect: ConfigEffect;
}

/**
 * Host-path values in a snapshot row go through `showPath` when the audience
 * must not see them. `scrubText` masks path substrings inside composite argv
 * tokens (e.g. `HOME=/home/alice`, `--config=/srv/x`, a `sh -c` script) while
 * keeping the surrounding assignment/flag structure; `showPath` still does a
 * whole-value replacement for a token that is itself one path (spaces included).
 */
function snapshotFieldValue(
  spec: ConfigFieldSpec,
  cfg: BotConfig,
  showPath?: (path: string) => string,
  scrubText?: (text: string) => string,
): unknown {
  const value = cfg[spec.configKey];
  if (!showPath) return value;
  if (typeof value === 'string' && value && (spec.kind === 'dir'
    || ((spec.configKey === 'summaryMemoryPath' || spec.configKey === 'assistantTemplateDir' || spec.configKey === 'launchShell')
      && (isAbsolute(value) || win32.isAbsolute(value))))) return showPath(value);
  const isRecord = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v);
  if (spec.configKey === 'externalActorAuthorization' && isRecord(cfg.externalActorAuthorization)) {
    const auth = cfg.externalActorAuthorization!;
    return typeof auth.command === 'string' && auth.command ? { ...auth, command: showPath(auth.command) } : auth;
  }
  if (spec.configKey === 'riff' && isRecord(cfg.riff)) {
    const { jwtHome, jwtRefreshCmd } = cfg.riff!;
    const isHostPath = (arg: unknown): arg is string =>
      typeof arg === 'string' && (isAbsolute(arg) || win32.isAbsolute(arg));
    // Hand-edited configs are not shape-checked here; leave a malformed value as is.
    // Any argv entry can name a host file (a wrapper or interpreter runs a local script).
    // A whole-path argv token is replaced verbatim (spaces safe); a composite token
    // (env assignment, --flag=path, sh -c script) has its embedded paths scrubbed.
    const scrubArg = (arg: unknown): unknown => {
      if (typeof arg !== 'string') return arg;
      if (isHostPath(arg)) return showPath(arg);
      return scrubText ? scrubText(arg) : arg;
    };
    return {
      ...cfg.riff!,
      ...(typeof jwtHome === 'string' && jwtHome ? { jwtHome: showPath(jwtHome) } : {}),
      ...(Array.isArray(jwtRefreshCmd)
        ? { jwtRefreshCmd: jwtRefreshCmd.map(scrubArg) }
        // Malformed hand-edited string shape is still rendered (never errors);
        // scrub any embedded host paths rather than echoing them raw.
        : typeof jwtRefreshCmd === 'string' && jwtRefreshCmd
          ? { jwtRefreshCmd: scrubText ? scrubText(jwtRefreshCmd) : jwtRefreshCmd }
          : {}),
    };
  }
  return value;
}

/** 当前可编辑字段的快照（供 `/config get`）。不含 secret。 */
export function getConfigSnapshot(
  larkAppId: string,
  showPath?: (path: string) => string,
  scrubText?: (text: string) => string,
): {
  ok: true;
  rows: ConfigSnapshotRow[];
  info: { cliId: string; brand: string; resolvedAdmins: number; workingDirs: string[] };
} | { ok: false } {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false }; }
  const cfg = bot.config;
  const rows: ConfigSnapshotRow[] = CONFIG_FIELDS
    // qoderPermissionMode is consumed only by qodercli; listing it for another
    // CLI would show a misleading effective default (e.g. yolo) that nothing reads.
    .filter(spec => spec.key !== 'qoderPermissionMode' || cfg.cliId === 'qodercli')
    .map(spec => ({
      key: spec.key,
      value: spec.kind === 'cli'
        ? selectionKeyForBot(cfg.cliId, cfg.wrapperCli, cfg.cliLaunchMode)
        : formatFieldValue(spec, snapshotFieldValue(spec, cfg, showPath, scrubText), cfg),
      effect: spec.effect,
    }));
  return {
    ok: true,
    rows,
    info: {
      cliId: cfg.cliId,
      brand: cfg.brand ?? 'feishu',
      resolvedAdmins: bot.resolvedAllowedUsers.length,
      workingDirs: cfg.workingDirs ?? (cfg.workingDir ? [cfg.workingDir] : []),
    },
  };
}

export type ApplyFieldResult =
  | { ok: true; oldText: string; newText: string; effect: ConfigEffect; cleared?: RemoteRunnerModelOptions }
  | { ok: false; reason: 'bot_not_registered' | 'bot_not_in_config' | string };

// 展示名热更新钩子：daemon 启动时注册。displayName 落盘后立即刷新 dashboard
// descriptor + SessionRow.botName（否则要等重启才换名）。放在 store 层是为了
// 让 /config displayName（IM 路径）和 dashboard PUT 共享同一刷新点。
let displayNameRefresher: (() => void) | null = null;
/** 个人助理模式即时开启后的副作用：daemon 注册，去挂起/退役该 bot 的存量会话——它们
 *  没有 owner、还拿着共享 cwd 与 BOT_HOME 授权，不处理就等于模式没开。 */
let assistantModeEnabledHook: ((larkAppId: string) => void) | null = null;
export function setAssistantModeEnabledHook(fn: ((larkAppId: string) => void) | null): void {
  assistantModeEnabledHook = fn;
}

export function setDisplayNameRefresher(fn: (() => void) | null): void {
  displayNameRefresher = fn;
}

/** Judge the complete candidate, never the pre-write env layer. */
function supportsZeroPromptCandidate(
  entry: ZeroPromptCandidateEntry,
  context: BotConfigInvariantContext = currentBotConfigInvariantContext(),
): boolean {
  return zeroPromptCandidateError(entry, {
    ...context,
    daemonBackendType: config.daemon.backendType,
  }) === undefined;
}

/** Env-only writers must not start rejecting unrelated edits to legacy entries. */
function doubaoTransportChanged(
  before: ZeroPromptCandidateEntry,
  next: ZeroPromptCandidateEntry,
  context: BotConfigInvariantContext,
): boolean {
  if (before.cliId !== 'doubao' || next.cliId !== 'doubao') return false;
  return doubaoTransportForEntry(before, context) !== doubaoTransportForEntry(next, context);
}

/**
 * Dashboard env save. Unlike {@link applyConfigField}, the merged map is
 * computed INSIDE the bots.json file lock from the on-disk `env`, so two
 * concurrent merge/remove saves can't lose each other's keys (computing from
 * an in-memory snapshot first would let the later write resurrect a removed
 * key or drop a concurrently added one). `incoming` must already be
 * sanitized (coerceConfigValue). Returns the persisted key names.
 */
export async function applyPerBotEnvChange(
  larkAppId: string,
  change: { incoming: Record<string, string>; mode: 'replace' | 'merge'; remove?: readonly string[] },
): Promise<{ ok: true; envKeys: string[] } | { ok: false; reason: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  let committedEnv: Record<string, string> | undefined;
  const previousEnv = bot.config.env;
  const r = await rmwBotEntry<Record<string, string> | null | 'layer_too_large' | 'zero_prompt_unsupported'>(larkAppId, (entry) => {
    const prevLayer = botEnvLayer(entry);
    const prev = sanitizePerBotEnv(entry.env);
    const next = nextPerBotEnv({ prev, ...change });
    // Same retained layer budget as the session-env editor; the legacy
    // /botconfig path shares the same helper. Private pane-launch files removed
    // the old deterministic tmux start-command failure, but shrinking stays
    // allowed so an already-oversized layer stays fixable.
    if (!envLayerWithinBudget(prevLayer, botEnvLayer({ env: next ?? undefined, envUnset: entry.envUnset }))) {
      return { write: false, result: 'layer_too_large' as const };
    }
    const candidate = { ...entry, env: next ?? undefined };
    const context = currentBotConfigInvariantContext();
    if (doubaoTransportChanged(entry, candidate, context) && !supportsZeroPromptCandidate(candidate, context)) {
      return { write: false, result: 'zero_prompt_unsupported' as const };
    }
    if (next) entry.env = next;
    else delete entry.env;
    committedEnv = next ?? undefined;
    return { write: true, result: next };
  }, {
    onCommitted: () => {
      // Publish the actual committed generation to the CURRENT registry object,
      // before releasing the file lock; a delayed older caller has no post-lock
      // assignment left that could overwrite a newer transport.
      getBot(larkAppId).config.env = committedEnv;
    },
  });
  if (!r.ok) return { ok: false, reason: r.reason };
  if (r.result === 'layer_too_large' || r.result === 'zero_prompt_unsupported') return { ok: false, reason: r.result };
  const spec = findConfigField('env')!;
  const oldText = formatFieldValue(spec, previousEnv, bot.config);
  bot = getBot(larkAppId);
  logger.info(`[config:${larkAppId}] set env (${change.mode}): ${oldText} -> ${formatFieldValue(spec, bot.config.env, bot.config)}`);
  return { ok: true, envKeys: r.result ? Object.keys(r.result).sort() : [] };
}

/** `/botconfig envUnset` input: names only, invalid or non-removable ones dropped. */
function parseEnvUnsetInput(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).filter(k => isSessionEnvName(k) && sessionEnvLock(k) === null))].sort();
}

/** `/botconfig grantDelegateBots` input：逗号/空白分隔的 ou_ open_id / cli_ app_id，trim、去空白项、去重。 */
function parseGrantDelegateBotsInput(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map(s => s.trim()).filter(Boolean))];
}

/**
 * The Dashboard write path for the bot layer: validates raw ops against THIS
 * bot's lock context (identity-wrapper names are locked only while that
 * wrapper is on) before applying them.
 */
export async function applyBotSessionEnvRequest(
  larkAppId: string,
  rawOps: unknown,
): Promise<{ ok: true; layer: EnvLayer } | { ok: false; reason: EnvOpsError | string; key?: string }> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const parsed = parseEnvOps(rawOps, sessionEnvLockContextForBot(bot.config));
  if (!parsed.ok) return { ok: false, reason: parsed.error, ...(parsed.key ? { key: parsed.key } : {}) };
  return applyBotSessionEnvOps(larkAppId, parsed.ops);
}

/**
 * Dashboard session-env save for the bot layer (`env` = set, `envUnset` =
 * unset). Like {@link applyPerBotEnvChange} the ops are applied INSIDE the
 * bots.json file lock against the on-disk entry, so concurrent edits of
 * different keys never lose each other. `ops` must already be validated
 * (parseEnvOps with this bot's lock context).
 */
export async function applyBotSessionEnvOps(
  larkAppId: string,
  ops: readonly EnvOp[],
): Promise<{ ok: true; layer: EnvLayer } | { ok: false; reason: string }> {
  try { getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  let committedLayer: EnvLayer | undefined;
  const r = await rmwBotEntry<EnvLayer | 'layer_too_large' | 'zero_prompt_unsupported'>(larkAppId, (entry) => {
    const prev = botEnvLayer(entry);
    const next = applyEnvOps(prev, ops);
    if (!envLayerWithinBudget(prev, next)) return { write: false, result: 'layer_too_large' as const };
    const candidate = { ...entry, env: next.set, envUnset: next.unset };
    const context = currentBotConfigInvariantContext();
    if (doubaoTransportChanged(entry, candidate, context) && !supportsZeroPromptCandidate(candidate, context)) {
      return { write: false, result: 'zero_prompt_unsupported' as const };
    }
    if (Object.keys(next.set).length) entry.env = next.set;
    else delete entry.env;
    if (next.unset.length) entry.envUnset = next.unset;
    else delete entry.envUnset;
    committedLayer = next;
    return { write: true, result: next };
  }, {
    onCommitted: () => {
      const current = getBot(larkAppId).config;
      const committed = committedLayer!;
      if (Object.keys(committed.set).length) current.env = committed.set;
      else delete current.env;
      if (committed.unset.length) current.envUnset = committed.unset;
      else delete current.envUnset;
    },
  });
  if (!r.ok) return { ok: false, reason: r.reason };
  if (r.result === 'layer_too_large' || r.result === 'zero_prompt_unsupported') return { ok: false, reason: r.result };
  // Names only — values may be credentials.
  logger.info(`[config:${larkAppId}] session env: ${ops.map(op => `${op.op} ${op.key}`).join(', ')}`);
  return { ok: true, layer: r.result };
}

/**
 * 写入并热更新一个**已解析**的字段值（string / boolean / null=清除）。
 * 调用方负责按 kind 校验后再传值；本函数只负责落盘 + 同步内存。
 * 不处理 allowedUsers（异步，见 {@link setBotAllowedUsers}）。
 */
/** Optional picker snapshot, checked inside the same file lock as the write. */
export interface ConfigSelectionPrecondition {
  selectionKey: string;
  /** null means the CLI default model; omitted means no model condition. */
  model?: string | null;
  requireLaunchModelSupport?: boolean;
  /** Check named picker options against the current opt-in list under the write lock. */
  requirePickerModelChoice?: boolean;
  actorOpenId?: string;
  /** Card-rendered cliConfigDir generation; mismatch rejects as config_selection_changed. */
  cliConfigDir?: string;
  /**
   * R13：点击时按当前 Claude settings replaceBuiltInOptions 解析出的严格允许
   * 名单（声明 options）。非空时，模型写入值必须在名单内——用于拦住 replace
   * 开启前发出的旧卡片里的内置模型选项；名单外拒绝为 config_selection_changed。
   * null/缺省表示无严格目录条件（如 append 语义或非 Claude CLI）。
   */
  strictPickerModels?: readonly string[];
  /**
   * R16：点击时严格名单所来自的 Claude settings 代际身份
   * （`root:size:mtime:sha256`，与 {@link claudeConfigIdentity} 同格式）。
   * 写锁内重读当前身份比对：点击后若 replace 目录发生 A→B 翻转（同目录
   * settings.json 变更），即使写入值仍在旧名单内也拒绝落盘。
   */
  strictConfigIdentity?: string;
}

function supportsConfiguredModelChoices(config: Pick<BotConfig, 'cliId' | 'backendType' | 'wrapperCli'>): boolean {
  return botAcceptsLaunchModel(config)
    && (!isTtadkWrapper(config.wrapperCli) || ttadkAcceptsModel(config.wrapperCli));
}

export async function applyConfigField(
  larkAppId: string,
  spec: ConfigFieldSpec,
  value: unknown,
  precondition?: ConfigSelectionPrecondition,
): Promise<ApplyFieldResult> {
  if (spec.configKey === 'pinStreamingCard') {
    return serializePinStreamingCardConfigChange(
      larkAppId,
      () => applyConfigFieldInternal(larkAppId, spec, value, precondition),
    );
  }
  return applyConfigFieldInternal(larkAppId, spec, value, precondition);
}

async function applyConfigFieldInternal(
  larkAppId: string,
  spec: ConfigFieldSpec,
  value: unknown,
  precondition?: ConfigSelectionPrecondition,
): Promise<ApplyFieldResult> {
  if (spec.kind === 'allowedUsers') return { ok: false, reason: 'use_setBotAllowedUsers' };
  if ((spec.configKey as string) === 'compiledWiki') return { ok: false, reason: 'compiled_wiki_dashboard_only' };
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  if (spec.configKey === 'steward') {
    const parsed = normalizeStewardConfig(value);
    if (!parsed.ok) return { ok: false, reason: `invalid_steward: ${parsed.reason}` };
    value = parsed.value;
  }
  const expectedAllowedUsers = precondition?.actorOpenId ? JSON.stringify(bot.config.allowedUsers ?? []) : undefined;
  const isClosedCardPrivacy = spec.configKey === 'hideClosedCardWorkingDir' || spec.configKey === 'hideClosedCardResumeCommand';
  let committedClosedCardPrivacy: Pick<BotConfig, 'hideClosedCardWorkingDir' | 'hideClosedCardResumeCommand'> | undefined;
  if (spec.configKey === 'openApiBaseUrl' && value !== null) {
    try { value = normalizeOpenApiBaseUrl(value); }
    catch { return { ok: false, reason: 'invalid_open_api_base_url' }; }
  }
  if (spec.configKey === 'openApiBaseUrl') {
    // 写入边界按候选 effective origin 拒绝 clientAssertion + 自定义基址组合：
    // 必须在 rmwBotEntry 落盘之前失败，否则不支持的组合写入磁盘/内存后，
    // 下次启动会被 registerBot 拒绝、在线热切也只会吞错重试（R15，Kimi R14
    // review 6195803998）。候选值即本次写入的 bot 层基址（null=清除→下层）。
    const candidateBotBase = value === null ? undefined : typeof value === 'string' ? value : undefined;
    const normalizedAssertion = normalizeLarkClientAssertionConfig(bot.config.clientAssertion);
    try {
      assertEffectiveClientAssertionCombo(
        normalizeBrand(bot.config.brand),
        candidateBotBase,
        !!normalizedAssertion,
        Boolean(normalizedAssertion?.oauthBaseUrl),
      );
    } catch (error) {
      return {
        ok: false,
        reason: `client_assertion_custom_base_unsupported:${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  if (spec.configKey === 'feedbackPresentation' && value !== null) {
    try { value = normalizeFeedbackPresentation(value); }
    catch (error) { return { ok: false, reason: `invalid_feedback_presentation: ${error instanceof Error ? error.message : String(error)}` }; }
  }
  if (spec.configKey === 'ownerGroupFollow') {
    try { value = normalizeOwnerGroupFollowConfig(value) ?? null; } catch { return { ok: false, reason: 'invalid_owner_group_follow' }; }
    // This feature always needs Feishu transport. Reject new persisted config
    // on apiOnly bots, but keep null/false as an escape hatch for cleaning up
    // values saved before this guard existed.
    if (bot.config.apiOnly === true && value !== null) {
      return { ok: false, reason: 'owner_group_follow_api_only' };
    }
  }
  if (spec.configKey === 'envPolicy' && value !== null) {
    try { value = normalizeEnvPolicy(value); } catch { return { ok: false, reason: 'invalid_env_policy' }; }
  }
  if (spec.configKey === 'sandboxNetworkPolicy' && value !== null) {
    try {
      value = parseSandboxNetworkPolicy(value);
      // Judge the backend new sessions launch on: the override, else the
      // daemon default (tmux unless BACKEND_TYPE says otherwise), CLI-paired.
      const backendType = resolvePairedBackendId(bot.config.cliId, bot.config.backendType, config.daemon.backendType) ?? 'tmux';
      const reason = networkPolicySupportError({ platform: process.platform, backendType, sandbox: bot.config.sandbox, policy: value });
      if (reason) return { ok: false, reason };
    } catch (error) { return { ok: false, reason: (error as Error).message }; }
  }
  const previousPinStreamingCard = spec.configKey === 'pinStreamingCard'
    ? bot.config.pinStreamingCard === true
    : undefined;
  const oldText = spec.kind === 'cli'
    ? selectionKeyForBot(bot.config.cliId, bot.config.wrapperCli, bot.config.cliLaunchMode)
    : formatFieldValue(spec, (bot.config as any)[spec.configKey], bot.config);

  if (spec.configKey === 'groupChatPolicy') {
    const res = await replaceBotGroupChatPolicy(larkAppId, value);
    if (!res.ok) return { ok: false, reason: res.reason };
    const newText = formatFieldValue(spec, bot.config.groupChatPolicy, bot.config);
    logger.info(`[config:${larkAppId}] set ${spec.key}: ${oldText} -> ${newText}`);
    return { ok: true, oldText, newText, effect: spec.effect };
  }

  // 空数组（stringList 全被过滤）等价清除，bots.json 保持干净。
  // replyDelivery 的 send / transcript 都显式落盘；缺省按 CLI（doubao=transcript，
  // 其余=send），只有 unset 才删 key。
  const effective = spec.kind === 'stringList' && Array.isArray(value) && value.length === 0 ? null
    : value;
  const cliSelection = spec.kind === 'cli' && effective !== null
    ? typeof effective === 'string'
      ? resolveCliSelection(effective)
      : effective && typeof effective === 'object' && !Array.isArray(effective)
        ? effective as ReturnType<typeof resolveCliSelection>
        : undefined
    : undefined;
  let committedCliPreviousId: string | undefined;
  const nextCliId = spec.kind === 'cli' && typeof effective === 'string'
    ? resolveCliSelection(effective).cliId
    : bot.config.cliId;
  const nextModel = spec.configKey === 'model'
    ? typeof effective === 'string' && effective.trim() ? effective.trim() : undefined
    : bot.config.model;
  const nextServiceTier = spec.configKey === 'serviceTier'
    ? isCodexServiceTier(effective) ? effective : undefined
    : bot.config.serviceTier;
  if (nextServiceTier && nextServiceTier !== 'default' && isCodexServiceTierCliId(nextCliId)) {
    const cliPath = bot.config.cliRuntime?.executable
      ?? (bot.config.cliRuntime ? undefined : bot.config.cliPathOverride);
    const availability = checkCliAvailability({ cliId: nextCliId, cliPathOverride: cliPath });
    const tierCheck = await validateCodexServiceTier({
      cliBin: availability.resolvedPath ?? availability.command ?? '',
      env: botOneShotEnv(process.env, bot.config),
      model: nextModel,
      serviceTier: nextServiceTier,
    });
    if (!tierCheck.ok) {
      return {
        ok: false,
        reason: `service_tier_${tierCheck.error}`,
      };
    }
  }
  // A write that sets the Codex model/effort pair is judged against the live
  // catalogue of the bot's runtime, the one the Dashboard offers levels from.
  // Probed outside the bots.json lock, like the service-tier check above.
  const effortPairWrite = spec.configKey === 'reasoningEffort' || spec.configKey === 'model'
    || spec.configKey === 'cliId' || spec.kind === 'cli';
  const pairEffort = spec.configKey === 'reasoningEffort'
    ? isCodexReasoningEffort(effective) ? effective : undefined
    : bot.config.reasoningEffort;
  let reasoningCatalog: ReasoningCatalog | null = null;
  if (effortPairWrite && pairEffort && isCodexReasoningCliId(nextCliId)) {
    const nextSelection = spec.kind === 'cli' && typeof effective === 'string'
      ? resolveCliSelection(effective)
      : undefined;
    const sameCli = nextCliId === bot.config.cliId;
    reasoningCatalog = await loadBotCodexReasoningCatalog({
      ...bot.config,
      cliId: nextCliId,
      wrapperCli: nextSelection ? nextSelection.wrapperCli : bot.config.wrapperCli,
      // A runtime path configured for another CLI is not a Codex binary.
      cliRuntime: sameCli ? bot.config.cliRuntime : undefined,
      cliPathOverride: sameCli ? bot.config.cliPathOverride : undefined,
    });
  }

  let clearedRemoteOptions: RemoteRunnerModelOptions = {};
  let clearedIncompatibleEffort = false;
  let committedReasoningEffort: BotConfig['reasoningEffort'];
  let syncReasoningEffortMemory = false;
  // Authoritative committed model captured under the lock and published in
  // onCommitted, so a delayed older model write cannot overwrite a newer
  // base/tier switch after the lock releases (reverse-interleave regression).
  let committedModel: string | undefined;
  let syncModelMemory = false;
  let committedModelBackendVariant: BotConfig['modelBackendVariant'];
  let syncModelBackendVariantMemory = false;
  // Authoritative committed qoder value captured under the lock; published to
  // memory in onCommitted so concurrent writes apply in commit order rather than
  // in the (possibly inverted) order their post-lock continuations run.
  let committedQoderPermissionMode: QoderPermissionMode | undefined;
  let committedDisableCliBypass = false;
  let qoderMemoryPublish = false;
  const updatesDisplay = spec.configKey === 'cotEnabled' || spec.configKey === 'replyCardMode';
  let committedDisplay: Pick<BotConfig, 'cotEnabled' | 'replyCardMode'> | undefined;
  let committedTopicStartConfirm: boolean | undefined;
  // silentTurnReceipt is shared with the Dashboard card-prefs entry; publish
  // the locked committed value in onCommitted so cross-entry commits apply in
  // order even when an older request's post-lock continuation is delayed.
  let committedSilentTurnReceipt: boolean | undefined;
  // Same cross-entry (Dashboard card-prefs) commit-order requirement as
  // silentTurnReceipt; default-off, only an explicit true is committed.
  let committedSilentTurnRecheck: boolean | undefined;
  const r = await rmwBotEntry<string | null>(larkAppId, (entry) => {
    clearedRemoteOptions = {};
    clearedIncompatibleEffort = false;
    committedReasoningEffort = undefined;
    syncReasoningEffortMemory = false;
    committedModel = undefined;
    syncModelMemory = false;
    committedModelBackendVariant = undefined;
    syncModelBackendVariantMemory = false;
    committedQoderPermissionMode = undefined;
    committedDisableCliBypass = entry.disableCliBypass === true;
    qoderMemoryPublish = false;
    committedTopicStartConfirm = undefined;
    // Snapshot for the pane-argv budget check on env / envUnset below (the
    // callback mutates `entry` in place before the generic write branch).
    const prevEnvLayer = spec.configKey === 'env' || spec.configKey === 'envUnset'
      ? botEnvLayer(entry)
      : undefined;
    if (entry.replyCardMode === 'final-only') {
      entry.replyCardMode = 'unified';
      entry.disableStreamingCard = true;
    }
    const currentCliId = typeof entry.cliId === 'string' && entry.cliId.trim()
      ? entry.cliId.trim()
      : bot.config.cliId;
    const nextCliId = cliSelection
      ? cliSelection.cliId
      : spec.configKey === 'cliId' && effective !== null && typeof effective === 'string'
        ? effective.trim()
      : currentCliId;
    const currentModel = typeof entry.model === 'string' && entry.model.trim()
      ? entry.model.trim()
      : undefined;
    if (precondition) {
      if (precondition.actorOpenId && (!bot.resolvedAllowedUsers.length
        || !bot.resolvedAllowedUsers.includes(precondition.actorOpenId)
        || JSON.stringify(entry.allowedUsers ?? []) !== expectedAllowedUsers)) {
        return { write: false, result: 'config_selection_changed' };
      }
      const currentSelectionKey = selectionKeyForBot(currentCliId,
        typeof entry.wrapperCli === 'string' ? entry.wrapperCli : undefined,
        entry.cliLaunchMode as BotConfig['cliLaunchMode']);
      if (currentSelectionKey !== precondition.selectionKey
        || (Object.hasOwn(precondition, 'model') && (currentModel ?? null) !== precondition.model)
        || (precondition.requireLaunchModelSupport && !botAcceptsLaunchModel({ cliId: currentCliId as BotConfig['cliId'], backendType: entry.backendType }))) {
        return { write: false, result: 'config_selection_changed' };
      }
      // 卡片渲染后管理员可能切换了 cliConfigDir（模型候选来自旧账户目录）；
      // 写锁内比对卡片携带的配置目录代际，不一致则拒绝落盘，避免旧 profile 的
      // 模型写进新目录对应的 Bot 配置。持久化值可能带尾斜杠（registry 归一化
      // 会去掉），两侧都经 normalizeCliConfigDir 比较；该字段仅 claude-code 生效。
      if (precondition.cliConfigDir !== undefined && cliSupportsConfigDir(currentCliId)) {
        let currentDir = '';
        let cardDir = '';
        try {
          currentDir = normalizeCliConfigDir(typeof entry.cliConfigDir === 'string' ? entry.cliConfigDir : '') ?? '';
          cardDir = normalizeCliConfigDir(precondition.cliConfigDir) ?? '';
        } catch {
          currentDir = typeof entry.cliConfigDir === 'string' ? entry.cliConfigDir : '';
          cardDir = precondition.cliConfigDir ?? '';
        }
        if (currentDir !== cardDir) {
          return { write: false, result: 'config_selection_changed' };
        }
      }
    }
    const zeroPrompt = spec.configKey === 'promptInjection'
      ? effective === 'none'
      : entry.promptInjection === 'none';
    // 后端按新会话 spawn 时的**生效值**判断：覆盖值，否则 daemon 默认后端，再按 CLI 配对
    // （与 resolvePairedSpawnBackendType 同一规则）——spawnCli 按它强制校验，这里放过的
    // 组合新会话会全部起不来，拦下的组合则是 spawn 本来能跑的。
    const candidate = {
      ...entry,
      cliId: nextCliId,
      promptInjection: zeroPrompt ? 'none' : entry.promptInjection,
      backendType: spec.configKey === 'backendType' ? effective ?? undefined : entry.backendType,
      sandbox: spec.configKey === 'sandbox'
        ? effective as (boolean | 'off' | 'oncall' | 'scratch' | null) ?? undefined
        : entry.sandbox,
      codexRpcInput: spec.configKey === 'codexRpcInput' ? effective === true : entry.codexRpcInput,
      env: spec.configKey === 'env' ? effective ?? undefined : entry.env,
      envUnset: spec.configKey === 'envUnset' ? effective ?? undefined : entry.envUnset,
    };
    if (zeroPrompt && !supportsZeroPromptCandidate(candidate)) {
      return { write: false, result: 'zero_prompt_unsupported' };
    }
    const nextModel = spec.configKey === 'model'
      ? typeof effective === 'string' && effective.trim()
        ? effective.trim()
        : undefined
      : currentModel;
    if (spec.configKey === 'model' && precondition?.requirePickerModelChoice && entry.customModelsOnly === true
      && nextModel && supportsConfiguredModelChoices({
        cliId: currentCliId as BotConfig['cliId'], backendType: entry.backendType,
        wrapperCli: typeof entry.wrapperCli === 'string' ? entry.wrapperCli : undefined,
      })
      && !normalizeCustomModels(entry.customModels)?.includes(nextModel)) {
      return { write: false, result: 'model_not_in_custom_picker' };
    }
    // R13：Claude replaceBuiltInOptions 严格目录的写锁内二次校验。卡片点击
    // 处理方已按当前代际解析名单并做过一次前置拒绝；锁内再比一次，覆盖解析
    // 与落盘之间的目录代际交错。清除模型（nextModel 为空）不受限。
    if (spec.configKey === 'model' && precondition?.strictPickerModels?.length && nextModel
      && !precondition.strictPickerModels.includes(nextModel)) {
      return { write: false, result: 'config_selection_changed' };
    }
    // R16：名单只是点击前快照；锁内重读当前 settings 代际身份，覆盖「解析后
    // replace A→B 翻转、旧名单仍被落盘」的 TOCTOU。目录代际（cliConfigDir）
    // 已由上面的 precondition.cliConfigDir 比较钉住，这里只比对 settings 内容身份。
    if (spec.configKey === 'model' && precondition?.strictConfigIdentity
      && cliSupportsConfigDir(currentCliId)) {
      let currentIdentity = '';
      try {
        const entryConfigDir = typeof entry.cliConfigDir === 'string' && entry.cliConfigDir.trim()
          ? entry.cliConfigDir
          : undefined;
        // 与 handler 侧 probe 上下文同源的 env 叠层（Bot 配置 env），目录显式
        // 时根解析只认 configDir；空目录时保证 CLAUDE_CONFIG_DIR 分层一致。
        currentIdentity = claudeConfigIdentity(botOneShotEnv(process.env, bot.config), entryConfigDir);
      } catch {
        currentIdentity = '';
      }
      if (currentIdentity && currentIdentity !== precondition.strictConfigIdentity) {
        return { write: false, result: 'config_selection_changed' };
      }
    }
    // R18：replace 严格目录的写锁内权威复核——对所有 Claude 模型写入生效
    // （含不带 strict precondition 的路径，如 append 渲染的旧卡/其他入口），
    // 在锁内从 fresh entry 推导 probe 上下文并重读当前 settings 名单，堵住
    // 「点击时 append、落盘前翻转为 replace」的绕过。canProbe=false
    // （readIsolation/重定向根不可重建）时不读源 profile；显式网关
    // override 由 helper 禁用 picker。任何异常 fail-open 到既有校验链。
    // R19：Bot 级 customModelsOnly 是更高优先级的独占轴（上方 custom-only
    // 校验已按 entry.customModels 把关），此时不再叠加 settings replace 名单。
    // R22：CLI 切换（spec.kind==='cli'）会保留旧 model，也要按切换后的目标
    // CLI 形态复核，堵住 Codex→Claude 时旧 opus 在 replace 名单外被保留。
    const modelPolicyWrite = spec.configKey === 'model' || spec.kind === 'cli';
    const targetCliId = spec.kind === 'cli' ? nextCliId : currentCliId;
    // R24：cli 写入且解析到选择项时，目标形态以选择项自身字段为准——
    // wrapped→原生切换时选择项 wrapperCli 为 undefined，不得用 entry 旧
    // wrapper 回退（否则校验被跳过，随后写入又删除 wrapper，名单外 model 残留）。
    const targetWrapper = spec.kind === 'cli'
      ? (cliSelection ? cliSelection.wrapperCli : (typeof entry.wrapperCli === 'string' ? entry.wrapperCli : undefined))
      : (typeof entry.wrapperCli === 'string' ? entry.wrapperCli : undefined);
    const targetLaunchMode = spec.kind === 'cli'
      ? (cliSelection ? cliSelection.cliLaunchMode : entry.cliLaunchMode)
      : entry.cliLaunchMode;
    if (modelPolicyWrite && nextModel
      && targetCliId === 'claude-code'
      && entry.customModelsOnly !== true
      && !(typeof targetWrapper === 'string' && targetWrapper.trim())) {
      try {
        const freshKey = selectionKeyForBot(
          targetCliId as BotConfig['cliId'],
          targetWrapper,
          targetLaunchMode as BotConfig['cliLaunchMode'],
        );
        // CLI 切换时 entry 仍是旧形态，用合并后的目标形态视图做 probe 匹配。
        const targetEntry = spec.kind === 'cli'
          ? { ...(entry as BotConfig), cliId: targetCliId as BotConfig['cliId'], wrapperCli: targetWrapper, cliLaunchMode: targetLaunchMode }
          : (entry as BotConfig);
        // 共享 helper 内部完成 probe 上下文/canProbe/显式网关/快照读取边界。
        const freshStrict = freshClaudeStrictModels(targetEntry, freshKey, process.env);
        if (freshStrict && !freshStrict.includes(nextModel)) {
          return { write: false, result: 'config_selection_changed' };
        }
      } catch {
        // 新校验不得成为写入可用性的单点：上下文/快照异常时回退既有链。
      }
    }
    const currentReasoningEffort = isCodexReasoningEffort(entry.reasoningEffort)
      ? entry.reasoningEffort
      : undefined;
    const nextReasoningEffort = spec.configKey === 'reasoningEffort'
      ? effective === null
        ? undefined
        : isCodexReasoningEffort(effective)
          ? effective
          : undefined
      : currentReasoningEffort;
    if (spec.configKey === 'reasoningEffort' && effective !== null
        && (!nextReasoningEffort || !isConfigurableReasoningCliId(nextCliId))) {
      return { write: false, result: 'reasoning_effort_not_supported' };
    }
    // An unrelated field preserves the raw pair, even if config load filters its effort.
    // Linbo local/peer models retain an inherited shared legal level for a later
    // cloud launch; only an illegal inherited level is purged. Explicit writes fail.
    // When switching model/CLI to an Antigravity model that cannot honor the
    // inherited effort, reconcile it instead of rejecting the switch:
    //   - a real model/CLI change clears the inherited effort;
    //   - an unchanged tier/orchestrator pair carrying a verified low/medium/high
    //     level is a restorable legacy preference (the tier id encodes it), so
    //     keep the disk value;
    //   - a permanently illegal level (xhigh/max/ultra on any Antigravity model)
    //     is purged even on an unchanged pair.
    // Explicit reasoningEffort writes still fail closed.
    if (effortPairWrite && nextReasoningEffort && isConfigurableReasoningCliId(nextCliId)
        && !cliModelSupportsReasoningEffort(nextCliId, nextModel, nextReasoningEffort, reasoningCatalog)) {
      if (spec.configKey === 'reasoningEffort') {
        return { write: false, result: 'reasoning_effort_not_supported_by_model' };
      }
      if (nextCliId === 'linbo' && isLinboLocalModel(nextModel)) {
        // A model/CLI write inherits the old preference. Keep a shared legal
        // level dormant on local/peer disk state; purge only an illegal level.
        if (!(LINBO_REASONING_EFFORTS as readonly string[]).includes(nextReasoningEffort)) {
          clearedIncompatibleEffort = true;
        }
      } else if (nextCliId !== 'antigravity') {
        return { write: false, result: 'reasoning_effort_not_supported_by_model' };
      } else {
        // Antigravity model ids are matched case-insensitively by its predicates
        // and pin resolution, so a case-only rewrite (Gemini-X-High -> gemini-x-high)
        // is the same tier and must not be treated as a real switch that drops the
        // restorable legacy effort. Claude etc. keep exact comparison elsewhere.
        const modelChanged = (nextModel ?? undefined)?.toLowerCase() !== currentModel?.toLowerCase();
        const modelOrCliChanged = nextCliId !== currentCliId || modelChanged;
        const effortIsVerifiedAgyLevel = (ANTIGRAVITY_REASONING_EFFORTS as readonly string[]).includes(nextReasoningEffort);
        if (!modelOrCliChanged && effortIsVerifiedAgyLevel) {
          // Preserve the untouched legacy pair on disk; launch resolution filters it.
        } else {
          clearedIncompatibleEffort = true;
        }
      }
    }
    const currentModelBackendVariant = entry.modelBackendVariant === 'standard' || entry.modelBackendVariant === 'max'
      ? entry.modelBackendVariant
      : undefined;
    const nextModelBackendVariant = spec.configKey === 'modelBackendVariant'
      ? effective === 'standard' || effective === 'max' ? effective : undefined
      : currentModelBackendVariant;
    if (spec.configKey === 'modelBackendVariant' && effective !== null
        && (!nextModelBackendVariant || !isBackendVariantCliId(nextCliId))) {
      return { write: false, result: 'model_backend_variant_not_supported' };
    }
    // Validate Remote Runner model options against the deployment model catalog:
    // reject explicitly requested unsupported values, and auto-clear inherited
    // values that became unsupported after switching models.
    if (nextCliId === 'remote-runner') {
      const unsupported = unsupportedRemoteRunnerModelOptions(nextModel, {
        modelBackendVariant: nextModelBackendVariant,
        reasoningEffort: nextReasoningEffort,
      });
      if (spec.configKey === 'modelBackendVariant' && unsupported.modelBackendVariant) {
        return { write: false, result: 'model_backend_variant_not_supported_by_model' };
      }
      if (spec.configKey === 'reasoningEffort' && unsupported.reasoningEffort) {
        return { write: false, result: 'reasoning_effort_not_supported_by_model' };
      }
      clearedRemoteOptions = unsupported;
    }
    const currentServiceTier = isCodexServiceTier(entry.serviceTier)
      ? entry.serviceTier
      : undefined;
    const nextServiceTier = spec.configKey === 'serviceTier'
      ? effective !== null && isCodexServiceTier(effective)
        ? effective
        : undefined
      : currentServiceTier;
    if (spec.configKey === 'serviceTier' && effective !== null
        && (!nextServiceTier || !isCodexServiceTierCliId(nextCliId))) {
      return { write: false, result: 'service_tier_not_supported' };
    }
    const currentQoderPermissionMode = normalizeQoderPermissionMode(entry.qoderPermissionMode);
    const nextQoderPermissionMode = spec.configKey === 'qoderPermissionMode'
      ? (effective === null ? undefined : normalizeQoderPermissionMode(effective))
      : currentQoderPermissionMode;
    const nextDisableCliBypass = spec.configKey === 'disableCliBypass'
      ? effective === true
      : entry.disableCliBypass === true;
    if (spec.configKey === 'qoderPermissionMode' && effective !== null) {
      if (nextCliId !== 'qodercli') {
        return { write: false, result: 'qoder_permission_mode_not_supported' };
      }
      if (!nextQoderPermissionMode) {
        return { write: false, result: 'invalid_enum' };
      }
      if (!isQoderPermissionModeAllowed(nextQoderPermissionMode, nextDisableCliBypass)) {
        return { write: false, result: 'qoder_permission_mode_blocked_by_disable_cli_bypass' };
      }
    }
    // transcript 依赖 CLI 有转写采集通道；没有的 CLI（或当前沙箱下采集不可用）拒绝
    // 写入，而不是落盘后运行时静默回落 send（会让模型以为不用 send 却没人转发）。
    if (spec.configKey === 'replyDelivery' && effective === 'transcript'
        && !supportsTranscriptReplyDeliveryForBot(nextCliId, {
          sandbox: entry.sandbox,
          env: entry.env,
          ...openCodeTranscriptEnvironmentForBot(entry),
        })) {
      return { write: false, result: 'reply_delivery_unsupported' };
    }
    if (cliSelection) {
      committedCliPreviousId = currentCliId;
      const adapterChanged = currentCliId !== cliSelection.cliId;
      entry.cliId = cliSelection.cliId;
      if (cliSelection.wrapperCli) entry.wrapperCli = cliSelection.wrapperCli;
      else delete entry.wrapperCli;
      if (cliSelection.cliLaunchMode) entry.cliLaunchMode = cliSelection.cliLaunchMode;
      else delete entry.cliLaunchMode;
      // A structured runtime asserts one adapter contract. A /config-driven
      // adapter switch must not strand it: codex↔kimi would otherwise reload
      // legally and silently run one family's binary under the other's TUI
      // contract. Clear the descriptor and its equal downgrade shadow using
      // the same rule as setup/dashboard edits.
      dropConfiguredCliRuntime(entry, adapterChanged);
      try {
        validateCliLaunchModeConfig({
          cliId: entry.cliId,
          cliLaunchMode: entry.cliLaunchMode,
          wrapperCli: entry.wrapperCli,
          cliRuntime: entry.cliRuntime,
          cliPathOverride: entry.cliPathOverride,
          sandbox: entry.sandbox,
          readIsolation: entry.readIsolation,
        });
      } catch (e) {
        return { write: false, result: `invalid_cli_launch_mode: ${(e as Error).message}` };
      }
    } else if (spec.configKey === 'steward') {
      // Older daemons reject unknown nested steward fields, but preserve bot-entry siblings.
      delete entry.stewardBoardCard;
      if (effective === null) delete entry.steward;
      else {
        const { boardCard, ...stored } = effective as StewardConfig;
        entry.steward = stored;
        if (boardCard) entry.stewardBoardCard = boardCard;
      }
    } else if (effective === null) {
      // [legacy-thinkingCard] 写/清规范键时同步删旧名（懒迁移）；随 normalizeCotEnabled 移除。
      if (spec.configKey === 'cotEnabled') delete entry.thinkingCard;
      delete entry[spec.configKey];
    } else if (spec.kind === 'boolean') {
      if (spec.configKey === 'cotEnabled') delete entry.thinkingCard; // [legacy-thinkingCard] 懒迁移，同上
      // 只持久化「非默认」的一侧，bots.json 保持干净：默认 OFF 的字段 true 才写、
      // false 删 key；默认 ON（defaultOn）的字段 false 才写、true 删 key。
      if (spec.configKey === 'codexRpcInput' || spec.configKey === 'archiveCodex' || spec.configKey === 'taskProgressInCard' || spec.configKey === 'botToBotSerialInput') {
        entry[spec.configKey] = effective === true;
      } else if (spec.configKey === 'cotEnabled' && entry.adaptiveReplies === true) {
        entry.cotEnabled = effective === true;
      } else if (spec.configKey === 'replyCardRecap') {
        // Explicit ON is meaningful to frozen/future isolated sessions even
        // when the current bot config is ordinary; never collapse it to absent.
        entry.replyCardRecap = effective === true;
      } else if (spec.defaultOn) {
        if (effective === false) entry[spec.configKey] = false;
        else delete entry[spec.configKey];
      } else if (effective === true) entry[spec.configKey] = true;
      else delete entry[spec.configKey];
    } else if (spec.kind === 'json') {
      if (spec.configKey === 'triggerUserAuth') {
        // `tools` is derived from `capabilities`, and `legacyFallback` is only
        // for the background-job key of an unedited config: neither is stored.
        const { legacyFallback: _legacy, ...stored } = effective as TriggerUserAuthConfig;
        if (stored.capabilities) delete (stored as Partial<TriggerUserAuthConfig>).tools;
        entry[spec.configKey] = stored as any;
      } else entry[spec.configKey] = effective as any;
    } else if (spec.configKey === 'qoderPermissionMode') {
      if (nextQoderPermissionMode) entry.qoderPermissionMode = nextQoderPermissionMode;
      else delete entry.qoderPermissionMode;
    } else {
      entry[spec.configKey] = effective;
    }
    if (spec.configKey === 'cliId' && !isConfigurableReasoningCliId(nextCliId)) {
      delete entry.reasoningEffort;
    }
    if (spec.configKey === 'cliId' && !isCodexServiceTierCliId(nextCliId)) {
      delete entry.serviceTier;
    }
    if (spec.configKey === 'cliId' && !isBackendVariantCliId(nextCliId)) {
      delete entry.modelBackendVariant;
    }
    if (clearedRemoteOptions.modelBackendVariant) delete entry.modelBackendVariant;
    if (clearedRemoteOptions.reasoningEffort || clearedIncompatibleEffort) delete entry.reasoningEffort;
    if (effortPairWrite || clearedIncompatibleEffort || clearedRemoteOptions.reasoningEffort) {
      // Publish the reconciled effort to live memory in commit order so
      // switching from a filtered legacy tier model back to an effort-capable
      // base model restores the persisted effort without requiring a restart,
      // and a delayed older write cannot resurrect a cleared value. The disk
      // pair may retain a restorable level that the FINAL model filters (e.g. a
      // tier id encodes it); mirror config load's keep-rule so memory never
      // carries a level the launch resolver would omit.
      const rawCommittedEffort = isConfigurableReasoningCliId(nextCliId) && isCodexReasoningEffort(entry.reasoningEffort)
        ? entry.reasoningEffort
        : undefined;
      committedReasoningEffort = rawCommittedEffort
        && cliModelMayKeepReasoningEffort(nextCliId, nextModel, rawCommittedEffort, reasoningCatalog)
        ? rawCommittedEffort
        : undefined;
      syncReasoningEffortMemory = true;
    }
    if (spec.configKey === 'model') {
      committedModel = typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : undefined;
      syncModelMemory = true;
    }
    if (clearedRemoteOptions.modelBackendVariant || spec.configKey === 'modelBackendVariant') {
      committedModelBackendVariant = entry.modelBackendVariant ?? undefined;
      syncModelBackendVariantMemory = true;
    }
    // Legacy /botconfig env / envUnset writes share the retained layer budget.
    // Private pane-launch files removed the old deterministic tmux failure, but
    // keep shrinking (including clear) allowed so an already-oversized legacy
    // layer can always be cleaned up.
    if (prevEnvLayer && !envLayerWithinBudget(prevEnvLayer, botEnvLayer(entry))) {
      return { write: false, result: 'layer_too_large' };
    }
    if (isClosedCardPrivacy) {
      committedClosedCardPrivacy = {
        hideClosedCardWorkingDir: entry.hideClosedCardWorkingDir === true,
        hideClosedCardResumeCommand: entry.hideClosedCardResumeCommand === true,
      };
    }
    // Unified Qoder reconciliation for EVERY committed write (not just cliId):
    // honor CLI scope (non-qoder drops the field like the loader), fail closed
    // present-invalid values to `default`, and apply the bypass ceiling. This
    // keeps disk canonical even when an unrelated write observes a stale
    // out-of-process residual, so onCommitted publishes a safe memory value.
    if (nextCliId !== 'qodercli') {
      delete entry.qoderPermissionMode;
    } else {
      const qoderReconcile = reconcilePersistedQoderPermissionMode(
        entry.qoderPermissionMode,
        entry.disableCliBypass === true,
      );
      if (qoderReconcile.kind === 'mode') entry.qoderPermissionMode = qoderReconcile.mode;
      else delete entry.qoderPermissionMode;
    }
    // Capture the exact committed qoder value (canonical or absent) for ordered
    // memory publication in onCommitted.
    committedQoderPermissionMode = normalizeQoderPermissionMode(entry.qoderPermissionMode);
    committedDisableCliBypass = entry.disableCliBypass === true;
    qoderMemoryPublish = true;
    if (spec.configKey === 'topicStartConfirm') {
      committedTopicStartConfirm = entry.topicStartConfirm === true ? true : undefined;
    }
    if (updatesDisplay) {
      committedDisplay = { replyCardMode: entry.replyCardMode, cotEnabled: resolveCotConfig(entry) };
    }
    if (spec.configKey === 'silentTurnReceipt') {
      committedSilentTurnReceipt = entry.silentTurnReceipt === false ? false : undefined;
    }
    if (spec.configKey === 'silentTurnRecheck') {
      committedSilentTurnRecheck = entry.silentTurnRecheck === true ? true : undefined;
    }
    return { write: true, result: null };
  }, {
    onCommitted: () => {
      if (committedDisplay) Object.assign(getBot(larkAppId).config, committedDisplay);
      if (spec.configKey === 'env' || spec.configKey === 'envUnset') {
        const current = getBot(larkAppId).config;
        if (spec.configKey === 'env') current.env = (effective ?? undefined) as Record<string, string> | undefined;
        else current.envUnset = (effective ?? undefined) as string[] | undefined;
      }
      if (cliSelection) {
        // Publish the complete committed selection to the CURRENT registry
        // object. A reload may have replaced the caller's captured bot, and a
        // later post-rename failure must not leave the new cliId with the old
        // adapter's runtime/path shadow.
        const currentConfig = getBot(larkAppId).config;
        const adapterChanged = committedCliPreviousId !== cliSelection.cliId;
        currentConfig.cliId = cliSelection.cliId;
        currentConfig.wrapperCli = cliSelection.wrapperCli;
        currentConfig.cliLaunchMode = cliSelection.cliLaunchMode;
        dropConfiguredCliRuntime(currentConfig, adapterChanged);
        if (!isConfigurableReasoningCliId(cliSelection.cliId)) currentConfig.reasoningEffort = undefined;
        if (!isCodexServiceTierCliId(cliSelection.cliId)) currentConfig.serviceTier = undefined;
        if (!isBackendVariantCliId(cliSelection.cliId)) currentConfig.modelBackendVariant = undefined;
        if (clearedRemoteOptions.modelBackendVariant) currentConfig.modelBackendVariant = undefined;
        if (clearedRemoteOptions.reasoningEffort || clearedIncompatibleEffort) currentConfig.reasoningEffort = undefined;
      }
      if (syncReasoningEffortMemory) {
        getBot(larkAppId).config.reasoningEffort = committedReasoningEffort;
      }
      if (syncModelMemory) {
        getBot(larkAppId).config.model = committedModel;
      }
      if (syncModelBackendVariantMemory) {
        getBot(larkAppId).config.modelBackendVariant = committedModelBackendVariant;
      }
      if (qoderMemoryPublish) {
        const committedBot = getBot(larkAppId);
        committedBot.config.qoderPermissionMode = committedQoderPermissionMode;
        // Also publish the authoritative ceiling so a cross-process bypass edit
        // is reflected in memory even when this write was unrelated (model).
        committedBot.config.disableCliBypass = committedDisableCliBypass;
      }
      if (isClosedCardPrivacy) {
        const currentBot = getBot(larkAppId);
        currentBot.config.hideClosedCardWorkingDir = committedClosedCardPrivacy!.hideClosedCardWorkingDir || undefined;
        currentBot.config.hideClosedCardResumeCommand = committedClosedCardPrivacy!.hideClosedCardResumeCommand || undefined;
      }
      if (spec.configKey === 'topicStartConfirm') {
        // Publish the committed value in lock/commit order so a delayed older
        // write cannot resurrect a value a newer write already changed.
        getBot(larkAppId).config.topicStartConfirm = committedTopicStartConfirm;
      }
      if (spec.configKey === 'silentTurnReceipt') {
        // Shared with the Dashboard card-prefs entry: publish the actual
        // committed value in commit order, never from the request after unlock.
        getBot(larkAppId).config.silentTurnReceipt = committedSilentTurnReceipt;
      }
      if (spec.configKey === 'silentTurnRecheck') {
        // Same cross-entry overlap with Dashboard card-prefs; commit order only.
        getBot(larkAppId).config.silentTurnRecheck = committedSilentTurnRecheck;
      }
      if (spec.configKey === 'autoApprovePermissionRequests') {
        // A losing card/Desktop rollback may only precede this explicit write,
        // never overwrite it. Advance the shared epoch before releasing the lock.
        bumpPermissionAutoApproveEpoch(larkAppId);
      }
    },
  });
  if (!r.ok) return { ok: false, reason: r.reason };
  if (r.result) return { ok: false, reason: r.result };

  // 同步内存 config（与 oncall/grant-prefs store 一致，路由/spawn 不重启即生效）。
  if (isClosedCardPrivacy || updatesDisplay) {
    // Published inside the write lock. A delayed older request must not
    // overwrite a newer committed privacy choice after unlocking.
  } else if (cliSelection) {
    // Complete selection and dependent cleanup were published onCommitted to
    // the current registry object; never repeat them on a captured stale bot.
  } else if (spec.configKey === 'env' || spec.configKey === 'envUnset') {
    // Published to the current registry object in onCommitted, in commit order.
    // A delayed older call must not assign its captured value after unlocking.
  } else if (spec.configKey === 'topicStartConfirm') {
    // Published to the current registry object in onCommitted, in commit order.
    // A delayed older call must not assign its captured value after unlocking.
  } else if (spec.configKey === 'silentTurnReceipt') {
    // Published in onCommitted in lock/commit order (cross-entry overlap with
    // card-prefs); a post-lock assignment here could overwrite a newer commit.
  } else if (spec.configKey === 'silentTurnRecheck') {
    // Published in onCommitted in lock/commit order (same Dashboard overlap).
  } else if (effective === null && spec.configKey !== 'qoderPermissionMode'
      && spec.configKey !== 'reasoningEffort' && spec.configKey !== 'model'
      && spec.configKey !== 'modelBackendVariant') {
    // qoderPermissionMode / reasoningEffort / model / modelBackendVariant memory
    // is published in commit order via onCommitted. A delayed older write must
    // not resurrect a value a newer concurrent commit already changed.
    (bot.config as any)[spec.configKey] = undefined;
  } else if (spec.kind === 'boolean') {
    if (spec.configKey === 'replyCardRecap') {
      bot.config.replyCardRecap = effective === true;
    } else {
      (bot.config as any)[spec.configKey] = spec.configKey === 'codexRpcInput' || spec.configKey === 'archiveCodex' || spec.configKey === 'taskProgressInCard' || spec.configKey === 'botToBotSerialInput'
        ? effective === true : spec.defaultOn
        ? (effective === false ? false : undefined)
        : (effective || undefined);
    }
  } else if (spec.kind === 'json') {
    (bot.config as any)[spec.configKey] = effective;
  } else if (spec.configKey === 'qoderPermissionMode') {
    // Memory is published in commit order via onCommitted (see above); assigning
    // here post-lock could apply an older call after a newer concurrent commit.
  } else if (spec.configKey === 'reasoningEffort') {
    // The reconciled effort is published in commit order via onCommitted
    // (committedReasoningEffort); a post-lock assignment here could let a stale
    // older write overwrite a newer model-switch cleanup after the lock releases.
  } else if (spec.configKey === 'model') {
    // The committed model is published in commit order via onCommitted
    // (committedModel); a delayed older model write must not clobber a newer
    // base/tier switch in live memory after the lock releases.
  } else if (spec.configKey === 'modelBackendVariant') {
    // The committed backend variant is likewise published only via onCommitted
    // (committedModelBackendVariant); a post-lock enum/null assignment here
    // could invert a newer value/clear commit (TraeX/remote-runner interleaving).
  } else {
    (bot.config as any)[spec.configKey] = effective;
  }
  // Model/effort/backend-variant reconciliation clears are all published in
  // onCommitted against the CURRENT registry object in commit order; do not
  // repeat them here on the captured bot, where a delayed continuation could
  // overwrite a newer commit (reverse-interleave regression).
  const cleared = formatClearedRemoteRunnerOptions(clearedRemoteOptions) ? clearedRemoteOptions : undefined;
  const newText = spec.kind === 'cli'
    ? cliSelection ? selectionKeyForBot(cliSelection.cliId, cliSelection.wrapperCli, cliSelection.cliLaunchMode) : oldText
    : formatFieldValue(spec, isClosedCardPrivacy ? effective : (bot.config as any)[spec.configKey], bot.config);
  if (spec.configKey === 'feedback') {
    try {
      const path = sendCredFilePath(config.session.dataDir, larkAppId);
      if (existsSync(path)) {
        updateSendCredFile(path, cred => {
          if (effective === null || (effective as any)?.enabled !== true) delete cred.feedback;
          else cred.feedback = effective;
          return cred;
        }, sendCredUpdateLockTarget(config.session.dataDir, path));
      }
    } catch (error) {
      logger.warn(`[config:${larkAppId}] failed to refresh sandbox feedback policy: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (spec.configKey === 'steward' || spec.configKey === 'cliId' || spec.configKey === 'cliConfigDir') {
    syncStewardBoardSyncHooks(() => loadBotConfigsCached({ strictRead: true }));
  }
  if (spec.configKey === 'ownerGroupFollow') {
    try { notifyOwnerGroupFollowChanged(larkAppId); } catch { logger.warn('[owner-group-follow] config reconciliation failed'); }
  }
  if (spec.configKey === 'displayName') {
    try { displayNameRefresher?.(); } catch { /* best effort */ }
  }
  if (spec.configKey === 'openApiBaseUrl') {
    try { refreshBotOpenApiTransport(larkAppId); }
    catch (error) { logger.warn(`[config:${larkAppId}] OpenAPI 热切将在下个周期重试: ${error instanceof Error ? error.message : String(error)}`); }
  }
  if (spec.configKey === 'assistantMode' && bot.config.assistantMode === true) {
    try { assistantModeEnabledHook?.(larkAppId); } catch { /* best effort */ }
  }
  if (spec.configKey === 'pinStreamingCard' && previousPinStreamingCard !== undefined) {
    const nextPinStreamingCard = bot.config.pinStreamingCard === true;
    if (previousPinStreamingCard !== nextPinStreamingCard) {
      notifyPinStreamingCardChanged(larkAppId, nextPinStreamingCard);
    }
  }
  // /config, /botconfig and the config-card boolean toggles all land here.
  // Keep workers on the same live value as the daemon's absorbed_reply gate.
  if (spec.configKey === 'followUpReply') notifyFollowUpReplyChanged(larkAppId, bot.config.followUpReply === true);
  if (spec.configKey === 'foldBackgroundUpdates') {
    notifyFoldBackgroundUpdatesChanged(larkAppId, bot.config.foldBackgroundUpdates !== false);
  }
  if (spec.configKey === 'streamingCardAutoTitle') {
    notifyStreamingCardAutoTitleChanged(larkAppId, bot.config.streamingCardAutoTitle === true);
  }
  logger.info(`[config:${larkAppId}] set ${spec.key}: ${oldText} -> ${newText}${cleared ? ` (cleared unsupported ${formatClearedRemoteRunnerOptions(cleared, ', ')})` : ''}`);
  return { ok: true, oldText, newText, effect: spec.effect, ...(cleared ? { cleared } : {}) };
}

export type SetFeedbackPolicyResult = { ok: true } | { ok: false; reason: string };

export async function setBotFeedbackPolicy(larkAppId: string, policy: FeedbackPolicyLayer | null): Promise<SetFeedbackPolicyResult> {
  let normalized: FeedbackPolicyLayer | undefined;
  try { normalized = policy === null ? undefined : normalizeFeedbackPolicyLayer(policy); }
  catch { return { ok: false, reason: 'invalid_policy' }; }
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const r = await rmwBotEntry<null>(larkAppId, entry => {
    if (normalized === undefined) delete entry.feedback;
    else entry.feedback = normalized;
    return { write: true, result: null };
  });
  if (!r.ok) return { ok: false, reason: r.reason };
  bot.config.feedback = normalized;
  return { ok: true };
}

export async function setChatFeedbackPolicy(larkAppId: string, chatId: string, policy: FeedbackPolicyLayer | null): Promise<SetFeedbackPolicyResult> {
  let normalized: FeedbackPolicyLayer | undefined;
  try { normalized = policy === null ? undefined : normalizeFeedbackPolicyLayer(policy); }
  catch { return { ok: false, reason: 'invalid_policy' }; }
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const r = await rmwBotEntry<null>(larkAppId, entry => {
    const current: Record<string, FeedbackPolicyLayer> = entry.chatFeedbackPolicies && typeof entry.chatFeedbackPolicies === 'object' && !Array.isArray(entry.chatFeedbackPolicies)
      ? { ...entry.chatFeedbackPolicies } : {};
    if (normalized === undefined) delete current[chatId];
    else current[chatId] = normalized;
    if (Object.keys(current).length === 0) delete entry.chatFeedbackPolicies;
    else entry.chatFeedbackPolicies = current;
    return { write: true, result: null };
  });
  if (!r.ok) return { ok: false, reason: r.reason };
  const current = { ...(bot.config.chatFeedbackPolicies ?? {}) };
  if (normalized === undefined) delete current[chatId];
  else current[chatId] = normalized;
  bot.config.chatFeedbackPolicies = Object.keys(current).length ? current : undefined;
  return { ok: true };
}

export type SetAllowedUsersResult =
  | {
    ok: true;
    raw: string[];
    resolved: string[];
    /**
     * resolver 本次逐条判为 definitive（41050 不可见 / 41012 / code-0 无 user 等）而
     * 丢弃的 on_ 条目：照常落盘（不会锁死谁），但需提示调用方。取自与热更新同一次
     * resolve 的 entryStatus，保证告警与实际生效名单一致。
     */
    unresolvedUnionIds?: string[];
    /**
     * resolver 本次判为 definitive 而丢弃的邮箱 / 手机号条目（账号不存在或对本
     * 应用不可见；非瞬态，不会自动重试）。同样照常落盘（可能只是临时不可见，
     * 且 self-lockout 防护已保证发起人仍在名单内），由调用方在 /botconfig 回复里
     * 提示，而不是让条目静默消失。on_ 走 {@link unresolvedUnionIds}，不重复列。
     */
    unresolvedEmailsAndMobiles?: string[];
  }
  | { ok: false; reason: 'unusable_owner_entries'; entries: string[] }
  | { ok: false; reason: 'bot_not_registered' | 'bot_not_in_config' | 'self_lockout' | 'empty_resolved' | string };

/**
 * 改 allowedUsers（管理员名单）。这是动信任根的敏感操作，与普通字段分开：
 *   0. **owner 身份边界**（见 CLAUDE.md「飞书 owner 身份边界」与 setup/owner-identity.ts）：
 *      ou_ 是 app-scoped，resolver 对它字面透传——另一个应用的 ou_（典型如 managed
 *      Agent 把 source app 的 BOTMUX_OWNER_OPEN_ID 抄过来）会被原样写进名单却永远
 *      匹配不上任何发送者。写入前用**本 bot 凭证**对 ou_ 条目过 detectUnusableOwnerEntries：
 *      - 被目标应用确定性判为不可用 → 拒绝写入（unusable_owner_entries + entries）；
 *      - 网络/scope/无 secret 等 inconclusive → 不拒绝，fail-closed 仍由 resolver 的
 *        瞬态路径（缓存兜底 + 后台重试）负责。
 *      on_ 不在这里硬拒：resolver 会丢弃解析不了的 on_，不会锁死谁（同租户但本应用
 *      通讯录不可见的合法协作者也走这里）；被 resolver 判 definitive 丢弃的 on_ 以
 *      unresolvedUnionIds 带回提示（见下方第 4 步之后）。
 *      发起人自己的 open_id 是本应用事件里观察到的，天然属于本应用，不再探测。
 *   1. 用 bot 凭证把邮箱/on_ 解析成 open_id（与启动期同一路径）。
 *   2. **防自锁**：解析后名单必须仍含发起人的 open_id，否则拒绝——避免把自己踢出管理员。
 *   3. 解析后非空才写。
 *   4. 落盘原始条目（邮箱/on_/ou_，与 setup 一致），并同步内存 resolvedAllowedUsers /
 *      rawAllowedUserResolution（与 daemon 启动期赋值同口径），无需重启。
 *
 * confirm 二次确认由调用方（command-handler）处理，本函数只做校验 + 落盘。
 */
export async function setBotAllowedUsers(
  larkAppId: string,
  rawEntries: string[],
  senderOpenId: string | undefined,
): Promise<SetAllowedUsersResult> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }

  const openIdEntries = [...new Set(rawEntries.filter(e => e.startsWith('ou_') && e !== senderOpenId))];
  if (openIdEntries.length > 0) {
    const unusableOpenIds = await detectUnusableOwnerEntries(
      larkAppId, bot.config.larkAppSecret, bot.config.brand ?? 'feishu', openIdEntries, {
        openApiBaseUrl: bot.config.openApiBaseUrl,
        clientAssertion: bot.config.clientAssertion,
        larkTransport: bot.config.larkTransport,
      },
    );
    if (unusableOpenIds.length > 0) {
      logger.warn(`[config:${larkAppId}] allowedUsers set rejected: open_id(s) unusable by this app: ${unusableOpenIds.join(', ')}`);
      return { ok: false, reason: 'unusable_owner_entries', entries: unusableOpenIds };
    }
  }

  const { resolved, map, entryStatus, definitiveMisses } = await resolveAllowedUsersWithMap(larkAppId, rawEntries);
  if (resolved.length === 0) return { ok: false, reason: 'empty_resolved' };
  if (senderOpenId && !resolved.includes(senderOpenId)) return { ok: false, reason: 'self_lockout' };

  const r = await rmwBotEntry<null>(larkAppId, (entry) => {
    entry.allowedUsers = rawEntries;
    return { write: true, result: null };
  });
  if (!r.ok) return { ok: false, reason: r.reason };

  bot.config.allowedUsers = rawEntries;
  bot.resolvedAllowedUsers = resolved;
  bot.rawAllowedUserResolution = map;
  // Keep the last-known-good sidecar + dashboard descriptor in lockstep with the
  // live allowlist. Without this, a hot `set allowedUsers` (e.g. owner switches
  // from email to on_ while contact API is healthy) leaves the new raw key out
  // of the cache; the next clean restart during an API blip would then resolve
  // empty and fail-closed lock the owner out — the exact bug this feature fixes.
  // retainKeys prunes stale keys (old email/union no longer configured);
  // deleteEntries drops entries that resolved DEFINITIVELY-gone in THIS set (e.g.
  // a removed co-owner) so a later transient restart can't revive them from cache.
  const definitiveEntries: string[] = [];
  let anyTransient = false;
  for (const [entry, status] of entryStatus.entries()) {
    if (status === 'definitive') definitiveEntries.push(entry);
    else if (status === 'transient') anyTransient = true;
  }
  const unresolvedUnionIds = definitiveEntries.filter(e => e.startsWith('on_'));
  // 邮箱/手机号的确定性 miss：resolver 已逐条打 WARN，这里只把条目带回给调用方
  // 在 /botconfig 回复里提示。优先用 resolver 返回的 definitiveMisses（与本次
  // 热更新同一次解析）；部分 mock / 旧调用方没返回时从 entryStatus 兜底推导。
  // on_ 已在 unresolvedUnionIds 里，ou_ 恒为 resolved，都不在此列。
  // 用户可见提示按条目去重（同一条邮箱/手机号在命令里写多次只提示一次），
  // 与走 Map 天然去重的 unresolvedUnionIds 口径一致。
  const misses = definitiveMisses ?? definitiveEntries;
  const unresolvedEmailsAndMobiles = [...new Set(misses.filter(e => !e.startsWith('on_') && !e.startsWith('ou_')))];
  writeAllowedUsersResolveCache(config.session.dataDir, larkAppId, {
    map,
    // sidecar 同时承载 blockedUsers 的缓存：retainKeys 取并集，不得剪掉黑名单条目。
    retainKeys: [...new Set([...rawEntries, ...(bot.config.blockedUsers ?? [])])],
    deleteEntries: definitiveEntries,
  });
  republishResolvedAllowedUsersDescriptor(larkAppId, resolved);
  // Partial-transient set: the owner (senderOpenId) resolved (self_lockout guard
  // above guarantees it), but some OTHER entry transient-failed. Schedule the
  // same background heal the startup path uses so that entry recovers when the
  // contact API does, instead of silently staying dropped until the next restart.
  if (anyTransient) scheduleAllowedUsersResolveRetryFromMutation(larkAppId);
  logger.info(`[config:${larkAppId}] allowedUsers updated: ${rawEntries.length} entries, ${resolved.length} resolved`);
  if (unresolvedEmailsAndMobiles.length > 0) {
    logger.warn(`[config:${larkAppId}] allowedUsers set: email/mobile entr${unresolvedEmailsAndMobiles.length === 1 ? 'y' : 'ies'} `
      + `definitively unresolved (kept, not effective, no retry): ${unresolvedEmailsAndMobiles.join(', ')}`);
  }
  if (unresolvedUnionIds.length > 0) {
    logger.warn(`[config:${larkAppId}] allowedUsers set: union_id(s) not resolvable by this app (kept, not effective): ${unresolvedUnionIds.join(', ')}`);
  }
  if (unresolvedUnionIds.length > 0 || unresolvedEmailsAndMobiles.length > 0) {
    return { ok: true, raw: rawEntries, resolved, unresolvedUnionIds: unresolvedUnionIds.length ? unresolvedUnionIds : undefined, unresolvedEmailsAndMobiles: unresolvedEmailsAndMobiles.length ? unresolvedEmailsAndMobiles : undefined };
  }
  return { ok: true, raw: rawEntries, resolved };
}

export type SetBlockedUsersResult =
  | { ok: true; raw: string[]; resolved: string[] }
  | { ok: false; reason: 'bot_not_registered' | 'empty_resolved' | 'cannot_block_admin' | string; conflicting?: string[] };

/**
 * 改 blockedUsers（黑名单，P1c）。与 {@link setBotAllowedUsers} 同构、语义相反，
 * 是 talk/operate 判定上一条**纯增量否决腿**（见 evaluateTalk）：
 *   1. 空数组 = 清除：删 bots.json 的 blockedUsers、内存 resolvedBlockedUsers=[],
 *      直接返回 ok（无需解析）。
 *   2. 非空：复用 allowedUsers 同一解析器 + 同一 sidecar 把邮箱/on_/ou_ 换成本
 *      app open_id；解析结果为空 → empty_resolved。
 *   3. 不可拉黑守卫（命中即拒绝且**绝不落盘**）：解析结果与当前
 *      resolvedAllowedUsers 有交集，或包含 getOwnerOpenId —— owner/管理员被误拉黑
 *      会被静默锁死，写入口必须挡住（运行时判定里 allowedUser 腿仍优先于否决腿，
 *      属于双保险）。
 *   4. rmwBotEntry 落盘原始条目，同步内存 config.blockedUsers /
 *      resolvedBlockedUsers；sidecar 的 retainKeys 取 allowedUsers ∪ blockedUsers
 *      原始条目并集——同一个缓存文件，任一侧写回都不得 prune 另一侧的条目。
 * 黑名单不进 dashboard descriptor，故不调 republishResolvedAllowedUsersDescriptor。
 */
export async function setBotBlockedUsers(
  larkAppId: string,
  rawEntries: string[],
): Promise<SetBlockedUsersResult> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }

  // 空数组 = 清除黑名单。
  if (rawEntries.length === 0) {
    const r = await rmwBotEntry<null>(larkAppId, (entry) => {
      delete entry.blockedUsers;
      return { write: true, result: null };
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    bot.config.blockedUsers = undefined;
    bot.resolvedBlockedUsers = [];
    logger.info(`[config:${larkAppId}] blockedUsers cleared`);
    return { ok: true, raw: [], resolved: [] };
  }

  const { resolved, map, entryStatus } = await resolveAllowedUsersWithMap(larkAppId, rawEntries);
  if (resolved.length === 0) return { ok: false, reason: 'empty_resolved' };

  // 守卫：当前管理员（resolvedAllowedUsers）与 owner 绝不可被拉黑。
  const conflicting = new Set<string>();
  for (const ou of resolved) {
    if (bot.resolvedAllowedUsers.includes(ou)) conflicting.add(ou);
  }
  const ownerOpenId = getOwnerOpenId(larkAppId);
  if (ownerOpenId && resolved.includes(ownerOpenId)) conflicting.add(ownerOpenId);
  if (conflicting.size > 0) {
    return { ok: false, reason: 'cannot_block_admin', conflicting: [...conflicting] };
  }

  const r = await rmwBotEntry<null>(larkAppId, (entry) => {
    entry.blockedUsers = rawEntries;
    return { write: true, result: null };
  });
  if (!r.ok) return { ok: false, reason: r.reason };

  bot.config.blockedUsers = rawEntries;
  bot.resolvedBlockedUsers = resolved;
  // 与 setBotAllowedUsers 同款写穿：两侧共用同一 sidecar，retainKeys 必须并集，
  // 黑名单写回不能把 allowed 条目（可能正靠缓存度过 contact API 降级）剪掉。
  const definitiveEntries: string[] = [];
  for (const [entry, status] of entryStatus.entries()) {
    if (status === 'definitive') definitiveEntries.push(entry);
  }
  writeAllowedUsersResolveCache(config.session.dataDir, larkAppId, {
    map,
    retainKeys: [...new Set([...(bot.config.allowedUsers ?? []), ...rawEntries])],
    deleteEntries: definitiveEntries,
  });
  logger.info(`[config:${larkAppId}] blockedUsers updated: ${rawEntries.length} entries, ${resolved.length} resolved`);
  return { ok: true, raw: rawEntries, resolved };
}

/**
 * 按 open_id 定向解除黑名单（成员面板单行「解除」专用）。调用方只持有点行
 * 的 ou_，而 raw 条目可能以邮箱 / on_ / 手机形态写入——只按 ou_ 直值过滤
 * 会把这些条目留下、接口却回报成功（评审指出的假成功）。
 *
 * 对剩余非 ou_ 条目复用同一解析器（降级时再查同一 sidecar 缓存）反查
 * raw→ou_ 映射：证据表明映射到目标 open_id 的 raw 条目一并剔除；解析不出
 * （definitive miss，或 transient 且缓存也没有）的条目**原样保留，绝不在证
 * 据不足时多删**。ou_ 直值直接出列。无命中为幂等 no-op。
 *
 * 落盘不回退到 {@link setBotBlockedUsers}：全量重解析会在列表里混有
 * 历史 definitive-miss 条目时返回 empty_resolved，而本次定向解除已有
 * 映射证据成立——不能让无关脏条目挡住本次解除。
 */
export async function removeBlockedUsers(
  larkAppId: string,
  openIds: string[],
): Promise<SetBlockedUsersResult> {
  let bot;
  try { bot = getBot(larkAppId); } catch { return { ok: false, reason: 'bot_not_registered' }; }
  const targets = new Set(openIds.filter(id => typeof id === 'string' && id.startsWith('ou_')));
  const raw = bot.config.blockedUsers ?? [];
  if (targets.size === 0 || raw.length === 0) {
    return { ok: true, raw, resolved: bot.resolvedBlockedUsers ?? [] };
  }
  // ou_ 直值直接出列；邮箱 / on_ / 手机条目等映射证据。
  const pending = raw.filter(entry => !targets.has(entry));
  const unresolved = pending.filter(entry => !entry.startsWith('ou_'));
  let mapping = new Map<string, string>();
  if (unresolved.length > 0) {
    const result = await resolveAllowedUsersWithMap(larkAppId, unresolved);
    mapping = result.map;
    if (result.errored) {
      // contact API 降级时复用写入路径一直维护的 sidecar，避免解除在故障期
      // 静默 no-op；缓存也没有的条目按证据不足保留。
      const cached = readAllowedUsersResolveCache(config.session.dataDir, larkAppId);
      for (const entry of unresolved) {
        if (!mapping.has(entry) && cached[entry]) mapping.set(entry, cached[entry]);
      }
    }
  }
  const kept = pending.filter(entry => {
    if (entry.startsWith('ou_')) return true;
    const resolvedId = mapping.get(entry);
    // 只有被证明解析到目标 open_id 的条目才剔除；其余一律保留。
    return resolvedId === undefined || !targets.has(resolvedId);
  });
  if (kept.length === raw.length) {
    return { ok: true, raw, resolved: bot.resolvedBlockedUsers ?? [] };
  }
  if (kept.length === 0) return setBotBlockedUsers(larkAppId, []);
  const w = await rmwBotEntry<null>(larkAppId, (entry) => {
    entry.blockedUsers = kept;
    return { write: true, result: null };
  });
  if (!w.ok) return { ok: false, reason: w.reason };
  bot.config.blockedUsers = kept;
  // 被剔除的 email/on_ 条目的 ou_ 必在 targets 内（映射命中才剔除），故从
  // resolved 减去 targets 恰好覆盖直值与别名两种形态。
  const nextResolved = (bot.resolvedBlockedUsers ?? []).filter(ou => !targets.has(ou));
  bot.resolvedBlockedUsers = nextResolved;
  logger.info(`[config:${larkAppId}] blockedUsers unblocked: ${raw.length - kept.length} entries`);
  return { ok: true, raw: kept, resolved: nextResolved };
}

export type CoerceResult =
  | { ok: true; value: unknown }
  // A few reasons carry detail (e.g. which keys were rejected), so this is a
  // union of literals plus those prefixed forms rather than a closed literal set.
  | { ok: false; reason: 'invalid_bool' | 'invalid_enum' | 'invalid_cli' | 'invalid_dir' | 'invalid_number' | 'invalid_json' | 'invalid_env' | 'reserved_env' | 'empty' | 'too_long' | `invalid_mojo_config: ${string}` | `invalid_herdr_config: ${string}` | `invalid_remote_runner_config: ${string}` | `invalid_trigger_user_auth: ${string}` | `invalid_external_actor_authorization: ${string}` | `invalid_no_progress_notify: ${string}` | `invalid_execution_concurrency: ${string}` | `invalid_prompt_cache: ${string}` | `invalid_bot_loop_breaker: ${string}` | `invalid_group_chat_policy: ${string}` | `invalid_provider_recovery: ${string}` | `invalid_idle_auto_compact: ${string}` | `invalid_auto_compact: ${string}` | `invalid_steward: ${string}` | `invalid_task_routing: ${string}` | `invalid_super_agent: ${string}` | `invalid_feedback_presentation: ${string}` | `invalid_streaming_card_command_buttons: ${string}` | 'invalid_claude_advisor_button_model' | 'invalid_reply_footer_template' | 'invalid_open_api_base_url' | 'invalid_idle_spin_suspend' };

/** herdr 块全部可写字段；与 normalizeHerdrBackendConfig 接受的键必须一致（有 parity 测试）。 */
export const HERDR_FIELD_NAMES = ['sessionName', 'placement', 'workspace', 'tab', 'splitDirection', 'chatTypes'] as const;

/**
 * Dashboard / `/config` 写 herdr 块的严格门。落值复用与 bots.json 解析同一个
 * {@link normalizeHerdrBackendConfig}（trim、剔除空值、全空 → undefined），但非法
 * 输入显式报错而不是静默剔除（与 mojo 同形）：一个拼错的 placement 若被默默丢掉，
 * 用户会得到「保存成功但没生效」的配置。空对象 / 全空字段归一为 null（清除整份
 * 覆盖块，回落到默认 botmux 宿主与 workspace 放置）。
 */
export function coerceHerdrBackendConfigInput(parsed: unknown): CoerceResult {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'invalid_herdr_config: herdr 配置必须是 JSON 对象' };
  }
  const r = parsed as Record<string, unknown>;
  const known = new Set<string>(HERDR_FIELD_NAMES);
  const errors: string[] = [];
  for (const key of Object.keys(r)) {
    if (!known.has(key)) errors.push(`herdr.${key} 不是可识别字段`);
  }
  for (const key of ['sessionName', 'workspace', 'tab'] as const) {
    const v = r[key];
    if (v !== undefined && typeof v !== 'string') errors.push(`herdr.${key} 必须是字符串`);
  }
  if (r.placement !== undefined && r.placement !== 'workspace' && r.placement !== 'tab' && r.placement !== 'split') {
    errors.push('herdr.placement 必须是 workspace、tab 或 split');
  }
  if (r.splitDirection !== undefined && r.splitDirection !== 'right' && r.splitDirection !== 'down') {
    errors.push('herdr.splitDirection 必须是 right 或 down');
  }
  if (r.chatTypes !== undefined) {
    // 元素必须合法；重复值与 bots.json/env 门一致，交由 normalizer 去重，不报错。
    if (!Array.isArray(r.chatTypes) || r.chatTypes.some(t => t !== 'group' && t !== 'p2p')) {
      errors.push('herdr.chatTypes 必须是仅含 group、p2p 的字符串数组');
    }
  }
  if (errors.length > 0) return { ok: false, reason: `invalid_herdr_config: ${errors.join('；')}` };
  return { ok: true, value: normalizeHerdrBackendConfig(parsed) ?? null };
}

/**
 * 激活门（两个写入门共用：Dashboard PUT 与 IM `/config set`）：形状合法之后，
 * 必须在与全局 BOTMUX_HERDR_* 叠加后仍含 sessionName 或 placement，worker 才会
 * 采纳这份配置；否则它会「保存成功但零效果」。env 已提供放置方式时，bot 块只
 * 覆盖 tab 等子字段是合法叠加，照常放行。bots.json 启动解析走
 * normalizeHerdrBackendConfig，不经此门（宽松语义保持不变）。
 */
export function assertHerdrConfigActivates(value: unknown): string | null {
  const effective = resolveHerdrBackendConfig(config.daemon.herdr,
    (value ?? undefined) as import('../adapters/backend/types.js').HerdrBackendConfig | undefined);
  return effective
    ? null
    : 'invalid_herdr_config: 需至少设置「宿主会话名」或「放置方式」，单独填写目标工作区 / 目标 Tab / 分屏方向 / 生效聊天类型不会生效（若已用 BOTMUX_HERDR_SESSION_NAME / BOTMUX_HERDR_PLACEMENT 全局设置，则可只覆盖其余字段）';
}

const isConfigNumberInRange = (spec: ConfigFieldSpec, value: number): boolean => (
  Number.isInteger(value)
    && value >= (spec.min ?? 1)
    && (spec.max === undefined || value <= spec.max)
);

/**
 * 把一个**原始**字段值（来自卡片下拉/输入或别处）按字段 kind 解析校验成可落盘的
 * string|boolean。dir 在此做存在性检查（无 locale，返回结构化 reason，调用方再本地化）。
 * allowedUsers 不走这里（异步，见 {@link setBotAllowedUsers}）。
 */
export function coerceConfigValue(spec: ConfigFieldSpec, raw: unknown): CoerceResult {
  if (spec.kind === 'boolean') {
    if (typeof raw === 'boolean') return { ok: true, value: raw };
    const b = parseBooleanValue(String(raw ?? ''));
    return b === undefined ? { ok: false, reason: 'invalid_bool' } : { ok: true, value: b };
  }
  if (spec.kind === 'number') {
    const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
    if (spec.configKey === 'replyCardMermaidMaxWidth') {
      return String(raw ?? '').trim() && validMermaidLimit('replyCardMermaidMaxWidth', n)
        ? { ok: true, value: n } : { ok: false, reason: 'invalid_number' };
    }
    return isConfigNumberInRange(spec, n) ? { ok: true, value: n } : { ok: false, reason: 'invalid_number' };
  }
  if (spec.configKey === 'openApiBaseUrl') {
    try { return { ok: true, value: normalizeOpenApiBaseUrl(raw) }; }
    catch { return { ok: false, reason: 'invalid_open_api_base_url' }; }
  }
  const s = String(raw ?? '').trim();
  if (!s) return { ok: false, reason: 'empty' };
  if (spec.configKey === 'claudeAdvisorButtonModel') {
    const model = normalizeClaudeAdvisorButtonModel(s);
    return model ? { ok: true, value: model } : { ok: false, reason: 'invalid_claude_advisor_button_model' };
  }
  if (spec.configKey === 'replyFooterTemplate') {
    const template = normalizeReplyFooterTemplate(s);
    return template ? { ok: true, value: template } : { ok: false, reason: 'invalid_reply_footer_template' };
  }
  if (spec.configKey === 'env') {
    // JSON object, `{"env":{...}}` settings snippet, or dotenv/shell lines (see
    // parsePerBotEnvText); sanitize to valid env keys + primitive values.
    // Reserved keys (CODEX_HOME / GROK_HOME / BOTMUX_* / …) are rejected
    // visibly — silent drop would hide split-brain configs (CLI gets a
    // custom home via injectEnv while daemon paths stay on default).
    // Empty text is handled as "clear" by the caller before coerce.
    const parsed = parsePerBotEnvText(s);
    if (!parsed.ok) return { ok: false, reason: parsed.reason === 'invalid_env_line' ? 'invalid_env' : 'invalid_json' };
    if (Object.keys(parsed.env).some((k) => isReservedPerBotEnvKey(k))) return { ok: false, reason: 'reserved_env' };
    const sanitized = sanitizePerBotEnv(parsed.env);
    return Object.keys(sanitized).length ? { ok: true, value: sanitized } : { ok: false, reason: 'invalid_json' };
  }
  switch (spec.kind) {
    case 'stringList': {
      const arr = (spec.parseList ?? parseCustomPassthroughInput)(s);
      return arr.length ? { ok: true, value: arr } : { ok: false, reason: 'empty' };
    }
    case 'enum': {
      if (spec.configKey === 'qoderPermissionMode') {
        const normalized = normalizeQoderPermissionMode(s);
        return normalized ? { ok: true, value: normalized } : { ok: false, reason: 'invalid_enum' };
      }
      return spec.enumValues?.includes(s.toLowerCase())
        ? { ok: true, value: s.toLowerCase() }
        : { ok: false, reason: 'invalid_enum' };
    }
    case 'cli': {
      try {
        return { ok: true, value: resolveCliSelection(s) };
      } catch { return { ok: false, reason: 'invalid_cli' }; }
    }
    case 'dir': {
      try { if (statSync(expandHomePath(s)).isDirectory()) return { ok: true, value: s }; } catch { /* not a dir */ }
      return { ok: false, reason: 'invalid_dir' };
    }
    case 'json': {
      try {
        const parsed = JSON.parse(s);
        if (spec.configKey === 'sandboxNetworkPolicy') return { ok: true, value: parseSandboxNetworkPolicy(parsed) };
        if (spec.configKey === 'groupCreation') return { ok: true, value: parseGroupCreationDefaults(parsed) };
        if (spec.configKey === 'inviteConfig') return { ok: true, value: parseInviteConfig(parsed) };
        if (spec.configKey === 'oncallGroup') return { ok: true, value: normalizeOncallGroupPolicy(parsed) };
        if (spec.configKey === 'ownerGroupFollow') return { ok: true, value: normalizeOwnerGroupFollowConfig(parsed) ?? null };
        if (spec.configKey === 'steward') {
          const steward = normalizeStewardConfig(parsed);
          return steward.ok ? { ok: true, value: steward.value } : { ok: false, reason: `invalid_steward: ${steward.reason}` };
        }
        if (spec.configKey === 'taskRouting') {
          const routing = normalizeBotTaskRoutingConfig(parsed);
          return routing.ok ? { ok: true, value: routing.value } : { ok: false, reason: `invalid_task_routing: ${routing.reason}` };
        }
        if (spec.configKey === 'superAgent') {
          const sa = normalizeSuperAgentConfig(parsed);
          return sa.ok ? { ok: true, value: sa.value } : { ok: false, reason: `invalid_super_agent: ${sa.reason}` };
        }
        if (spec.configKey === 'botActorOwnerBindings') {
          try {
            const bindings = normalizeBotActorOwnerBindings(parsed);
            return bindings ? { ok: true, value: bindings } : { ok: false, reason: 'invalid_json' };
          } catch { return { ok: false, reason: 'invalid_json' }; }
        }
        if (spec.configKey === 'executionConcurrency') {
          try {
            const policy = normalizeExecutionConcurrencyConfig(parsed);
            return policy && Object.keys(policy).length ? { ok: true, value: policy } : { ok: false, reason: 'empty' };
          } catch (error) { return { ok: false, reason: `invalid_execution_concurrency: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'promptCache') {
          try {
            const policy = normalizePromptCacheConfig(parsed);
            return policy ? { ok: true, value: policy } : { ok: false, reason: 'empty' };
          } catch (error) { return { ok: false, reason: `invalid_prompt_cache: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'providerRecovery') {
          try {
            const policy = normalizeProviderRecoveryConfig(parsed);
            return policy ? { ok: true, value: policy } : { ok: false, reason: 'empty' };
          } catch (error) { return { ok: false, reason: `invalid_provider_recovery: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'botLoopBreaker') {
          try {
            const normalized = strictNormalizeBotLoopBreakerConfig(parsed);
            return normalized ? { ok: true, value: normalized } : { ok: false, reason: 'empty' };
          } catch (error) { return { ok: false, reason: `invalid_bot_loop_breaker: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'groupChatPolicy') {
          try {
            const normalized = strictNormalizeBotGroupChatPolicy(parsed);
            return normalized ? { ok: true, value: normalized } : { ok: false, reason: 'empty' };
          } catch (error) { return { ok: false, reason: `invalid_group_chat_policy: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'idleAutoCompact') {
          try {
            const policy = normalizeIdleAutoCompactConfig(parsed);
            return policy ? { ok: true, value: policy } : { ok: false, reason: 'empty' };
          } catch (error) { return { ok: false, reason: `invalid_idle_auto_compact: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'autoCompact') {
          try {
            const policy = normalizeAutoCompactConfig(parsed);
            return policy ? { ok: true, value: policy } : { ok: false, reason: 'empty' };
          } catch (error) { return { ok: false, reason: `invalid_auto_compact: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'noProgressNotify') {
          try { return { ok: true, value: normalizeNoProgressNotifyPolicy(parsed) }; }
          catch (error) { return { ok: false, reason: `invalid_no_progress_notify: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'idleSpinSuspend') {
          const normalized = normalizeIdleSpinSuspendConfig(parsed);
          return normalized
            ? { ok: true, value: normalized }
            : { ok: false, reason: 'invalid_idle_spin_suspend' };
        }
        if (spec.configKey === 'skills') {
          const policy = readBotSkillPolicy(parsed);
          return policy ? { ok: true, value: policy } : { ok: false, reason: 'invalid_json' };
        }
        if (spec.configKey === 'streamingCardCommandButtons') {
          const buttons = parseStreamingCardCommandButtonsConfig(parsed);
          return buttons.ok ? { ok: true, value: buttons.value } : { ok: false, reason: `invalid_streaming_card_command_buttons: ${buttons.reason}` };
        }
        if (spec.configKey === 'feedbackPresentation') {
          try { return { ok: true, value: normalizeFeedbackPresentation(parsed) }; }
          catch (error) { return { ok: false, reason: `invalid_feedback_presentation: ${error instanceof Error ? error.message : String(error)}` }; }
        }
        if (spec.configKey === 'feedback') {
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'invalid_json' };
          if ((parsed as { enabled?: unknown }).enabled !== true) return { ok: true, value: { enabled: false } };
          try {
            const policy = normalizeFeedbackPolicy(parsed);
            // The full normalizer drops default values (`left` / `standalone` / `button`),
            // but this value is stored as the bot layer: explicit defaults must
            // survive so they can override a non-default team-level policy.
            const raw = parsed as { buttonAlign?: unknown; buttonPlacement?: unknown; buttonVariant?: unknown };
            return {
              ok: true,
              value: {
                ...policy,
                ...(raw.buttonAlign === 'left' ? { buttonAlign: 'left' as const } : {}),
                ...(raw.buttonPlacement === 'standalone' ? { buttonPlacement: 'standalone' as const } : {}),
                ...(raw.buttonVariant === 'button' ? { buttonVariant: 'button' as const } : {}),
              },
            };
          }
          catch { return { ok: false, reason: 'invalid_json' }; }
        }
        if (spec.configKey === 'envPolicy') return { ok: true, value: normalizeEnvPolicy(parsed) };
        if (spec.configKey === 'mojo') {
          // Same SHARED normalizer as the bots.json parser, so the two config
          // doors cannot drift: unknown keys, internal launch-identity keys and
          // wrong types are all rejected, and the reason is surfaced verbatim.
          const normalized = normalizeMojoConfig(parsed);
          if (!normalized.ok) {
            return { ok: false, reason: `invalid_mojo_config: ${normalized.errors.join('; ')}` };
          }
          return { ok: true, value: normalized.value };
        }
        if (spec.configKey === 'remoteRunner') {
          try {
            return { ok: true, value: normalizeRemoteRunnerConfig(parsed) };
          } catch (error) {
            return {
              ok: false,
              reason: `invalid_remote_runner_config: ${error instanceof Error ? error.message : String(error)}`,
            };
          }
        }
        if (spec.configKey === 'herdr') {
          const result: CoerceResult = coerceHerdrBackendConfigInput(parsed);
          if (!result.ok) return result;
          if (result.value !== null) {
            const activationError = assertHerdrConfigActivates(result.value);
            if (activationError) return { ok: false, reason: activationError } as CoerceResult;
          }
          return result;
        }
        if (spec.configKey === 'triggerUserAuth') {
          // Same SHARED parser as the bots.json door, so the two cannot drift.
          // A rejected value is surfaced verbatim: an operator reaching for a
          // "use the machine login" fallback must be told it is refused on
          // purpose, and a typo'd tool name must not quietly leave the boundary
          // unenforced while the config looks accepted.
          try {
            const config = parseTriggerUserAuthConfig(parsed);
            return config
              ? { ok: true, value: config }
              : { ok: false, reason: 'invalid_json' };
          } catch (e) {
            return { ok: false, reason: `invalid_trigger_user_auth: ${(e as Error).message}` };
          }
        }
        if (spec.configKey === 'externalActorAuthorization') {
          // Same parser as the bots.json loader (parseBotConfigsFromText), so the
          // /botconfig and Dashboard write doors cannot drift from startup
          // validation. An invalid enabled block is refused verbatim rather than
          // silently disabling a credential boundary.
          try {
            const config = parseExternalActorAuthorizationConfig(parsed);
            return config ? { ok: true, value: config } : { ok: true, value: null };
          } catch (e) {
            return { ok: false, reason: `invalid_external_actor_authorization: ${(e as Error).message}` };
          }
        }
        return { ok: true, value: parsed };
      } catch {
        return { ok: false, reason: 'invalid_json' };
      }
    }
    default: // 'string'
      // 长度上限统一在这里生效（spec.maxLen），dashboard PUT 与 IM /config 两个
      // 入口共用，不再各自分叉校验。
      if (spec.maxLen && s.length > spec.maxLen) return { ok: false, reason: 'too_long' };
      return { ok: true, value: s };
  }
}

/**
 * 渲染交互配置卡片所需的纯数据视图。card-builder 只吃这个（不反向 import store），
 * 避免循环依赖。`modelChoices` 由调用方按 cliId 解析后传入（command-handler /
 * card-handler 已 import CLI 适配器），缺省空数组 → 不渲染 model 下拉。
 */
export interface ConfigCardData {
  larkAppId: string;
  botName: string;
  cliId: string;
  cliOptions: Array<{ id: string; label: string }>;
  model: string | null;
  modelChoices: string[];
  customModelsOnly?: boolean;
  /** Reasoning levels offered when this bot's CLI supports the control. */
  reasoningEfforts?: string[];
  /** Currently configured reasoning effort (null = CLI/model default). */
  reasoningEffort?: string | null;
  modelChoiceLabels?: Record<string, string>;
  lang: string | null;
  /** 私聊单聊模式 p2pMode（'chat' | 'thread' | 'group'）；null = 未设（默认 chat）。 */
  p2pMode: string | null;
  brandLabel: string | null;
  defaultWorkingDir: string | null;
  /** 入群主动开工首轮 prompt（autoStartOnGroupJoinPrompt）。 */
  autoStartPrompt: string | null;
  /** 额外放行透传的 slash 命令（customPassthroughCommands），空格分隔；null = 未设。 */
  customPassthroughCommands: string | null;
  /** 开会话后自动发的命令（startupCommands），逗号分隔（命令自带空格参数，故不能空格分隔）；null = 未设。 */
  startupCommands: string | null;
  /** team 级默认角色文本（不在 bots.json，存独立角色文件）。 */
  teamRole: string | null;
  /** messageQuota.defaultLimit（被授权人默认消息额度）；null = 不限。 */
  quota: number | null;
  admins: number;
  booleans: Array<{ key: string; on: boolean }>;
  /** Other people use this bot while the allowlist sandbox is off (display only). */
  sandboxAdvice?: SharedBotSandboxAdvice & { cliId: string };
}

export function getConfigCardData(larkAppId: string, modelChoices: readonly string[] = []): ConfigCardData | null {
  let bot;
  try { bot = getBot(larkAppId); } catch { return null; }
  const cfg = bot.config;
  const q = cfg.messageQuota?.defaultLimit;
  let selectedModel = cfg.model ?? null;
  const zcodeEnv = { ...process.env, ...cfg.env };
  if (cfg.cliId === 'zcode' && selectedModel) {
    try { const ref = resolveZcodeModelReference(selectedModel, { ...process.env, ...cfg.env }); selectedModel = `${ref.providerId}/${ref.modelId}`; } catch { /* stale selections remain visible */ }
  }
  const supportsConfiguredModel = supportsConfiguredModelChoices(cfg);
  const configured = supportsConfiguredModel && selectedModel && !modelChoices.includes(selectedModel)
    && DEFAULT_MODEL_VALUE_PATTERN.test(selectedModel)
    ? [selectedModel] : [];
  const custom = supportsConfiguredModel ? cfg.customModels ?? [] : [];
  const customModelsOnly = supportsConfiguredModel && cfg.customModelsOnly === true;
  const candidates = customModelsOnly ? custom : [...custom, ...configured, ...modelChoices];
  const options = limitModelOptions(candidates, selectedModel ?? undefined, true);
  const modelChoiceLabels = cfg.cliId === 'zcode'
    // Same model name behind two gateways must stay distinguishable in the card.
    ? Object.fromEntries(options.map(m => [m, formatZcodeModelChoice(m, zcodeEnv, zcodeAmbiguousModelIds(zcodeEnv))]))
    : cfg.cliId === 'qodercli'
      ? buildQoderModelChoiceLabels(selectedModel && !options.includes(selectedModel) ? [selectedModel, ...options] : options)
      : undefined;
  return {
    larkAppId,
    botName: cfg.displayName ?? bot.botName ?? cfg.cliId,
    cliId: selectionKeyForBot(cfg.cliId, cfg.wrapperCli, cfg.cliLaunchMode),
    cliOptions: CLI_SELECT_OPTIONS.map(o => ({ id: o.key, label: o.label })),
    model: selectedModel,
    ...(modelChoiceLabels ? { modelChoiceLabels } : {}),
    modelChoices: options,
    ...(customModelsOnly ? { customModelsOnly: true } : {}),
    ...(isConfigurableReasoningCliId(cfg.cliId)
      ? {
        reasoningEfforts: [...reasoningEffortsForCliModel(cfg.cliId, cfg.model)],
        reasoningEffort: isCodexReasoningEffort(cfg.reasoningEffort) ? cfg.reasoningEffort : null,
      }
      : {}),
    lang: cfg.lang ?? null,
    p2pMode: cfg.p2pMode ?? null,
    brandLabel: cfg.brandLabel ?? null,
    defaultWorkingDir: cfg.defaultWorkingDir ?? null,
    autoStartPrompt: cfg.autoStartOnGroupJoinPrompt ?? null,
    customPassthroughCommands: cfg.customPassthroughCommands?.length ? cfg.customPassthroughCommands.join(' ') : null,
    // Join with ', ' (not space): each command carries space-delimited args.
    startupCommands: cfg.startupCommands?.length ? cfg.startupCommands.join(', ') : null,
    teamRole: resolveTeamRoleFile(larkAppId),
    quota: typeof q === 'number' && Number.isInteger(q) && q > 0 ? q : null,
    admins: bot.resolvedAllowedUsers.length,
    booleans: CONFIG_FIELDS.filter(f => f.kind === 'boolean').map(f => ({
      key: f.key, on: configBooleanOn(f, (cfg as any)[f.configKey], cfg),
    })),
    ...(() => {
      // p2pMode='group' session groups carry an oncall binding that only pins
      // their workingDir: the talk gate treats them as owner-only, so they are
      // not a "whole group can talk" signal. allowedChatGroups is talk-open for
      // every member, except where the id is itself a session group.
      const sharedOncallChats = (cfg.oncallChats ?? []).filter(c => !isSessionGroup(c.chatId));
      const sharedAllowedChatGroups = (cfg.allowedChatGroups ?? []).filter(id => !isSessionGroup(id));
      // Mirror the WORKER's pairing, not an open-coded override chain: a remote
      // CLI id (riff / mojo / remote-runner) dictates its backend even when
      // backendType is not written (the common config), and a non-remote CLI
      // resolved onto a remote backend reconciles to the daemon default / pty.
      // Pass cfg.mojo so a provably-remote mojo session is exempt too.
      const backendType = resolvePairedBackendId(cfg.cliId, cfg.backendType, config.daemon.backendType) ?? 'tmux';
      const localApplies = localSandboxApplies(backendType, cfg.mojo);
      // The worker's spawn gate, exactly: even a LOCAL backend may refuse a file
      // sandbox (herdr / zellij / zmx / orca; local mojo without a remote
      // proof). undefined = it would spawn; non-undefined = it would throw.
      const sandboxCapable = backendSandboxCompatibilityError({
        backendType: backendType as BackendType,
        cliId: cfg.cliId,
        fileSandboxRequested: true,
        effectiveReadIsolationRequested: false,
        ...(backendType === 'mojo' ? { mojoConfig: cfg.mojo } : {}),
      }) === undefined;
      // DISPLAY-only path: a typo'd BOTMUX_SANDBOX makes the resolver throw (the
      // worker fail-closes at spawn). Fall back to the config-only mode (still
      // honouring the legacy readIsolation flag, which implies oncall), so a bad
      // env value neither kills /botconfig nor re-advises an isolated bot.
      let effectiveSandboxMode: ReturnType<typeof resolveLocalSandboxMode>;
      try {
        effectiveSandboxMode = resolveLocalSandboxMode({
          backendType,
          mojoConfig: cfg.mojo,
          configSandbox: cfg.sandbox,
          readIsolation: cfg.readIsolation === true,
          envValue: process.env.BOTMUX_SANDBOX,
        });
      } catch {
        effectiveSandboxMode = resolveSandboxMode({
          configSandbox: cfg.sandbox,
          readIsolation: cfg.readIsolation === true,
        });
      }
      const advice = sharedBotSandboxAdvice({
        sandboxMode: effectiveSandboxMode,
        localSandboxApplies: localApplies,
        sandboxCapable,
        cliId: cfg.cliId,
        oncallChatCount: sharedOncallChats.length,
        allowedChatGroupsCount: sharedAllowedChatGroups.length,
        defaultOncallEnabled: cfg.defaultOncall?.enabled,
        // Resolved identities, same source as `admins` above: a stale
        // unresolvable entry must not make the bot look multi-user.
        allowedUsersCount: bot.resolvedAllowedUsers.length,
        triggerUserAuthEnabled: cfg.triggerUserAuth?.enabled,
        wrapperCli: cfg.wrapperCli,
        cliRuntimeConfigured: cfg.cliRuntime !== undefined,
      });
      return advice ? { sandboxAdvice: { ...advice, cliId: cfg.cliId } } : {};
    })(),
  };
}
