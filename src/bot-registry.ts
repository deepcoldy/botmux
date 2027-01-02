import { adaptiveRepliesEnabled } from './im/lark/adaptive-reply.js';
import { normalizeP2pDeniedReply } from './services/p2p-denied-reply.js';
import { GUEST_TOOL_POLICIES, isGuestRestrictingPolicy, normalizeGuestToolPolicy, resolveGuestToolPolicy, type GuestToolPolicy } from './core/guest-tool-policy.js';
import { tracePromptOverrides, type TracePrompts } from './utils/oncall-trace-prompts.js';
import { antigravityTransport } from './services/antigravity-transport.js';
import { validInternalTaskHostConfig } from './services/internal-agent-registry.js';
import {
  isQoderPermissionModeAllowed,
  normalizeQoderPermissionMode,
  type QoderPermissionMode,
} from './services/qoder-permission-mode.js';
import { parseAgentAliases, type AgentAlias } from './core/agent-template-selector.js';
import { normalizeExecutionConcurrencyConfig } from './core/execution-capacity-policy.js';
import { normalizeBotLoopBreakerConfig, type BotLoopBreakerConfig } from './core/bot-loop-breaker-config.js';
import {
  normalizeChatGroupChatPolicyMap,
  normalizeGroupChatPolicyConfig,
  type GroupChatPolicyConfig,
  type GroupChatPolicyOverride,
} from './core/group-chat-policy.js';
import { normalizeNativeOwnerSendEnabled } from './core/native-owner-send-policy.js';
import { isBotEntryDisabled } from './core/bot-entry-disabled.js';
import { isLegacyPtyBackend, normalizeBackendType } from './core/backend-type.js';
import { normalizeOncallSelfImprovementConfig, type OncallSelfImprovementConfig } from './services/oncall-improvement/policy.js';
import { CORE_ONLY_BACKENDS, validateCoreOnlyBotProfile } from './core/core-only-bot-profile.js';
import { coreOnlyBotProfileJson, isCoreOnlyEnv } from './core/runtime-mode.js';
import type { PermissionRequestApprovalPolicy, WorkflowHumanGatePolicy } from './types.js';
import { parseCodexModelRoute, type CodexModelRoute } from './core/codex-route-config.js';
import { normalizeCustomModels } from './core/model-value-pattern.js';
import { normalizeOwnerGroupFollowConfig, type OwnerGroupFollowConfig } from './services/owner-group-follow-policy.js';
import { validateSessionGroupCollaborationConfig, type SessionGroupCollaborationConfig } from './services/collab-group-config.js';
import { normalizeCodexProfile, assertCodexProfileConfig } from './services/codex-profiles.js';
import { normalizeMessageListenerReplyMode } from './services/message-listener-reply-policy.js';
import { normalizeMessageListenerCreator, normalizeMessageListenerGroupRevisions } from './services/message-listener-identity.js';
import {
  normalizeMessageListenerPrecheck,
  type MessageListenerPrecheckConfig,
} from './services/precheck-runner.js';
import { normalizeLongTaskReminderConfig, type LongTaskReminderConfig } from './services/long-task-reminder-policy.js';
import { normalizeVcMeetingListenerPolicy, type VcMeetingListenerPolicy } from './services/vc-meeting-listener-policy.js';
import { normalizeVcMeetingListenerChatPolicy, type VcMeetingListenerChatPolicy } from './services/vc-meeting-listener-chat-policy.js';
import { normalizeReplyFooter, parseReplyFooterEnv, type ReplyFooterPreferences } from './services/reply-footer.js';
import { parseGroupCreationDefaults, type GroupCreationDefaults } from './services/group-creation-options.js';
import { parseInviteConfig, type InviteConfig } from './services/invite-config.js';
import { readGlobalConfig, readGlobalConfigBestEffort } from './global-config.js';
import { getTurnResultRuntime } from './core/turn-result-runtime.js';
import { parseSandboxNetworkPolicy } from './core/sandbox-network-policy.js';
import { isProtectedResultToolsConfig } from './core/plugins/mcp/protected-result-policy.js';
import type { Client as LarkClient } from '@larksuiteoapi/node-sdk';
import { larkSdk } from './im/lark/lark-sdk.js';
import { normalizeCodexInstancePool, registerCodexInstanceBot, clearCodexInstanceBots, validateCodexInstanceRoster } from './services/codex-instance-pool.js';
import { readFileSync, existsSync, lstatSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { underReadIsolation } from './adapters/cli/read-isolation.js';
import { retiredCli, retiredCliNotice } from './adapters/cli/retired-cli.js';
import {
  normalizeSandboxMode,
  normalizeScratchStorage,
  type SandboxMode,
} from './adapters/cli/sandbox-mode.js';
import {
  normalizeReadOnlyExtensions,
  normalizeReadOnlyToolOptions,
  type ReadOnlyExtensionConfig,
  type ReadOnlyToolOptions,
} from './core/read-only-tool-options.js';
import type { BackendType, HerdrBackendConfig } from './adapters/backend/types.js';
import { normalizeHerdrBackendConfig, normalizeHerdrIdlePollMaxMs, MIN_HERDR_IDLE_POLL_MAX_MS, MAX_HERDR_IDLE_POLL_MAX_MS, DEFAULT_HERDR_IDLE_POLL_MAX_MS } from './adapters/backend/types.js';
import { normalizeMojoConfig, type MojoConfig } from './adapters/backend/mojo-types.js';
import type { RiffBackendConfig } from './adapters/backend/riff-backend.js';
import {
  normalizeRemoteRunnerConfig,
  type RemoteRunnerConfig,
} from './adapters/backend/remote-runner-config.js';
import type { CliId } from './adapters/cli/types.js';
import {
  normalizeCliRuntimeConfig,
  supportsConfiguredCliRuntime,
  type CliRuntimeConfig,
} from './adapters/cli/runtime.js';
import {
  normalizeCliLaunchMode,
  validateCliLaunchModeConfig,
  type CliLaunchMode,
} from './core/cli-launch-mode.js';
import { logger } from './utils/logger.js';
import { parseEntryAgent, type EntryAgent } from './core/entry-agent.js';
import { LARK_UNION_ID_PATTERN } from './services/trigger-types.js';
import { isLocalBotId } from './setup/local-bot.js';
import {
  normalizeApprovalDeferredScopes,
  type ApprovalDeferredScopeBuckets,
} from './setup/approval-scope-resolver.js';
import { createLarkUploadHttpPool } from './utils/lark-http-pool.js';
import { isLocale, setBotLookup, type Locale } from './i18n/index.js';
import { HIDE_LOCAL_ADDRESSES_ENV, setHideLocalAddressesResolver } from './im/lark/local-address-switch.js';
import { GUEST_TOOL_POLICY_ENV, setVisitorPolicyResolver } from './core/guest-guard/visitor-policy-switch.js';
import type { VoiceConfig } from './services/voice/types.js';
import { parseVolcengineConfig } from './services/voice/volcengine-config.js';
import { normalizeTraceFollowup, type TraceFollowupSettings } from './core/oncall-trace-followup.js';
import { normalizeTraceGroupSettings, type TraceScope } from './utils/trace-group-regex.js';
import { normalizeGroupIdleClose, type GroupIdleCloseSettings } from './core/group-idle-close.js';
import { normalizeIdleSpinSuspendConfig } from './core/idle-spin-config.js';
import { normalizeGroupSerialInput, type GroupSerialInput } from './core/group-serial-input.js';
import { normalizeSuperAgentConfig, type SuperAgentConfig } from './core/superagent/model.js';
import { normalizeGroupDefaultModels, type GroupDefaultModels } from './core/group-default-models.js';
import type { GroupJoinAnchorMode } from './core/auto-start.js';
import {
  DEFAULT_COST_DISPLAY,
  isCostDisplayMode,
  normalizePricingOverrides,
  type CostDisplayMode,
  type PricingOverrides,
} from './services/model-pricing.js';
import type { BudgetConfig } from './services/budget-tracker.js';
export { DEFAULT_COST_DISPLAY, type CostDisplayMode };
import { normalizeUsageProviderConfig, type UsageProviderConfig } from './services/usage-provider.js';
import type { SessionTagConfig } from './services/session-tag-config.js';
import { normalizeSessionTagConfig } from './services/session-tag-config-validation.js';
import { normalizeCardFooterExtension, type CardFooterExtensionConfig } from './services/card-footer-extension.js';
import { normalizeModelDisplayNames, type ModelDisplayNames } from './services/model-display-name.js';
import { parseTriggerUserAuthConfig } from './services/trigger-user-auth.js';
import { parseExternalActorAuthorizationConfig } from './services/external-actor-authorizer.js';
import { parseBudgetConfig } from './services/budget-tracker.js';
import { type Brand, normalizeBrand, assertEffectiveClientAssertionCombo } from './im/lark/lark-runtime-hosts.js';
import { assertLarkClientAssertionConfig, clearClientAssertionCache, larkCredentialParams, normalizeLarkClientAssertionConfig, type LarkClientAssertionConfig } from './im/lark/client-assertion.js';
import { clearClientAssertionRegistry, clearTenantAccessTokenCache, syncClientAssertionApp } from './im/lark/lark-auth.js';
import {
  createDirectLarkClient,
  createHostedLarkClient,
  type HostedClientPurpose,
  type HostedLarkTransport,
} from './im/lark/hosted/hosted-client-factory.js';
import {
  hostedLoopbackHttpAllowed,
  normalizeHostedPlatformUrl,
  parseLarkTransportConfig,
  type LarkTransportConfig,
} from './im/lark/hosted/transport-config.js';
import { assertHostedCredentialRef } from './im/lark/hosted/hosted-credential.js';
import { syncHostedOAuthTransport, __testOnly_resetHostedOAuthClient } from './im/lark/hosted/hosted-oauth-client.js';
import type { BotSkillPolicy, SkillSelector } from './core/skills/types.js';
import { normalizeCompiledWikiConfig, type CompiledWikiConfig } from './core/wiki/index.js';
import { normalizeStartupCommandList } from './core/startup-commands.js';
import { DAEMON_COMMANDS, SLASH_COMMAND_SHAPE } from './core/passthrough-commands.js';
import { droppedReservedPerBotEnvKeys, sanitizePerBotEnv } from './core/per-bot-env.js';
import { shouldWarnDroppedReservedEnv } from './core/dropped-env-warn-latch.js';
import { botEnvLayer } from './core/session-env.js';
import { normalizeDispatchLaunchPolicy } from './core/dispatch-launch-contract.js';
import { normalizeEnvPolicy, type EnvPolicy } from './core/env-policy.js';
import { parseDocCommentEditPolicy, type DocCommentEditPolicy } from './core/doc-comment-edit-authority.js';
import { normalizeDocCommentDefaultChatId } from './core/doc-comment-routing.js';
import { normalizeCredentialsSourceDir } from './services/cli-credential-source.js';
import { resolveBotmuxConfigDir, resolveBotsConfigFile, type BotsConfigProvenance } from './core/config-dir.js';
import { normalizeSubstituteMode } from './services/substitute-mode-normalize.js';
import { normalizeListenerContentPolicy, type ListenerContentPolicy } from './services/message-listener-content-policy.js';
import { normalizeListenerPreflight } from './services/message-listener-preflight-config.js';
import { normalizeCommandTriggers } from './services/command-trigger-normalize.js';
import { isValidPluginId, normalizePluginIdList } from './core/plugins/ids.js';
import {
  ABSOLUTE_MAX_MCP_GATEWAY_TOOL_TIMEOUT_MS,
  type PluginMcpRuntimeOptions,
} from './core/plugins/mcp/runtime-options.js';
import { normalizeVcMeetingProfileInstructions } from './services/vc-meeting-profile-instructions.js';
import { isGrantDurationOption } from './services/grant-policy.js';
import { parseGrantStateFields, type DispatchReceipt, type QuotaRec } from './services/grant-state.js';
import {
  normalizeExistingAppServerConfig,
  type ExistingAppServerConfig,
} from './core/existing-app-server.js';
import {
  normalizeCodexBrowserConfig,
  type CodexBrowserConfig,
} from './core/codex-browser-config.js';
import type { FeedbackPolicy, FeedbackPolicyInput } from './services/feedback-policy.js';
import { normalizeOncallGroupPolicy, type OncallGroupPolicy } from './services/oncall-group-policy.js';
import { normalizeNoProgressNotifyPolicy, type NoProgressNotifyPolicy } from './services/no-progress-notify-policy.js';
import { normalizeTurnInactivityTimeoutMs } from './services/turn-inactivity-watchdog.js';
import { normalizePromptCacheConfig, type PromptCacheConfig } from './services/prompt-cache-policy.js';
import { normalizeClaudeCodeBotConfig, type ClaudeCodeBotConfig } from './services/claude-mcp-isolation-policy.js';
import { normalizeProviderRecoveryConfig, type ProviderRecoveryConfig } from './services/provider-recovery-policy.js';
import { normalizeIdleAutoCompactConfig, type IdleAutoCompactConfig } from './services/idle-auto-compact-policy.js';
import { normalizeAutoCompactConfig, type AutoCompactConfig } from './services/auto-compact-policy.js';
import { normalizeLinkRefConfig } from './services/link-ref-config.js';
import type { LinkRefConfig } from './services/link-ref-types.js';
import { normalizeFeedbackPolicyLayer } from './services/feedback-policy-resolver.js';
import { normalizeFeedbackPresentation } from './services/feedback-presentation.js';
import type { FeedbackPresentationConfig } from './services/feedback-extension-types.js';
import type { FeedbackWebhookDestination } from './services/feedback-outbox.js';
import {
  normalizeReplyStyleConfig,
  type ReplyStyleConfig,
} from './im/lark/reply-card-style.js';
import {
  normalizeAskOptionLayout,
  type AskOptionLayout,
} from './im/lark/ask-option-layout.js';
import { cliModelMayKeepReasoningEffort, isBackendVariantCliId, isConfigurableReasoningCliId, isCodexReasoningEffort } from './services/codex-reasoning-effort.js';
import { isCodexServiceTier, isCodexServiceTierCliId, type CodexServiceTier } from './services/codex-service-tier.js';
import {
  normalizeNativeSubagentRuntimePolicy,
  type NativeSubagentRuntimePolicy,
} from './services/native-subagent-runtime-policy.js';
import {
  normalizeSessionOwnerReminderConfig,
  type SessionOwnerReminderConfig,
} from './core/session-owner-reminder.js';
import {
  normalizeBotActorOwnerBindings,
  type BotActorOwnerBinding,
} from './core/bot-actor-owner-binding.js';
import {
  findQuotaFallbackCycles,
  normalizeQuotaFallbackBotConfig,
  type QuotaFallbackBotConfig,
} from './services/quota-fallback.js';
import {
  normalizeQuotaFallbackChainConfig,
  type QuotaFallbackChainConfig,
} from './services/quota-fallback-chain.js';
import {
  normalizeTraexAutoModelConfig,
  TRAEX_AUTO_MODEL_ID,
  type TraexAutoModelConfig,
} from './services/traex-auto-model.js';
import { normalizeCardActionAckTimeoutMs } from './core/card-action-ack.js';
import { mermaidSettings, type MermaidSettings } from './services/reply-mermaid-settings.js';
import { normalizeSettledReplyCardProcess, normalizeSettledReplyCardProcessDelayMs } from './services/settled-reply-card-process.js';
import { validateCodexConfigHome } from './services/codex-config-home.js';
import { cliConfigDirEnvKey, cliSupportsConfigDir, normalizeCliConfigDir } from './core/cli-config-dir.js';
import { normalizeStewardConfig, type StewardConfig } from './core/decision-board/model.js';
import { normalizeBoardCardConfig } from './core/decision-board/task-board-config.js';
import { normalizeBotTaskRoutingConfig, type BotTaskRoutingConfig } from './core/task-routing/model.js';
import {
  normalizeReactionEventTriggerConfig,
  type ReactionEventTriggerConfig,
} from './im/lark/reaction-event.js';
import type {
  VcMeetingConsumerAgentConfig,
  VcMeetingConsumerConfig,
  VcMeetingConsumerManagedSink,
  VcMeetingConsumerProfileConfig,
} from './types.js';
import type { VcMeetingActivityType } from './vc-agent/types.js';
import {
  normalizeClaudeAdvisorButtonModel,
  normalizeHiddenStreamingCardButtons,
  normalizeStreamingCardCommandButtons,
  type StreamingCardButtonId,
  type StreamingCardCommandButton,
} from './im/lark/streaming-card-buttons.js';

/**
 * Thrown when any Feishu client is requested for a core-only (`apiOnly`) bot.
 * Defined here (the lowest-level module that owns bot config + client) so both
 * `getBotClient` and higher layers (im/lark/client.ts primitives, doc-comment)
 * throw the SAME typed error without an import cycle. apiOnly = zero Feishu
 * network (reads AND writes); reaching a client request is genuine misuse.
 */
export class LarkTransportDisabledError extends Error {
  constructor(larkAppId: string, op: string) {
    super(`Feishu transport is disabled for core-only bot ${larkAppId} (attempted: ${op})`);
    this.name = 'LarkTransportDisabledError';
  }
}

export type {
  VcMeetingConsumerAgentConfig,
  VcMeetingConsumerConfig,
  VcMeetingConsumerManagedSink,
  VcMeetingConsumerProfileConfig,
} from './types.js';

/** Bound every official-SDK HTTP call so one stalled provider request cannot
 * hold a bot-turn admission or maintenance mutation indefinitely. */
export const LARK_REQUEST_TIMEOUT_MS = 15_000;

/** Media uploads (image/file) ride the same official-SDK path but move real
 * bytes: a 30 MB video on a modest uplink legitimately exceeds the interactive
 * request bound. They also run in the `botmux send` CLI subprocess, which holds
 * no daemon admission/mutation lock, so the interactive timeout's protective
 * purpose does not apply to them. Give uploads a far looser ceiling. */
export const LARK_UPLOAD_TIMEOUT_MS = 120_000;

/**
 * Upper bound for a per-bot runner turn timeout. Node's `setTimeout` delay
 * is a 32-bit signed int of milliseconds; a larger value silently wraps to ~1ms
 * and emits `TimeoutOverflowWarning`, so any timeout the runner will actually
 * arm must fit here. Config parsing, the dashboard IPC, and the dashboard UI all
 * validate against this single bound.
 */
export const MAX_TURN_TIMEOUT_MS = 2_147_483_647;

/**
 * Normalize an untrusted `turnTimeoutMs` value: a positive integer within the
 * arm-able bound is kept, anything else (≤0, non-integer, over the bound,
 * non-number, absent) collapses to `undefined`, which leaves the dsh runner
 * watchdog disabled (no turn timer is armed).
 */
export function normalizeTurnTimeoutMs(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value > 0
    && value <= MAX_TURN_TIMEOUT_MS
    ? value
    : undefined;
}

/**
 * Normalize an untrusted `dshRuntime` value: only the two known variants are
 * kept; anything else (typo, unknown string, wrong type) collapses to
 * `undefined` (= official runner). The field is dsh-only; non-dsh CLIs drop
 * it at the call site (same pattern as turnTimeoutMs).
 */
export function normalizeDshRuntime(value: unknown): 'official' | 'tui' | undefined {
  return value === 'official' || value === 'tui' ? value : undefined;
}

export function normalizeDshProfile(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  return /^[a-zA-Z0-9_-]+$/.test(name) ? name : undefined;
}

export function configureLarkClientHttpTimeout(client: unknown): void {
  const defaults = (client as { httpInstance?: { defaults?: { timeout?: number } } } | null)
    ?.httpInstance?.defaults;
  if (defaults) defaults.timeout = LARK_REQUEST_TIMEOUT_MS;
}

/**
 * A dedicated SDK http instance for media uploads. The official SDK shares ONE
 * module-level axios singleton across every `Client` (verified: two clients
 * report the same `httpInstance`), and its typed `image.create`/`file.create`
 * expose no per-request timeout hook — so the only knob for uploads is a
 * separate instance. `defaultHttpInstance.create()` yields an independent axios
 * (its own `defaults`, not the shared one); we copy the SDK's own request UA and
 * response-unwrap interceptors so upload responses (`res.data` → `image_key`)
 * behave identically. Falls back to leaving the client on the shared instance
 * if the SDK ever stops exporting `defaultHttpInstance`, so a future SDK bump
 * degrades to "uploads keep the interactive timeout" rather than breaking.
 *
 * The pool additionally carries dedicated short-TTL keep-alive agents (see
 * utils/lark-http-pool.ts): without them a large upload over a lossy path can
 * land on a socket an intermediary silently half-closed, write its whole body,
 * then never receive a response — wedging every later upload on that pool.
 */
let cachedLarkUploadHttpPool: { instance: unknown } | null | undefined;
export function larkUploadHttpInstance(): unknown {
  if (cachedLarkUploadHttpPool !== undefined) return cachedLarkUploadHttpPool?.instance ?? null;
  cachedLarkUploadHttpPool = createLarkUploadHttpPool(
    larkSdk() as unknown as { defaultHttpInstance?: any },
    { timeoutMs: LARK_UPLOAD_TIMEOUT_MS },
  );
  return cachedLarkUploadHttpPool?.instance ?? null;
}

export type ChatReplyMode = 'chat' | 'new-topic' | 'shared' | 'chat-topic';
/** 普通群 @ 策略：always=必须 @｜topic=话题内免 @｜never=免 @｜ambient=免 @ 但 @ 别人时安静。 */
export type GroupMentionMode = 'always' | 'topic' | 'never' | 'ambient';
/** Where a bot shows native Context / Token usage on its Session cards. */
export type UsageDisplayMode = 'streaming' | 'footer' | 'off';
/** Default when a bot sets nothing: usage rides the live streaming card. */
export const DEFAULT_USAGE_DISPLAY: UsageDisplayMode = 'streaming';
export type ContentTriggerScope = 'topic' | 'regularGroup' | 'both';
export type ContentTriggerMatchType = 'keyword' | 'regex';
export type ContentTriggerActionType = 'start-or-wake-session';
export type MessageListenerSenderType = 'user' | 'bot';

export type { MessageListenerPrecheckConfig };

export interface MessageListenerConfig {
  enabled: boolean;
  /** Host-certified creator; client updates cannot assign or replace it. */
  creator?: import('./services/message-listener-identity.js').MessageListenerCreator;
  /** New save generation prevents deleted/recreated rules from reviving old runs. */
  executionRevision?: string;
  /** Opt in to closing listener-created sessions after successful completion. */
  autoCloseAfterCompletion?: boolean;
  name?: string;
  replyCardTitle?: string;
  workingDir?: string;
  prompt: string;
  senderPolicy?: {
    /**
     * all_except_excluded: listen to all matching sender types except excluded ids.
     * include_only: listen only to includeSenderOpenIds; empty include means none.
     */
    mode?: 'all_except_excluded' | 'include_only';
    includeSenderOpenIds?: string[];
    excludeSenderOpenIds?: string[];
    /**
     * Persisted sender KIND for each exclude id (open_id → 'user' | 'bot'), so
     * the runtime fail-close decision (all_except_excluded + unverified bot
     * sender) can tell a muted human from a muted bot WITHOUT guessing by id
     * prefix. Absent entries fall back to a conservative "maybe a bot".
     */
    excludeSenderKinds?: Record<string, 'user' | 'bot'>;
    includeSenderTypes?: MessageListenerSenderType[];
    excludeSenderTypes?: MessageListenerSenderType[];
    /** Default true. */
    excludeSelf?: boolean;
  };
  messagePolicy?: {
    /** Defaults to text + post. */
    includeMsgTypes?: string[];
    /** V1 only supports top-level group messages. */
    scope?: 'top_level';
  };
  /**
   * Optional daemon-side keyword pre-filter. No inclusion/exclusion terms =
   * match every message (legacy behavior). Text keywords use case-insensitive
   * substrings; identity keywords match native text/post @mentions by this
   * bot application's open_id, independent of display names / @_user_N keys.
   * A present but invalid/empty identity list fails closed.
   * `matchMode` 'any' (default) matches when at least one keyword hits; 'all'
   * requires every keyword to hit.
   * Any `excludeKeywords` substring hit always rejects the message, even when
   * positive text or identity terms match; exclusions do not use `matchMode`.
   *
   * V1 intentionally does NOT support regexes: the policy is evaluated on the
   * daemon main event loop for every inbound/backfilled message, and a user-
   * authored JS regex with catastrophic backtracking (e.g. `(a+)+$`, 6 chars)
   * freezes the whole multi-bot daemon for tens of seconds on a ~30-char
   * message. A regex mode can return later behind a linear-time engine (RE2).
   *
   * bots.json example:
   * `{"messageListeners":{"oc_xxx":{"enabled":true,"prompt":"...","contentPolicy":{"includeKeywords":["ask"],"includeMentionedOpenIds":["ou_example"],"matchMode":"all"}}}}`
   */
  contentPolicy?: ListenerContentPolicy;
  preflight?: import('./services/message-listener-preflight-config.js').ListenerPreflightConfig;
  replyPolicy?: {
    /** `thread` replies under the triggering message; `chat` posts at group top level. */
    mode?: import('./services/message-listener-reply-policy.js').MessageListenerReplyMode;
    /** V1 starts one session per matched message. */
    sessionMode?: 'per_message';
  };
  /**
   * Optional pre-session command hook evaluated before spawning a new listener
   * topic session. Disabled by default (`enabled !== true` skips completely).
   */
  precheck?: MessageListenerPrecheckConfig;
}

/** A group may opt out of its bot's default listener or replace it entirely. */
export type GroupMessageListenerOverride =
  | { mode: 'disabled' }
  | { mode: 'custom'; listener: MessageListenerConfig };

/**
 * 免@ 斜杠命令：普通群里旁人直接发一条配置内的命令（如 `/solve`，未 @ 任何 bot）
 * 时，把它当作对本 bot 的寻址，喂进该群已有的 chat-scope 会话续聊。
 *
 * 与 `messageListeners` 的分工：listener 是**观察者**（把消息包成
 * `<observed_message trusted="false">` + 配置的 prompt，每条命中新开一个话题会话）；
 * 这里是**命令通道**（原文直投既有会话）。两者语义不同，刻意不合并。
 *
 * 生效范围沿用 substituteMode 的惯用形状：`chats` 为空 = 所有群，非空 = 白名单；
 * `excludedChats` deny-wins。判定见 services/command-trigger.ts。
 */
export interface CommandTriggerCommand {
  /** 小写、`/` 开头的裸命令词。botmux 保留命令在运行期被硬拒
   *  （reservedCommandKind），dashboard 保存时也会拒绝写入。 */
  cmd: string;
  /**
   * 命中后交给 Agent 的 prompt 模板 —— 命令的**行为定义**。
   *
   * 不填则把用户原文投给会话（Agent 只看到 `/solve xxx` 这段文本，做什么由模型
   * 自己判断）。填了则用模板替换原文：`{args}` 会被替换成命令后面那段文本；模板
   * 里没有 `{args}` 时，参数追加在模板末尾（宁可多一段也不静默丢掉用户输入）。
   *
   * 模板对 **@ 与免@ 两条路径同样生效**：一条命令的含义不该取决于发的时候有没有
   * @ bot，否则「@ 了就变成另一种行为」反而是特例。免@ 放行是寻址问题，模板是
   * 行为问题，两者正交。
   */
  prompt?: string;
}

export interface CommandTriggerConfig {
  enabled: boolean;
  /** 免@ 生效的命令白名单，每条可带自己的 prompt 模板。 */
  commands: CommandTriggerCommand[];
  /** 可选的群白名单。留空/缺省 = 所有普通群。 */
  chats?: string[];
  /** 可选的群黑名单。deny-wins（同时出现在 chats 里也不生效）。 */
  excludedChats?: string[];
}

export interface SummaryRangeConfig {
  /** 0 means no count limit; omitted defaults to 50. */
  limit?: number;
  /** 0 means no time limit; omitted defaults to 24 hours. */
  sinceHours?: number;
}

export interface ContentTriggerConfig {
  name: string;
  enabled: boolean;
  scope: ContentTriggerScope;
  /**
   * Default false. When true, this trigger may be matched by non-@ messages
   * authored by other bots. The current bot's own messages are still ignored.
   */
  allowBotMessages?: boolean;
  match: {
    type: ContentTriggerMatchType;
    pattern: string;
    caseSensitive: boolean;
  };
  history: {
    topic: {
      mode: 'current-thread';
    };
    regularGroup: {
      mode: 'recent-messages';
      /** 0 means no count limit; omitted defaults to 50. */
      limit?: number;
      /** 0 means no time limit; omitted means no time limit. */
      sinceHours?: number;
    };
  };
  action: {
    type: ContentTriggerActionType;
    prompt: string;
  };
}

function normalizeFeedbackWebhookConfig(raw: unknown): { destinations: FeedbackWebhookDestination[] } | undefined {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as any).destinations)) return undefined;
  const seen = new Set<string>();
  const destinations: FeedbackWebhookDestination[] = [];
  for (const item of (raw as any).destinations) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const url = typeof item.url === 'string' ? item.url.trim() : '';
    const secretRef = typeof item.secretRef === 'string' ? item.secretRef.trim() : '';
    const eventTypes = Array.isArray(item.eventTypes)
      ? [...new Set(item.eventTypes.filter((type: unknown) => type === 'turn.completed' || type === 'feedback.revised'))] as Array<'turn.completed' | 'feedback.revised'>
      : [];
    if (!id || seen.has(id) || !url || !secretRef || eventTypes.length === 0) continue;
    seen.add(id);
    destinations.push({ id, enabled: item.enabled !== false, url, eventTypes, secretRef,
      ...(Number.isInteger(item.timeoutMs) && item.timeoutMs > 0 ? { timeoutMs: Math.min(item.timeoutMs, 30_000) } : {}) });
  }
  return destinations.length ? { destinations } : undefined;
}

function normalizeChatReplyModeConfig(raw: unknown): ChatReplyMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'chat') return 'chat';
  if (v === 'chat-topic' || v === 'chattopic' || v === 'chat_topic') return 'chat-topic';
  if (v === 'new-topic' || v === 'newtopic' || v === 'thread') return 'new-topic';
  if (v === 'topic' || v === 'shared' || v === 'share' || v === 'alias' || v === 'topic-alias' || v === 'topic_alias') return 'shared';
  return undefined;
}

function normalizeGroupMentionModeConfig(raw: unknown): GroupMentionMode | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'always' || v === 'topic' || v === 'never' || v === 'ambient') return v;
  return undefined;
}

function normalizeContentTriggerScope(raw: unknown): ContentTriggerScope | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  if (v === 'both' || v === 'all') return 'both';
  if (v === 'topic' || v === 'thread' || v === 'topic-group' || v === 'topic_group') return 'topic';
  if (v === 'regulargroup' || v === 'regular-group' || v === 'regular_group' || v === 'group') return 'regularGroup';
  return undefined;
}

function normalizeMessageListenerSenderType(raw: unknown): MessageListenerSenderType | undefined {
  if (raw === 'user' || raw === 'human') return 'user';
  if (raw === 'bot' || raw === 'app') return 'bot';
  return undefined;
}

function normalizeNonNegativeInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number') return undefined;
  if (!Number.isInteger(raw) || raw < 0) return undefined;
  return raw;
}

function normalizePositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number') return undefined;
  if (!Number.isInteger(raw) || raw <= 0) return undefined;
  return raw;
}

function normalizeNonEmptyString(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function normalizeTimeZone(raw: unknown): string | undefined {
  const timeZone = normalizeNonEmptyString(raw);
  if (!timeZone) return undefined;
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone }).format(new Date(0));
    return timeZone;
  } catch {
    logger.warn(`vcMeetingAgent.timeZone ignored: invalid IANA time zone ${JSON.stringify(timeZone)}`);
    return undefined;
  }
}

function normalizeVcMeetingAgentConfig(raw: unknown): VcMeetingAgentConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const out: VcMeetingAgentConfig = {};
  const listenerPolicy = normalizeVcMeetingListenerPolicy(entry.listenerPolicy);
  if (listenerPolicy) out.listenerPolicy = listenerPolicy;
  const listenerChatPolicy = normalizeVcMeetingListenerChatPolicy(entry.listenerChatPolicy);
  if (listenerChatPolicy) out.listenerChatPolicy = listenerChatPolicy;
  // VC 默认对每个连着飞书的 bot 生效(vcMeetingAgentConfigActive:enabled!==false),
  // 所以 enabled:false 是**显式退出**,必须原样保留——只留 true 会把 false round-trip
  // 成 undefined(=默认开),让"关掉这个 bot 的会议"重载即失效。
  if (entry.inviterManagementEnabled === true) out.inviterManagementEnabled = true;
  else if (entry.inviterManagementEnabled === false) out.inviterManagementEnabled = false;
  if (Number.isSafeInteger(entry.inviterManagementEnabledAt) && Number(entry.inviterManagementEnabledAt) >= 0) {
    out.inviterManagementEnabledAt = Number(entry.inviterManagementEnabledAt);
  }
  if (entry.enabled === true) out.enabled = true;
  else if (entry.enabled === false) out.enabled = false;
  const notificationChatId = normalizeNonEmptyString(entry.notificationChatId);
  const listenerChatId = normalizeNonEmptyString(entry.listenerChatId);
  const attentionTargetOpenId = normalizeNonEmptyString(entry.attentionTargetOpenId);
  const larkCliProfile = normalizeNonEmptyString(entry.larkCliProfile);
  const timeZone = normalizeTimeZone(entry.timeZone ?? entry.timezone);
  const inviteTtlMs = normalizePositiveInt(entry.inviteTtlMs);
  const stabilizeMs = normalizePositiveInt(entry.stabilizeMs);
  const flushIntervalMs = normalizePositiveInt(entry.flushIntervalMs);
  const realtimeVoice = normalizeVcMeetingRealtimeVoiceConfig(entry.realtimeVoice);
  const meetingConsumer = normalizeVcMeetingConsumerConfig(entry.meetingConsumer);
  if (notificationChatId) out.notificationChatId = notificationChatId;
  if (listenerChatId) out.listenerChatId = listenerChatId;
  if (attentionTargetOpenId) out.attentionTargetOpenId = attentionTargetOpenId;
  if (larkCliProfile) out.larkCliProfile = larkCliProfile;
  if (timeZone) out.timeZone = timeZone;
  if (inviteTtlMs !== undefined) out.inviteTtlMs = inviteTtlMs;
  if (stabilizeMs !== undefined) out.stabilizeMs = stabilizeMs;
  if (flushIntervalMs !== undefined) out.flushIntervalMs = flushIntervalMs;
  if (realtimeVoice) out.realtimeVoice = realtimeVoice;
  if (meetingConsumer) out.meetingConsumer = meetingConsumer;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeVcMeetingConsumerConfig(raw: unknown): VcMeetingConsumerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const out: VcMeetingConsumerConfig = {};
  if (entry.enabled === true) out.enabled = true;
  if (entry.enabled === false) out.enabled = false;
  const selectionTimeoutMs = normalizePositiveInt(entry.selectionTimeoutMs);
  const injectIntervalMs = normalizePositiveInt(entry.injectIntervalMs);
  const minBatchChars = normalizePositiveInt(entry.minBatchChars);
  const minBatchItems = normalizePositiveInt(entry.minBatchItems);
  const maxInjectIntervalMs = normalizePositiveInt(entry.maxInjectIntervalMs);
  if (selectionTimeoutMs !== undefined) out.selectionTimeoutMs = selectionTimeoutMs;
  if (injectIntervalMs !== undefined) out.injectIntervalMs = injectIntervalMs;
  if (minBatchChars !== undefined) out.minBatchChars = minBatchChars;
  if (minBatchItems !== undefined) out.minBatchItems = minBatchItems;
  if (maxInjectIntervalMs !== undefined) out.maxInjectIntervalMs = maxInjectIntervalMs;
  if (entry.textOutputPolicy === 'allow' || entry.textOutputPolicy === 'approval' || entry.textOutputPolicy === 'deny') {
    out.textOutputPolicy = entry.textOutputPolicy;
  }
  if (entry.voiceOutputPolicy === 'allow' || entry.voiceOutputPolicy === 'approval' || entry.voiceOutputPolicy === 'deny') {
    out.voiceOutputPolicy = entry.voiceOutputPolicy;
  }

  // per-bot 从共享目录挑的默认角色。与 consumerProfiles 无关(bot 继承目录、不拥有
  // 预设),故无条件归一化,不触发 legacy "consumerProfiles required" resolver 门。
  // 空串/空白 = 「跟随全局默认」,等同没配。
  const catalogDefaultConsumerId = normalizeNonEmptyString(entry.catalogDefaultConsumerId);
  if (catalogDefaultConsumerId) out.catalogDefaultConsumerId = catalogDefaultConsumerId;

  if (Object.prototype.hasOwnProperty.call(entry, 'defaultProfileBootstrap')) {
    const marker = entry.defaultProfileBootstrap;
    const path = 'vcMeetingAgent.meetingConsumer.defaultProfileBootstrap';
    if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
      strictConfigError(path, 'must be an object');
    }
    const markerEntry = marker as Record<string, unknown>;
    const allowedKeys = new Set(['generatorVersion', 'profileId', 'configHash']);
    const unknownKeys = Object.keys(markerEntry).filter(key => !allowedKeys.has(key));
    if (unknownKeys.length > 0) {
      strictConfigError(path, `unknown field(s): ${unknownKeys.join(', ')}`);
    }
    const generatorVersion = normalizePositiveInt(markerEntry.generatorVersion);
    const profileId = normalizeNonEmptyString(markerEntry.profileId);
    const configHash = normalizeNonEmptyString(markerEntry.configHash);
    if (generatorVersion === undefined) strictConfigError(`${path}.generatorVersion`, 'must be a positive integer');
    if (!profileId) strictConfigError(`${path}.profileId`, 'must be a non-empty string');
    if (!configHash || !/^sha256:[0-9a-f]{64}$/u.test(configHash)) {
      strictConfigError(`${path}.configHash`, 'must be a sha256:<64 lowercase hex> value');
    }
    out.defaultProfileBootstrap = { generatorVersion, profileId, configHash };
  }

  if (Object.prototype.hasOwnProperty.call(entry, 'consumerProfiles')) {
    out.consumerProfiles = normalizeVcMeetingConsumerProfiles(entry.consumerProfiles);
    if (Object.prototype.hasOwnProperty.call(entry, 'defaultConsumerIds')) {
      out.defaultConsumerIds = normalizeStrictStringList(
        entry.defaultConsumerIds,
        'vcMeetingAgent.meetingConsumer.defaultConsumerIds',
      );
    }
    if (entry.defaultMode === 'listenOnly' || entry.defaultMode === 'agents') {
      out.defaultMode = entry.defaultMode;
    } else if (entry.defaultMode !== undefined && entry.defaultMode !== 'agent') {
      throw new Error(
        'vcMeetingAgent.meetingConsumer.defaultMode must be listenOnly or agents when consumerProfiles is present',
      );
    }

    const legacyFields = [
      'defaultAgentAppId',
      'defaultAgent',
      'agentCandidates',
      'agents',
      ...(entry.defaultMode === 'agent' ? ['defaultMode=agent'] : []),
    ].filter((field) => field.includes('=') || Object.prototype.hasOwnProperty.call(entry, field));
    if (legacyFields.length > 0) {
      logger.warn(
        `vcMeetingAgent.meetingConsumer.consumerProfiles is present; ignoring legacy fields: ${legacyFields.join(', ')}`,
      );
    }

    const resolution = resolveVcMeetingConsumerProfiles(out);
    if (!resolution.ok) throw new Error(resolution.errors.join('; '));
  } else {
    if (entry.defaultMode === 'listenOnly' || entry.defaultMode === 'agent') out.defaultMode = entry.defaultMode;
    const defaultAgentAppId = normalizeNonEmptyString(entry.defaultAgentAppId)
      ?? normalizeNonEmptyString(entry.defaultAgent);
    const candidates = normalizeVcMeetingConsumerCandidates(entry.agentCandidates ?? entry.agents);
    if (defaultAgentAppId) out.defaultAgentAppId = defaultAgentAppId;
    if (candidates.length > 0) out.agentCandidates = candidates;
  }
  if (out.defaultProfileBootstrap && out.consumerProfiles === undefined) {
    strictConfigError(
      'vcMeetingAgent.meetingConsumer.defaultProfileBootstrap',
      'requires consumerProfiles',
    );
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const VC_MEETING_CONSUMER_ACTIVITY_TYPES = [
  'participant_joined',
  'participant_left',
  'chat_received',
  'transcript_received',
  'magic_share_started',
  'magic_share_ended',
] as const satisfies readonly VcMeetingActivityType[];

const VC_MEETING_CONSUMER_MANAGED_SINKS = [
  'meeting_text',
  'meeting_voice',
] as const satisfies readonly VcMeetingConsumerManagedSink[];

const VC_MEETING_LISTENER_OUTPUT_PLACEMENTS = ['auto', 'chat', 'topic'] as const;

const VC_MEETING_OUTPUT_CAPABILITY = 'meeting.output.request';
const VC_MEETING_LISTENER_OUTPUT_CAPABILITY = 'listener.output.request';
const VC_MEETING_CONSUMER_PROFILE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VC_MEETING_CONSUMER_RESERVED_PROFILE_IDS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

function strictConfigError(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function validateVcMeetingConsumerProfileId(id: string, path: string): void {
  if (VC_MEETING_CONSUMER_RESERVED_PROFILE_IDS.has(id)) {
    strictConfigError(path, `${JSON.stringify(id)} is reserved`);
  }
  if (!VC_MEETING_CONSUMER_PROFILE_ID_RE.test(id)) {
    strictConfigError(path, 'must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}');
  }
}

function normalizeStrictStringList(raw: unknown, path: string): string[] {
  if (!Array.isArray(raw)) strictConfigError(path, 'must be an array');
  const out: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const value = normalizeNonEmptyString(raw[index]);
    if (!value) strictConfigError(`${path}[${index}]`, 'must be a non-empty string');
    if (seen.has(value)) strictConfigError(`${path}[${index}]`, `duplicates ${JSON.stringify(value)}`);
    seen.add(value);
    out.push(value);
  }
  return out;
}

function normalizeVcMeetingConsumerProfileFilter(
  raw: unknown,
  path: string,
): VcMeetingConsumerProfileConfig['filter'] | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    strictConfigError(path, 'must be an object');
  }
  const entry = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(entry).filter(key => key !== 'activityTypes');
  if (unknownKeys.length > 0) {
    strictConfigError(path, `unsupported filter field(s): ${unknownKeys.join(', ')}`);
  }
  if (entry.activityTypes === undefined) return undefined;
  const activityTypes = normalizeStrictStringList(entry.activityTypes, `${path}.activityTypes`);
  for (let index = 0; index < activityTypes.length; index += 1) {
    if (!(VC_MEETING_CONSUMER_ACTIVITY_TYPES as readonly string[]).includes(activityTypes[index]!)) {
      strictConfigError(
        `${path}.activityTypes[${index}]`,
        `unsupported activity type ${JSON.stringify(activityTypes[index])}`,
      );
    }
  }
  return activityTypes.length > 0
    ? { activityTypes: activityTypes as VcMeetingActivityType[] }
    : undefined;
}

function normalizeVcMeetingConsumerOwnedSinks(
  raw: unknown,
  path: string,
  capabilities: readonly string[],
): VcMeetingConsumerManagedSink[] | undefined {
  if (raw === undefined) return undefined;
  const sinks = normalizeStrictStringList(raw, path);
  for (let index = 0; index < sinks.length; index += 1) {
    const sink = sinks[index]!;
    if (sink === 'listener_notice') {
      strictConfigError(`${path}[${index}]`, 'listener_notice is reserved for the daemon system principal');
    }
    if (!(VC_MEETING_CONSUMER_MANAGED_SINKS as readonly string[]).includes(sink)) {
      strictConfigError(`${path}[${index}]`, `unsupported owned sink ${JSON.stringify(sink)} in MA-P1 slice 1A`);
    }
    if (!capabilities.includes(VC_MEETING_OUTPUT_CAPABILITY)) {
      strictConfigError(
        `${path}[${index}]`,
        `${sink} requires capability ${VC_MEETING_OUTPUT_CAPABILITY}`,
      );
    }
  }
  return sinks.length > 0 ? sinks as VcMeetingConsumerManagedSink[] : undefined;
}

function normalizeVcMeetingListenerDelivery(
  raw: unknown,
  path: string,
): VcMeetingConsumerProfileConfig['listenerDelivery'] | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    strictConfigError(path, 'must be an object');
  }
  const entry = raw as Record<string, unknown>;
  const unknownKeys = Object.keys(entry).filter(key => key !== 'placement');
  if (unknownKeys.length > 0) {
    strictConfigError(path, `unknown field(s): ${unknownKeys.join(', ')}`);
  }
  if (!(VC_MEETING_LISTENER_OUTPUT_PLACEMENTS as readonly unknown[]).includes(entry.placement)) {
    strictConfigError(`${path}.placement`, 'must be auto, chat, or topic');
  }
  return { placement: entry.placement as 'auto' | 'chat' | 'topic' };
}

export function normalizeVcMeetingConsumerProfiles(raw: unknown): VcMeetingConsumerProfileConfig[] {
  const path = 'vcMeetingAgent.meetingConsumer.consumerProfiles';
  if (!Array.isArray(raw)) strictConfigError(path, 'must be an array');
  return raw.map((value, index) => {
    const profilePath = `${path}[${index}]`;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      strictConfigError(profilePath, 'must be an object');
    }
    const entry = value as Record<string, unknown>;
    const allowedKeys = new Set([
      'id',
      'agentAppId',
      'label',
      'role',
      'instructions',
      'filter',
      'responseMode',
      'listenerDelivery',
      'capabilities',
      'ownedSinks',
    ]);
    const unknownKeys = Object.keys(entry).filter(key => !allowedKeys.has(key));
    if (unknownKeys.length > 0) {
      strictConfigError(profilePath, `unknown field(s): ${unknownKeys.join(', ')}`);
    }
    const id = normalizeNonEmptyString(entry.id);
    if (!id) strictConfigError(`${profilePath}.id`, 'must be a non-empty string');
    validateVcMeetingConsumerProfileId(id, `${profilePath}.id`);
    const agentAppId = normalizeNonEmptyString(entry.agentAppId);
    if (!agentAppId) strictConfigError(`${profilePath}.agentAppId`, 'must be a non-empty string');
    const role = normalizeNonEmptyString(entry.role);
    if (!role) strictConfigError(`${profilePath}.role`, 'must be a non-empty string');
    if (role.length > 256) strictConfigError(`${profilePath}.role`, 'must be at most 256 characters');
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(role)) {
      strictConfigError(`${profilePath}.role`, 'must be a single printable line');
    }
    if (role.toLowerCase().includes('botmux_role_instructions')) {
      strictConfigError(`${profilePath}.role`, 'contains a reserved botmux instruction marker');
    }
    const normalizedInstructions = normalizeVcMeetingProfileInstructions(entry.instructions);
    if (!normalizedInstructions.ok) {
      strictConfigError(`${profilePath}.instructions`, normalizedInstructions.error);
    }
    if (entry.label !== undefined && !normalizeNonEmptyString(entry.label)) {
      strictConfigError(`${profilePath}.label`, 'must be a non-empty string when present');
    }
    if (entry.responseMode !== 'silent' && entry.responseMode !== 'listener_thread') {
      strictConfigError(`${profilePath}.responseMode`, 'must be silent or listener_thread');
    }
    const capabilities = normalizeStrictStringList(entry.capabilities, `${profilePath}.capabilities`);
    const filter = normalizeVcMeetingConsumerProfileFilter(entry.filter, `${profilePath}.filter`);
    const ownedSinks = normalizeVcMeetingConsumerOwnedSinks(
      entry.ownedSinks,
      `${profilePath}.ownedSinks`,
      capabilities,
    );
    const listenerDelivery = normalizeVcMeetingListenerDelivery(
      entry.listenerDelivery,
      `${profilePath}.listenerDelivery`,
    );
    return {
      id,
      agentAppId,
      ...(normalizeNonEmptyString(entry.label) ? { label: normalizeNonEmptyString(entry.label) } : {}),
      role,
      ...(normalizedInstructions.instructions
        ? { instructions: normalizedInstructions.instructions }
        : {}),
      ...(filter ? { filter } : {}),
      responseMode: entry.responseMode,
      ...(listenerDelivery ? { listenerDelivery } : {}),
      capabilities,
      ...(ownedSinks ? { ownedSinks } : {}),
    };
  });
}

export type VcMeetingConsumerProfileResolution =
  | {
      ok: true;
      source: 'legacy';
      profiles: readonly [];
      selectedProfiles: readonly [];
    }
  | {
      ok: true;
      source: 'profiles';
      profiles: readonly VcMeetingConsumerProfileConfig[];
      selectedProfiles: readonly VcMeetingConsumerProfileConfig[];
    }
  | {
      ok: false;
      source: 'legacy' | 'profiles';
      errors: string[];
    };

/**
 * Resolve and validate a profile-mode selection. The daemon can call this again
 * for card selections; config parsing calls it for the default selection.
 * Legacy configs deliberately return `source: legacy` without synthesizing
 * profiles so the existing dynamic-candidate/single-select path stays intact.
 */
export function resolveVcMeetingConsumerProfiles(
  config: VcMeetingConsumerConfig,
  selectedConsumerIds?: readonly string[],
): VcMeetingConsumerProfileResolution {
  if (config.consumerProfiles === undefined) {
    if (config.defaultMode === 'agents' || config.defaultConsumerIds !== undefined) {
      return {
        ok: false,
        source: 'legacy',
        errors: ['consumerProfiles is required for defaultMode=agents/defaultConsumerIds'],
      };
    }
    return { ok: true, source: 'legacy', profiles: [], selectedProfiles: [] };
  }

  const errors: string[] = [];
  const profiles = config.consumerProfiles;
  const byId = new Map<string, VcMeetingConsumerProfileConfig>();
  for (let index = 0; index < profiles.length; index += 1) {
    const profile = profiles[index]!;
    if (VC_MEETING_CONSUMER_RESERVED_PROFILE_IDS.has(profile.id)) {
      errors.push(`consumerProfiles[${index}].id ${JSON.stringify(profile.id)} is reserved`);
    } else if (!VC_MEETING_CONSUMER_PROFILE_ID_RE.test(profile.id)) {
      errors.push(`consumerProfiles[${index}].id must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}`);
    }
    if (byId.has(profile.id)) {
      errors.push(`consumerProfiles[${index}].id duplicates ${JSON.stringify(profile.id)}`);
    } else {
      byId.set(profile.id, profile);
    }
    for (const sink of profile.ownedSinks ?? []) {
      if (sink === ('listener_notice' as VcMeetingConsumerManagedSink)) {
        errors.push(`consumerProfiles[${index}].ownedSinks: listener_notice is reserved`);
      } else if (!(VC_MEETING_CONSUMER_MANAGED_SINKS as readonly string[]).includes(sink)) {
        errors.push(`consumerProfiles[${index}].ownedSinks: unsupported sink ${JSON.stringify(sink)}`);
      } else if (!profile.capabilities.includes(VC_MEETING_OUTPUT_CAPABILITY)) {
        errors.push(`consumerProfiles[${index}].ownedSinks: ${sink} requires ${VC_MEETING_OUTPUT_CAPABILITY}`);
      }
    }
    if (profile.responseMode === 'listener_thread'
      && !profile.capabilities.includes(VC_MEETING_LISTENER_OUTPUT_CAPABILITY)) {
      errors.push(
        `consumerProfiles[${index}].responseMode: listener_thread requires ${VC_MEETING_LISTENER_OUTPUT_CAPABILITY}`,
      );
    }
  }

  for (const [index, id] of (config.defaultConsumerIds ?? []).entries()) {
    if (!byId.has(id)) errors.push(`defaultConsumerIds[${index}] references unknown profile ${JSON.stringify(id)}`);
  }
  const selectedIds = [...(selectedConsumerIds ?? config.defaultConsumerIds ?? [])];
  if (selectedConsumerIds === undefined && config.defaultMode === 'agents' && selectedIds.length === 0) {
    errors.push('defaultMode=agents requires at least one defaultConsumerId');
  }

  const selectedProfiles: VcMeetingConsumerProfileConfig[] = [];
  const seenIds = new Set<string>();
  const selectedByAgent = new Map<string, string>();
  const selectedBySink = new Map<VcMeetingConsumerManagedSink, string>();
  let selectedListenerThreadProfile: string | undefined;
  for (let index = 0; index < selectedIds.length; index += 1) {
    const id = selectedIds[index]!;
    if (seenIds.has(id)) {
      errors.push(`selectedConsumerIds[${index}] duplicates ${JSON.stringify(id)}`);
      continue;
    }
    seenIds.add(id);
    const profile = byId.get(id);
    if (!profile) {
      errors.push(`selectedConsumerIds[${index}] references unknown profile ${JSON.stringify(id)}`);
      continue;
    }
    selectedProfiles.push(profile);
    const priorAgentProfile = selectedByAgent.get(profile.agentAppId);
    if (priorAgentProfile) {
      errors.push(
        `selected profiles ${JSON.stringify(priorAgentProfile)} and ${JSON.stringify(profile.id)} share agentAppId ${JSON.stringify(profile.agentAppId)}`,
      );
    } else {
      selectedByAgent.set(profile.agentAppId, profile.id);
    }
    for (const sink of profile.ownedSinks ?? []) {
      const priorSinkProfile = selectedBySink.get(sink);
      if (priorSinkProfile) {
        errors.push(
          `selected profiles ${JSON.stringify(priorSinkProfile)} and ${JSON.stringify(profile.id)} both own sink ${JSON.stringify(sink)}`,
        );
      } else {
        selectedBySink.set(sink, profile.id);
      }
    }
    if (profile.responseMode === 'listener_thread') {
      if (selectedListenerThreadProfile) {
        errors.push(
          `selected profiles ${JSON.stringify(selectedListenerThreadProfile)} and ${JSON.stringify(profile.id)} both use responseMode "listener_thread"`,
        );
      } else {
        selectedListenerThreadProfile = profile.id;
      }
    }
  }

  return errors.length > 0
    ? { ok: false, source: 'profiles', errors }
    : { ok: true, source: 'profiles', profiles, selectedProfiles };
}

function normalizeVcMeetingConsumerCandidates(raw: unknown): VcMeetingConsumerAgentConfig[] {
  if (!Array.isArray(raw)) return [];
  const out: VcMeetingConsumerAgentConfig[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    let larkAppId: string | undefined;
    let label: string | undefined;
    if (typeof item === 'string') {
      larkAppId = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const entry = item as Record<string, unknown>;
      larkAppId = normalizeNonEmptyString(entry.larkAppId) ?? normalizeNonEmptyString(entry.appId);
      label = normalizeNonEmptyString(entry.label) ?? normalizeNonEmptyString(entry.name);
    }
    if (!larkAppId || seen.has(larkAppId)) continue;
    seen.add(larkAppId);
    out.push({
      larkAppId,
      ...(label ? { label } : {}),
    });
  }
  return out;
}

function normalizeVcMeetingRealtimeVoiceConfig(raw: unknown): VcMeetingRealtimeVoiceConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const out: VcMeetingRealtimeVoiceConfig = {};
  // 实时语音默认开启(vcMeetingRealtimeVoiceEnabled:enabled!==false),enabled:false 是
  // 显式关闭,必须保留——只留 true 会让"关掉实时语音"round-trip 成 undefined(=默认开)。
  if (entry.enabled === true) out.enabled = true;
  else if (entry.enabled === false) out.enabled = false;
  const sampleRate = normalizePositiveInt(entry.sampleRate);
  const channels = normalizePositiveInt(entry.channels);
  const frameMs = normalizePositiveInt(entry.frameMs);
  const testSpeakOnStartText = normalizeNonEmptyString(entry.testSpeakOnStartText);
  if (sampleRate !== undefined) out.sampleRate = sampleRate;
  if (channels !== undefined) out.channels = channels;
  if (frameMs !== undefined) out.frameMs = frameMs;
  if (testSpeakOnStartText) out.testSpeakOnStartText = testSpeakOnStartText;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p: unknown): p is string => typeof p === 'string' && !!p.trim())
    .map((p) => p.trim());
}

/** Sandbox path lists can narrow access (deny, readOnly under readWrite), so a
 *  mistyped value must fail the load like a mistyped `sandbox` mode: read as
 *  an empty list it would silently widen the sandbox. null stays "not set". */
function sandboxPathList(raw: unknown, field: string, i: number): string[] {
  if (raw != null && (!Array.isArray(raw) || raw.some(p => typeof p !== 'string'))) {
    throw new Error(`Bot config [${i}]: ${field} must be an array of path strings, got ${JSON.stringify(raw)}`);
  }
  return normalizeStringList(raw);
}

/** bots.json `herdrIdlePollMaxMs`: a bad value must not stop the daemon, so it
 *  is dropped with a warning and the backend keeps its default cap. */
function parseHerdrIdlePollMaxMs(raw: unknown, i: number): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = normalizeHerdrIdlePollMaxMs(raw);
  if (value === undefined) {
    logger.warn(`Bot config [${i}]: herdrIdlePollMaxMs ignored, expected an integer ${MIN_HERDR_IDLE_POLL_MAX_MS}-${MAX_HERDR_IDLE_POLL_MAX_MS}, got ${JSON.stringify(raw)}; using default ${DEFAULT_HERDR_IDLE_POLL_MAX_MS}`);
  }
  return value;
}

function normalizeSummaryRange(raw: unknown): SummaryRangeConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const out: SummaryRangeConfig = {};
  const limit = normalizeNonNegativeInt(entry.limit);
  const sinceHours = normalizeNonNegativeInt(entry.sinceHours);
  if (limit !== undefined) out.limit = limit;
  if (sinceHours !== undefined) out.sinceHours = sinceHours;
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeContentTriggers(raw: unknown, botIndex: number): ContentTriggerConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ContentTriggerConfig[] = [];

  raw.forEach((item, triggerIndex) => {
    const loc = `Bot config [${botIndex}] contentTriggers[${triggerIndex}]`;
    const drop = (reason: string) => logger.warn(`${loc} ignored: ${reason}`);
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      drop('must be an object');
      return;
    }
    const entry = item as Record<string, unknown>;
    const name = typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim()
      : `content-trigger-${triggerIndex + 1}`;
    const enabled = entry.enabled !== false;
    const scope = normalizeContentTriggerScope(entry.scope);
    if (!scope) {
      drop(`invalid scope ${JSON.stringify(entry.scope)}`);
      return;
    }

    const matchRaw = entry.match;
    if (!matchRaw || typeof matchRaw !== 'object' || Array.isArray(matchRaw)) {
      drop('match must be an object');
      return;
    }
    const match = matchRaw as Record<string, unknown>;
    const type = match.type === 'keyword' || match.type === 'regex' ? match.type : undefined;
    if (!type) {
      drop(`invalid match.type ${JSON.stringify(match.type)}`);
      return;
    }
    const pattern = typeof match.pattern === 'string' ? match.pattern : '';
    if (!pattern) {
      drop('match.pattern must be a non-empty string');
      return;
    }
    const caseSensitive = match.caseSensitive === true;
    if (type === 'regex') {
      try {
        // Validate only. Runtime recompiles defensively in case an in-memory
        // config is mutated after startup.
        new RegExp(pattern, caseSensitive ? 'u' : 'iu');
      } catch (err) {
        drop(`invalid regex ${JSON.stringify(pattern)} (${err instanceof Error ? err.message : String(err)})`);
        return;
      }
    }

    const actionRaw = entry.action;
    if (!actionRaw || typeof actionRaw !== 'object' || Array.isArray(actionRaw)) {
      drop('action must be an object');
      return;
    }
    const action = actionRaw as Record<string, unknown>;
    if (action.type !== 'start-or-wake-session') {
      drop(`invalid action.type ${JSON.stringify(action.type)}`);
      return;
    }
    const prompt = typeof action.prompt === 'string' ? action.prompt.trim() : '';
    if (!prompt) {
      drop('action.prompt must be a non-empty string');
      return;
    }

    const historyRaw = entry.history && typeof entry.history === 'object' && !Array.isArray(entry.history)
      ? entry.history as Record<string, unknown>
      : {};
    const topicRaw = historyRaw.topic && typeof historyRaw.topic === 'object' && !Array.isArray(historyRaw.topic)
      ? historyRaw.topic as Record<string, unknown>
      : {};
    const regularRaw = historyRaw.regularGroup && typeof historyRaw.regularGroup === 'object' && !Array.isArray(historyRaw.regularGroup)
      ? historyRaw.regularGroup as Record<string, unknown>
      : {};
    const topicMode = topicRaw.mode === undefined || topicRaw.mode === 'current-thread'
      ? 'current-thread'
      : undefined;
    if (!topicMode) {
      drop(`invalid history.topic.mode ${JSON.stringify(topicRaw.mode)}`);
      return;
    }
    const regularMode = regularRaw.mode === undefined || regularRaw.mode === 'recent-messages'
      ? 'recent-messages'
      : undefined;
    if (!regularMode) {
      drop(`invalid history.regularGroup.mode ${JSON.stringify(regularRaw.mode)}`);
      return;
    }
    const limit = regularRaw.limit === undefined ? 50 : normalizeNonNegativeInt(regularRaw.limit);
    if (limit === undefined) {
      drop(`invalid history.regularGroup.limit ${JSON.stringify(regularRaw.limit)}`);
      return;
    }
    const sinceHours = regularRaw.sinceHours === undefined ? undefined : normalizeNonNegativeInt(regularRaw.sinceHours);
    if (regularRaw.sinceHours !== undefined && sinceHours === undefined) {
      drop(`invalid history.regularGroup.sinceHours ${JSON.stringify(regularRaw.sinceHours)}`);
      return;
    }

    out.push({
      name,
      enabled,
      scope,
      ...(entry.allowBotMessages === true ? { allowBotMessages: true } : {}),
      match: { type, pattern, caseSensitive },
      history: {
        topic: { mode: 'current-thread' },
        regularGroup: {
          mode: 'recent-messages',
          limit,
          sinceHours,
        },
      },
      action: { type: 'start-or-wake-session', prompt },
    });
  });

  return out.length > 0 ? out : undefined;
}

function normalizeMessageListenerStringList(raw: unknown): string[] | undefined {
  const values = normalizeStringList(raw);
  return values.length > 0 ? [...new Set(values)] : undefined;
}

function normalizeMessageListenerSenderKinds(
  raw: unknown,
  excludeSenderOpenIds: string[] | undefined,
): Record<string, 'user' | 'bot'> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const allowed = excludeSenderOpenIds ? new Set(excludeSenderOpenIds) : undefined;
  const out: Record<string, 'user' | 'bot'> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || (allowed && !allowed.has(key))) continue;
    if (value === 'user' || value === 'bot') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeMessageListenerSenderTypes(raw: unknown): MessageListenerSenderType[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .map(normalizeMessageListenerSenderType)
    .filter((value): value is MessageListenerSenderType => !!value);
  return values.length > 0 ? [...new Set(values)] : undefined;
}

function normalizeMessageListenerConfig(raw: unknown, botIndex: number, chatId: string): MessageListenerConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  const prompt = normalizeNonEmptyString(entry.prompt);
  const enabled = entry.enabled === true;
  if (enabled && !prompt) {
    logger.warn(`Bot config [${botIndex}] messageListeners[${chatId}] ignored: enabled listener requires prompt`);
    return undefined;
  }

  const senderRaw = entry.senderPolicy && typeof entry.senderPolicy === 'object' && !Array.isArray(entry.senderPolicy)
    ? entry.senderPolicy as Record<string, unknown>
    : {};
  const senderPolicy: NonNullable<MessageListenerConfig['senderPolicy']> = {};
  const mode = senderRaw.mode === 'include_only' ? 'include_only' : 'all_except_excluded';
  const includeSenderOpenIds = normalizeMessageListenerStringList(senderRaw.includeSenderOpenIds);
  const excludeSenderOpenIds = normalizeMessageListenerStringList(senderRaw.excludeSenderOpenIds);
  const excludeSenderKinds = normalizeMessageListenerSenderKinds(senderRaw.excludeSenderKinds, excludeSenderOpenIds);
  const includeSenderTypes = normalizeMessageListenerSenderTypes(senderRaw.includeSenderTypes);
  const excludeSenderTypes = normalizeMessageListenerSenderTypes(senderRaw.excludeSenderTypes);
  if (mode !== 'all_except_excluded') senderPolicy.mode = mode;
  if (includeSenderOpenIds) senderPolicy.includeSenderOpenIds = includeSenderOpenIds;
  if (excludeSenderOpenIds) senderPolicy.excludeSenderOpenIds = excludeSenderOpenIds;
  if (excludeSenderKinds) senderPolicy.excludeSenderKinds = excludeSenderKinds;
  if (includeSenderTypes) senderPolicy.includeSenderTypes = includeSenderTypes;
  if (excludeSenderTypes) senderPolicy.excludeSenderTypes = excludeSenderTypes;
  if (senderRaw.excludeSelf === false) senderPolicy.excludeSelf = false;

  const messageRaw = entry.messagePolicy && typeof entry.messagePolicy === 'object' && !Array.isArray(entry.messagePolicy)
    ? entry.messagePolicy as Record<string, unknown>
    : {};
  const messagePolicy: NonNullable<MessageListenerConfig['messagePolicy']> = {};
  const includeMsgTypes = normalizeMessageListenerStringList(messageRaw.includeMsgTypes);
  if (includeMsgTypes) messagePolicy.includeMsgTypes = includeMsgTypes;
  messagePolicy.scope = 'top_level';

  const contentRaw = entry.contentPolicy && typeof entry.contentPolicy === 'object' && !Array.isArray(entry.contentPolicy)
    ? entry.contentPolicy as Record<string, unknown>
    : undefined;
  const contentPolicy = normalizeListenerContentPolicy(contentRaw);
  const preflight = chatId === 'global' ? undefined : normalizeListenerPreflight(entry.preflight);

  const precheckRaw = entry.precheck;
  const precheck = normalizeMessageListenerPrecheck(precheckRaw);
  if (precheckRaw !== undefined && !precheck && typeof precheckRaw === 'object' && precheckRaw !== null && (precheckRaw as Record<string, unknown>).enabled === true) {
    logger.warn(`Bot config [${botIndex}] messageListeners[${chatId}] precheck ignored: enabled precheck requires a non-empty command array`);
  }

  return {
    enabled,
    ...(normalizeMessageListenerCreator(entry.creator) ? { creator: normalizeMessageListenerCreator(entry.creator) } : {}),
    ...(typeof entry.executionRevision === 'string' && entry.executionRevision.length > 0 && entry.executionRevision.length <= 200
      ? { executionRevision: entry.executionRevision } : {}),
    ...(normalizeNonEmptyString(entry.name) ? { name: normalizeNonEmptyString(entry.name) } : {}),
    ...(entry.autoCloseAfterCompletion === true ? { autoCloseAfterCompletion: true } : {}),
    ...(normalizeNonEmptyString(entry.replyCardTitle) ? { replyCardTitle: normalizeNonEmptyString(entry.replyCardTitle) } : {}),
    ...(normalizeNonEmptyString(entry.workingDir) ? { workingDir: normalizeNonEmptyString(entry.workingDir) } : {}),
    prompt: prompt ?? '',
    ...(Object.keys(senderPolicy).length > 0 ? { senderPolicy } : {}),
    ...(Object.keys(messagePolicy).length > 0 ? { messagePolicy } : {}),
    ...(contentPolicy ? { contentPolicy } : {}),
    ...(preflight ? { preflight } : {}),
    replyPolicy: {
      mode: normalizeMessageListenerReplyMode(entry.replyPolicy && typeof entry.replyPolicy === 'object'
        ? (entry.replyPolicy as Record<string, unknown>).mode : undefined),
      sessionMode: 'per_message',
    },
    ...(precheck ? { precheck } : {}),
  };
}

function normalizeMessageListeners(raw: unknown, botIndex: number): Record<string, MessageListenerConfig> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, MessageListenerConfig> = {};
  for (const [chatId, listenerRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof chatId !== 'string' || !chatId.trim()) continue;
    const listener = normalizeMessageListenerConfig(listenerRaw, botIndex, chatId.trim());
    if (listener) out[chatId.trim()] = listener;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeGroupMessageListenerOverrides(raw: unknown, botIndex: number): Record<string, GroupMessageListenerOverride> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, GroupMessageListenerOverride> = {};
  for (const [chatId, overrideRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!chatId.trim() || !overrideRaw || typeof overrideRaw !== 'object' || Array.isArray(overrideRaw)) continue;
    const entry = overrideRaw as Record<string, unknown>;
    if (entry.mode === 'disabled') {
      out[chatId.trim()] = { mode: 'disabled' };
      continue;
    }
    if (entry.mode !== 'custom') continue;
    const listener = normalizeMessageListenerConfig(entry.listener, botIndex, chatId.trim());
    if (listener) out[chatId.trim()] = { mode: 'custom', listener };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A bots.json row may omit `cliId`. Historically that means claude-code, and such
 * a row can still carry a legacy `cliPathOverride`. Anything that derives a
 * selection from a RAW row must apply this same default, otherwise the selection
 * looks changed and preservation logic is skipped. Exported so there is exactly
 * one definition of the legacy default.
 */
export const LEGACY_DEFAULT_CLI_ID = 'claude-code';

export interface OncallChat {
  /** Lark chat_id (oc_xxx) the bot was pulled into. */
  chatId: string;
  /** Default working directory used for every new topic spawned in this chat. */
  workingDir: string;
}

/**
 * Canonicalize raw `oncallChats` from bots.json / a committed RMW snapshot to
 * the in-memory {@link OncallChat} shape: drop entries that are not objects
 * with string `chatId`/`workingDir` and keep only those two fields (strips
 * legacy extra keys). This is the single normalization boundary shared by
 * `loadBotConfigs`, the mtime disk refresh, and post-commit memory publish, so
 * a raw committed snapshot can never bypass loader filtering (#5885 review).
 */
export function normalizeOncallChats(raw: unknown): OncallChat[] {
  if (!Array.isArray(raw)) return [];
  const out: OncallChat[] = [];
  for (const c of raw) {
    if (c && typeof c === 'object'
      && typeof (c as { chatId?: unknown }).chatId === 'string'
      && typeof (c as { workingDir?: unknown }).workingDir === 'string') {
      out.push({ chatId: (c as { chatId: string }).chatId, workingDir: (c as { workingDir: string }).workingDir });
    }
  }
  return out;
}

/**
 * Canonicalize the auto-bind tombstone list to strings only. Mirrors the
 * `loadBotConfigs` filter; a missing/non-array field normalizes to `[]` so a
 * post-commit publish always represents the authoritative empty list instead
 * of skipping the in-memory update (#5885 review).
 */
export function normalizeAutoboundChats(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string');
}

/**
 * Per-bot default for new group chats:
 *   - `enabled`     — when true, group chats first observed after `since` are
 *                     auto-bound to oncall on their first new-topic.
 *   - `workingDir`  — the working directory used for the auto-bind. Required
 *                     when enabled (oncall semantics: chatId ↔ workingDir).
 *   - `since`       — epoch ms when the flag was switched on. Used to gate
 *                     "new vs old" against chat-first-seen-store. Chats that
 *                     existed before `since` are left untouched, matching
 *                     "新群聊生效，老群聊不变".
 */
export interface BotDefaultOncall {
  enabled: boolean;
  workingDir: string;
  since: number;
  traceDir?: string;
  traceGroupNameRegex?: string;
  traceGroupNameRegexEnabled?: boolean;
  traceScope?: TraceScope;
  /** Set fail-closed when a persisted config contained a non-empty invalid traceScope. */
  traceScopeInvalid?: true;
  traceIncludePrivate?: boolean;
  traceRetentionDays?: number;
  traceBytedcli?: true;
  traceThreadFollowup?: TraceFollowupSettings;
  traceChatFollowup?: TraceFollowupSettings;
}

export interface SubstituteTarget {
  appId?: string;
  /** App-scoped open_id. Directly comparable with Lark mention payloads. */
  openId?: string;
  /** Tenant user_id. Preferred for hand-authored config when available. */
  userId?: string;
  /** Tenant-stable union_id. Used when Lark includes it in mention payloads. */
  unionId?: string;
  /** Reserved for a later resolver pass; v1 preserves it but does not match on it. */
  email?: string;
  /** Human-readable label for prompt disclosure. */
  name?: string;
  /** Cached avatar URL so the dashboard can show the resolved person's picture. */
  avatarUrl?: string;
}

export interface SubstituteModeConfig {
  ignoreMentionsBetweenTargets?: boolean;
  ignoredSenderOpenIds?: string[];
  enabled: boolean;
  targets: SubstituteTarget[];
  /** Optional case-insensitive body substrings; any match qualifies an @target.
   *  Missing/empty keeps mention-only triggering. */
  keywords?: string[];
  /** prefix = disclose "I will answer on behalf of X"; none = no extra disclosure instruction. */
  disclosure?: 'prefix' | 'none';
  /** Optional allow-list of chat IDs. When provided, substitute trigger only fires in these chats. */
  chats?: string[];
  /** Optional block-list of chat IDs (黑名单). When a chat is listed here the substitute
   *  trigger never fires there — deny-wins over {@link chats} (a chat in both is blocked)
   *  and hard (cannot be re-enabled by the per-chat `/substitute on` runtime toggle).
   *  Applies to regular and topic groups alike. Direct @bot mentions are unaffected. */
  excludedChats?: string[];
  /** When true, do not automatically DM the owner a control card for substitute-mode sessions. */
  disableControlCard?: boolean;
  /** Send the generated final answer through an enabled im-user-bridge as the
   *  authenticated owner. Default false preserves bot-identity delivery. */
  replyAsOwner?: boolean;
  /** Optional substitute-specific owner-send signature; absent inherits the
   *  steward signature. One idempotent append layer prevents duplicate suffixes. */
  ownerSendSignature?: string;
  /** Hard read-only tool policy for dedicated substitute sessions. Default false
   *  keeps the existing CLI/tool behaviour. */
  readOnlyTools?: boolean;
  /** How the bot replies to a substitute-mode trigger:
   *  - 'thread' (default): reply in a Lark thread under the trigger message.
   *  - 'quote': quote-reply the trigger message without creating a new topic.
   */
  replyMode?: 'thread' | 'quote';
}

export interface VcMeetingAgentConfig {
  listenerPolicy?: Partial<VcMeetingListenerPolicy>;
  /** Controls who is invited to a newly created `会议监听-*` group and who receives group ownership. */
  listenerChatPolicy?: Partial<VcMeetingListenerChatPolicy>;
  /** Owner opt-in: verified inviters may manage only the invited meeting. Default false. */
  inviterManagementEnabled?: boolean;
  inviterManagementEnabledAt?: number;
  enabled?: boolean;
  /** Existing chat used for meeting transcript/chat sync. If unset, confirmation creates a listener group. */
  listenerChatId?: string;
  notificationChatId?: string;
  attentionTargetOpenId?: string;
  larkCliProfile?: string;
  /** IANA time zone used when rendering listener-group timestamps. Defaults to Asia/Shanghai. */
  timeZone?: string;
  /** Pending invite confirmation TTL. Defaults to 30 minutes. */
  inviteTtlMs?: number;
  /** Transcript stability window before listener-group sync emits a sentence. */
  stabilizeMs?: number;
  /** Listener-group sync interval. */
  flushIntervalMs?: number;
  /** Realtime voice v0. Disabled by default; requires realtime scope and meeting-side AI speaking permission. */
  realtimeVoice?: VcMeetingRealtimeVoiceConfig;
  /** Optional listener-group consumer. Card choices are driven entirely by this bots.json block. */
  meetingConsumer?: VcMeetingConsumerConfig;
}

export interface VcMeetingRealtimeVoiceConfig {
  /**
   * Enables realtime voice. This opens the meeting realtime WebSocket after bot
   * join; without vc:meeting.bot.realtime:write or meeting-side speaking
   * permission it fail-closes with an explicit warning and never sends audio.
   */
  enabled?: boolean;
  /** Expected PCM sample rate for session.create, default 24000. */
  sampleRate?: number;
  /** Expected PCM channel count for session.create, default mono. */
  channels?: number;
  /** Upstream PCM frame duration, default 100ms (4800B at 24kHz mono s16le). */
  frameMs?: number;
  /** M0 dogfood only: speak this text once after realtime session.created. */
  testSpeakOnStartText?: string;
}

/**
 * Per-bot settings for p2pMode='group' session groups (each top-level DM
 * message births a dedicated 1-user+1-bot group hosting the conversation).
 * Everything is optional; effective defaults in parentheses.
 */
export interface SessionGroupConfig {
  /**
   * 私聊专属群可视化协作配置（design 2026-11-20-dm-collab-group-design §4）。
   * 缺省、不存在或非 `{enabled:true}` 都完全关闭（走 legacy 建群）。
   * parse 时经 `validateSessionGroupCollaborationConfig` 结构校验，仅 `{enabled:true}`
   * 且结构合法才保留，否则丢弃（安全默认关闭，不被类型断言绕过）。
   */
  collaboration?: SessionGroupCollaborationConfig;
  /**
   * 解析期标记：显式 `{enabled:true}` 但结构非法的协作配置被保留原样时写入该原因，
   * 供 preflight 认出「应 fail-closed 而非走 legacy」的坏配置（§3 铁律 1）。
   * 运行时不落盘、不参与任何序列化。仅显式 enabled 且非法时非空。
   */
  collaborationDisabledReason?: string;
  /** Group-name generation. */
  naming?: {
    /**
     * 'ai-summary' (default): create with a truncated placeholder name, then
     * asynchronously generate a short title through the configured CLI. Codex
     * uses an isolated, low-effort title call. Falls back to the
     * placeholder on failure/timeout.
     * 'session-title': reuse the resident Agent's published session title; no extra model call.
     * 'truncate': placeholder only — zero cost, zero delay.
     */
    mode?: 'ai-summary' | 'session-title' | 'truncate';
    /** Optional model for Codex AI-summary calls; absent inherits the bot model. */
    model?: string;
    /** Max title length in characters for generated or reused titles (20). */
    maxLen?: number;
  };
  /**
   * Optional fixed group-name prefix. Empty/undefined (default) = no prefix.
   * Only needed as the match key for the rule-based feed-group mode (PR2).
   */
  namePrefix?: string;
  /** Template working dir bound to each new session group (defaultWorkingDir). */
  workingDir?: string;
  /** Send a DM receipt linking the freshly-created group (true). */
  dmReceipt?: boolean;
  /**
   * Forward the DM that spawned the group into the group as its first
   * message (true). This is what makes the group self-explaining: a text
   * seed can be quoted inline, but an image / file / 合并转发消息 cannot be
   * re-created from the event payload — only forwarded. Set false to keep
   * just the intro line (non-text seeds then read「（非文本消息）」).
   */
  forwardOrigin?: boolean;
  /**
   * What to do with the group when its session is closed:
   * 'keep' (default) — leave the group and registry entry; a later message in
   * the group starts a fresh session (resume explicitly via the close card or
   * `/resume`). 'disband' /
   * 'archive' are reserved for a follow-up PR and currently behave as 'keep'.
   */
  onClose?: 'keep' | 'disband' | 'archive';
  /**
   * Session-group tagging.
   * 'feed-group' (default) — the owner's personal sidebar 消息分组 (feed
   *   group). Needs a one-time user OAuth (im:feed_group_v1), auto-refreshed
   *   afterwards; works on any tenant — no tenant scope catalog involved.
   * 'chat-tag' — tenant chat tags (企业自定义群标签): a property of the GROUP
   *   itself, applied with the bot's own tenant token. Zero user OAuth; needs
   *   the im:tag:write + im:biz_entity_tag_relation:write tenant scopes —
   *   a capability Feishu has not opened yet, so they are absent from the
   *   scope catalog (verified on our tenant) and setup cannot even apply for
   *   them (hence not the default). See services/feed-group-tagger.ts.
   * 'off' — no tagging.
   */
  tag?: {
    mode?: 'chat-tag' | 'feed-group' | 'off';
    /**
     * Tag / feed-group display name. Empty/absent (default) = 「<bot 显示名>会话」
     * （多 bot / 多设备靠 bot 名区分；bot 显示名也拿不到时才保底成 Botmux群会话）。
     * 回落链见 services/feed-group-tagger.ts 的 resolveSessionTagName。
     */
    name?: string;
    /** Destination personal feed group after successful /close. Empty = disabled. */
    closedName?: string;
  };
  /**
   * Distinctive built-in group avatar for session groups — the zero-permission
   * visual marker (works on tenants without the chat-tag catalog).
   * 'auto' (default) applies it at birth; 'off' keeps Feishu's default avatar.
   */
  avatar?: 'auto' | 'off';
}


export interface BotConfig extends Partial<MermaidSettings>, WorkflowHumanGatePolicy, PermissionRequestApprovalPolicy {
  /** Opt-in internal protocol inbox; receive-only until execution runtime is wired. */
  internalTaskIngress?: import('./services/internal-task-protocol.js').InternalTaskIngressConfig;
  /** Independent internal execution pool; never inferred from legacy taskRouting. */
  internalTaskExecution?: import('./services/internal-agent-registry.js').InternalTaskHostConfig;
  larkAppId: string;
  larkAppSecret: string;
  /** Additive transport selection. Absent and explicit direct are identical. */
  larkTransport?: LarkTransportConfig;
  /** Per-Bot executing-session limits, overriding config.json field by field. */
  executionConcurrency?: import('./core/execution-capacity-policy.js').ExecutionConcurrencyConfig;
  /** Keyless Lark credential provider. When configured, it takes precedence over larkAppSecret. */
  clientAssertion?: LarkClientAssertionConfig;
  /**
   * Receiver-owned, deployment-audited credential bindings for peer Bot turns.
   * Both source Bot ids must match the Lark event and the Owner union/email are
   * re-read through this target App before a human credential is selected.
   */
  botActorOwnerBindings?: BotActorOwnerBinding[];
  /** Agent for new Feishu topics started by a human mentioning this bot. */
  agentAliases?: AgentAlias[];
  feishuMentionAgent?: EntryAgent;
  /** Per-Bot LinkRef rollout override. Missing inherits the global setting. */
  linkRefs?: LinkRefConfig;
  /**
   * 持久化停用：该条目保留在 bots.json 原位置（不挪动后续 bot 的数组下标、
   * 进程名与日志文件名），但 supervisor 的启动、重启和 watchdog 都不会拉起它，
   * `botmux start-bot` 也不能覆盖该状态。与 {@link apiOnly} 不同：apiOnly 仍会
   * 启动一个不连接飞书的 core-only daemon，disabled 不启动任何 bot daemon。
   * 缺省 / false 保持原有行为。
   */
  disabled?: boolean;
  /**
   * Core-only / headless 模式：该 bot 纯 HTTP 控制 API 驱动（trigger →
   * spawn → CLI → trigger-result），**不连接任何飞书**——boot 时跳过
   * open_id 探测、required-scope 校验、WSClient 事件订阅，也不投递飞书消息
   * （异步控制回路本就在 `deliverFinalOutput` 的 async 分支 early-return，
   * 运行时不触达飞书）。`larkAppId` 仍必填但用合成本地身份（如
   * `local_<slug>`，非 `cli_` 前缀）作为 daemon 标识 + dashboard 路由 key +
   * `/api/trigger` 的 cachedLarkAppId gate；`larkAppSecret` 在此模式下可缺省。
   * 缺省 / false 保持原有飞书 bot 行为字节不变。
   * `botmux setup add --local` 与 Dashboard 本地模式会把这种 bot 写入 bots.json，
   * 供 `botmux start` 加载；那不是 `serve --api-only` 的一次性内存身份。
   */
  apiOnly?: boolean;
  /**
   * 持久化本地机器人标记。为 true 时 `larkAppId` 只是稳定本地身份（`local_<slug>`），
   * 不是飞书应用 ID，并且必须同时 `apiOnly: true`。缺省的飞书 bot 不写这个字段。
   */
  localIdentity?: boolean;
  /** Internal, opt-in target policy for dispatch launch IPC. Absent/disabled fails closed. */
  dispatchLaunchPolicy?: import('./core/dispatch-launch-contract.js').DispatchLaunchPolicyV1;
  /** Final-answer feedback policy. Missing/disabled is intentionally inert. */
  feedback?: FeedbackPolicyInput | FeedbackPolicy;
  feedbackPresentation?: FeedbackPresentationConfig;
  oncallGroup?: OncallGroupPolicy;
  /** Opt-in defaults for explicit /g group creation. */
  groupCreation?: GroupCreationDefaults;
  /** Per-bot member defaults for /invite all, independent of /g. */
  inviteConfig?: InviteConfig;
  /** Per-chat final-answer feedback overrides, scoped to this bot app id. */
  chatFeedbackPolicies?: Record<string, FeedbackPolicyInput>;
  feedbackWebhooks?: { destinations: FeedbackWebhookDestination[] };
  /**
   * 租户品牌：`'feishu'`（中国版，open.feishu.cn）或 `'lark'`（国际版，
   * open.larksuite.com）。缺省 / 旧 bots.json 无此字段 → 视为 `'feishu'`
   * （见 {@link normalizeBrand}），向后兼容。决定 SDK Client / WSClient 的
   * domain、所有裸 fetch 的 host、OAuth / applink 深链等——全部从这一个字段
   * 派生（见 im/lark/lark-hosts.ts）。setup 时自动识别后落盘；brand 绑定到
   * 具体 app/租户，不在运行时切换（要换平台 = 重新配/加一个 bot）。
   */
  brand?: Brand;
  /** Optional per-Bot OpenAPI origin. It affects only this Bot and never the
   *  official web-console, accounts, or applink hosts. */
  openApiBaseUrl?: string;
  /**
   * `botmux setup add|configure --extra-scopes-file` 记下的追加权限清单绝对路径，之后不带参的
   * `setup configure` 沿用它。daemon 用清单的 user 桶校验显式请求的 scope 名称。
   */
  extraScopesFile?: string;
  /**
   * 建 bot / 开放平台配置阶段因命中飞书企业管理员审批而自动跳过、留待用户按需手动开通的权限。
   * daemon 启动权限自愈跳过这些项，以免重启时又把它们补进草稿触发审批把应用锁死；
   * 一旦用户在开放平台手动开通，线上已授权集合包含该权限，自愈不再将其视作缺失。
   */
  approvalDeferredScopes?: ApprovalDeferredScopeBuckets;
  /**
   * Bot-level synchronous card-action ACK cutoff in milliseconds. When a card
   * handler is still running at this point, Botmux ACKs with a background-work
   * toast and applies a later card result via message.patch. Valid range is
   * 500–2500 ms; unset or invalid values keep the 2500 ms default.
   */
  cardActionAckTimeoutMs?: number;
  /** Optional process-name suffix; the daemon's process name is rendered as `botmux-<name>` (defaults to `botmux-<index>`). */
  name?: string;
  /**
   * 自定义展示名（备注名）。设置后 dashboard 全站（名册 / 会话列表 / 各 bot
   * 下拉）用它替代飞书探测到的应用名展示；未设置则跟随飞书名称。纯展示字段：
   * 不影响 pm2 进程名（那是 {@link name}）、不改飞书群内显示的应用名（开放
   * 平台无改名 API，只能在开发者后台改）、也不进跨 bot @ 路由的 bots-info
   * 名册。可从 dashboard Bot Defaults 页或 `/config displayName` 修改，热更新。
   */
  displayName?: string;
  cliId: CliId;
  /**
   * Optional distribution identity for a CLI that is protocol-compatible with
   * {@link cliId} but ships as an independent executable/release stream (for
   * example a Codex-compatible fork). The adapter remains selected by cliId;
   * this descriptor owns product identity, executable and update provenance.
   *
   * `cliPathOverride` remains readable for legacy configs. A configured runtime
   * is exposed through cliPathOverride in memory as a compatibility shadow so
   * existing adapter call sites keep launching the selected executable while
   * the runtime rollout migrates them to the structured descriptor.
   */
  cliRuntime?: CliRuntimeConfig;
  /** @deprecated Prefer cliRuntime.executable for newly configured runtimes. */
  cliPathOverride?: string;
  /**
   * CLI 配置目录（config profile）。claude-code 以
   * `CLAUDE_CONFIG_DIR=<dir>` 启动，settings.json / 登录态 / transcript 全部来自该
   * 目录，全局 `~/.claude/settings.json`（其 env 与 model 优先级高于进程环境）不再
   * 参与。botmux 推导的 hook 安装位置、transcript、`.claude.json`、MCP 网关也跟随该
   * 目录（见 core/cli-config-dir.ts）。绝对路径或 `~/` 开头；其它 CLI 读到时丢弃。
   * Claude 与文件沙盒兼容：沙盒仍重定向到 BOT_HOME，从此目录预置 env / 凭证 / 状态。
   * 本地 Codex pty/tmux 以 CODEX_HOME 启动，profile、history 和 rollout 使用同一目录；
   * 不与实例池、隔离认证、沙盒或外部 launcher 组合。
   * 按会话冻结（`Session.cliConfigDir`），改动只影响新会话。
   */
  cliConfigDir?: string;
  /** Optional Codex home for /adopt history; never used to configure a worker. */
  codexAdoptHistoryDir?: string;
  /**
   * 通用启动前缀（按空格拆 token）：worker spawn 时把启动命令拼成
   * `<wrapperCli> <CLI 参数>`（首 token 当 bin 走 PATH 解析），无需 wrapper 脚本、跨系统。
   * 典型值 `"aiden x claude"` / `"aiden x codex"`（企业网关 + SSO），也能
   * 承载 ccr / claude-w 等任意启动器。`cliId` 仍是底层适配器（claude→claude-code、
   * codex→codex），所有适配器机制（hook / bridge / resume）照常工作；设了 wrapperCli 后
   * 它的首 token 取代 cliId 的默认 bin（cliPathOverride 不再生效）。检测到前缀是
   * `aiden x claude` 时自动剥掉 aiden 拒收的 --settings。见 src/setup/cli-selection.ts。
   */
  wrapperCli?: string;
  /** Special launch mode layered above the adapter; currently Forge x TraeX. */
  cliLaunchMode?: CliLaunchMode;
  /**
   * Per-bot launch-shell override for the persistent backends (tmux/zellij/zmx).
   * When set, botmux launches the CLI under this shell instead of the daemon's
   * `$SHELL`. Accepts a bare name (`zsh`/`bash`/`fish`/`sh`) or an absolute path
   * (`/usr/bin/fish`). The escape hatch for a login `$SHELL` (e.g. bash) whose
   * rcfile `exec`-trampolines into another shell: that trampoline replaces the
   * launch shell before it can `exec` the CLI, leaving a bare shell the first
   * prompt gets typed into (`zsh: parse error`). Pinning `launchShell: fish`
   * launches under fish directly and bypasses the bash `.bashrc`. CAVEAT:
   * PATH/nvm/pnpm shims must then live in the pinned shell's rcfiles (for
   * example `.zshrc`/`.zprofile` or `~/.config/fish/config.fish`), not the bypassed one. Ignored by the pty backend
   * (which `exec`s the CLI directly, no shell wrapper, so it's trampoline-immune).
   */
  launchShell?: string;
  /**
   * Optional model name passed to the CLI at spawn time (e.g. `claude --model
   * opus`). Each adapter decides how to inject it — adapters whose CLI has no
   * `--model` flag silently ignore the field. When unset, the CLI uses its own
   * default model. Multiple bots sharing the same `cliId` can therefore run
   * different models without resorting to wrapper scripts. See each adapter's
   * `modelChoices` for the curated candidates surfaced in `botmux setup`.
   */
  model?: string;
  /** Up to 50 extra model IDs for this bot’s configured CLI or gateway. */
  customModels?: string[];
  /** Optional card display names keyed by exact runtime model ID; never used for launch. */
  modelDisplayNames?: ModelDisplayNames;
  /** Limit Feishu's model pickers for the configured runtime to customModels. */
  customModelsOnly?: boolean;
  /** Optional session-only alternate provider for managed Codex terminals. */
  codexModelRoute?: CodexModelRoute;
  /** Experimental TraeX-only ordered model allowlist used when model=`auto`.
   * The first entry is the core model; later entries are capacity fallbacks.
   * Missing keeps the feature off. */
  traexAutoModel?: TraexAutoModelConfig;
  /** Per-chat defaults captured only by newly created topics. */
  groupDefaultModels?: Record<string, GroupDefaultModels>;
  /** Explicit per-group FIFO for authenticated managed-session IM inputs. Default off; independent of Oncall. */
  groupSerialInput?: Record<string, GroupSerialInput>;
  /** Per-group inactivity auto-close; absent entries are disabled. */
  groupIdleClose?: Record<string, GroupIdleCloseSettings>;
  /** Optional TraeX backend variant. Missing inherits TraeX global config. */
  modelBackendVariant?: 'standard' | 'max';
  /**
   * Per-bot dsh / MiniMax runner timeout in milliseconds. The dsh adapter forwards
   * it as `--turn-timeout-ms` to arm the runner's idle watchdog (with a hard
   * cap of 4x this value). Positive integer only; unset/≤0/non-integer means
   * no watchdog is armed (the default — a turn runs until dsh reports idle).
   * MiniMax uses an opt-in total execution budget (human waits pause it).
   * Both runners leave turn duration unlimited when this field is absent.
   * Other adapters ignore the field.
   */
  turnTimeoutMs?: number;
  /**
   * Opt-in quiet-time watchdog for CLIs without a native turn timeout (for
   * example Claude Code). The worker warns at half the threshold and settles
   * an inactive turn as ambiguous at the threshold. Tool/transcript/output
   * activity resets the window, so a continuously active long task is not
   * killed. Absent disables the watchdog. Next worker fork picks it up.
   */
  turnInactivityTimeoutMs?: number;
  /**
   * Per-bot dsh profile name. Only meaningful when `cliId === 'dsh'`:
   * the profile lives under ~/.dsh/profiles/<name>/ and contains the plugin
   * composition (cordis.yml + cordis.patch.yml). Defaults to 'botmux'.
   * Non-dsh CLIs ignore the field.
   */
  dshProfile?: string;
  /**
   * Per-bot dsh runtime variant. Only meaningful when `cliId === 'dsh'`:
   *   - `'official'` (default): the headless JSON-RPC runner (dsh-runner.ts).
   *   - `'tui'`: the interactive dsh-tui Ink TUI, driven via PTY (dsh-tui adapter).
   * Non-dsh CLIs always drop the field. Selected via the dashboard "dsh 运行时"
   * toggle; the worker resolves the effective adapter at spawn time.
   */
  dshRuntime?: 'official' | 'tui';
  /**
   * Qoder CLI startup permission mode (`default` | `acceptEdits` | `auto` | `dontAsk` | `yolo`).
   * Only meaningful when `cliId === 'qodercli'`; non-`qodercli` bots drop it on load.
   * Subject to `disableCliBypass` as a hard security ceiling (`yolo` is forbidden when
   * `disableCliBypass === true`). Unset preserves legacy behavior (`disableCliBypass ? 'default' : 'yolo'`).
   */
  qoderPermissionMode?: QoderPermissionMode;
  /** Default reasoning effort for newly created sessions on CLIs that support it. */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  /** Named Codex config layer. Frozen with its home when a session is created. */
  codexProfile?: string;
  /** Codex-only service tier for newly created sessions. Missing inherits Codex. */
  serviceTier?: CodexServiceTier;
  /** Native TraeCode spawn_agent model/effort override policy. */
  nativeSubagentRuntime?: NativeSubagentRuntimePolicy;
  /**
   * If true, botmux does not add CLI-default approval/sandbox bypass flags
   * such as --yolo or --dangerously-*. Missing/false preserves legacy behavior.
   */
  disableCliBypass?: boolean;
  /** Experimental Codex App input split. When true, newly accepted turns send
   * the real user text as app-server `input` and keep Botmux metadata in
   * `additionalContext`, so the desktop user bubble stays clean. Missing/false
   * preserves the legacy XML-ish prompt byte-for-byte. Codex App only. */
  codexAppCleanInput?: boolean;
  /** Feishu timeline detail for Codex and TraeX. Keep the original configuration key. */
  codexAppProgress?: 'compact' | 'detailed';
  /** Opt-in Codex model-capacity continuation. Missing/false is off. Each
   * admitted task may inject up to two recovery inputs into native history. */
  codexCapacityRecovery?: boolean;
  /** Opt-in Codex continuation after a model-gateway/upstream 5xx (e.g. 503)
   * or a dropped connection. Missing/false is off. Each admitted task may
   * inject up to five recovery inputs into native history. */
  codexTransientRecovery?: boolean;
  /** Opt in only bot-sent automatic message listeners on Codex CLI. */
  codexListenerTransientRecovery?: boolean;
  /** Experimental, off by default. When true, a structured-bridge failure
   * notice is not posted if this exact turn/attempt already delivered an
   * acknowledged explicit final. It trusts that final and does not compare it
   * with later transcript text. Missing/false keeps the legacy notice. */
  suppressDeliveredFinalFailureNotice?: boolean;
  /**
   * Codex CLI: cliEnabled opts into daemon-owned 5/15 minute notices for
   * direct human IM turns (timeoutMs overrides the first threshold). No replay.
   * Codex App: tune or mute the once-per-turn "no observable progress"
   * nudge (#1162). `enabled: false` silences just the Lark push — the worker
   * keeps polling, so the dashboard stalled projection and the
   * `session.requires_attention` hook stay observable. `timeoutMs` overrides
   * the 90s liveness window from the next worker fork (same live-read
   * semantics as `turnTimeoutMs`) and never touches the reconciliation
   * keep-pending window. Missing preserves the built-in defaults (on, 90s).
   */
  noProgressNotify?: NoProgressNotifyPolicy;
  /**
   * Claude Code only: prompt-cache TTL and idle keep-alive for this bot. Each
   * field overrides the machine-wide `promptCache` in config.json; whatever is
   * unset here inherits it (services/prompt-cache-policy.ts). Missing on both
   * layers = off. `ttl` applies from the next CLI spawn; keep-alive is read
   * live by the daemon's idle sweep.
   */
  promptCache?: PromptCacheConfig;
  /**
   * Claude Code only: opt-in MCP isolation for this bot. `isolation.strictMcpConfig`
   * makes the adapter pass `--strict-mcp-config` with an `--mcp-config` allowlist
   * built from `isolation.allowedMcpServers` plus the botmux gateway server.
   * Missing on both layers = off. Other CLIs ignore the block.
   */
  claudeCode?: ClaudeCodeBotConfig;
  /**
   * Claude Code only: automatic continuation after a transient model-provider
   * failure for this bot. Each field overrides the machine-wide
   * `providerRecovery` in config.json; unset fields inherit it
   * (services/provider-recovery-policy.ts). Missing on both layers = off.
   * Read live: a new turn picks up the current value, and switching it off
   * settles a pending automatic continuation.
   */
  providerRecovery?: ProviderRecoveryConfig;
  /**
   * Default `/idlecompact` for this bot's sessions that set none themselves,
   * and which idle-compact notices reach the topic (`notify`). Each field
   * overrides the machine-wide `idleAutoCompact` in config.json; unset fields
   * inherit it (services/idle-auto-compact-policy.ts). Missing on both layers =
   * off unless a session turns it on, every notice sent. Read live by the
   * daemon's idle sweep.
   */
  idleAutoCompact?: IdleAutoCompactConfig;
  /**
   * Idle native `/compact` for this bot's sessions. Each field overrides
   * the machine-wide `dashboard.autoCompact*` fields in config.json;
   * unset fields inherit them (services/auto-compact-policy.ts).
   * `maxTokens: 0` or `null` disables a global absolute cap for this bot
   * without falling back to it. Missing on both layers = off.
   */
  autoCompact?: AutoCompactConfig;
  /**
   * Codex App only, explicit opt-in: expose a restricted browser dynamic tool
   * backed by the locally installed Codex Chrome/Edge extension plugin.
   */
  codexBrowser?: CodexBrowserConfig;
  /**
   * 最终回复投递方式。`send`（除 doubao 外所有 CLI 的默认）：模型必须自己执行
   * `botmux send` 把回复发到飞书，系统提示与每轮 reminder 都这么要求。`transcript`
   * （自动转发最终回复，按需显式开启）：daemon 从 CLI 会话记录自动取本轮最后的
   * assistant 文本发最终回复卡（即原来的 bridge fallback 升为主通道），系统提示不再
   * 要求用 `botmux send` 回复、不再注入每轮 reminder（仅在多 bot 协作提示里保留
   * `--mention` / `--mention-back`）；solo 会话（私聊 / 仅 owner 的 1v1 群）还会
   * 去掉 `<user_message>` 壳与 `<sender/>`。只对支持读取会话记录的 CLI 有效（见
   * core/reply-delivery.ts），不支持的 CLI 运行时自动回落 send。缺省见
   * `defaultReplyDeliveryFor`（doubao 缺省 transcript，其余 CLI 缺省 send）；显式
   * `'send'` / `'transcript'` 都持久化、不被缺省覆盖。系统提示部分需 /restart 生效，
   * 逐轮信封立即生效。
   */
  replyDelivery?: 'send' | 'transcript';
  /** Persist and recover final replies to this bot's ordinary human IM turns. */
  durableImReplies?: boolean;
  /** Exact texts reserved for internal use by this bot's ordinary IM bridge.
   * Applies to terminal-backed turns with durableImReplies enabled. */
  imBridgeFinalExcludedTexts?: string[];
  /** Opt in to one evidence-only recovery of a missing Codex reply on direct human IM. */
  imEmptyReplyRecovery?: boolean;
  turnResults?: { enabled: boolean };
  /** Skip Botmux prompt/skill/context injection and auto-forward final replies.
   * Existing prompt and skill customizations remain saved. */
  promptInjection?: 'default' | 'none';
  /** Absent preserves existing routing; stop opts into source-topic checks. */
  topicUnavailablePolicy?: 'legacy' | 'stop';
  /**
   * Whether each forwarded turn carries a `<sender type=… open_id=… name=…
   * email=… />` tag naming who spoke. Default ON (ABSENT ⇒ ON — only an
   * explicit `false` disables), so existing prompts stay byte-for-byte.
   *
   * Turn it off for a bot whose model mishandles the tag (cursor-agent copies
   * `ou_xxx:名字` into its reply — see {@link renderCursorSenderNote}) or when
   * the operator does not want per-message identity in the CLI transcript.
   * The cursor anti-echo note is gated on the tag's presence, so it disappears
   * together with it. `botmux send --mention-back` is UNAFFECTED: it reads
   * `replyTargets[turnId].senderOpenId` (core/reply-target.ts), a daemon-side
   * record independent of this prompt block.
   *
   * TWO OBSERVABILITY COSTS, both measured — see the `/config senderTag` hint:
   *   1. `/adopt`'s botmux-origin filter loses one of its fingerprints. The
   *      remaining structural anchors cover the shapes we ship (see
   *      BOTMUX_INJECTION_PATTERNS in services/resumable-session-discovery.ts,
   *      whose `^<chat_context_policy>` / `^<summary_memory>` anchors exist
   *      precisely so a sender-less prompt is still recognized).
   *   2. Dashboard session insight can no longer label a turn's sender type /
   *      A2A agent name from the tag (services/insight/prompt.ts); it falls
   *      back to the `[来自 … 的 @mention]` handoff marker when present.
   *
   * This is the first member of a per-bot prompt-block toggle cluster; keep
   * future block switches (e.g. `<chat_context>`) adjacent so the gates stay
   * discoverable together.
   */
  senderTag?: boolean;
  /** Omit only email from prompt sender tags; keep daemon identity intact. Default false. */
  senderTagHideEmail?: boolean;
  /**
   * Keep development-host addresses out of this bot's Lark replies. Off by
   * default (absent = off; only an explicit true persists): model output is
   * sent as written and no local-address rule is injected into prompts.
   * True applies the whole policy of docs/design/2026-11-07-lark-local-address-egress.md:
   * host paths and local service addresses in model output become relative
   * references or an internal-file label, both prompt rules are injected, and
   * card link fields pointing at this host are refused unless they are the
   * host's own page links. See resolveHideLocalAddresses.
   */
  hideLocalAddresses?: boolean;
  /**
   * Codex / TraeX (experimental): override the machine default for app-server
   * JSON-RPC input. True enables, false keeps terminal input, absence inherits
   * dashboard.codexRpcInput. No effect on other CLIs.
   */
  codexRpcInput?: boolean;
  /**
   * Experimental local-only attachment mode for an already-running Codex App
   * Server. This does not make BotMux an app-server owner: after the operator
   * explicitly selects an existing thread via `/adopt`, BotMux launches the
   * official `codex --remote <endpoint> resume <thread>` TUI as a second
   * client. For the `cliId: "codex"` shared-adopt path, new remote threads are
   * deliberately not auto-created; `cliId: "codex-app"` retains its existing
   * new-session workflow until the operator explicitly selects a shared thread.
   */
  existingAppServer?: ExistingAppServerConfig;
  /**
   * Codex credential policy. Missing/`shared` preserves the historical global
   * auth refresh; `isolated` always redirects Codex into this bot's private
   * CODEX_HOME and never reads or copies global auth, with or without sandbox.
   */
  codexAuthSync?: import('./services/codex-auth-sync.js').CodexAuthSyncMode;
  /** Override native Codex archive on close/cleanup; unset inherits sessionCleanup.archiveCodex. */
  archiveCodex?: boolean;
  /**
   * Per-bot CLI credential source directory (absolute, `~/` expanded). When set,
   * a sandboxed bot copies its CLI login from `<dir>/<cli>/…` on every cold
   * spawn instead of the machine's shared login, and refuses to start if that
   * source is unusable. No effect on non-sandboxed bots. See
   * services/cli-credential-source.ts.
   */
  credentialsSourceDir?: string;
  codexInstancePool?: import('./services/codex-instance-pool.js').CodexInstancePool;
  /**
   * Trigger-user CLI authentication. Missing → off; this bot's CLI calls keep
   * using whatever identity is logged in on the machine. Enabled → `lark-cli` /
   * `bytedcli` run as the person who sent the current message; a sender who has
   * not authorized gets a refusal carrying an authorization link — never the
   * bot's, the owner's or anyone else's login. `credentialSource` picks where
   * that person's credentials come from (central platform / this machine); on a
   * platform-bound machine the link points at the platform and no machine-local
   * device login is started. See services/trigger-user-auth.ts.
   */
  /** Includes dormant bytecloudExecution and per-capability/owner/delegation/git
   * choices; parseTriggerUserAuthConfig is shared with saves and Dashboard. */
  triggerUserAuth?: import('./services/trigger-user-auth.js').TriggerUserAuthConfig;
  /** Optional per-actor external authorization. Missing/false is fully off:
   * no authorizer process, polling timer, card, or held-message store is used. */
  externalActorAuthorization?: import('./services/external-actor-authorizer.js').ExternalActorAuthorizationConfig;
  /**
   * lark-cli 应用绑定开关（默认开启）。
   * 默认开启（未配置或 true）：会话内 lark-cli 默认以当前 Bot 应用凭证以 bot 身份调用，支持 --as user 与 --profile 透传；
   * 显式关闭（false）：不安装托管包装器，完全沿用宿主机环境及按触发人鉴权规则。需 /restart 重启或新建会话生效。
   */
  larkToolBinding?: boolean;
  /**
   * 默认关闭。混合模式、飞书用户身份未勾选且应用绑定开启时，Bot 创建文档并转交本轮发起人；
   * 没有真人发起人时转交机器 lark-cli 登录用户，Bot 保留编辑权限。其他模式保留休眠选择。
   * 每次受管文档操作实时读取。见 core/lark-document-delivery-policy.ts。
   */
  larkBotDocumentDelivery?: boolean;
  /**
   * 没有发起人时用主人的飞书身份（默认开启）。
   * 绑定会话里 `lark-cli --as user` 原本只认本轮发起人；脚本、Webhook、平台、无创建人的定时任务、
   * 发起人是主人的 bot 签名派发等回合没有可用的发起人，调用一律被拒。开启（未配置或 true）时这类回合改用
   * bot 主人（getOwnerOpenId）对本应用的授权；有真人发起的回合仍用发起人自己的授权。
   * 显式关闭（false）回到只认发起人的严格行为。triggerUserAuth 覆盖 lark-cli 时不生效。
   * 每次调用实时读取，改完立即生效。见 core/lark-user-owner-fallback.ts。
   */
  larkUserOwnerFallback?: boolean;
  /**
   * 会话密钥证明（默认关闭）。
   * 开启（true）时，内核追溯不到会话进程的调用（nohup/setsid 后台任务、被改挂父进程的子线程、
   * 进程扫描超时）可凭本会话 lark-cli 绑定文件里的访问密钥，以会话主体取 bytedcli/codebase/git 凭据、
   * git 提交作者和 `lark-cli --as user`。同一 UID 的进程都能读写绑定文件，密钥随会话存活并跟随当前会话主体，
   * 开启即把同 UID 视为同一信任域。BOTMUX_AS 指定他人仍需当前回合证明。每次调用实时读取，改完立即生效。
   */
  sessionKeyProof?: boolean;
  /**
   * Local file sandbox selection.
   *   "readonly" — non-owner turns use managed read-only tools, deterministic
   *     host credential masks and CLI write denial without a bwrap/Seatbelt
   *     wrapper. Owner turns use a separate unrestricted session lane.
   *   true/"oncall" — per-session deny-by-default three-tier whitelist
   *     (Linux bwrap + macOS Seatbelt, identical semantics; see
   *     adapters/cli/fs-policy.ts): the agent can read/write the project + its
   *     own BOT_HOME, read the system toolchain baseline, and touch NOTHING
   *     else. For sharing a bot with semi-trusted users.
   *   "scratch" — Linux-only full-root COW overlay: the agent reads the whole
   *     real filesystem natively but every write goes to a per-session
   *     throwaway upper and never reaches the host. No confidentiality
   *     boundary; for the owner's own disposable experiments. See
   *     docs/design/2026-09-21-sandbox-scratch-mode.md.
   *   false/"off"/missing — no local file isolation.
   * Env BOTMUX_SANDBOX=1 forces oncall, BOTMUX_SANDBOX=scratch forces scratch
   * (testing/global); unset/0/false means no force and never turns this off
   * (see resolveSandboxMode).
   */
  sandbox?: boolean | 'readonly' | 'oncall' | 'scratch' | 'off';
  /** Authoritative visitor tool policy once explicitly configured. Missing keeps
   * legacy sandbox/personal-substitute semantics; see core/guest-tool-policy.ts. */
  guestToolPolicy?: import('./core/guest-tool-policy.js').GuestToolPolicy;
  /** Compatibility evidence migrated from legacy tiered access. It only tightens
   * personal-substitute owner exemption and never enables an approval workflow. */
  legacyUniqueOwnerRequired?: boolean;
  /** Six flat read-only tool categories. Missing/partial objects default each
   * category to true; explicit false values are preserved. Kept when the mode
   * changes so returning to readonly does not erase the administrator's choices. */
  readOnlyTools?: ReadOnlyToolOptions;
  /** Optional administrator-reviewed host CLI read extensions. Not editable by
   * chat users or exposed as a general-purpose shell. */
  readOnlyExtensions?: ReadOnlyExtensionConfig[];
  /**
   * Scratch-mode upper storage (ignored by the other modes). "tmpfs" (default):
   * the upper lives in RAM and dies with the machine; "disk": it survives a
   * daemon restart for cold resume and is deleted when the session ends.
   */
  scratchStorage?: 'tmpfs' | 'disk';
  /** Cap for the tmpfs upper in MB (tmpfs storage only). 0/missing = kernel
   *  default (~half of RAM). */
  scratchTmpfsSizeMb?: number;
  /**
   * Extra paths hidden inside a scratch sandbox ON TOP OF the full-root view
   * (mode-000 masks). The fixed transport-credential masks are always applied
   * and needn't be listed. Only meaningful with sandbox: "scratch".
   */
  scratchDenyPaths?: string[];
  /**
   * User增量 three-tier path lists layered ON TOP of the baseline preset
   * (never replacing it). Deepest matching rule wins, so nested black/white
   * lists work (readOnly a tree, deny a subdir inside it). Same semantics on
   * Linux and macOS. Absent → pure baseline.
   */
  sandboxPaths?: { readWrite?: string[]; readOnly?: string[]; deny?: string[] };
  /**
   * LEGACY (pre fs-policy, kept for downgrade only): privacy masks under the
   * old read-everything model. Auto-migrated into sandboxPaths.deny at daemon
   * startup (old fields are kept on disk so a downgraded daemon still reads
   * them); no longer consulted by the new spawn path.
   */
  sandboxHidePaths?: string[];
  /** LEGACY: extra read-only paths — auto-migrated into sandboxPaths.readOnly
   *  (see sandboxHidePaths note). */
  sandboxReadonlyPaths?: string[];
  /**
   * Whether the sandbox keeps network access. Missing/true preserves the existing
   * behavior; false adds bwrap --unshare-net for sessions that can run offline or
   * rely only on already-mounted local inputs.
   */
  sandboxNetwork?: boolean;
  sandboxNetworkPolicy?: import('./core/sandbox-network-policy.js').SandboxNetworkPolicy;
  /**
   * Keep this bot's Lark app secret out of the file sandbox. The worker still
   * writes `<BOT_HOME>/send-cred.json` for host-side use, but the sandbox policy
   * denies it, and the sandboxed `botmux send` / `history` / `quoted` go through
   * the host relay (outbox) instead of calling Lark directly. On macOS this also
   * gives the oncall Seatbelt sandbox the outbox relay Linux already has.
   * Default off: today the secret is readable inside the sandbox, which lets an
   * agent mint the tenant token itself.
   */
  sandboxWithholdBotSecret?: boolean;
  /** Opt-in opaque plugin results. Requires a managed oncall sandbox. */
  protectedResults?: boolean;
  protectedResultTools?: import('./core/plugins/mcp/protected-result-policy.js').ProtectedResultToolsConfig;
  /**
   * LEGACY read-isolation flag (pre fs-policy). The unified sandbox is
   * deny-by-default, so cross-bot read isolation is inherent — this flag is
   * auto-migrated to `sandbox: true` at daemon startup and kept on disk only
   * for downgrade. No longer consulted by the new spawn path.
   */
  readIsolation?: boolean;
  /** LEGACY: extra read-deny paths — auto-migrated into sandboxPaths.deny. */
  readDenyExtraPaths?: string[];
  backendType?: BackendType;
  /**
   * Transient migration origin: set in memory when a bots.json/config entry still
   * spells the retired `pty` backend (which normalizes to `hc`). Never written
   * back to bots.json. Lets the spawn path preserve the legacy OSC-CLI → tmux
   * preference after the spelling has been normalized away.
   */
  backendTypeMigratedFrom?: 'pty';
  /** Register this bot's hc sessions as tabs on the private core's Herdr layout. */
  hcHerdrTabs?: boolean;
  /**
   * Configuration for the riff backend (agent-services platform). Required
   * when `backendType` is `'riff'`. Contains base URL, template ID, agent/model
   * selection, and auth settings for riff's HTTP API.
   */
  riff?: RiffBackendConfig;

  /**
   * Configuration for the herdr backend. Optional even when `backendType` is
   * `'herdr'`: default placement uses machine-wide managed 'botmux' host session.
   * Can target an existing host session (e.g. 'default') and place panes into
   * specific tabs or workspaces.
   */
  herdr?: HerdrBackendConfig;
  /**
   * Cap (ms) of the herdr backend's idle poll backoff, 500–120000. Unset keeps
   * the 5000 ms default; an invalid value is ignored with a warning. Separate
   * from `herdr` so it does not depend on placement or `chatTypes`.
   */
  herdrIdlePollMaxMs?: number;

  /**
   * Configuration for the mojo backend (@byted/mojo headless CLI). Optional
   * even when `backendType` is `'mojo'`: every field has a working default
   * (`mojo` on PATH + an ambient login is a valid setup). Use it to pin the
   * model, inject a JWT, or force `--cloud` execution.
   */
  mojo?: MojoConfig;
  /** Protocol expectations for the external provider selected by
   * `cliPathOverride`. No provider credentials belong in this block. */
  remoteRunner?: RemoteRunnerConfig;
  /**
   * Max simultaneously-LIVE sessions for this bot. When the bot's live session
   * count exceeds this, the idle-worker sweeper suspends its longest-idle,
   * not-currently-busy sessions (resumable backends only) down to the cap — the
   * worker AND the CLI are killed to reclaim memory, and the session
   * cold-resumes from its on-disk transcript on the next message. Unset → the
   * built-in default {@link DEFAULT_MAX_LIVE_WORKERS} (30); an explicit positive
   * integer overrides it. Settled Codex HTTP rate-limit failures also qualify
   * after their provider retry window. Idle sessions have no time threshold.
   * Configured per bot from the dashboard (Groups & Bots → bot card). Adopted
   * sessions are never suspended. See core/idle-worker-sweeper.ts.
   */
  maxLiveWorkers?: number;
  /**
   * Per-bot idle session time-to-live, in MINUTES. A live session whose screen
   * status has stayed continuously `idle` for this long is suspended
   * automatically (worker + CLI killed to reclaim memory; the next message
   * cold-resumes from transcript), independently of the {@link maxLiveWorkers}
   * count cap. Unset / 0 / non-positive = TTL disabled (the default — idle
   * sessions are never timed out, only the count cap can suspend them).
   * Positive integer only. Adopted sessions and non-resumable backends
   * (pty/riff/mojo) are never TTL-suspended. See core/idle-worker-sweeper.ts.
   */
  idleSuspendMinutes?: number;
  /**
   * CPU-driven idle suspension. Layer 1 parks an idle worker whose CLI
   * process subtree keeps burning CPU (default: TRAE only, 20% of one core
   * for 3 consecutive samples after 5 minutes idle). Layer 2 is the
   * host-pressure backstop over the same `cliIds` scope. Neither layer parks
   * a CLI that still has live child processes (background tasks). Unset =
   * conservative defaults; set
   * `{ enabled: false }` to opt out. See core/idle-spin-config.ts.
   */
  idleSpinSuspend?: import('./core/idle-spin-config.js').IdleSpinSuspendConfig;
  /** Periodically @ the persisted Session owner while selected actionable
   * runtime states remain unchanged. Missing means disabled. */
  sessionOwnerReminder?: SessionOwnerReminderConfig;
  /** Opt-in cards for still-running native turns, with separate first/repeat windows. */
  longTaskReminder?: LongTaskReminderConfig;
  /**
   * Optional daemon-side handoff when this bot's CLI enters a trusted usage or
   * rate-limit state. The stable target App ID is resolved to a live,
   * receiver-scoped mention handle at send time; no open_id is persisted here.
   * Missing/invalid/disabled means no automatic handoff.
   */
  quotaFallbackBot?: QuotaFallbackBotConfig;
  /**
   * Optional same-bot CLI/model chain used before `quotaFallbackBot`: on a
   * usage or rate limit the session restarts in place on the next step.
   * Missing/invalid/disabled means sessions stay on the bot's own CLI.
   */
  quotaFallbackChain?: QuotaFallbackChainConfig;
  /**
   * When true, THIS bot's daemon watches host load/memory and DMs the bot owner
   * when the machine crosses into (and back out of) an overloaded state — a
   * heads-up that botmux session cold-starts may time out and false-die. Host
   * metrics are machine-wide, so designate ONE bot as the alerter; if several
   * have it on, a shared episode lock de-dups so the machine only DMs once per
   * edge. Missing/false = off. Hot-reloaded (no restart) once the daemon build
   * that ships the watcher is running. See core/host-overload-alert.ts and the
   * watcher in daemon.ts. BOTMUX_OVERLOAD_ALERT=0 force-disables regardless.
   */
  overloadAlert?: boolean;
  /** Native Lark VC bot meeting copilot bridge. Push is primary; polling remains gate/backfill. */
  vcMeetingAgent?: VcMeetingAgentConfig;
  workingDir?: string;
  workingDirs?: string[];
  allowedUsers?: string[];
  /**
   * 黑名单（纯增量「否决腿」，与 allowedUsers 白名单独立）：原始条目形态与
   * allowedUsers 完全一致（邮箱 / 手机号 / on_ / ou_ 混写），daemon 启动期复用
   * 同一套 resolveAllowedUsersWithMap + sidecar 缓存解析成**本 app 视角**的
   * open_id（resolvedBlockedUsers）。注意 `ou_` 与 allowedUsers 一样是
   * app-scoped：只对本飞书应用有效，不能从别的 Bot 配置复制。
   *
   * 语义：命中黑名单的 sender 在 evaluateTalk 里于 allowedUser 命中腿**之后**、
   * 其它所有放行腿（oncall / peer / team / grants / open …）**之前**被否决，
   * canOperate 同腿；黑名单不进 dashboard owner 描述符。owner / 管理员
   * （resolvedAllowedUsers）不可被拉黑——写入口 setBotBlockedUsers 有守卫，
   * 判定顺序是双保险。空/缺省 = 不否决任何人。
   */
  blockedUsers?: string[];
  /**
   * Owner's native app-scoped `open_id` (`ou_…`), captured at setup from the
   * device-flow scanner identity. UNLIKE `allowedUsers` (which may hold `on_`/
   * email entries needing a contact-API resolve every boot), this is stored raw
   * and never resolved — so it survives a contact-API outage. Two uses:
   *   1. a fail-safe DM recipient for allowedUsers-resolve failure notices, so
   *      the owner is reachable even when the resolve that would have produced
   *      their open_id is the very thing that failed (cold-start race);
   *   2. an explicit owner priority, but only while that identity is still
   *      present in the resolved allowlist. Runtime permissions remain
   *      fail-closed when the allowlist removes or cannot resolve this entry.
   * Optional: bots created before this field, or via paths without a scanner
   * identity, simply have none and fall back to the resolved allowlist.
   */
  ownerOpenId?: string;
  /**
   * Owner's tenant-stable `union_id` (`on_…`), an explicit owner declaration
   * that can be copied between this owner's bots. It is never resolved by
   * itself: it names an owner only while the same `on_` entry is in
   * `allowedUsers` and resolves into the current allowlist. Together with
   * `ownerOpenId`, both must name the same person.
   */
  ownerUnionId?: string;
  /** 首次成功上线后私聊 owner 一次的欢迎语；已发送记录在 dataDir，见 services/welcome-message.ts。 */
  welcomeMessage?: string;
  allowedChatGroups?: string[];
  /** Oncall bindings: chat_id → default workingDir. Any group member can talk; allowedUsers still gates card buttons / daemon commands. */
  oncallChats?: OncallChat[];
  /** UI language for this bot: 'zh' or 'en'. Falls back to BOTMUX_LANG / LANG env when unset. */
  lang?: Locale;
  /** How this bot's built-in botmux bridge skills reach its CLI (only meaningful
   *  for CLIs with a global `skillsDir` — codex/opencode/…):
   *   - `global`: install into the CLI's shared global skills dir (leaks into the
   *     user's own standalone CLI). For users who never run the CLI by hand.
   *   - `prompt`: inject a session-scoped skill catalog into the prompt +
   *     `botmux skill show <name>` on demand. No leak.
   *   - `off`: routing hints + `botmux --help` only.
   *  Unset ⇒ fall back to the machine-wide `skills.builtinInjection` (default
   *  `prompt`). See services skills/injection-mode.ts. */
  skillInjection?: 'global' | 'prompt' | 'off';
  /**
   * Per-bot default working directory. When set, new topics that have no
   * oncall binding and no sibling-session inheritance skip the repo-select
   * card and spawn the CLI directly in this directory. `/cd <path>` still
   * works to switch mid-session; the next new topic falls back to this default.
   *
   * Pure runtime fallback — does NOT write any state to bots.json and does
   * NOT change the canTalk / canOperate permission model (unlike defaultOncall).
   */
  defaultWorkingDir?: string;
  /**
   * 「仅默认目录」模式下的开关：新会话启动前，先在 `defaultWorkingDir`（须是 git 仓库）
   * 基于远端默认分支自动创建一个 linked worktree，再把会话 cwd 指向该 worktree，实现
   * 每个新会话一个隔离 checkout。仅在 mode==='default'（defaultWorkingDir 有值）时有意义；
   * 非 git 仓库 / 创建失败时回退直接用 defaultWorkingDir 启动。复用 `/repo wt` 的
   * createRepoWorktree。见 services/default-worktree.ts。
   */
  defaultWorkingDirAutoWorktree?: boolean;
  /**
   * Opt-in safety policy for automatic worktree creation. When true, ANY
   * auto-worktree failure (non-git default dir, fetch/branch/worktree/add
   * errors, checkout hook failure, permissions, etc.) refuses to start the
   * session in `defaultWorkingDir`. Default false preserves the historical
   * notice-and-fallback behavior. Explicit `/tw` failures already fail closed
   * independently of this flag.
   */
  defaultWorkingDirAutoWorktreeFailClosed?: boolean;
  /** 自动 worktree 的创建中/成功提示，默认开启；false 时静默，异常仍提示。 */
  defaultWorkingDirAutoWorktreeNotify?: boolean;
  /** Per-bot default: auto-bind every new group chat to oncall on first new-topic. */
  defaultOncall?: BotDefaultOncall;
  oncallTracePrompts?: Partial<TracePrompts>;
  /** Opt-in: accept app/chat-bound signed ambient defaults from a trusted creator. No grants. */
  signedChatDefaults?: boolean;
  /** Optional trusted HTTPS registry for private self-service room metadata. */
  signedChatDefaultsRegistryUrl?: string;
  /**
   * Chat IDs that have ever been auto-bound by `defaultOncall`. Append-only.
   * Once a chat appears here, the default is permanently "spent" for it — even
   * if the user later unbinds via Groups & Bots / `/oncall unbind`, the
   * default will not re-bind it. This preserves the manual-override semantics
   * Codex flagged in review.
   */
  defaultOncallAutoboundChats?: string[];
  /** Per-chat reply mode override: chat_id → 普通群 @bot 后回复形态。缺省时继承 regularGroupReplyMode；由 /reply-mode 或 dashboard 群管理写入，`/reply-mode inherit` 清除。 */
  chatReplyModes?: { [chatId: string]: ChatReplyMode };
  /** Per-chat @ 策略：chat_id → 该群的 mention 模式，覆盖 per-bot `regularGroupMentionMode`。由 /mention-mode 写入。 */
  chatMentionModes?: { [chatId: string]: GroupMentionMode };
  /** Per-chat override of `soloGroupMentionBypass`; explicit true/false wins over the bot default. */
  chatSoloGroupMentionBypass?: { [chatId: string]: boolean };
  /** Per-bot default Feishu group free-talk (humans/bots) and bot-to-bot round governance. */
  groupChatPolicy?: GroupChatPolicyConfig;
  /** Per-chat override of `groupChatPolicy` (`chat_id` → override); wins over bot default. */
  chatGroupChatPolicies?: { [chatId: string]: GroupChatPolicyOverride };
  /**
   * Per-bot switch for native `im:message.send_as_user` owner sending.
   * - `undefined`: new native features off by default; existing configured native Steward/AI Twin entries stay compatible.
   * - `true`: explicitly enabled for this bot.
   * - `false`: hard server-side block for all native `send_as_user` entries in this bot's scope.
   */
  nativeOwnerSendEnabled?: boolean;
  /**
   * Per-chat per-user grants: chat_id → 被授权的 open_id 列表。仅放行 canTalk，不给管理命令权。
   * 本字段及 globalGrants / quotaState / grantExpiryState / dispatchLaunchQuotaReceipts 是授权状态：
   * daemon 默认存在 `<dataDir>/grants.sqlite`，内存里这几个字段是它的读缓存；bots.json 上出现
   * 的同名字段在 daemon 启动时并入授权库并删除（primary 多副本模式除外，见 grant-state-store.ts）。
   */
  chatGrants?: { [chatId: string]: string[] };
  /**
   * 全局对话授权名单：被授权在**任意群**与本 bot 对话的 open_id 列表（人或 bot 通用）。
   * 与 chatGrants 同属 talk-only —— 仅放行 canTalk / bot 路由闸，**canOperate 绝不读它**
   * （敏感操作仍仅限 allowedUsers）。这是 chatGrants 的全局版：作用域升到全局，talk-only
   * 性质不变。可由 /grant 卡片「全局」按钮写入；在 bots.json 手配的 open_id 会在 daemon 启动时并入授权库。
   */
  globalGrants?: string[];
  /** Additional plugin ids enabled only for this bot. */
  plugins?: string[];
  /**
   * 私聊对话全开（默认关闭）。开启后**任何人都能和本 bot 私聊**（talk-only），无需
   * 逐个加 globalGrants —— 谁能私聊由飞书应用的「可用范围」控制，botmux 侧不再设闸。
   *
   * **只放行 canTalk，canOperate 绝不读它**：`/restart`、`/cd`、`/repo`、卡片按钮等
   * 管理操作仍只认 allowedUsers。与 oncall（群维度的 talk-open，管理权仍限 owner）
   * 是同一个安全模型，本字段只是把它补到 p2p 维度——oncall/defaultOncall 明确不绑
   * p2p（oncall-store.ts 的 `chatType !== 'group'` 短路），故私聊此前只有「逐人白名单」
   * 与「三张名单全空 → 人人是 admin」两个极端。
   *
   * 不影响群：群里仍按 allowedUsers / allowedChatGroups / oncall / grants 判定。
   */
  p2pOpen?: boolean;
  /**
   * 允许只有对话权限（canTalk，非管理员）的真人在对话里为**自己**创建定时任务。
   * 默认关（undefined = 关），只落显式 true。开启后任务归发起人本人：只能投到当前会话、
   * 不带任何委托/持久 run scope、每轮最多 1 个、每人最多 `scheduleTalkerMaxTasks` 个
   * 存活任务；到点前复核「开关仍开 + 本人仍能在该群对话 + 仍是群成员」，任一不满足即
   * 拒跑；只能由本人或管理员管理。见 core/schedule-talker.ts。
   */
  scheduleCreateByTalkers?: boolean;
  /** 每位对话用户在本 bot 最多保留的存活（启用或暂停）talker 任务数；1–100，缺省 5。 */
  scheduleTalkerMaxTasks?: number;
  /**
   * 个人助理模式：每个会话有且只有一个 owner（私聊 = 发消息的人；群 = 把 bot 拉进群
   * 的人，记在 assistant-owners 表；查不到 owner 的群不服务，等 `/assistant claim`）。
   * owner 决定一切：cwd = `<BOT_HOME>/users/<owner>/work`，CLI 数据目录 =
   * `<BOT_HOME>/users/<owner>/claude`，沙盒只授这棵子树，角色库不授，`botmux quoted /
   * history / list` 只认同 owner，`lark-cli --as bot` 一律拒绝。**必须配合 oncall 沙盒**
   * （worker spawn 处 fail-closed）。不支持角色系统（role switch / cd / repo 拒绝）。
   * 设计：docs/design/2026-11-20-assistant-mode.md。
   */
  assistantMode?: boolean;
  /** 助理模式的人设模板目录：每次 spawn 覆盖同步进 owner 的 work/（模板有的覆盖、
   *  用户自己的文件保留）。缺省 = effectiveDefaultWorkingDir。 */
  assistantTemplateDir?: string;
  /**
   * 助理模式下是否允许多人群（默认关）。关着时只在真人只有 1 个的群里工作（bot 不计）；
   * 真人 ≥2 的群消息一律不处理，被真人 @ 时回一句「助理模式不支持多人群」（同群 10 分钟最多一次）。
   * 只在 assistantMode 开着时有意义。
   */
  assistantGroupChat?: boolean;
  /**
   * 是否接受**其他 bot** 通过 `botmux send --slash` 发来的原生斜杠命令
   * （/clear、/model、/close…）。默认开（undefined = 开）；只有显式 false 才关。
   *
   * 关掉后，来自 bot 发送方的 slash 命令不进 passthrough / daemon-command 路由，
   * 退化为普通消息（与任何非 bot-slash 消息一样按 talk 门处理）——给 owner 一个
   * 「不让别的 bot 清我上下文 / 敲我 CLI」的逃生阀。对**真人**发送方无影响
   * （真人在飞书直接打字发 /clear 仍照常）。
   *
   * 安全边界不变：daemon 管理命令（/close /restart 等）从 bot 来**仍只认
   * allowedUsers**（canOperate），本开关只控制「是否接受 bot 的 slash 进入路由」，
   * 不放宽任何 operate 权限。
   */
  acceptSlashFromBots?: boolean;
  /**
   * 消息额度覆盖配置 —— **只约束「授权卡 / 自助申请授权」放进来的访客**：
   *   • 未配置（undefined）→ 卡片使用产品默认 3 条。
   *   • 配置正整数 D    → 卡片默认 D 条。
   * **Oncall 群恒不限额、不读本字段**（历史上读过，病史见 event-dispatcher.oncallTalk）。
   * 显式 `/grant @x N` 的 N **恒生效**，与本字段是否配置无关（见 {@link quotaState}）。
   * 仅约束 chatGrants / globalGrants 这类 per-user talk 授权，绝不影响 canOperate。
   */
  messageQuota?: { defaultLimit?: number };
  /**
   * 新建 per-user 授权卡的默认有限时长（毫秒）。缺省使用产品默认 1 小时；
   * 已存在授权和已经生成的 pending 卡不受后续配置变更影响。
   */
  grantDefaultDurationMs?: number;
  /**
   * scope-aware 消息额度计数（运行时状态，随授权一起持久化进授权库）。
   * key = `chat:${chatId}:${openId}` | `global:${openId}`，value = { limit, used }。
   * 仅在 /grant 带额度（显式数字，或开启 default 时取 default）时建记录；
   * used 达到 limit 后自动收回**对应 scope** 的授权并删除本记录。纯 talk-only。
   */
  quotaState?: { [quotaKey: string]: QuotaRec };
  /** Internal exactly-once receipts for dispatch-launch and deferred side-question quota charges. */
  dispatchLaunchQuotaReceipts?: { [receiptId: string]: DispatchReceipt };
  /**
   * scope-aware 授权绝对过期时间。缺少对应记录表示永久授权；旧配置因此保持兼容。
   * key 与 quotaState 相同，便于授权、撤销和到期回收在同一 scope 上原子处理。
   */
  grantExpiryState?: { [grantKey: string]: { expiresAt: number } };
  /**
   * 开启后：仅靠 per-user 授权（chatGrants / globalGrants）放行的发送者，禁止使用**任何
   * 斜杠命令**——botmux 自身的 DAEMON 命令、透传（PASSTHROUGH）命令、全部 `/workflow`
   * 子命令、已退休的 `/template` tombstone、`/introduce`、`/t`/`/topic` —— 只能普通对话。owner / allowedUsers / oncall /
   * allowedChatGroup 整群成员不受影响。判定以 slash-command invocation 命中为准（不是"凡以
   * `/` 开头的文本"，避免误伤讨论命令用法的普通对话）。默认 false（保持现状：被授权人可用透传）。
   */
  restrictGrantCommands?: boolean;
  /**
   * 自动授权申请卡开关。默认开启（undefined = on）：群里有人或外部 bot 明确 @ 本 bot
   * 但被 talk 权限闸挡住时，给 owner 弹 /grant 申请卡。显式 false 时静默丢弃，
   * 保留原来的强权限闸但不刷卡。
   */
  autoGrantRequestCards?: boolean;
  /**
   * 申请卡转投 owner 私聊。默认关闭（undefined = off），只有显式 true 才开：
   * - 会话里没有任何管理员可点卡时（群里查不到管理员），申请卡改发到主 owner 私聊，
   *   而不是回复在一个 owner 看不到的群里；
   * - 私聊（p2p）被 talk 闸挡住时不再静默丢弃，同样把申请卡发到主 owner 私聊。
   * 两种情况申请人都只收到一句不含 owner 身份的中性回执；私聊投递另受 owner 维度总量节流。
   * 前提是 autoGrantRequestCards 未关闭。适合关掉 autoInviteOwnerOnGroupAdd、owner 不进群的用法。
   */
  grantRequestToOwnerDm?: boolean;
  /**
   * 没有对话权限的真人私聊本 bot 时回的一句话（比如告诉对方去哪个群 @）。未设 = 静默。
   * 只回话，不放行、不起会话；同一个人 24 小时最多一次。黑名单仍静默；申请卡会转投
   * owner 私聊时（grantRequestToOwnerDm 且未关 autoGrantRequestCards）以那条回执为准，不再回这句。
   */
  p2pDeniedReply?: string;
  /**
   * 信任同一 owner 的同机 Bot。默认开启（undefined = on），只有显式 false 才关。
   * 「同机 Bot」= 本机 bots.json 里登记的另一个 Bot，身份由飞书盖章的 union_id 精确对上；
   * 「同一 owner」= 对方 Bot 的每个管理员都是本 Bot 的管理员（按 union_id 比，见
   * services/bot-admin-unions-store.ts）。命中后：
   * - 对方可以对本 Bot 执行管理命令（canOperate，与跨部署团队 Bot 同权）；
   * - 对方在群里 @ 本 Bot 时，同一条消息里点名的人自动获得本群对话授权（见 im/lark/delegated-grant.ts）。
   * owner 不同的同机 Bot 不受影响（仍只能对话）；关闭后所有同机 Bot 都只能对话。
   */
  trustSameOwnerBots?: boolean;
  /**
   * 委托授权的外部 bot 显式名单：名单里的 bot 在群里发消息 @ 本 bot 时，同一条消息里
   * 被它点名的人自动获得本群对话授权（talk-only，见 im/lark/delegated-grant.ts 的
   * configuredExternalBot 腿）。条目是发送方在本 bot 视角的 open_id（ou_）或 app_id
   * （cli_）。是 trustSameOwnerBots（同 owner 同机 Bot）之外的第二条委托来源，两者互相
   * 独立。解析时 trim、丢空白项；未配置 / 空名单 = 行为与现状完全一致。
   */
  grantDelegateBots?: string[];
  /**
   * 用户自定义、额外放行透传给 CLI 的 slash 命令 —— 在固定的 PASSTHROUGH_COMMANDS
   * 之上扩展（例如把 CLI 支持但默认不放行的 `/goal`、`/export` 加进来）。每项必须
   * `/` 开头、小写、仅含 [a-z0-9:_-]；解析时归一化（缺失的 `/` 自动补、转小写、去重、
   * 丢弃非法项与会遮蔽 botmux daemon 命令的项）。与内置白名单合并后由
   * {@link resolvePassthroughCommands} 生效；`/list-slash-command` 可查看完整放行清单。
   * 未配置（undefined）→ 仅用内置白名单（保持现状）。
   */
  customPassthroughCommands?: string[];
  /**
   * 按 Bot 禁用透传给 CLI 的 slash 命令黑名单（如 `["/usage", "/diff"]`）。
   * 归一化规则与 `customPassthroughCommands` 相同（转小写、名字内空白按 `-` 连接、
   * 自动补前导 `/`、按 `SLASH_COMMAND_SHAPE` 过滤、去重；与 daemon 命令冲突的项在
   * 运行时忽略）。与 `customPassthroughCommands` 同名时**禁用优先（deny-wins）**。
   * 未配置（undefined）→ 不禁用任何透传命令（向后兼容）。
   */
  disabledPassthroughCommands?: string[];
  /**
   * Daemon 命令的权限例外名单：列出的命令把权限闸从 canOperate（仅 allowedUsers）降到
   * canTalk（oncall 群成员 / allowedChatGroups / chatGrant / globalGrant / p2pOpen 私聊
   * 等对话放行腿）。与 passthrough 无关——命令仍由 daemon 自己处理，只是准入门槛不同。
   * 解析时归一化（转小写、自动补 `/`、去重），且**只接受 DAEMON_COMMANDS 内的命令**，
   * 其余条目丢弃并 warn。带 handler 内部第二道 owner 闸的命令（/card /term /insight）
   * 即使列入也仍会被内部闸拒绝（fail-closed，不视为本字段的适用对象）。
   * ⚠️ 与 `restrictGrantCommands` 的组合：那个开关在路由里先于本名单生效——开着时
   * chatGrant/globalGrant 被授权人发任何 slash 命令都被更早的限制闸挡下，本名单
   * 对他们不生效（oncall / allowedChatGroups / p2pOpen 等其余 canTalk 腿不受影响）。
   * 未配置（undefined）→ 全部 daemon 命令保持 owner-only（现状）。
   */
  canTalkDaemonCommands?: string[];
  /**
   * 不带标题的 `/rename` 交给 CLI 自己起名（默认关）。开启后，会话 CLI 声明了
   * `sessionAutoRenameCommand`（目前只有 Claude Code 的裸 `/rename`）时，daemon 不再回
   * 用法提示，而是把该命令作为透传 turn 原样送进 CLI；Botmux 会话标题不变。
   * 关闭（undefined）→ 裸 `/rename` 只回用法提示（原行为）。带标题的 `/rename` 不受影响。
   */
  bareRenamePassthrough?: boolean;
  /**
   * Optional per-bot startup commands: slash-command lines the worker types into
   * a freshly spawned CLI right after it's ready, BEFORE the user's first prompt
   * (e.g. `/effort ultracode`, `/model opus`). Sent in order, one submit each,
   * via the same literal-input path as a passthrough slash command (no prompt
   * wrapping). Re-applied on every fresh spawn (incl. resume) — so session-only
   * settings like `/effort ultracode` survive a resume. Skipped in adopt mode
   * (we observe the user's existing session, not drive a fresh one). Each entry
   * is trimmed and gets a leading `/` if missing; arguments (spaces) preserved.
   */
  startupCommands?: string[];
  /**
   * Optional per-bot environment variables, injected into THIS bot's CLI
   * process (e.g. `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` to run the bot
   * on GLM / a third-party Anthropic-compatible provider, an `HTTPS_PROXY`, or
   * a CLI feature flag). Sanitized at load via {@link sanitizePerBotEnv}
   * (valid env-var names + string/number/boolean values; botmux-reserved keys
   * dropped). Delivered per-session as SpawnOpts.injectEnv so it never pollutes
   * the shared tmux/zellij server env. Missing/empty → undefined.
   */
  env?: Record<string, string>;
  /**
   * Inherited variables removed from THIS bot's sessions (the bot layer's
   * `unset`; `env` above is its `set`). See core/session-env.ts. Locked names
   * and names also present in `env` are dropped at load. Missing/empty →
   * undefined.
   */
  envUnset?: string[];
  /**
   * Host-only runtime options for enabled plugin MCP subprocesses. Keys are
   * plugin ids. Environment values and timeouts are written only to the 0600
   * session MCP runtime snapshot and are never injected into the model CLI.
   */
  pluginRuntime?: Record<string, PluginMcpRuntimeOptions>;
  /** Explicit process inheritance policy; missing retains historical behavior. */
  envPolicy?: EnvPolicy;
  /**
   * Optional per-bot priority skill policy. Missing means botmux does not alter
   * the underlying CLI's native skill discovery or spawn arguments.
   */
  skills?: BotSkillPolicy;
  /**
   * Optional per-bot Compiled Wiki configuration (L1 index pointer + read-only
   * sandbox root). Missing inherits machine-wide `compiledWiki` in config.json.
   */
  compiledWiki?: CompiledWikiConfig;
  /**
   * Custom footer brand label for cards this bot sends. Three states:
   *   • `undefined` (unset)  → default `[botmux](github)` link
   *   • `''` (empty)         → brand suppressed (footer shows only 发送给 if any)
   *   • any other string     → rendered verbatim (markdown allowed)
   * Resolved via {@link resolveBrandLabel}. Pure cosmetic — does not affect
   * routing or permissions.
   */
  brandLabel?: string;
  /**
   * Sparse per-bot reply-writing/card-style overrides. Missing fields inherit
   * the built-in recipe and theme defaults; malformed hand-edited fields are
   * dropped independently by {@link normalizeReplyStyleConfig}.
   *
   * Workers freeze the normalized sparse object into BOTMUX_REPLY_STYLE when a
   * session starts so the guide an Agent reads and the card renderer it invokes
   * cannot drift halfway through a long-lived pane.
   */
  replyStyle?: ReplyStyleConfig;
  /**
   * 旧的 `botmux ask` 选项按钮布局（'compact' / 'vertical'）。提问卡改成每个选项一行勾选框后
   * 已不再影响排版；为不破坏现有配置，仍照常读取、校验（非法值 fail-soft 丢弃）和保存。
   */
  askOptionLayout?: AskOptionLayout;
  /**
   * Where to show native Context / Token usage for this bot's Session cards:
   *   • `'streaming'` (default / unset) → in the live streaming card body
   *   • `'footer'`                      → in the ordinary reply-card footer
   *   • `'off'`                         → nowhere
   * A missing individual metric is still omitted independently, and this only
   * controls DISPLAY — Usage Ledger accounting and other consumers are
   * unaffected. Backward compat: a legacy `showUsageInCardFooter: false` with no
   * `usageDisplay` set is read as `'off'` (see {@link resolveUsageDisplay}).
   */
  usageDisplay?: UsageDisplayMode;
  /**
   * Whether to show 5h / 7d rolling account quota percentages in the card usage
   * line (streaming card body & reply-card footer). Default ON (absent = true);
   * only an explicit `false` hides the 5h / 7d segments while keeping context
   * usage (`ctx`), token counts, cache hit rate, custom extensions and model
   * identity visible. Display only — statusline persistence and quota fallback
   * are unaffected.
   */
  showUsageQuota?: boolean;
  /** Short timing, bare mentions and no routine completion suffix. */
  replyFooterCompact?: boolean;
  /**
   * Session-cumulative cost display on cards (streaming card & reply-card footer):
   *   • `'off'` (default / unset) → omit cost
   *   • `'usd'`                   → show cost in USD (`$`)
   *   • `'cny'`                   → show cost in CNY (`¥`)
   * Falls back to `BUILT_IN_MODEL_PRICES` when `pricing` is unset (merging
   * `pricing.models` / `pricing.usdCny` overrides when present). Display only —
   * Usage Ledger and Budget Tracker stay strictly gated on explicit `pricing`.
   */
  costDisplay?: CostDisplayMode;
  replyFooterEnabled?: boolean;
  replyFooterBrand?: boolean;
  /** Show the platform Console link beside the brand signature in reply footers. Default on; display only. */
  replyFooterConsole?: boolean;
  replyFooterModel?: boolean;
  /** Show selected/last-execution qualifiers beside reasoning effort. Default on; display only. */
  replyFooterEffortSource?: boolean;
  replyFooterUsage?: boolean;
  /** Show session cumulative token counts and cache hit rate in reply footers. Default off; display only. */
  replyFooterTokens?: boolean;
  /** Display 5h/7d account quota in reply footers as remaining percentage (`100 - used`) instead of used percentage. Default off; display only. */
  replyFooterQuotaRemaining?: boolean;
  /** Append compact reset countdowns (e.g. `(4h17m)`) beside 5h/7d account quota in reply footers when reset timestamps are available. Default off; display only. */
  replyFooterQuotaReset?: boolean;
  /** Custom template for reply-card footers (supports `{model}`, `{cost}`, `{tokens}`, `{tokensRaw}`, `{cacheHit}`, `{cacheHitPct}`, `{waiting}`, `{duration}`, `{extra}`, etc.). Recipients always stay last. */
  replyFooterTemplate?: string;
  replyFooterCost?: import('./services/reply-turn-cost.js').ReplyFooterCost;
  replyFooterRecipients?: boolean;
  /** 在回复页脚显示 Botmux 会话 ID 的前 8 位，默认关闭。 */
  replyFooterSession?: boolean;
  /** 页脚和状态卡显示本机器人在本群的漏读提示/历史查阅状态（仅 on/strict 渲染，off 隐藏），显示开关默认开。 */
  replyFooterContextSharing?: boolean;
  replyFooterVoice?: boolean;

  /** Show per-turn waiting and native execution time on final reply cards. Default off. */
  showReplyTiming?: boolean;
  tuiSlashAllow?: string[];
  /**
   * When true, suppress the live streaming session card entirely. The web
   * terminal still runs and the final answer still arrives via `botmux send`;
   * only the auto-updating status card is never posted/patched. Default
   * (undefined) keeps the streaming card. For users who find the live card noisy.
   */
  disableStreamingCard?: boolean;
  /**
   * When false, a turn that was explicitly @-mentioned but ended with
   * BOTMUX_NOTHING_TO_SEND posts no 「已处理完毕」 auto receipt in the chat.
   * Default (undefined/true) keeps the receipt: it closes the loop for human
   * mentions so the sender can tell silence apart from a dead bot. Fleets with
   * heavy bot-to-bot traffic usually turn this off — those receipts are noise.
   * The required-reply-missing warning is NOT affected by this flag.
   */
  silentTurnReceipt?: boolean;
  /**
   * When a person addressed this bot directly (an @ or a DM) and the turn
   * ended with BOTMUX_NOTHING_TO_SEND without any send, run one more turn that
   * asks the model to look at that message again. At most once per message. Default off: it costs an extra turn.
   */
  silentTurnRecheck?: boolean;
  /** Ordinary Claude Code/Codex replies. Absent preserves legacy delivery. */
  replyCardMode?: import('./services/turn-reply-card.js').ReplyCardMode;
  /** Main controls omitted from live streaming cards. Missing means show all. */
  hiddenStreamingCardButtons?: StreamingCardButtonId[];
  /** Fold low-frequency live-card controls. Default on; false restores the classic layout. */
  streamingCardFoldedLayout?: boolean;
  /** Extra live-card buttons, each typing one fixed CLI slash command into the session. */
  streamingCardCommandButtons?: StreamingCardCommandButton[];
  /** Claude Code: a card effort pick reloads the idle session in place (conversation kept)
   *  instead of waiting for the next restart. Default off. */
  claudeEffortApplyNow?: boolean;
  /** Claude Code: live-card Advisor picker (follow default / on / off) for that
   *  session only, never Claude Code's global setting. Default off. */
  claudeAdvisorButton?: boolean;
  /** Model the Advisor picker's "on" uses (one alias or id). Default `opus`. */
  claudeAdvisorButtonModel?: string;
  /**
   * Opt-in (default off): prefer the manual session title or the CLI's native
   * AI-summarized title (Antigravity, Claude Code, Codex) in streaming card
   * headers, following updates as the CLI refreshes its summary. Falls back to
   * the current-turn user input until a title is available. Persisted only when
   * true.
   */
  streamingCardAutoTitle?: boolean;
  /**
   * Opt-in (default off, requires streamingCardAutoTitle): in chat-scoped
   * shared sessions (`regularGroupReplyMode: 'shared'`), asynchronously run
   * a one-shot title summary for each new Feishu topic and cache it per topic
   * root so unrelated topics get their own AI-summarized card title.
   * Persisted only when true.
   */
  streamingCardSharedTopicAiTitle?: boolean;
  /**
   * Pin the current public streaming card. Default false; best-effort only.
   */
  pinStreamingCard?: boolean;
  /** chat_id list: chats where streaming-card Pin is disabled even when the
   *  bot-level {@link pinStreamingCard} master switch is on. Written by
   *  `/card pin off|on`. */
  noPinStreamingCardChats?: string[];
  /**
   * Show activity inside unified reply cards, or stream the model's thinking
   * process (CoT) into a native Feishu CoT message in legacy mode: a fixed-height scrolling bubble showing thinking
   * paragraphs and tool calls as nodes, auto-collapsing when the turn settles.
   * Default ON (absent/undefined = on); only an explicit false disables.
   * Requires a transcript-backed CLI (claude-code and codex today); other
   * CLIs simply never emit the thinking channel. Per-chat opt-out via
   * {@link noCotChats} (`/cot off`).
  */
  cotEnabled?: boolean;
  /** Whether CoT messages and unified reply card activity include internal
   *  `thinking` blocks. Default ON (absent/undefined = show); explicit false
   *  hides `thinking` while keeping mid-turn `text` narration and tool calls. */
  cotShowThinking?: boolean;
  /** Legacy tool-output preference; false still suppresses result bodies. */
  thinkingCardToolResult?: boolean;
  /** Show tool-call nodes in unified reply cards and their independent native CoT
   * bubble. Default on; false keeps thinking text and mid-turn narration. Legacy
   * reply cards and legacy native CoT are unaffected. `/cot show` does not reveal
   * hidden card tools; the native channel keeps its existing explicit-show behavior. */
  replyCardShowTools?: boolean;
  /**
   * Unified reply cards: what to do with a normally finished turn's「执行过程」
   * panel after {@link settledReplyCardProcessDelayMs}. keep (default/absent) leaves
   * it; strip PATCHes the card without the panel; recall withdraws the whole card
   * when the answer already went out as its own message (or the turn deliberately
   * sent nothing), otherwise falls back to strip. Failed / waiting / Ask cards are untouched.
   */
  settledReplyCardProcess?: import('./services/settled-reply-card-process.js').SettledReplyCardProcessMode;
  /** Delay after the turn ends before {@link settledReplyCardProcess} applies. Default 600000 (10 min). */
  settledReplyCardProcessDelayMs?: number;
  /** Delay for cards that recall withdraws (no answer stays on the card). Default 10000 (10 s). */
  settledReplyCardRecallDelayMs?: number;
  /**
   * Unified reply cards: once a turn has run this long since its question, send the
   * answer as its own message instead of editing it into the card already on screen,
   * because Feishu does not notify for card edits. The card then stays behind as a
   * short receipt with the collapsed activity. 0 always does; unset (default) never.
   */
  replyCardFinalAsNewMessageAfterMs?: number;
  /** Native CoT alongside unified reply cards. Default off; independent of card activity. */
  replyCardNativeCot?: boolean;
  /** chat_id list: chats where the CoT (thinking process) message is suppressed
   *  even when {@link cotEnabled} is on. Written by `/cot off|on`. */
  noCotChats?: string[];
  /**
   * When true, suppress GoGoGo → DONE reactions in card-off sessions, document comments, and Codex
   * App steer acknowledgement messages in any card mode. Missing/false preserves
   * both kinds of feedback.
   */
  silentTurnReactions?: boolean;
  /** Omit the ordinary successful Feishu session-resume receipt. */
  suppressResumeSuccessNotice?: boolean;
  /** Hide the working directory in closed cards, including cleanup results. Default off. */
  hideClosedCardWorkingDir?: boolean;
  /** Hide terminal resume commands in closed cards; Resume remains available. Default off. */
  hideClosedCardResumeCommand?: boolean;
  /**
   * Feishu emoji_type for the "received" turn reaction in card-off sessions and document comments.
   * IM chats default to GoGoGo; document comments default to Typing because Drive
   * comment reactions use a separate enum. Invalid Drive codes fall back to Typing.
   * Free-form string; a bad emoji_type in IM just silently fails to attach
   * (addReaction is best-effort).
   */
  receivedReactionEmoji?: string;
  /**
   * Feishu emoji_type for the "done" turn reaction in card-off sessions and document comments.
   * Undefined → default DONE (✅); invalid Drive comment codes fall back to DONE.
   * Set this EQUAL to receivedReactionEmoji to keep the marker visually
   * unchanged on turn-end — useful for CLIs whose idle detection can fire early
   * (e.g. Pi during model-thinking gaps), where a premature ✅ would mislead.
   * The code must be valid for the destination platform's reaction enum.
   */
  doneReactionEmoji?: string;
  /**
   * Opt-in subscription consumer for Feishu `im.message.reaction.created_v1`.
   * Off by default (`undefined`). When enabled (`true` or `{ enabled: true, emojis?: string[] }`),
   * human emoji reactions added to messages authored by this bot wake the
   * owning active session in the same chat after reusing standard talk auth.
   */
  reactionEventTrigger?: ReactionEventTriggerConfig;
  /**
   * Conversation mode for 1:1 private chats (DMs) with the bot:
   *   - 'thread' (default, stored as undefined): every top-level DM message
   *     starts a fresh thread-scoped session — the official/legacy behavior,
   *     keeps 1:1 chatter out of one long-running CLI process.
   *   - 'chat': route DMs as one flat, continuous chat-scoped session (all
   *     messages share the same context, similar to Hermes/OpenClaw).
   *   - 'group': every top-level DM message births a dedicated 1-user+1-bot
   *     "session group" that hosts the conversation (the bot keeps chat
   *     ownership; the group is registered in session-groups-store and the
   *     session lands chat-scope inside it). Falls back to 'thread' behavior
   *     when group creation fails.
   * Editable at runtime via `/botconfig p2pMode chat|thread|group` (owner/admin).
   */
  p2pMode?: 'thread' | 'chat' | 'group';
  /**
   * Opt-in (default off): in p2pMode='chat' with a local Pi PTY session, the
   * current DM owner may send an exact `/new` while the session is idle to
   * rotate Pi onto a blank native conversation while keeping this BotMux
   * session, its history index and authorization. Other CLIs, groups and the
   * default configuration keep their existing passthrough behavior.
   */
  piDmReset?: boolean;
  /**
   * Settings for p2pMode='group' session groups. All fields optional; see
   * SessionGroupConfig for defaults. Ignored under other p2pModes.
   */
  sessionGroup?: SessionGroupConfig;
  /** chat_id list: chats where the live streaming card is suppressed (status falls back to master's pending-card morph). Written by `/card off|on`. */
  noCardChats?: string[];
  /**
   * When true, the streaming card embeds a directly-usable WRITABLE terminal
   * link in its body (token included → anyone who can see the card can drive
   * the terminal). Default (undefined) keeps the write link behind the
   * "get write link" button, which DMs it privately to the clicker. Moot when
   * {@link disableStreamingCard} is on (no card to embed it in).
   */
  writableTerminalLinkInCard?: boolean;
  sessionHistoryLinkInCard?: boolean;
  /**
   * Opt-in (default off): when a Codex / TRAE session sets a native goal, post
   * one goal status card in the conversation and update it in place (status,
   * animation, CLI-counted elapsed time). Off means no card, no refresh timer
   * and no goal-store polling in the worker. The worker side is read when a
   * worker process starts; the daemon side is read live.
   */
  goalStatusCard?: boolean;
  /**
   * Opt-in (default off): answer a Lark message the CLI folded into the turn
   * already running — Claude Code's mid-turn system reminder in adopt
   * sessions, a Codex same-turn steer — as soon as the model answers it,
   * quoting that message, instead of leaving the answer inside the running
   * turn. For Codex it also posts what the model says to a Lark turn mid-work
   * (each message before it goes back to its tools) as a progress reply.
   * The worker side is read when a worker process starts; the daemon side is
   * read live, so turning it off stops posting at once.
   */
  followUpReply?: boolean;
  /**
   * Default ON: when the AI watches a long-running background task (CI, builds,
   * logs), keep intermediate waiting updates inside the thinking/progress fold
   * instead of posting new chat messages; the initial reply, user-actionable
   * questions, and the final report when the task finishes/fails/times out are
   * still sent normally. Only explicit false is persisted; true/absent both mean
   * enabled. Changes are pushed live via `set_fold_background_updates`.
   */
  foldBackgroundUpdates?: boolean;
  /**
   * When true, `/card` sends a **private** static snapshot card via the ephemeral
   * API, visible only to the bot's `allowedUsers` (owner / co-owners), instead of
   * the group-visible live streaming card. Talk-only grants (globalGrants /
   * chatGrants) and a bare triggerer do NOT receive it — it's owner-only. Only
   * works in plain `group` chats (topic/thread/p2p fail closed) and cannot
   * live-update (ephemeral cards can't be patched). Scoped to the `/card` command
   * only — the auto streaming card is unaffected. Default (undefined) keeps
   * `/card` group-visible & live.
   */
  privateCard?: boolean;
  /** Opt in to model-selected Feishu bubbles for ordinary replies. */
  adaptiveReplies?: boolean;
  /**
   * Per-bot opt-in for the compact overflow action menu (open terminal /
   * switch model / close session) on ordinary reply cards. Default
   * (undefined) keeps reply cards unchanged.
   */
  replyCardActions?: boolean;
  /**
   * Per-bot switch for the「下一步」row above the last reply card's footer.
   * Claude Code uses its native prompt suggestion. Codex generates a draft
   * after replying that the user can edit and confirm. Default ON (absent =
   * on); only an explicit false persists and disables the row.
   */
  replyCardNextStep?: boolean;
  /**
   * Per-bot opt-in for the collapsed「本轮回顾」panel above the last reply
   * card's footer, holding the CLI's own recap of the turn (Claude Code's
   * transcript away summary). In Claude Code sessions botmux also gets that
   * recap written: once a turn's last card settled and the CLI sits idle at an
   * empty input box, it reports the terminal unfocused (Claude Code writes its
   * away summary only then, about 3 minutes after the turn) and reports focus
   * back on the next input, a web terminal opening, or the summary landing —
   * one extra background model call per recapped turn. A turn the CLI does
   * not recap, and every other CLI, gets no panel. Ordinary sessions default
   * ON (undefined = on); sandboxed / credential-isolated sessions retain the
   * legacy default OFF and require an explicit true to opt in. Explicit false
   * disables the panel and persists as false in both cases.
   */
  replyCardRecap?: boolean;
  /** Tri-state override for in-card task & sub-session progress display:
   *  undefined = inherit dashboard.taskProgressInCard (default false),
   *  true = force on, false = force off. */
  taskProgressInCard?: boolean;
  /** Optional per-bot step threshold override (2..10); undefined inherits dashboard.taskProgressMinSteps (default 3). */
  taskProgressMinSteps?: number;
  /** Tri-state override for the #4583 bot-to-bot serial queue (messages from
   *  OTHER bots wait behind the active turn unless they carry a first-line
   *  `@steer`): undefined = inherit the global top-level
   *  `botToBotSerialInput` (config.json, itself default ON), true = force
   *  serial queueing on, false = let foreign-bot messages enter the normal
   *  busy-input/steer path like human messages on steer-capable CLIs
   *  (Claude Code / Codex / Codex App / Remote Runner). Resolved by
   *  resolveBotToBotSerialInput in core/bot-to-bot-serial-input.ts; read live
   *  on every ingress decision, so a Dashboard save is hot without restart.
   *  Independent of the per-group `groupSerialInput` rule. */
  botToBotSerialInput?: boolean;
  /**
   * bot@bot 同目录拉起 (cross-bot working-dir inheritance). When a bot is @-ed
   * into a chat/thread where a sibling bot already has an active session, it
   * reuses that sibling's workingDir and skips its own repo-selection card.
   * This is independent of /oncall. Default ON (undefined = on); set to false
   * to make THIS bot always fall through to its own repo card / default dir.
   * Toggled from the dashboard Bot Defaults tab; persisted via card-prefs-store.
   */
  botToBotSameDir?: boolean;
  /**
   * 单个 Bot 的 Bot↔Bot 互@熔断覆盖。字段缺省逐字段回退到全局
   * config.json `botLoopBreaker`，再回退默认（开启、100 条/30 分钟）。
   * `enabled:false` 关闭该 Bot 的接收端计数；`limit` 为按发送方隔离的上限。
   * 关闭只用 enabled，不用 limit:0。Dashboard Bot 设置可配。
   */
  botLoopBreaker?: BotLoopBreakerConfig;
  /**
   * 平台团队页是否展示这个 bot. When false, this bot is hidden from the central
   * platform's team roster (人→机器→bot view). Default ON (undefined = shown);
   * set to false to keep an internal/utility bot off the team page.
   * Reported to the platform via the dashboard's bot-info upload.
   */
  showInTeam?: boolean;
  /**
   * 主动开工 — 场景①. When true, the bot auto-starts a session when it is added
   * to a new chat that contains at least one of its allowedUsers (see
   * docs/specs/20260529-proactive-auto-start/). Default (undefined) = passive
   * (only spawns on @mention). Requires the `im.chat.member.bot.added_v1` event
   * to be subscribed for the app in the Feishu console.
   */
  autoStartOnGroupJoin?: boolean;
  /**
   * Require at least one matching `chat.bot_added` sync hook to allow before
   * group-join auto-start may create a session or visible seed. Missing,
   * invalid or unmatched hook config therefore fails closed. Default off keeps
   * the historical allowedUsers-only behaviour.
   */
  autoStartOnGroupJoinGateRequired?: boolean;
  /**
   * 主动开工 — 场景① 普通群会话锚点。只作用于 reply mode 本会让入群会话留在
   * chat-scope 的普通群（chat / shared / chat-topic）；话题群与 new-topic 不变。
   *   - 'reply-mode'（缺省）：跟随群的 reply mode，即现有行为。
   *   - 'latest-message'：以群里最新一条已有消息（跳过系统消息、已撤回消息和本
   *     bot 自己的消息）为根开 thread-scope 会话，回复落在该消息的话题里，而不是
   *     群顶层。没有可用消息或拉取失败时回退 'reply-mode'。典型场景：外部平台建群、
   *     先发一张上下文卡片再拉 bot，bot 在那张卡片的话题里干活。
   * 仅 bots.json 配置；forcePrompt（Issue Board 领取 / 会议预热）路径不读它。
   */
  autoStartOnGroupJoinAnchor?: GroupJoinAnchorMode;
  /**
   * 主动开工 — 场景① optional pre-configured first-turn prompt. When set, it
   * becomes the user_message of the auto-started session; when unset/blank the
   * session uses a built-in task to inspect the group context and report
   * readiness if no task is assigned. Moot when {@link autoStartOnGroupJoin} is off.
   */
  autoStartOnGroupJoinPrompt?: string;
  /**
   * 主动开工 — 场景①自定义入群 seed 消息文案（该消息同时是话题根/共享会话锚点，
   * 只在话题群 / 普通群 new-topic / shared 模式下发送；普通群顶层平铺入群静默）。
   * 缺省/空白 → 按 bot locale 回退内置 i18n 文案（daemon.auto_start_join_seed）。
   * bots.json 手配 + dashboard「Bot 默认设置」可编辑（card-prefs 链路，清空保存即
   * 恢复默认）。注意 forcePrompt（Issue Board 领取）路径会跳过
   * {@link autoStartOnGroupJoin} 开关检查，开关关闭时 seed 仍可能发出。
   */
  autoStartOnGroupJoinSeed?: string;
  groupJoinStatusCard?: boolean;
  groupJoinStatusCardBody?: string;
  /**
   * 主动开工 — 入群执行命令开关。true 且 {@link groupJoinCommand} 非空时，bot 被拉进
   * 任意群就直接执行该命令（不起 CLI 会话、不经 LLM），与 {@link autoStartOnGroupJoin}
   * 互相独立、可同时开。不做 allowedUser 在群闸：命令本身由 bot 管理员配置，
   * 典型场景是告警平台拉的应急群里人还没进来就要先跑诊断脚本。
   */
  groupJoinCommandEnabled?: boolean;
  /**
   * 主动开工 — 入群执行的命令。执行契约同 hooks.json（无 shell、按空白/引号切分参数、
   * 最小 env 白名单）；stdin 是 JSON `{event:'chat.bot_added', larkAppId, chatId,
   * operatorOpenId, emittedAt}`，另有 BOTMUX_JOIN_CHAT_ID / BOTMUX_JOIN_LARK_APP_ID /
   * BOTMUX_JOIN_OPERATOR_OPEN_ID 环境变量；超时 10 分钟杀进程组。
   */
  groupJoinCommand?: string;
  /**
   * 进群自动拉 owner。Default (undefined) = ON：本 bot 被加进任何群时，自动把
   * 自己的 owner（resolvedAllowedUsers 首个 ou_ 用户）拉进群——bot 应始终处于
   *  owner 可见的群里（不打黑工）。显式 false 关闭（如告警/oncall 类 bot 被
   * 平台批量拉进大量事件群、不想打扰 owner 的场景）。可在 Dashboard Bot
   * Defaults 或飞书 /botconfig 配置；仅作用于被动入群，团队建群/federation 不读此开关。
   */
  autoInviteOwnerOnGroupAdd?: boolean;
  /** Default OFF. Use the configured owner's user authorization to follow newly joined groups. */
  ownerGroupFollow?: OwnerGroupFollowConfig;
  oncallSelfImprovement?: OncallSelfImprovementConfig;
  /**
   * 主动开工 — 场景②. When true, in a 话题群 (topic mode) every new topic's first
   * message auto-starts a session even without an @mention (the default role +
   * the user's first message form the prompt). No effect in regular groups.
   * Default (undefined) = passive.
   */
  autoStartOnNewTopic?: boolean;
  /**
   * 群负责人（默认接待者）总开关。仅当显式为 true 时：
   *   - 本 bot 在普通群顶层可凭群负责人身份免 @ 接话；
   *   - 会话内才向模型提供 `botmux-chat-manager` skill，并允许 `manager set`。
   * 默认（undefined/false）= 关闭，老用户行为完全不变。`manager clear`/`status`
   * 不被此开关阻断（拆除与只读始终允许）。
   */
  chatManagerEnabled?: boolean;
  /**
   * 群负责人免 @ 接的顶层消息，在「共享」回复模式（`regularGroupReplyMode`/`/reply-mode` = shared）
   * 的普通群里也开话题：回复挂在那条消息下面，和 @ 本 bot 的顶层消息一样；会话仍是群级那一个。
   * 仅当显式为 true 且 `chatManagerEnabled` 也为 true 时生效。默认（undefined/false）= 关闭：
   * 群负责人免 @ 的消息照旧平铺回复，老用户行为不变。其它回复模式不受影响。
   */
  chatManagerSharedTopic?: boolean;
  /**
   * 管家（决策看板）配置。仅 `enabled === true` 时本 bot 是管家：它的会话能用
   * `botmux board` 写看板，owner 在 Dashboard 提交的批次送进 `chatId` 群的 chat 级会话，
   * 该群里常驻一行 `<botmux_steward>` 提示。缺省 = 关，老用户行为不变。
   * 校验与「等于默认不写盘」见 core/decision-board/model.ts 的 normalizeStewardConfig。
   */
  steward?: StewardConfig;
  /**
   * 任务分配（`botmux assign`）画像配置。默认关闭（未配置或不设 `enabled: true`
   * 不参与自动分配池）；管家与 apiOnly bot 始终排除。
   * 校验与稀疏存储见 core/task-routing/model.ts 的 normalizeBotTaskRoutingConfig。
   */
  taskRouting?: BotTaskRoutingConfig;
  /**
   * Super-Agent（全局单入口路由 + 订阅直通 + Handback）配置。默认关闭（未配置或不设 `enabled: true`
   * 时零行为变化）。校验与归一化见 core/superagent/model.ts 的 normalizeSuperAgentConfig。
   */
  superAgent?: SuperAgentConfig;
  /** Chat IDs excluded from group-join and new-topic auto-start (explicit requests still work). */
  autoStartExcludedChats?: string[];
  /** Bot-wide default listener. It applies to every joined group without an override. */
  globalMessageListener?: MessageListenerConfig;
  /** Group mode changes revoke earlier inherited executions even after re-enabling. */
  messageListenerGroupRevisions?: Record<string, string>;
  /** Per-chat exceptions to {@link globalMessageListener}; an absent entry inherits. */
  groupMessageListenerOverrides?: Record<string, GroupMessageListenerOverride>;
  /** @deprecated Read-only compatibility shape; normalized as custom overrides. */
  messageListeners?: Record<string, MessageListenerConfig>;
  /**
   * 免@ 斜杠命令。per-bot 一份命令表 + 生效群范围（chats 空 = 所有群，
   * excludedChats deny-wins）。见 {@link CommandTriggerConfig}。
   */
  commandTriggers?: CommandTriggerConfig;
  /**
   * Worktree picker mode on the repo-select card. When true, the worktree
   * control renders the multi-repo selector (pick N repos + branch) instead of
   * the single-select dropdown. Toggled from the card's 「切换多仓库选择器」button;
   * persists so all of this bot's future sessions default to it. Default false.
   */
  worktreeMultiPicker?: boolean;
  /**
   * Opt into the combined new-topic startup form for confirming a working
   * directory/worktree and launch model. Default OFF preserves direct starts
   * when no repositories are found and the legacy repo-select card otherwise.
   * Already-persisted confirmation sessions remain completable when this is off.
   */
  topicStartConfirm?: boolean;
  /** Optional attribution card. Explicit enabled=true is required; command
   * paths are managed by bots.json/Dashboard, never by group config commands. */
  sessionTag?: SessionTagConfig;
  /**
   * Per-bot DEFAULT session mode for regular Lark groups (overridable per-chat
   * via `/reply-mode` → `chatReplyModes`). Resolved by
   * `chat-reply-mode-store.regularGroupDefaultMode`.
   *   • 'chat' (or undefined) — whole group shares one flat chat-scope session
   *   • 'new-topic'           — each top-level @mention forks its own thread-scope session
   *   • 'shared'              — replies fold into a topic but reuse the one chat-scope session
   */
  regularGroupReplyMode?: ChatReplyMode;
  /**
   * Per-bot (bot-global) policy for when an @mention is required to get a reply
   * in regular Lark groups — a 4-tier ladder:
   *   • 'always' (or undefined) — @ required everywhere, including inside the
   *                               bot's own shared topics (the safe default).
   *   • 'topic'                 — @ required to start / at top level, but NOT
   *                               inside the bot's shared topics (non-@ replies
   *                               there continue the session).
   *   • 'never'                 — @ never required: every non-@ message in groups
   *                               where the bot has talk access is answered too,
   *                               unconditionally. For dedicated / on-call groups.
   *   • 'ambient'               — like 'never' (non-@ messages answered), EXCEPT
   *                               when the message @mentions another specific
   *                               member (person/bot) without @ing this bot —
   *                               that is a redirect to someone else, so the bot
   *                               stays quiet (@all is not a redirect). Best for
   *                               multi-bot / multi-person groups: a default
   *                               responder that yields when you address someone
   *                               else.
   * Governs the shared-topic fold-back and the @ gate in regular/topic groups.
   * The separate single-human/single-bot exception is controlled by
   * `soloGroupMentionBypass` / `chatSoloGroupMentionBypass`.
   */
  regularGroupMentionMode?: 'always' | 'topic' | 'never' | 'ambient';
  /** Allow the single-human/single-bot group exception to the @ policy (default true). */
  soloGroupMentionBypass?: boolean;
  /**
   * 飞书开放平台版本提交前预判会进入企业管理员人工审批时，草稿态自动二分跳过需审权限（默认 true）。
   * 设为 false 关闭该自动兼容逻辑，按原权限清单直接提交审批。
   */
  autoAvoidApproval?: boolean;
  /**
   * 文档评论里 @ 本 bot 时允许直接修改文档正文的授权策略（默认 'owner'）：
   *   - 'owner'：仅 bot owner 在评论里 @ 本 bot 时允许直接修改（默认）
   *   - 'allowed-users'：本 bot 的允许名单成员（含 owner）在评论里 @ 本 bot 时允许直接修改
   *   - 'doc-editors'：拥有该文档飞书编辑权限的评论人在评论里 @ 本 bot 时允许直接修改
   *   - 'always'：任何人在评论里 @ 本 bot 时均允许直接修改
   */
  docCommentEditPolicy?: DocCommentEditPolicy;
  /**
   * 非 bot owner 在云文档评论里 @ 本 bot 时，是否先私信通知 bot owner（默认 true）。
   * 设为 false 关闭该通知与通知失败拒答门禁，非 owner 评论直接响应。
   */
  docCommentNotifyOwner?: boolean;
  /**
   * 允许 `botmux send --mention` @ 群内任意成员（用完整邮箱 / 手机号 / union_id /
   * open_id 指定），而不仅是本轮触发者（--mention-back）。默认 false：关闭时
   * --mention 只接受字面 open_id，传入邮箱等非 open_id 标识会被拒绝，避免模型
   * 自主决定 @ 谁时“乱发”。开启后：
   *   1. --mention 的每个值先经 resolveAllowedUsersWithMap 解析成本 app open_id；
   *   2. 解析结果再与目标群的成员列表（listChatMemberOpenIds）做交集校验，
   *      只有确实在群里的人才会被 @，不在群里的直接拒绝发送。
   * 是否开放由配置该 bot 的人决定。
   */
  allowArbitraryMention?: boolean;
  /**
   * Regular-group substitute trigger. When enabled, an @mention of one of the
   * configured people is treated as an address to this bot when the sender can
   * talk to the bot. Matching currently uses mention open_id / user_id / union_id;
   * email is preserved for future resolution but is not matched directly.
   */
  substituteMode?: SubstituteModeConfig;
  /** Enabled service plugin that classifies eligible human substitute mentions. */
  substituteIntentPlugin?: string;
  /** Keep regular-group substitute conversations scoped to the source topic. */
  substituteTopicSessions?: boolean;
  codexAppSubstituteSteer?: boolean;
  codexAppMixedSubstituteSteer?: boolean;
  /**
   * 飞书文档评论监听（/watch-comment；/subscribe-lark-doc 也复用）新绑定的默认触发范围：
   *   • 'mention-only'（或 undefined）— 仅评论里 @bot 才触发（默认，防噪声）
   *   • 'all'                        — 该文档所有新评论都触发
   * 单条订阅的触发范围之后可在 dashboard 逐文档改（doc-subscriptions 表）。
   */
  docSubscribeDefaultMode?: 'mention-only' | 'all';
  /**
   * 文档评论的默认会话：未单独订阅的文档里有人 @ 本 bot 时，评论默认交给这个群
   * （chat_id，oc_…）的已有群会话回答。群会话不可用时保留评论，待会话就绪后重试。
   * 不设时保持原行为：auto-sub 绑 `doc:<fileToken>:watch`，按需创建文档会话。
   */
  docCommentDefaultChatId?: string;
  /**
   * 文档 → 本地仓库/目录映射。当文档评论触发且无活跃 session 时，auto-create
   * session 会按 fileToken 查此表确定 agent 的 workingDir。
   * 键是飞书文档的 file_token（wiki 已解析为底层 obj_token），值是本地绝对路径。
   * 例：{ "KszRdLt6MoNtBFxNjBmm3jlhyWd": "/home/me/my-repo" }
   * 也可以在 `/watch-comment <doc> --dir /path` 时逐文档指定。
   */
  docRepoMap?: Record<string, string>;
  /** Per-bot range for explicit `@bot /summary`; defaults to 50 messages / 24h. */
  summaryRange?: SummaryRangeConfig;
  /** When true, explicit `@bot /summary` records a conservative project-local summary.md. */
  summaryMemory?: boolean;
  /** Optional target path for summary memory. Relative paths are resolved by the agent against the current project root; absolute paths are used as configured. */
  summaryMemoryPath?: string;
  /**
   * Legacy content/keyword trigger config. Kept parseable for config
   * compatibility, but message routing no longer fires non-@ content triggers.
   */
  contentTriggers?: ContentTriggerConfig[];
  /**
   * Per-bot voice-engine override for the voice-summary feature. Merged OVER
   * the global `voice` block in ~/.botmux/config.json (per-bot wins field by
   * field). When this bot has usable voice creds (here or globally), its reply
   * cards render the "🔊 语音总结" button. See services/voice/types.ts.
   */
  voice?: VoiceConfig;
  /**
   * Per-bot pricing overrides for cost estimation. Merged over the built-in
   * model price table. See services/model-pricing.ts.
   */
  pricing?: PricingOverrides;
  /**
   * Explicit upstream provider attribution for usage ledger records (either a
   * single provider label string or `{ default?, models? }` rules). Absent =
   * unattributed (never guessed from model names). See services/usage-provider.ts.
   */
  usageProvider?: UsageProviderConfig;
  /**
   * Custom text segments appended to the card usage line, produced by an
   * external command the daemon runs on a timer (shared by all of this bot's
   * sessions). See services/card-footer-extension.ts.
   */
  cardFooterExtension?: CardFooterExtensionConfig;
  /**
   * Per-bot monthly budget config. When set, the daemon tracks spend and
   * alerts/blocks at thresholds. See services/budget-tracker.ts.
   */
  budget?: BudgetConfig;
}

export interface BotState {
  config: BotConfig;
  /** In-memory parser outcome for nativeSubagentRuntime. Invalid persisted input
   * is intentionally omitted from `config`, so this bounded marker is the only
   * authoritative way to distinguish it from an absent policy after startup. */
  nativeSubagentRuntimeState: NativeSubagentRuntimeConfigState;
  /** The Lark SDK client — NULL for apiOnly (core-only) bots: they have no
   *  Feishu credential (empty appSecret), and the SDK's Client ctor throws
   *  "appSecret or clientAssertionProvider is required" on an empty secret. An
   *  apiOnly bot never needs it (getBotClient throws LarkTransportDisabledError
   *  before returning it), so we skip construction entirely rather than feed the
   *  SDK a placeholder. Every consumer reaches it via getBotClient (which gates
   *  apiOnly) or getAllBotClients (which filters apiOnly), so the null is unreachable. */
  client: LarkClient | null;
  /** Same credentials/domain as `client`, but bound to a dedicated http
   * instance with the looser upload timeout. Only media uploads use it. NULL for
   * apiOnly bots for the same reason as `client` (no credential to construct one);
   * getBotUploadClient gates apiOnly before returning it, so the null is unreachable. */
  uploadClient: LarkClient | null;
  botOpenId?: string;
  botName?: string;       // Lark app display name (from /bot/v3/info)
  botAvatarUrl?: string;  // Lark app avatar URL (from /bot/v3/info)
  resolvedAllowedUsers: string[];
  /** raw allowedUsers 条目 → 解析后的 open_id。供 /revoke 反查并删除 email 形式的 raw 条目。 */
  rawAllowedUserResolution: Map<string, string>;
  /** blockedUsers 原始条目解析后的本 app open_id（纯否决腿，启动期 best-effort 解析，
   *  缺省 [] = 不否决任何人）。与 resolvedAllowedUsers 共用同一 sidecar 缓存。 */
  resolvedBlockedUsers: string[];
}

export type NativeSubagentRuntimeConfigState =
  | { status: 'absent' }
  | { status: 'valid'; policy: NativeSubagentRuntimePolicy }
  | { status: 'invalid' };

const bots = new Map<string, BotState>();
const activeOpenApiBaseUrls = new Map<string, string>();
const larkDomainConnections = new Map<string, { switchDomain(nextDomain: string): boolean }>();
let parsedNativeSubagentRuntimeStatus = new WeakMap<BotConfig, NativeSubagentRuntimeConfigState['status']>();

export function __testOnly_resetBotRegistry(): void {
  clearCodexInstanceBots();
  __testOnly_resetHostedOAuthClient();
  bots.clear();
  activeOpenApiBaseUrls.clear();
  larkDomainConnections.clear();
  clearClientAssertionCache();
  clearTenantAccessTokenCache();
  clearClientAssertionRegistry();
  parsedNativeSubagentRuntimeStatus = new WeakMap();
  loadedConfigPath = undefined;
  loadedConfigProvenance = undefined;
  registeredOncallConfigMtimeMs = null;
  oncallChatCache = null;
  rawBotEntriesCache = null;
  cachedLarkUploadHttpPool = undefined;
  pricingOverridesCache = null;
}

// Wire the i18n lookup so `localeForBot()` can resolve per-bot locale without
// a hard import cycle between `i18n` and `bot-registry`.
setBotLookup((id) => bots.get(id));
setHideLocalAddressesResolver(resolveHideLocalAddresses);
setVisitorPolicyResolver(hasVisitorReplyPolicy);

/** Path of the bot config file we loaded (so `/oncall` can persist bindings back). */
let loadedConfigPath: string | undefined;
/**
 * PROVENANCE of {@link loadedConfigPath} — whether that path was actually PARSED
 * (`'loaded'`) or is only a synthetic placeholder (`'synthetic'`, core-only).
 * Tracked as its own fact because it is NOT recoverable later: the path alone
 * cannot say whether it was read, and probing the filesystem answers a different
 * question (existence), which is wrong in both directions. See
 * `core/config-dir.ts` BotsConfigProvenance for the full rationale.
 */
let loadedConfigProvenance: BotsConfigProvenance | undefined;
export function getLoadedConfigPath(): string | undefined {
  return loadedConfigPath;
}
/**
 * Provenance of `getLoadedConfigPath()`. `undefined` when nothing has been
 * resolved yet. Consumed by the worker to decide whether the path is a real
 * registry authority worth pinning onto a CLI child's `BOTS_CONFIG`.
 */
export function getLoadedConfigProvenance(): BotsConfigProvenance | undefined {
  return loadedConfigProvenance;
}

// Route Lark SDK output through our logger so it inherits the same sink
// rules (info/debug → daemon.log in daemon mode, → stderr in CLI mode,
// dropped when CLI is silent). The default SDK logger calls console.log,
// which would corrupt CLI stdout consumers.
//
// Volume control: the SDK is chatty at info/debug ("client ready", request
// traces, etc.); without DEBUG=1 those become no-ops in the CLI path and
// stay in daemon.log on the daemon path — pm2's error.log no longer sees
// "[lark:info] client ready" floods.
// Cap raw dumps so an unrecognized error shape can never flood the log the way
// the SDK's full AxiosError blob (stack + config + headers) did — that bloated
// pm2's error.log past 1GB and, worse, leaked the `Authorization: Bearer t-…`
// access token on every request failure.
const MAX_FALLBACK_LEN = 300;
function safeStringify(v: unknown): string {
  if (typeof v === 'string') return v;
  let s: string;
  try { s = JSON.stringify(v) ?? String(v); } catch { s = String(v); }
  return s.length > MAX_FALLBACK_LEN ? `${s.slice(0, MAX_FALLBACK_LEN)}…(+${s.length - MAX_FALLBACK_LEN})` : s;
}

// Drop the protocol+host (and `/open-apis/` prefix) so the line shows just the
// API path that matters for triage, never the bearer token in the URL/headers.
function shortLarkPath(url: unknown): string {
  if (typeof url !== 'string' || !url) return '';
  const path = url.replace(/^https?:\/\/[^/]+/, '').replace(/^\/open-apis\//, '');
  return path || url;
}

/**
 * Condense a Lark SDK error into one readable line, preserving just the fields
 * needed to triage (HTTP status + business `code`/`msg`/`log_id`). Returns null
 * when the value isn't an axios-shaped error, so callers fall back to
 * length-capped stringify. Never serializes `config`/`headers`/`stack`, so the
 * access token can't leak.
 */
export function formatLarkError(v: any): string | null {
  // The SDK logger calls logger.error(formatErrors(error)), so its first
  // argument is an array containing the already-sanitized Axios shape. Accept
  // that wrapper here as well as the raw error received by CLI callers.
  if (Array.isArray(v)) {
    for (const item of v) {
      const formatted = formatLarkError(item);
      if (formatted) return formatted;
    }
    return null;
  }
  if (!v || typeof v !== 'object') return null;
  const isAxios = v.isAxiosError === true || v.name === 'AxiosError' || (v.config && (v.response || v.status != null));
  if (!isAxios) return null;
  const method = String(v.config?.method ?? '').toUpperCase();
  const path = shortLarkPath(v.config?.url);
  const httpStatus = v.response?.status ?? v.status;
  // Lark business error lives in the response body; some shapes surface it on
  // the error object directly.
  const data = v.response?.data ?? {};
  const code = data.code ?? v.code;
  const msg = data.msg ?? v.msg;
  const logId = data.log_id ?? data.logId;
  const parts: string[] = [];
  if (method) parts.push(method);
  if (path) parts.push(path);
  if (httpStatus != null || method || path) parts.push(`→ ${httpStatus ?? '?'}`);
  if (typeof code === 'number') parts.push(`code=${code}`);
  if (typeof msg === 'string' && msg) parts.push(`"${msg}"`);
  if (logId) parts.push(`log_id=${logId}`);
  const headers = v.response?.headers;
  const readHeader = (name: string): string | undefined => {
    const value = typeof headers?.get === 'function'
      ? headers.get(name)
      : headers && Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
    return typeof value === 'string' ? value : undefined;
  };
  const lscCode = readHeader('x-lsc-code');
  if (lscCode && /^\d{1,9}$/.test(lscCode)) parts.push(`x_lsc_code=${lscCode}`);
  const decision = readHeader('x-lsc-decision');
  const decisionCode = decision?.match(/(?:^|[\s,{])"?code"?\s*[:=]\s*"?(\d{1,9})(?=["\s,}]|$)/)?.[1];
  if (decisionCode) parts.push(`lsc_decision_code=${decisionCode}`);
  if (httpStatus === 403 && decisionCode === '210001' && /Risk control blocked/i.test(decision ?? '')) {
    parts.push('risk_control=blocked');
  }
  const traceId = readHeader('x-tt-logid');
  if (traceId && /^[a-f\d-]{16,128}$/i.test(traceId)) {
    parts.push(`trace_id=${traceId.slice(0, 8)}…${traceId.slice(-4)}`);
  }
  // Without an HTTP response, the transport code/message is the only useful
  // signal. Keep it while still excluding config, headers, and stack.
  if (httpStatus == null && typeof code !== 'number') {
    if (typeof v.code === 'string' && v.code) parts.push(v.code);
    if (typeof v.message === 'string' && v.message) parts.push(`"${v.message}"`);
  }
  if (!parts.length) return null;
  return parts.join(' ');
}

const fmtLark = (msg: any[]) => msg.map((m) => formatLarkError(m) ?? safeStringify(m)).join(' ');
const larkLogger = {
  // SDK request failures arrive here as raw AxiosError objects — condense to a
  // single triage line (status + lark code/msg/log_id) instead of dumping the
  // stack/config blob. Demoted to warn: nearly all are environmental and already
  // handled at the call site (rate limits, bot-not-in-chat, stale threads).
  error: (...msg: any[]) => logger.warn(`[lark] ${fmtLark(msg)}`),
  warn:  (...msg: any[]) => logger.warn(`[lark] ${fmtLark(msg)}`),
  info:  (...msg: any[]) => logger.info(`[lark] ${fmtLark(msg)}`),
  debug: (...msg: any[]) => logger.debug(`[lark] ${fmtLark(msg)}`),
  trace: (..._msg: any[]) => { /* SDK trace dropped entirely — uninteresting per-byte WS frames */ },
};

/**
 * Pure predicate: is this bot's VC-meeting-agent config ACTIVE (should the daemon
 * attend meetings / restore VC runtime sessions / poll `lark-cli vc` for it)?
 *
 * Returns the config only when it is `enabled` AND the bot is NOT apiOnly. An
 * apiOnly (core-only) bot has no Feishu connection — attending a VC meeting drives
 * `lark-cli vc +meeting-events --as bot`, which categorically violates the
 * zero-Feishu-network contract. Gating here (rather than only at each call site)
 * means the daemon's central `effectiveVcMeetingAgentConfig` accessor — and every
 * one of its ~24 consumers, including the boot-time `restoreVcMeetingRuntimeSessions`
 * path that runs OUTSIDE the `!cfg.apiOnly` boot block — fail-closes for apiOnly by
 * construction. The dashboard already refuses to SET an apiOnly listener; this also
 * covers a hand-edited / migrated bots.json (a normal VC bot flipped to apiOnly with
 * `vcMeetingAgent.enabled:true` + a stale on-disk runtime record).
 */
export function vcMeetingAgentConfigActive(
  cfg: Pick<BotConfig, 'apiOnly' | 'vcMeetingAgent'> | undefined,
): VcMeetingAgentConfig | undefined {
  if (!cfg) return undefined;
  // apiOnly (core-only) bots have no Feishu transport — a VC listener drives
  // `lark-cli vc +meeting-events --as bot`, which breaks the zero-Feishu-network
  // contract. This fail-close is the load-bearing invariant and must stay first.
  if (cfg.apiOnly === true) return undefined;
  // Bot-agnostic join (2026-08): any invited bot should join, so VC is active by
  // default for every Feishu-connected bot. `vcMeetingAgent.enabled: false` is
  // the explicit per-bot opt-out; unset/absent now means active. A bot with no
  // vcMeetingAgent block at all gets an empty effective config so downstream
  // reads (listenerChatId auto-create, profile provision, consumer defaults)
  // work off their own fallbacks. Fleet-wide off remains the global switch.
  if (cfg.vcMeetingAgent?.enabled === false) return undefined;
  return cfg.vcMeetingAgent ?? {};
}

function createHostedLarkClientForConfig(
  cfg: Pick<BotConfig, 'larkAppId' | 'larkTransport'>,
  domain: string,
  purpose: HostedClientPurpose,
  logger: any,
  transport: HostedLarkTransport = {},
): LarkClient {
  if (cfg.larkTransport?.mode !== 'hosted') throw new Error('Hosted client requested for direct bot');
  return createHostedLarkClient({
    appId: cfg.larkAppId,
    platformUrl: cfg.larkTransport.platformUrl,
    credentialRef: transport.credentialRef ?? cfg.larkTransport.credentialRef,
    hostedBotId: transport.hostedBotId ?? cfg.larkTransport.hostedBotId,
    credentialProvider: transport.credentialProvider,
    generationProvider: transport.generationProvider,
    purpose,
    domain,
    logger,
    allowLoopbackHttp: transport.allowLoopbackHttp ?? hostedLoopbackHttpAllowed(),
  });
}

function createRegisteredLarkClients(cfg: BotConfig, domain: string): { client: LarkClient | null; uploadClient: LarkClient | null } {
  // apiOnly bots have no Feishu credential or transport; constructing an SDK
  // client would reject on an empty secret and violate the zero-network contract.
  if (cfg.apiOnly === true) return { client: null, uploadClient: null };
  if (cfg.larkTransport?.mode === 'hosted') {
    // Registered bots have no runtime-provider injection seam in M1. Accepting
    // a persisted row without its credential source would defer a certain
    // startup error until the first API request. Detached clients remain able
    // to inject an in-memory provider through createDetachedLarkClient.
    if (!cfg.larkTransport.credentialRef) {
      throw new Error(`Hosted bot ${cfg.larkAppId} requires larkTransport.credentialRef for registered clients`);
    }
    return {
      client: createHostedLarkClientForConfig(cfg, domain, 'normal', larkLogger),
      uploadClient: createHostedLarkClientForConfig(cfg, domain, 'upload', larkLogger),
    };
  }
  const clientParams = {
    appId: cfg.larkAppId,
    appSecret: cfg.larkAppSecret,
    clientAssertion: normalizeLarkClientAssertionConfig(cfg.clientAssertion),
    domain,
    logger: larkLogger,
  };
  const client = createDirectLarkClient(clientParams);
  configureLarkClientHttpTimeout(client);
  const uploadHttpInstance = larkUploadHttpInstance();
  const uploadClient = uploadHttpInstance
    ? createDirectLarkClient({ ...clientParams, httpInstance: uploadHttpInstance })
    : client;
  return { client, uploadClient };
}

/**
 * Side-effect-free predicate mirroring {@link registerBot}'s registration
 * validation (disabled check, clientAssertion/domain combo, hosted transport
 * requirements, and direct credential validation) without mutating global
 * registries or allocating SDK clients.
 */
export function canRegisterBotConfig(cfg: BotConfig): boolean {
  if (!cfg || isBotEntryDisabled(cfg)) return false;
  try {
    const normalizedAssertion = cfg.larkTransport?.mode === 'hosted'
      ? undefined
      : normalizeLarkClientAssertionConfig(cfg.clientAssertion);
    assertEffectiveClientAssertionCombo(
      normalizeBrand(cfg.brand),
      cfg.openApiBaseUrl,
      !!normalizedAssertion,
      Boolean(normalizedAssertion?.oauthBaseUrl),
    );
    if (cfg.apiOnly === true) return true;
    if (cfg.larkTransport?.mode === 'hosted') {
      if (!cfg.larkTransport.credentialRef) return false;
      assertHostedCredentialRef(cfg.larkTransport.credentialRef);
      normalizeHostedPlatformUrl(cfg.larkTransport.platformUrl, {
        allowLoopbackHttp: hostedLoopbackHttpAllowed(),
      });
      return true;
    }
    const directCreds = larkCredentialParams({
      appId: cfg.larkAppId,
      larkAppSecret: cfg.larkAppSecret,
      clientAssertion: normalizedAssertion,
    });
    if (!normalizedAssertion && (!directCreds.appSecret || !directCreds.appSecret.trim())) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function registerBot(cfg: BotConfig): BotState {
  if (cfg.turnResults?.enabled !== true || cfg.apiOnly || cfg.readIsolation) {
    getTurnResultRuntime()?.clearBot(cfg.larkAppId);
  }
  registerCodexInstanceBot(cfg);
  const nativeSubagentRuntimeState = settleNativeSubagentRuntimeState(cfg);
  // 按五层有效域拒绝 clientAssertion + 私有网关组合（env/user/platform 也算），
  // 守卫先于 SDK Client/WS 构造；返回的有效域直接用于 transport。
  const normalizedAssertion = cfg.larkTransport?.mode === 'hosted'
    ? undefined
    : normalizeLarkClientAssertionConfig(cfg.clientAssertion);
  const openApiBaseUrl = assertEffectiveClientAssertionCombo(
    normalizeBrand(cfg.brand),
    cfg.openApiBaseUrl,
    !!normalizedAssertion,
    Boolean(normalizedAssertion?.oauthBaseUrl),
  );
  clearClientAssertionCache(cfg.larkAppId);
  clearTenantAccessTokenCache(cfg.larkAppId);
  const { client, uploadClient } = createRegisteredLarkClients(cfg, openApiBaseUrl);
  syncHostedOAuthTransport(cfg);
  syncClientAssertionApp(cfg.larkAppId, normalizedAssertion);
  const state: BotState = {
    config: cfg,
    nativeSubagentRuntimeState,
    client,
    uploadClient,
    resolvedAllowedUsers: [...(cfg.allowedUsers ?? [])],
    rawAllowedUserResolution: new Map(),
    resolvedBlockedUsers: [],
  };
  // p2pOpen 是一次显式的权限边界声明（进入限制态），但它只授 talk。没有 allowedUsers 就
  // 没有任何人能 operate（/restart、/cd、卡片按钮全锁死），也没有 owner 可以处置授权卡 ——
  // 这几乎肯定是配错了，明确告警而不是静默把 bot 变成谁也管不了的状态。
  if (cfg.p2pOpen === true && (cfg.allowedUsers?.length ?? 0) === 0) {
    logger.warn(`[bot:${cfg.larkAppId}] p2pOpen 已开启但未配 allowedUsers：任何人都能私聊，但没有人能执行管理操作（/restart、/cd、卡片按钮）。请补上 allowedUsers。`);
  }
  bots.set(cfg.larkAppId, state);
  activeOpenApiBaseUrls.set(cfg.larkAppId, openApiBaseUrl);
  try { larkDomainConnections.get(cfg.larkAppId)?.switchDomain(openApiBaseUrl); }
  catch (error) { logger.warn(`[bot:${cfg.larkAppId}] OpenAPI 长连接热切失败: ${error instanceof Error ? error.message : String(error)}`); }
  return state;
}

/**
 * Register every configured bot, skipping reserved `disabled` slots and
 * isolating a single row's failure.
 *
 * A disabled row keeps its raw array position (so later bots keep their stable
 * BOTMUX_BOT_INDEX) but must never build a Lark client: its stub may carry an
 * empty secret, and `registerBot` → client construction throws
 * `ClientAssertionError`. Callers used to run one `try { for … registerBot }`
 * whose single catch aborted the loop, so that throw truncated registration of
 * every healthy bot after the disabled row. Skipping disabled rows and catching
 * per row keeps one bad entry from taking down the rest of the fleet.
 */
export function registerBotConfigs(
  configs: readonly BotConfig[],
  register: (cfg: BotConfig) => unknown = registerBot,
): void {
  for (const cfg of configs) {
    if (isBotEntryDisabled(cfg)) continue;
    try {
      register(cfg);
    } catch (error) {
      logger.warn(
        `[bot-registry] skip bot ${String(cfg?.larkAppId ?? '(unknown)')} during registration: `
        + `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** The registry's view of `cfg.nativeSubagentRuntime`: normalizes the field in
 * place and records the parser outcome (registerBot and
 * replaceCoreOnlyBotConfig share it). */
function settleNativeSubagentRuntimeState(cfg: BotConfig): NativeSubagentRuntimeConfigState {
  const parsedStatus = parsedNativeSubagentRuntimeStatus.get(cfg);
  const normalizedRuntime = cfg.cliId === 'traex'
    ? normalizeNativeSubagentRuntimePolicy(cfg.nativeSubagentRuntime)
    : { ok: true as const, value: undefined };
  const nativeSubagentRuntimeState: NativeSubagentRuntimeConfigState =
    parsedStatus === 'invalid' && cfg.nativeSubagentRuntime === undefined
      ? { status: 'invalid' }
      : !normalizedRuntime.ok
        ? { status: 'invalid' }
        : normalizedRuntime.value
          ? { status: 'valid', policy: normalizedRuntime.value }
          : { status: 'absent' };
  parsedNativeSubagentRuntimeStatus.set(cfg, nativeSubagentRuntimeState.status);
  cfg.nativeSubagentRuntime = nativeSubagentRuntimeState.status === 'valid'
    ? nativeSubagentRuntimeState.policy
    : undefined;
  return nativeSubagentRuntimeState;
}

/**
 * Replace the settings of a registered synthetic core-only bot with `next` (a
 * config {@link synthesizeCoreOnlyBotConfig} produced), the way a core started
 * on `next` would register it. The config object keeps its identity — every
 * holder of `getBot(id).config` (daemon closures, the codex instance roster)
 * sees the new values — like the in-memory side of applyConfigField: values
 * are assigned, keys `next` lacks are deleted. Sessions already running keep
 * what they froze at launch; new ones read the new values.
 *
 * Identity never changes here: `next` must be the same apiOnly bot. Everything
 * that can throw runs before the first write, so a rejected `next` leaves the
 * registry exactly as it was.
 */
export function replaceCoreOnlyBotConfig(larkAppId: string, next: BotConfig): void {
  const bot = getBot(larkAppId);
  if (next.larkAppId !== larkAppId || next.apiOnly !== true || bot.config.apiOnly !== true) {
    throw new Error('core-only bot config replacement must keep the same apiOnly bot');
  }
  normalizeCodexInstancePool(next.codexInstancePool, next);
  const target = bot.config as unknown as Record<string, unknown>;
  const source = next as unknown as Record<string, unknown>;
  const parsedStatus = parsedNativeSubagentRuntimeStatus.get(next);
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(source, key)) delete target[key];
  }
  Object.assign(target, source);
  if (parsedStatus) parsedNativeSubagentRuntimeStatus.set(bot.config, parsedStatus);
  else parsedNativeSubagentRuntimeStatus.delete(bot.config);
  // The rest of what registerBot derives from a config: apiOnly keeps the Lark
  // clients null and turn results cleared; allowedUsers is not a core profile
  // setting, so the resolved lists stay as they are.
  getTurnResultRuntime()?.clearBot(larkAppId);
  registerCodexInstanceBot(bot.config);
  bot.nativeSubagentRuntimeState = settleNativeSubagentRuntimeState(bot.config);
}

/** Publish the persisted native-subagent policy and its diagnostic metadata as
 * one synchronous registry operation. Call only after the corresponding
 * bots.json mutation commits; no request can observe a half-updated snapshot. */
export function updateBotNativeSubagentRuntime(
  larkAppId: string,
  next: NativeSubagentRuntimeConfigState,
): void {
  const bot = getBot(larkAppId);
  const result = next.status === 'valid'
    ? normalizeNativeSubagentRuntimePolicy(next.policy)
    : undefined;
  if (result && (!result.ok || !result.value)) {
    throw new Error('native subagent runtime registry update requires a valid policy');
  }
  const normalized: NativeSubagentRuntimeConfigState = next.status === 'valid'
    ? { status: 'valid', policy: result!.value! }
    : { status: next.status };
  bot.config.nativeSubagentRuntime = normalized.status === 'valid'
    ? normalized.policy
    : undefined;
  bot.nativeSubagentRuntimeState = normalized;
}

export function getBot(larkAppId: string): BotState {
  const state = bots.get(larkAppId);
  if (!state) {
    throw new Error(`Bot not registered: ${larkAppId}`);
  }
  return state;
}

function clientAssertionIdentity(config: Pick<BotConfig, 'clientAssertion'>): string {
  return JSON.stringify(config.clientAssertion ?? null);
}

function larkTransportIdentity(config: Pick<BotConfig, 'larkTransport'>): string {
  return JSON.stringify(config.larkTransport ?? { mode: 'direct' });
}

/** Bind the event dispatcher's live WS handle to its registered Bot. */
export function registerLarkDomainConnection(
  larkAppId: string,
  connection: { switchDomain(nextDomain: string): boolean },
): () => void {
  larkDomainConnections.set(larkAppId, connection);
  const active = activeOpenApiBaseUrls.get(larkAppId);
  if (active) connection.switchDomain(active);
  return () => {
    if (larkDomainConnections.get(larkAppId) === connection) larkDomainConnections.delete(larkAppId);
  };
}

/**
 * Reconcile SDK and WS transports with the CURRENT five-layer effective origin.
 * A same-domain reconciliation is a true no-op. A changed domain replaces both
 * SDK clients in place and rebuilds only the WS connection; workers, tmux and
 * session processes are deliberately untouched.
 */
export function refreshBotOpenApiTransport(larkAppId: string): boolean {
  const state = bots.get(larkAppId);
  if (!state) return false;
  // 热切目标按五层有效域做组合守卫：不支持的组合在替换 Client/WS 之前抛出，
  // 旧 transport/active 域保持不变，错误经 IPC 回到调用方。
  const normalizedAssertion = state.config.larkTransport?.mode === 'hosted'
    ? undefined
    : normalizeLarkClientAssertionConfig(state.config.clientAssertion);
  const nextDomain = assertEffectiveClientAssertionCombo(
    normalizeBrand(state.config.brand),
    state.config.openApiBaseUrl,
    !!normalizedAssertion,
    Boolean(normalizedAssertion?.oauthBaseUrl),
  );
  const previousDomain = activeOpenApiBaseUrls.get(larkAppId) ?? nextDomain;
  if (previousDomain === nextDomain) {
    activeOpenApiBaseUrls.set(larkAppId, nextDomain);
    return false;
  }

  // Build first: a constructor/switch failure must leave the previous domain
  // marked active so the next IPC/heartbeat retries instead of false convergence.
  const next = state.config.apiOnly === true
    ? { client: null, uploadClient: null }
    : createRegisteredLarkClients(state.config, nextDomain);
  state.client = next.client;
  state.uploadClient = next.uploadClient;
  activeOpenApiBaseUrls.set(larkAppId, nextDomain);
  let switchFailed = false;
  try {
    larkDomainConnections.get(larkAppId)?.switchDomain(nextDomain);
  } catch (error) {
    activeOpenApiBaseUrls.set(larkAppId, previousDomain);
    switchFailed = true;
    logger.warn(`[bot:${larkAppId}] OpenAPI 长连接热切失败: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!switchFailed) logger.info(`[bot:${larkAppId}] OpenAPI 基址已热切换（SDK Client / WSClient），运行中的会话进程不受影响`);
  return true;
}

/** IPC entry for a per-Bot edit plus global/platform change broadcasts. Even
 *  when the raw Bot value is unchanged, reconciliation picks up lower layers. */
export function reloadBotOpenApiBaseUrl(larkAppId: string, openApiBaseUrl: string | undefined): boolean {
  const state = getBot(larkAppId);
  // 先按候选值（含 env/user/platform 层）校验；拒绝时不改动 config、不替换 transport。
  const normalizedAssertion = state.config.larkTransport?.mode === 'hosted'
    ? undefined
    : normalizeLarkClientAssertionConfig(state.config.clientAssertion);
  assertEffectiveClientAssertionCombo(
    normalizeBrand(state.config.brand),
    openApiBaseUrl,
    !!normalizedAssertion,
    Boolean(normalizedAssertion?.oauthBaseUrl),
  );
  state.config.openApiBaseUrl = openApiBaseUrl;
  return refreshBotOpenApiTransport(larkAppId);
}

function sameHotReloadIdentity(current: BotConfig, next: BotConfig): boolean {
  return current.larkAppId === next.larkAppId
    && current.larkAppSecret === next.larkAppSecret
    && clientAssertionIdentity(current) === clientAssertionIdentity(next)
    && larkTransportIdentity(current) === larkTransportIdentity(next)
    && normalizeBrand(current.brand) === normalizeBrand(next.brand)
    && (current.apiOnly === true) === (next.apiOnly === true);
}

/**
 * Replace the registered config generation without replacing the object.
 *
 * Long-lived daemon closures retain the original `BotConfig` reference, so a
 * sibling-replica CAS watcher must mutate that exact object in place. Feishu
 * transport identity is deliberately immutable here: changing credentials,
 * brand or apiOnly requires a daemon restart and may never be smuggled through
 * a runtime config refresh.
 */
export function hotReloadBotConfigSnapshot(
  larkAppId: string,
  next: BotConfig,
): { changedKeys: string[] } {
  const state = getBot(larkAppId);
  const current = state.config;
  if (next.larkAppId !== larkAppId || !sameHotReloadIdentity(current, next)) {
    throw new Error('bot_config_reload_identity_changed');
  }
  const parsedStatus = parsedNativeSubagentRuntimeStatus.get(next);
  let normalizedRuntimeValue: NativeSubagentRuntimePolicy | undefined;
  let runtimeNormalizationFailed = false;
  if (next.cliId === 'traex') {
    const normalizedRuntime = normalizeNativeSubagentRuntimePolicy(next.nativeSubagentRuntime);
    if (normalizedRuntime.ok) normalizedRuntimeValue = normalizedRuntime.value;
    else runtimeNormalizationFailed = true;
  }
  const nextRuntimeStatus: NativeSubagentRuntimeConfigState['status'] =
    parsedStatus === 'invalid' && next.nativeSubagentRuntime === undefined
      ? 'invalid'
      : runtimeNormalizationFailed
        ? 'invalid'
        : normalizedRuntimeValue
          ? 'valid'
          : 'absent';
  next.nativeSubagentRuntime = nextRuntimeStatus === 'valid'
    ? normalizedRuntimeValue
    : undefined;
  const changedKeys = [...new Set([...Object.keys(current), ...Object.keys(next)])]
    .filter(key => key !== 'larkAppSecret')
    .filter(key => JSON.stringify((current as any)[key]) !== JSON.stringify((next as any)[key]))
    .sort();
  for (const key of Object.keys(current)) delete (current as any)[key];
  Object.assign(current, JSON.parse(JSON.stringify(next)) as BotConfig);
  parsedNativeSubagentRuntimeStatus.set(current, nextRuntimeStatus);
  state.nativeSubagentRuntimeState = nextRuntimeStatus === 'valid'
    ? { status: 'valid', policy: current.nativeSubagentRuntime! }
    : { status: nextRuntimeStatus };
  registerCodexInstanceBot(current);
  syncHostedOAuthTransport(current);
  refreshBotOpenApiTransport(larkAppId);
  if (current.turnResults?.enabled !== true || current.apiOnly || current.readIsolation) {
    getTurnResultRuntime()?.clearBot(current.larkAppId);
  }
  return { changedKeys };
}

export function getBotClient(larkAppId: string): LarkClient {
  const bot = getBot(larkAppId);
  // Bot-level transport boundary at the TRUE shared base. `apiOnly` (core-only)
  // means zero Feishu network — reads AND writes — not merely "no sends". Every
  // Feishu call in the codebase resolves its client here (client.ts primitives,
  // doc-comment drive API, open-platform rename/avatar, identity cache…), so
  // throwing here is the single authoritative gate no caller can bypass. A
  // correctly-built apiOnly flow never reaches this (session/CLI gates fire
  // first); reaching it is genuine misuse and must fail loud, not silently.
  if (bot.config.apiOnly === true) {
    throw new LarkTransportDisabledError(larkAppId, 'getBotClient');
  }
  // Non-apiOnly bots always have a constructed client (registerBot builds one for
  // every non-apiOnly config). The null-guard is defensive — a null here would mean
  // a misconfigured bot slipped the apiOnly gate, which must fail loud, not NPE deep
  // in an SDK call.
  if (!bot.client) {
    throw new Error(`Bot ${larkAppId} has no Lark client (apiOnly misconfiguration)`);
  }
  return bot.client;
}

/**
 * 用另一个 bot 的凭据建一个只在本进程内存里用的 Lark 客户端：不进 bots 表、不落盘。决策看板核实群时用：
 * 管家 bot 查不到的群，换本机其他 bot 再查。apiOnly / 没有 secret 的 bot 没有飞书凭据，调用方先滤掉。
 * SDK 日志只进 debug：查不到时调用方会把各 bot 的原因汇总报给管家，一次查不到不该在 daemon 日志里
 * 刷几十行 WARN；格式仍走只打 status / code / msg 的 fmtLark（不带请求体和请求头，凭据不会进日志）。
 */
const detachedLarkLogger = {
  error: (...msg: any[]) => logger.debug(`[lark:detached] ${fmtLark(msg)}`),
  warn: (...msg: any[]) => logger.debug(`[lark:detached] ${fmtLark(msg)}`),
  info: (..._msg: any[]) => { /* client ready 之类，没有信息量 */ },
  debug: (...msg: any[]) => logger.debug(`[lark:detached] ${fmtLark(msg)}`),
  trace: (..._msg: any[]) => { /* dropped */ },
};

export function createDetachedLarkClient(
  cfg: Pick<BotConfig, 'larkAppId' | 'larkAppSecret' | 'brand' | 'clientAssertion' | 'openApiBaseUrl' | 'larkTransport'>,
  transport?: HostedLarkTransport,
): LarkClient {
  const normalizedAssertion = cfg.larkTransport?.mode === 'hosted'
    ? undefined
    : normalizeLarkClientAssertionConfig(cfg.clientAssertion);
  const domain = assertEffectiveClientAssertionCombo(
    normalizeBrand(cfg.brand),
    cfg.openApiBaseUrl,
    !!normalizedAssertion,
    Boolean(normalizedAssertion?.oauthBaseUrl),
  );
  if (cfg.larkTransport?.mode === 'hosted') {
    return createHostedLarkClientForConfig(cfg, domain, 'probe', detachedLarkLogger, transport);
  }
  const client = createDirectLarkClient({
    appId: cfg.larkAppId,
    appSecret: cfg.larkAppSecret,
    clientAssertion: normalizedAssertion,
    domain,
    logger: detachedLarkLogger,
  });
  configureLarkClientHttpTimeout(client);
  return client;
}

/** Client bound to the looser upload timeout. Use only for media uploads
 * (image/file); every other call uses `getBotClient` and its interactive bound. */
export function getBotUploadClient(larkAppId: string): LarkClient {
  const bot = getBot(larkAppId);
  // Same bot-level transport boundary as getBotClient: apiOnly (core-only) bots
  // make zero Feishu network calls, so they never have an upload client. Fail
  // loud rather than NPE deep in an SDK upload call.
  if (bot.config.apiOnly === true) {
    throw new LarkTransportDisabledError(larkAppId, 'getBotUploadClient');
  }
  // Non-apiOnly bots always have a constructed upload client (registerBot builds
  // one — the dedicated-instance path or the interactive-client fallback). The
  // null-guard is defensive against an apiOnly misconfiguration slipping the gate.
  if (!bot.uploadClient) {
    throw new Error(`Bot ${larkAppId} has no Lark upload client (apiOnly misconfiguration)`);
  }
  return bot.uploadClient;
}

/**
 * Return the raw setup-time owner identity for DM fallback paths only.
 *
 * This value is deliberately not an authorization result: it can outlive an
 * allowlist edit or a transient contact-resolution failure. Callers that gate
 * runtime actions must use getOwnerOpenId() or the resolved allowlist instead.
 */
export function getConfiguredOwnerOpenId(larkAppId: string): string | undefined {
  const bot = bots.get(larkAppId);
  if (!bot) return undefined;
  if (bot.config.ownerOpenId && typeof bot.config.ownerOpenId === 'string' && bot.config.ownerOpenId.startsWith('ou_')) {
    return bot.config.ownerOpenId;
  }
  return undefined;
}

/**
 * The explicitly declared owner (`ownerOpenId` / `ownerUnionId`) as this app's
 * open_id. `declared` without `openId` means a declaration exists but names
 * nobody in the resolved allowlist, or the two fields name different people.
 */
function explicitOwner(bot: BotState): { declared: boolean; openId?: string } {
  const byOpenId = getConfiguredOwnerOpenId(bot.config.larkAppId);
  const unionId = bot.config.ownerUnionId;
  if (!byOpenId && !unionId) return { declared: false };
  const byUnionId = unionId ? bot.rawAllowedUserResolution.get(unionId) : undefined;
  if (unionId && !byUnionId) return { declared: true };
  if (byOpenId && byUnionId && byOpenId !== byUnionId) return { declared: true };
  const openId = byOpenId ?? byUnionId!;
  return bot.resolvedAllowedUsers.includes(openId) ? { declared: true, openId } : { declared: true };
}

/**
 * Current permission owner: an explicit owner keeps priority only while it
 * is still in the resolved allowlist. Once removed or unresolved, ownership
 * follows the first resolved ou_ entry, matching legacy allowlist semantics.
 */
export function getOwnerOpenId(larkAppId: string): string | undefined {
  const bot = bots.get(larkAppId);
  if (!bot) return undefined;
  return explicitOwner(bot).openId ?? bot.resolvedAllowedUsers.find(u => u.startsWith('ou_'));
}

/**
 * The owner a host administrator may act as. Unlike {@link getOwnerOpenId} it
 * never guesses among several people: an explicit owner must be in the
 * resolved allowlist; without one, the owner is the allowlist's only person,
 * and only when every configured entry resolved to that same person (an
 * entry that failed to resolve may be someone else).
 */
export function getStrictOwnerOpenId(larkAppId: string): string | undefined {
  const bot = bots.get(larkAppId);
  if (!bot) return undefined;
  const explicit = explicitOwner(bot);
  if (explicit.declared) return explicit.openId;
  const people = new Set(bot.resolvedAllowedUsers.filter(u => u.startsWith('ou_')));
  if (people.size !== 1) return undefined;
  const [only] = people;
  const entries = bot.config.allowedUsers ?? [];
  const allResolved = entries.length > 0
    && entries.every(e => (bot.rawAllowedUserResolution.get(e) ?? (e.startsWith('ou_') ? e : undefined)) === only);
  return allResolved ? only : undefined;
}

/**
 * Whether the configuration positively supports an *anonymous* Dashboard turn
 * (the ownerless / deliberate multi-operator case).
 *
 * This is the inverse fail-closed condition for the owner-actor path. It is
 * true only when:
 *   - no owner is explicitly declared (`ownerOpenId` / `ownerUnionId`), AND
 *   - every `allowedUsers` candidate is cleanly resolved to an app-scoped
 *     `ou_` open_id. An empty list is the genuinely ownerless case; several
 *     resolved `ou_` entries are the deliberate multi-operator case.
 *
 * Any declared owner (even one currently unresolved) or any email/union
 * candidate lacking resolution evidence returns false: the caller must keep
 * `actor:'owner'` so trigger-session fails closed with `owner_unresolved`
 * rather than guessing an anonymous identity that downstream could attribute
 * to the historical owner.
 */
export function ownerResolutionAllowsAnonymous(larkAppId: string): boolean {
  const bot = bots.get(larkAppId);
  if (!bot) return false;
  if (explicitOwner(bot).declared) return false;
  const entries = bot.config.allowedUsers ?? [];
  return entries.every((entry) => {
    const resolved = bot.rawAllowedUserResolution.get(entry);
    const openId = resolved ?? (typeof entry === 'string' && entry.startsWith('ou_') ? entry : undefined);
    return typeof openId === 'string' && openId.startsWith('ou_');
  });
}

/**
 * Whether `unionId` names `ownerOpenId` ({@link getStrictOwnerOpenId}) as far
 * as this bot's configuration can tell: an `on_` allowlist entry or an
 * explicit `ownerUnionId` answers directly. `lookup` means only the owner's
 * own union_id, fetched with this app's credentials, can decide.
 */
export function ownerUnionIdVerdict(
  larkAppId: string, ownerOpenId: string, unionId: string,
): 'match' | 'mismatch' | 'lookup' {
  const bot = bots.get(larkAppId);
  if (!bot) return 'mismatch';
  const listed = bot.rawAllowedUserResolution.get(unionId);
  if (listed !== undefined) return listed === ownerOpenId ? 'match' : 'mismatch';
  // A declared ownerUnionId that named the owner is itself in the map above.
  return bot.config.ownerUnionId ? 'mismatch' : 'lookup';
}

/** Per-bot 最终回复投递方式的**显式**配置值；未配置 / 未注册的 bot 返回 undefined，
 *  由 core/reply-delivery.ts 的 effectiveReplyDelivery 按 CLI 补缺省（doubao 缺省
 *  transcript，其余缺省 send）。只读内存
 *  registry：worker 通过 init IPC 拿冻结值，不需要磁盘 mtime 缓存。 */
export function durableImRepliesEnabled(larkAppId: string): boolean {
  return bots.get(larkAppId)?.config.durableImReplies === true;
}

export function resolveReplyDelivery(larkAppId: string): 'send' | 'transcript' | undefined {
  const v = bots.get(larkAppId)?.config.replyDelivery;
  return v === 'transcript' || v === 'send' ? v : undefined;
}

/** Admins = only resolved allowedUsers, matching `/botconfig`'s fail-closed permission model. */
export function getDashboardAdminOpenIds(larkAppId: string): string[] {
  const bot = bots.get(larkAppId);
  if (!bot) return [];
  return [...(bot.resolvedAllowedUsers ?? [])].filter(u => typeof u === 'string' && u.startsWith('ou_'));
}

/**
 * Hook the daemon registers so runtime allowedUsers mutations (set / revoke)
 * can republish the dashboard descriptor's `resolvedAllowedUsers` without the
 * services layer importing daemon internals. No-op until the daemon registers
 * it (e.g. in one-shot CLI paths that never publish a descriptor).
 */
let republishResolvedAllowedUsersHook: ((larkAppId: string, resolved: string[]) => void) | undefined;
export function setResolvedAllowedUsersRepublishHook(
  fn: (larkAppId: string, resolved: string[]) => void,
): void {
  republishResolvedAllowedUsersHook = fn;
}
export function republishResolvedAllowedUsersDescriptor(larkAppId: string, resolved: string[]): void {
  try { republishResolvedAllowedUsersHook?.(larkAppId, resolved); } catch { /* best effort */ }
}

/**
 * Hook the daemon registers so a runtime allowedUsers mutation that hit a
 * TRANSIENT contact failure for some entry can schedule the same background
 * resolve-retry the startup path uses (heal-when-API-recovers). No-op until the
 * daemon registers it (e.g. one-shot CLI paths with no retry loop).
 */
let allowedUsersResolveRetryHook: ((larkAppId: string) => void) | undefined;
export function setAllowedUsersResolveRetryHook(fn: (larkAppId: string) => void): void {
  allowedUsersResolveRetryHook = fn;
}
export function scheduleAllowedUsersResolveRetryFromMutation(larkAppId: string): void {
  try { allowedUsersResolveRetryHook?.(larkAppId); } catch { /* best effort */ }
}

/** Bot 自身的 open_id（用于在 mention 解析时排除自己）。 */
export function getBotOpenId(larkAppId: string): string | undefined {
  return bots.get(larkAppId)?.botOpenId;
}

/**
 * 安全地按 appId 取 brand。未注册（如跨进程 dashboard 聚合到别的 daemon 的
 * 会话）→ 归一为 'feishu'。仅用于派生 applink 等 host，缺省 feishu 安全。
 */
export function getBotBrand(larkAppId: string | undefined): Brand {
  return normalizeBrand(larkAppId ? bots.get(larkAppId)?.config.brand : undefined);
}

export function getAllBots(): BotState[] {
  return Array.from(bots.values());
}

/**
 * Bot 的有效展示名：自定义 displayName > 飞书探测名 botName > larkAppId。
 * 仅用于展示面（dashboard descriptor / SessionRow）；@ 路由与 bots-info
 * 名册仍用飞书真名。
 */
export function effectiveBotDisplayName(state: BotState, fallback = state.config.larkAppId): string {
  return state.config.displayName || state.botName || fallback;
}

// Exact-bot oncall bindings can be written by another process. The main case is
// `botmux create-group --working-dir`: the one-shot creator process persists a
// binding for every invited bot, then immediately sends the kickoff message.
// Each target bot daemon must observe that write before it resolves the new
// session's working directory. Keep the registered configs fresh with one
// stat() per lookup and only re-read bots.json when its mtime changes.
let registeredOncallConfigMtimeMs: number | null = null;
let oncallChatCache: { mtimeMs: number; chats: Map<string, OncallChat> } | null = null;

function refreshRegisteredOncallChatsFromDisk(): void {
  if (underReadIsolation()) return;
  const path = loadedConfigProvenance === 'loaded' ? loadedConfigPath : undefined;
  if (!path) return;
  try {
    const mtimeMs = statSync(path).mtimeMs;
    if (registeredOncallConfigMtimeMs === mtimeMs) return;

    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    if (!Array.isArray(raw)) return;

    const byAppId = new Map<string, OncallChat[]>();
    const chats = new Map<string, OncallChat>();
    for (const entry of raw) {
      if (!entry || typeof entry.larkAppId !== 'string') continue;
      const botChats = normalizeOncallChats(entry.oncallChats);
      for (const chat of botChats) chats.set(chat.chatId, chat);
      byAppId.set(entry.larkAppId, botChats);
    }

    for (const [larkAppId, bot] of bots) {
      const chats = byAppId.get(larkAppId);
      if (chats) bot.config.oncallChats = chats;
    }
    oncallChatCache = { mtimeMs, chats };
    registeredOncallConfigMtimeMs = mtimeMs;
  } catch {
    // Keep the last known-good in-memory snapshot during transient read errors.
  }
}

/** Lookup the oncall binding for a given bot+chat, if any. */
export function findOncallChat(larkAppId: string, chatId: string): OncallChat | undefined {
  refreshRegisteredOncallChatsFromDisk();
  const bot = bots.get(larkAppId);
  return bot?.config.oncallChats?.find(c => c.chatId === chatId);
}

/** All oncall bindings currently recorded for a bot, with the same disk
 *  freshness as {@link findOncallChat}. */
export function listOncallChats(larkAppId: string): OncallChat[] {
  refreshRegisteredOncallChatsFromDisk();
  return [...(bots.get(larkAppId)?.config.oncallChats ?? [])];
}

/**
 * The bot's effective default working dir for a NEW session, as a raw
 * (possibly `~`-prefixed) path — the caller still expands + validates it.
 *
 * Two sources, presented as a mutually-exclusive 3-way choice in the dashboard
 * ("默认工作目录模式": 关闭 / 仅默认目录 / Oncall 模式) but if both happen to be set
 * (legacy / chat-command config) `defaultWorkingDir` wins:
 *   1) `defaultWorkingDir` — pin a dir for new sessions; no permission change.
 *   2) `defaultOncall.workingDir` when `defaultOncall.enabled` — "Oncall 模式"
 *      extends its directory to ALL of this bot's sessions (p2p / 话题 / 普通群
 *      fallback), not just the group auto-bind. The group auto-bind (which also
 *      opens talk to the whole group) still happens separately upstream; this
 *      fallback is what makes the bot's OTHER sessions land in the same dir.
 *
 * Returns undefined when neither is configured. Reading this NEVER writes state
 * or binds a chat to oncall, so the resolved session's permission model is
 * unchanged regardless of which source supplied the path.
 */
export function effectiveDefaultWorkingDir(cfg: Pick<BotConfig, 'defaultWorkingDir' | 'defaultOncall'>): string | undefined {
  return cfg.defaultWorkingDir
    || (cfg.defaultOncall?.enabled ? cfg.defaultOncall.workingDir : undefined)
    || undefined;
}

// Cross-bot oncall chat discovery — cached by config-file mtime.
//
// /oncall bind is per-bot, and so is consumption: both talk-authorization
// gates AND working-dir pinning use findOncallChat(larkAppId, chatId). This
// cross-bot lookup is now used ONLY for `botmux send` footer addressing
// (cli.ts) — replying to the last caller in the shared oncall workspace —
// NOT for dir pinning or permission gating.
//
// Multi-daemon deployments run one bot per process, so the in-memory `bots`
// map only sees this daemon's own bot — sibling bots' bindings live only on
// disk in the shared bots.json. Re-read that file lazily, keyed by mtime,
// so the hot path is a single stat() once the cache is warm.
export function findOncallChatForAnyBot(chatId: string): OncallChat | undefined {
  refreshRegisteredOncallChatsFromDisk();
  // Fast path: this daemon's own bot(s). Covers single-daemon setups and any
  // case where the receiving bot itself is bound.
  for (const bot of bots.values()) {
    const entry = bot.config.oncallChats?.find(c => c.chatId === chatId);
    if (entry) return entry;
  }
  return oncallChatCache?.chats.get(chatId);
}

// Per-bot brand label, mtime-cached for the disk fallback. Keyed by larkAppId →
// the configured value (undefined when the bot has no brandLabel key).
type RawBotEntry = Record<string, unknown>;
// Array-aligned raw entries (null for non-object slots) + appId → slot indices,
// mtime-cached, so duplicate-appId rows keep their original BOTMUX_BOT_INDEX.
let rawBotEntriesCache: {
  path: string;
  mtimeMs: number;
  entries: Array<RawBotEntry | null>;
  indicesByAppId: Map<string, number[]>;
} | null = null;

function readRawBotEntriesCached(path: string): NonNullable<typeof rawBotEntriesCache> {
  const stat = statSync(path);
  if (rawBotEntriesCache && rawBotEntriesCache.path === path && rawBotEntriesCache.mtimeMs === stat.mtimeMs) {
    return rawBotEntriesCache;
  }
  const raw = JSON.parse(readFileSync(path, 'utf-8'));
  const entries: Array<RawBotEntry | null> = [];
  const indicesByAppId = new Map<string, number[]>();
  if (Array.isArray(raw)) {
    raw.forEach((e, i) => {
      if (e && typeof e === 'object' && !Array.isArray(e)) {
        entries.push(e as RawBotEntry);
        const id = (e as RawBotEntry).larkAppId;
        if (typeof id === 'string') {
          const list = indicesByAppId.get(id);
          if (list) list.push(i); else indicesByAppId.set(id, [i]);
        }
      } else {
        entries.push(null);
      }
    });
  }
  rawBotEntriesCache = { path, mtimeMs: stat.mtimeMs, entries, indicesByAppId };
  return rawBotEntriesCache;
}

/**
 * A raw slot that `loadBotConfigs()` would actually register. The indexed path
 * still trusts the exact slot; this filter only resolves the unindexed fallback,
 * where pending activation markers and retired CLIs must not count as candidates.
 */
function isRunnableDiskBotEntry(entry: RawBotEntry | null): boolean {
  if (!entry || isBotEntryDisabled(entry)) return false;
  if (retiredCli(entry.cliId)) return false;
  return entry.activationPending !== true
    && entry.activationDeactivating === undefined
    && entry.activationStarting === undefined
    && entry.activationCommitted === undefined;
}

/**
 * Pick THE running bots.json row for `larkAppId` from disk. Duplicate appId rows
 * are legal (hosted/direct, disabled slots), so the authority is the original
 * array slot `BOTMUX_BOT_INDEX`. Without a usable index (CLI panes strip it) only
 * a single runnable matching row is trusted; several runnable rows are ambiguous
 * and return undefined so callers fall back to the own-appId env snapshot.
 * Throws on unreadable / unparsable files (callers treat that as "no disk").
 */
function selectDiskBotEntry(path: string, larkAppId: string): RawBotEntry | undefined {
  const { entries, indicesByAppId } = readRawBotEntriesCached(path);
  const indices = indicesByAppId.get(larkAppId);
  if (!indices) return undefined;
  const rawIndex = process.env.BOTMUX_BOT_INDEX;
  if (rawIndex !== undefined && /^\d+$/.test(rawIndex)) {
    const idx = Number(rawIndex);
    if (indices.includes(idx)) return entries[idx] ?? undefined;
  }
  const runnable = indices.filter(i => isRunnableDiskBotEntry(entries[i]));
  return runnable.length === 1 ? entries[runnable[0]!]! : undefined;
}

interface PricingDiskEntry {
  appId: string | undefined;
  /** Mirrors the rows `loadBotConfigs` actually starts: not disabled, not a
   *  retired CLI, and free of managed-activation lifecycle markers. */
  runnable: boolean;
  pricing: PricingOverrides | undefined;
}

let pricingOverridesCache: {
  path: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  /** Index-aligned with the raw bots.json array (disabled slots keep position). */
  entries: PricingDiskEntry[];
  byAppId: Map<string, number[]>;
} | null = null;


/** Default ON: only an explicit `false` hides the 5h / 7d quota segments. */
export function normalizeShowUsageQuota(entry?: { showUsageQuota?: unknown }): boolean {
  return entry?.showUsageQuota !== false;
}

/** Default OFF: only explicit `'usd'` or `'cny'` enables card cost display. */
export function normalizeCostDisplay(entry?: { costDisplay?: unknown }): CostDisplayMode {
  return isCostDisplayMode(entry?.costDisplay) ? entry.costDisplay : DEFAULT_COST_DISPLAY;
}

/** Normalize a raw bots.json entry's usage-display intent to the enum, applying
 *  backward compat: an explicit `usageDisplay` wins; otherwise a legacy
 *  `showUsageInCardFooter: false` maps to `'off'`; everything else is the
 *  default (`'streaming'`). Single source of truth for both the in-memory parse
 *  and the disk-fallback resolver so they cannot drift. */
export function normalizeUsageDisplay(entry: {
  usageDisplay?: unknown;
  showUsageInCardFooter?: unknown;
}): UsageDisplayMode {
  if (entry.usageDisplay === 'streaming' || entry.usageDisplay === 'footer' || entry.usageDisplay === 'off') {
    return entry.usageDisplay;
  }
  if (entry.showUsageInCardFooter === false) return 'off';
  return DEFAULT_USAGE_DISPLAY;
}

/** Resolve the bots.json path the same way loadBotConfigs does, without
 *  requiring the registry to have been loaded (works in one-shot CLI processes
 *  like `botmux send`). Returns null when no config file exists. */
function botsConfigDiskPath(): string | null {
  const r = resolveBotsConfigFile();
  return existsSync(r) ? r : null;
}

/**
 * Machine-wide switch for the reply-card footer brand signature
 * (`~/.botmux/config.json` → `dashboard.cardBrandLabel`). Default ON; only an
 * explicit stored `false` disables. Read live (readGlobalConfig has a 2s TTL)
 * so a Dashboard Settings flip reaches the next card render without a restart.
 *
 * A sandboxed / one-shot child (`botmux send`) can't read config.json
 * (deny-by-default → EPERM, readGlobalConfig then sees `{}` = enabled), so the
 * worker bridges the resolved value as `BOTMUX_CARD_BRAND_ENABLED`; it's only
 * honoured for THIS bot's own child process — the same own-appId gate used for
 * `BOTMUX_BRAND_LABEL` — never on a value inherited from an unrelated process.
 */
export function isCardBrandLabelEnabled(larkAppId?: string): boolean {
  if (larkAppId !== undefined
    && process.env.BOTMUX_LARK_APP_ID === larkAppId
    && process.env.BOTMUX_CARD_BRAND_ENABLED === 'false') {
    return false;
  }
  return readGlobalConfigBestEffort().dashboard?.cardBrandLabel !== false;
}

/**
 * The configured brand label for a bot, or `undefined` when unset (`''` = off
 * is preserved). Prefers the in-memory registry (daemon hot path); falls back
 * to a mtime-cached read of bots.json so the CLI process — which never loads
 * the registry — still resolves the sending bot's brand. Callers feed the
 * result into {@link brandFooterSegment} for the unset→default / ''→off rule.
 *
 * The machine-wide {@link isCardBrandLabelEnabled} switch is applied HERE, the
 * single choke point every card builder funnels through: when off it returns
 * `''` for every bot — a custom label included — so callers suppress the brand
 * rather than falling back to the default botmux link (`undefined`).
 */
export function resolveBrandLabel(larkAppId: string): string | undefined {
  if (!isCardBrandLabelEnabled(larkAppId)) return '';
  // A sandboxed one-shot `botmux send` can't read bots.json (deny-by-default),
  // so it has no in-memory registry and would fall through to a bots.json read
  // that EPERMs → role footer lost. The worker injects THIS bot's resolved
  // brandLabel via env; honour it first (gated on the own appId). Present-but-
  // empty ('') = suppress; absent → fall through. brandLabel is a cosmetic
  // markdown template, not a secret, so env-passing is safe.
  if (process.env.BOTMUX_LARK_APP_ID === larkAppId && 'BOTMUX_BRAND_LABEL' in process.env) {
    return process.env.BOTMUX_BRAND_LABEL;
  }
  const inMem = bots.get(larkAppId);
  if (inMem) return inMem.config.brandLabel;
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (!path) return undefined;
  try {
    const entry = selectDiskBotEntry(path, larkAppId);
    return typeof entry?.brandLabel === 'string' ? entry.brandLabel : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the bot keeps development-host addresses out of its Lark replies
 * (default off). Read on every send, so a Dashboard or `/config` change applies
 * to the next message: the loaded registry first, then bots.json, then the
 * spawn-time env snapshot a sandboxed or remote `botmux send` carries.
 */
export function resolveHideLocalAddresses(larkAppId: string): boolean {
  const inMem = bots.get(larkAppId);
  if (inMem) return inMem.config.hideLocalAddresses === true;
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (path) {
    try {
      const entry = selectDiskBotEntry(path, larkAppId);
      if (entry) return entry.hideLocalAddresses === true;
    } catch { /* isolated send: disk is intentionally unreadable */ }
  }
  return process.env.BOTMUX_LARK_APP_ID === larkAppId && process.env[HIDE_LOCAL_ADDRESSES_ENV] === '1';
}

/** The visitor policy in force for a Bot, read like {@link resolveHideLocalAddresses}:
 * registry, then bots.json, then the snapshot an isolated `botmux send` carries. */
export function resolveEffectiveGuestToolPolicy(larkAppId: string): GuestToolPolicy {
  const personal = (() => {
    try { return readGlobalConfig().personalSubstitute; } catch { return undefined; }
  })();
  const inMem = bots.get(larkAppId);
  if (inMem) return resolveGuestToolPolicy(inMem.config, personal).mode;
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (path) {
    try {
      const entry = selectDiskBotEntry(path, larkAppId);
      if (entry) {
        return resolveGuestToolPolicy({
          larkAppId,
          sandbox: entry.sandbox as BotConfig['sandbox'],
          substituteMode: entry.substituteMode as BotConfig['substituteMode'],
          guestToolPolicy: normalizeGuestToolPolicy(entry.guestToolPolicy),
        }, personal).mode;
      }
    } catch { /* isolated send: disk is intentionally unreadable */ }
  }
  const snapshot = process.env.BOTMUX_LARK_APP_ID === larkAppId ? process.env[GUEST_TOOL_POLICY_ENV] : undefined;
  return GUEST_TOOL_POLICIES.find(policy => policy === snapshot) ?? 'off';
}

/** Reply redaction follows every visitor restriction that survives config
 * precedence. An explicit off tool policy does not undo sandbox=readonly. */
function hasVisitorReplyPolicy(larkAppId: string): boolean {
  if (isGuestRestrictingPolicy(resolveEffectiveGuestToolPolicy(larkAppId))) return true;
  const inMem = bots.get(larkAppId);
  if (inMem) return inMem.config.sandbox === 'readonly';
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (!path) return false;
  try { return selectDiskBotEntry(path, larkAppId)?.sandbox === 'readonly'; }
  catch { return false; }
}

/**
 * Resolve the per-bot usage-display mode (default `'streaming'`). A freshly
 * loaded registry wins over the spawn-time env so long-lived panes observe
 * `/botconfig` hot updates; sandboxed/env-only processes carry the value in
 * their synthetic registered bot and otherwise fall back to the injected env.
 */
export function resolveUsageDisplay(larkAppId: string): UsageDisplayMode {
  const inMem = bots.get(larkAppId);
  if (inMem) return normalizeUsageDisplay(inMem.config);
  if (process.env.BOTMUX_LARK_APP_ID === larkAppId
    && 'BOTMUX_USAGE_DISPLAY' in process.env) {
    const env = process.env.BOTMUX_USAGE_DISPLAY;
    if (env === 'streaming' || env === 'footer' || env === 'off') return env;
    return DEFAULT_USAGE_DISPLAY;
  }
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (!path) return DEFAULT_USAGE_DISPLAY;
  try {
    const entry = selectDiskBotEntry(path, larkAppId);
    return entry ? normalizeUsageDisplay(entry) : DEFAULT_USAGE_DISPLAY;
  } catch {
    return DEFAULT_USAGE_DISPLAY;
  }
}

/**
 * Whether to show 5h / 7d rolling account quota percentages in card usage
 * lines (default ON). Live registry first, disk bots.json second (so host
 * `botmux send` sees hot `/botconfig` updates), own-bot spawn env fallback for
 * sandboxed / remote sessions where bots.json is unreadable.
 */
export function resolveShowUsageQuota(larkAppId: string): boolean {
  const inMem = bots.get(larkAppId);
  if (inMem) return normalizeShowUsageQuota(inMem.config);
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (path) {
    try {
      const entry = selectDiskBotEntry(path, larkAppId);
      if (entry) return normalizeShowUsageQuota(entry);
    } catch { /* isolated send: disk is intentionally unreadable */ }
  }
  if (process.env.BOTMUX_LARK_APP_ID === larkAppId
    && process.env.BOTMUX_SHOW_USAGE_QUOTA === 'false') {
    return false;
  }
  return true;
}

/**
 * Resolve the per-bot session cost display mode (default `'off'`). Live
 * registry first, disk bots.json second (so host `botmux send` sees hot
 * `/config` updates), own-bot spawn env fallback for sandboxed / remote
 * sessions where bots.json is unreadable.
 */
export function resolveCostDisplay(larkAppId: string): CostDisplayMode {
  const inMem = bots.get(larkAppId);
  if (inMem) return normalizeCostDisplay(inMem.config);
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (path) {
    try {
      const entry = selectDiskBotEntry(path, larkAppId);
      if (entry) return normalizeCostDisplay(entry);
    } catch { /* isolated send: disk is intentionally unreadable */ }
  }
  if (process.env.BOTMUX_LARK_APP_ID === larkAppId
    && 'BOTMUX_COST_DISPLAY' in process.env) {
    return normalizeCostDisplay({ costDisplay: process.env.BOTMUX_COST_DISPLAY });
  }
  return DEFAULT_COST_DISPLAY;
}

/**
 * Whether a raw bots.json row is one a normal daemon/worker process can run.
 * Mirrors the skip set in {@link loadBotConfigs}: disabled slots, retired CLIs
 * and rows still inside managed activation (pending/deactivating/starting/
 * committed) never own a session, so without BOTMUX_BOT_INDEX they must not
 * count as a candidate for an appId. The indexed path still selects the exact
 * slot (a managed-activation daemon boots that slot under matching env).
 */
function isRunnablePricingEntry(entry: Record<string, unknown>): boolean {
  if (isBotEntryDisabled(entry)) return false;
  if (retiredCli(entry.cliId)) return false;
  if (
    entry.activationPending === true
    || entry.activationDeactivating !== undefined
    || entry.activationStarting !== undefined
    || entry.activationCommitted !== undefined
  ) {
    return false;
  }
  return true;
}

/**
 * Choose the bots.json row this process runs as. Duplicate hosted/direct rows
 * can share one larkAppId, and disabled/pending rows keep their raw array slot,
 * so a last-row-wins Map may return another slot's pricing. The supervisor pins
 * the exact slot via BOTMUX_BOT_INDEX (still present in the worker control
 * process, stripped from CLI panes). Without that index, trust disk only when
 * exactly one runnable row matches; multiple runnable duplicates are ambiguous
 * and the caller should use the worker-transported own-bot env snapshot instead.
 */
function selectPricingDiskEntry(
  cache: NonNullable<typeof pricingOverridesCache>,
  larkAppId: string,
): { status: 'found'; pricing: PricingOverrides | undefined }
  | { status: 'ambiguous' } {
  const indexRaw = process.env.BOTMUX_BOT_INDEX;
  if (indexRaw !== undefined && /^\d+$/.test(indexRaw)) {
    const indexed = cache.entries[Number(indexRaw)];
    if (indexed && indexed.appId === larkAppId) {
      return { status: 'found', pricing: indexed.pricing };
    }
  }
  const indices = cache.byAppId.get(larkAppId) ?? [];
  const runnable = indices
    .map((i) => cache.entries[i])
    .filter((entry): entry is PricingDiskEntry => entry !== undefined && entry.runnable);
  if (runnable.length === 1) return { status: 'found', pricing: runnable[0]!.pricing };
  if (runnable.length > 1) return { status: 'ambiguous' };
  // No runnable row (missing, or only disabled/pending/retired slots): the
  // disk is not authoritative for a running process; use the own-bot env.
  return { status: 'ambiguous' };
}

/**
 * Raw per-bot `pricing` overrides (custom `usdCny` / model prices) for transport
 * into sandboxed / offline `botmux send` processes that cannot read bots.json.
 * Live registry first, mtime-cached disk bots.json second (so worker processes
 * and host CLIs that never populate `bots` still read configured overrides),
 * own-bot `BOTMUX_CARD_PRICING` env fallback for sandboxed / remote sessions
 * where bots.json is unreadable or the row is ambiguous (duplicate appId).
 * Returns undefined when the bot or its pricing block is unavailable; callers
 * must then fall back to the built-in table + default rate (display only).
 */
export function resolveBotPricingOverrides(larkAppId: string): PricingOverrides | undefined {
  const inMem = bots.get(larkAppId);
  if (inMem) return inMem.config.pricing;
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (path) {
    try {
      const stat = statSync(path);
      if (
        !pricingOverridesCache
        || pricingOverridesCache.path !== path
        || pricingOverridesCache.mtimeMs !== stat.mtimeMs
        || pricingOverridesCache.ctimeMs !== stat.ctimeMs
        || pricingOverridesCache.size !== stat.size
      ) {
        const raw = JSON.parse(readFileSync(path, 'utf-8'));
        const entries: PricingDiskEntry[] = Array.isArray(raw)
          ? raw.map((value: unknown): PricingDiskEntry => {
              if (!value || typeof value !== 'object' || Array.isArray(value)) {
                return { appId: undefined, runnable: false, pricing: undefined };
              }
              const entry = value as Record<string, unknown>;
              return {
                appId: typeof entry.larkAppId === 'string' ? entry.larkAppId : undefined,
                runnable: isRunnablePricingEntry(entry),
                pricing: normalizePricingOverrides(entry.pricing),
              };
            })
          : [];
        const byAppId = new Map<string, number[]>();
        entries.forEach((entry, index) => {
          if (entry.appId === undefined) return;
          const indices = byAppId.get(entry.appId);
          if (indices) indices.push(index);
          else byAppId.set(entry.appId, [index]);
        });
        pricingOverridesCache = {
          path,
          mtimeMs: stat.mtimeMs,
          ctimeMs: stat.ctimeMs,
          size: stat.size,
          entries,
          byAppId,
        };
      }
      const selection = selectPricingDiskEntry(pricingOverridesCache, larkAppId);
      if (selection.status === 'found') return selection.pricing;
      // Ambiguous (multiple runnable rows without an index, or no runnable
      // row): do not guess a slot; fall through to the own-bot env snapshot.
    } catch { /* isolated send: disk is intentionally unreadable */ }
  }
  if (process.env.BOTMUX_LARK_APP_ID === larkAppId
    && 'BOTMUX_CARD_PRICING' in process.env) {
    return parseBotPricingEnv(process.env.BOTMUX_CARD_PRICING);
  }
  return undefined;
}

/** Parse the `BOTMUX_CARD_PRICING` JSON snapshot transported to child processes. */
export function parseBotPricingEnv(value: string | undefined): PricingOverrides | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return normalizePricingOverrides(parsed);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the normalized sparse reply-style snapshot for a bot.
 *
 * Unlike hot display-only settings, a running CLI pane must keep the same
 * replyStyle it learned through the botmux-send guide when it later invokes
 * `botmux send`. Therefore the spawn-time env snapshot intentionally wins for
 * the current app; daemon callers without that snapshot use the loaded registry,
 * and one-shot host CLIs fall back to an mtime-cached bots.json read.
 */
export function resolveReplyStyleConfig(larkAppId: string): ReplyStyleConfig | undefined {
  if (process.env.BOTMUX_SESSION_ID
    && process.env.BOTMUX_LARK_APP_ID === larkAppId
    && 'BOTMUX_REPLY_STYLE' in process.env) {
    try {
      const parsed = JSON.parse(process.env.BOTMUX_REPLY_STYLE || '{}');
      return normalizeReplyStyleConfig(parsed).config;
    } catch {
      return undefined;
    }
  }

  const inMem = bots.get(larkAppId);
  if (inMem) return inMem.config.replyStyle;

  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (!path) return undefined;
  try {
    const entry = selectDiskBotEntry(path, larkAppId);
    return entry ? normalizeReplyStyleConfig(entry.replyStyle).config : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 只读 accessor：该 bot 配置的 tuiSlashAllow allowlist（TUI 通用 slash 注入用）。
 * 仅读内存态注册表，daemon 进程内使用；无需 bots.json 磁盘回退（不同于
 * resolveBrandLabel——`botmux send` 等一次性 CLI 进程不消费此 accessor）。
 */
export function getBotTuiSlashAllow(larkAppId: string): string[] | undefined {
  return bots.get(larkAppId)?.config.tuiSlashAllow;
}

/**
 * 该 bot 是否接受**其他 bot** 发来的原生斜杠命令（--slash）。默认开：只有
 * 配置里显式 `acceptSlashFromBots: false` 才关。未知 bot（无注册项）→ 默认开
 * （与其它 default-on 开关一致，缺配置不 fail-closed 成"全拒"）。
 */
export function botAcceptsSlashFromBots(larkAppId: string): boolean {
  return bots.get(larkAppId)?.config.acceptSlashFromBots !== false;
}

/**
 * Load bot configurations from one of (in priority order):
 * 1. BOTS_CONFIG env var — path to a JSON file
 * 2. ~/.botmux/bots.json — default config path
 * 3. Core-only (BOTMUX_CORE_ONLY=1) with NEITHER of the above present:
 *    synthesize a single apiOnly bot from env — no bots.json / no Feishu creds
 *    (riff's in-sandbox headless service).
 */
export function loadBotConfigs(): BotConfig[] {
  const synthetic = maybeSynthesizeCoreOnlyConfig();
  if (synthetic) return synthetic;
  return parseBotConfigFile(resolveBotConfigPath());
}

export type BotConfigSnapshot = {
  configs: readonly BotConfig[];
  raw: any[];
  botIndexByConfig: ReadonlyMap<BotConfig, number>;
};

/** One registry generation for consumers that need raw rows AND parsed configs.
 * Core-only follows the exact synthetic/ambient-isolation branch as the normal
 * loader. File mode resolves the authoritative path first, then reads once, so
 * pinned-missing and default-absent errors keep their registry classification. */
export function readBotConfigSnapshot(readText?: () => string): BotConfigSnapshot {
  const synthetic = maybeSynthesizeCoreOnlyConfig();
  if (synthetic) {
    return {
      configs: synthetic,
      raw: synthetic.map(config => ({ ...config })),
      botIndexByConfig: new Map(synthetic.map((config, rawIndex) => [config, rawIndex] as const)),
    };
  }
  const text = readText ? readText() : readFileSync(resolveBotConfigPath(), 'utf8');
  const raw = JSON.parse(text);
  if (!Array.isArray(raw)) throw new Error('Bot config file must contain a JSON array');
  const botIndexByConfig = new Map<BotConfig, number>();
  const configs = parseBotConfigsFromText(text, (config, rawIndex) => {
    botIndexByConfig.set(config, rawIndex);
  });
  return { configs, raw, botIndexByConfig };
}

/**
 * Core-only headless config: when BOTMUX_CORE_ONLY=1, synthesize ONE apiOnly bot
 * from env so the daemon boots with zero Feishu credentials and no on-disk config.
 *
 * Core-only is AUTHORITATIVE about identity and IGNORES all ambient config inputs
 * — both ~/.botmux/bots.json AND the BOTS_CONFIG env (codex P1-2). Otherwise a
 * core-only service started on a host that happens to have a real fleet config —
 * or with an inherited/leaked BOTS_CONFIG — would silently boot a REAL,
 * transport-enabled Feishu bot (WSClient, real credentials, `--bot` ignored)
 * instead of the headless apiOnly one, the exact opposite of "no Feishu". There
 * is deliberately NO file-based override in this mode: the identity is exactly the
 * one synthesized here (frozen: apiOnly, `local_<slug>`, no secret). Returns null
 * only when not in core-only mode.
 *
 * The synthesized `loadedConfigPath` is pinned to the DEFAULT ~/.botmux/bots.json
 * path (even though the file is absent/ignored) so the no-transport fs-policy sees
 * the config as living INSIDE the default botmux authority root — never an external
 * path or a carve-out, which would trip buildFsPolicy's fail-closed checks.
 *
 * `env` is the environment synthesized from: the process's own, except when a
 * native gateway core validates a candidate profile before committing it
 * (core/native-gateway-core-profile.ts), which hands a copy carrying the
 * candidate values.
 */
function maybeSynthesizeCoreOnlyConfig(env: NodeJS.ProcessEnv = process.env): BotConfig[] | null {
  if (!isCoreOnlyEnv(env)) return null;

  const larkAppId = env.BOTMUX_API_ONLY_BOT || 'local_riff';
  if (!/^local_[A-Za-z0-9._-]+$/.test(larkAppId)) {
    throw new Error(
      `Core-only BOTMUX_API_ONLY_BOT must match local_<slug> (letters/digits/._-), got: ${larkAppId}`,
    );
  }
  const cliId = env.BOTMUX_CORE_CLI || 'codex-app';
  // Host-supplied transport-neutral profile (the native gateway's managed core
  // passes it; any core-only host may). Identity fields below are applied after
  // it, so the profile can never override larkAppId / apiOnly / cliId.
  const profileJson = coreOnlyBotProfileJson(env);
  const profile = profileJson ? validateCoreOnlyBotProfile(JSON.parse(profileJson)) : {};
  const entry: Record<string, unknown> = {
    ...profile,
    larkAppId,
    apiOnly: true,
    cliId,
    ...(profile.customPassthroughCommands ? { tuiSlashAllow: profile.customPassthroughCommands } : {}),
  };
  if (env.BOTMUX_CORE_WORKING_DIR) entry.workingDir = env.BOTMUX_CORE_WORKING_DIR;
  // Core-only keeps tmux as the default. A host may select any backend in
  // CORE_ONLY_BACKENDS (the WeCom managed core offers that same list in its
  // configuration and passes the choice here); anything else fails instead of
  // falling back. The choice is limited to this synthetic apiOnly Bot and never
  // changes fleet defaults.
  const coreBackendRaw = env.BOTMUX_CORE_BACKEND;
  const coreBackend = normalizeBackendType(coreBackendRaw);
  if (coreBackend !== undefined && !(CORE_ONLY_BACKENDS as readonly string[]).includes(coreBackend)) {
    throw new Error(`Core-only BOTMUX_CORE_BACKEND must be a supported session backend, got: ${coreBackend}`);
  }
  // Pass the RAW spelling into the parser: for the retired `pty` it normalizes
  // to hc AND records backendTypeMigratedFrom so the OSC-CLI redirect survives.
  // Assigning the already-normalized `hc` here would erase that origin.
  if (coreBackendRaw) entry.backendType = coreBackendRaw;
  if (env.BOTMUX_CORE_MODEL) entry.model = env.BOTMUX_CORE_MODEL;
  if (env.BOTMUX_CORE_CODEX_AUTH_SYNC === 'isolated') entry.codexAuthSync = 'isolated';
  // Route through the normal parser so the synthesized entry gets identical
  // validation + normalization as a file-loaded one (apiOnly secret exemption,
  // cliId check, defaults). Pin loadedConfigPath to the default in-root path.
  const configs = parseBotConfigsFromText(JSON.stringify([entry]));
  loadedConfigPath = resolve(resolveBotmuxConfigDir(), 'bots.json');
  // SYNTHETIC, emphatically not 'loaded': nothing was parsed from that path (it
  // is ignored by design here and may not exist). Recording this keeps the
  // placeholder from being propagated to CLI children as a registry authority —
  // the fs-policy still gets the in-root path it needs.
  loadedConfigProvenance = 'synthetic';
  return configs;
}

/**
 * The single synthetic bot a core-only service started on `env` would run —
 * the same synthesis as {@link loadBotConfigs}, for a candidate environment.
 * Throws when `env` is not a core-only one or its settings are invalid.
 */
export function synthesizeCoreOnlyBotConfig(env: NodeJS.ProcessEnv): BotConfig {
  const configs = maybeSynthesizeCoreOnlyConfig(env);
  if (!configs || configs.length !== 1) throw new Error('not a core-only environment');
  return configs[0]!;
}

function resolveBotConfigPath(): string {
  // 1. BOTS_CONFIG env var — an EXACT file, and the top of the chain. For a
  //    daemon-spawned CLI child this is the path the daemon pinned (its own
  //    getLoadedConfigPath), which is what makes child and daemon agree under a
  //    non-default HOME. See core/config-dir.ts for the full rationale.
  const botsConfigPath = process.env.BOTS_CONFIG;
  if (botsConfigPath) {
    const resolved = resolve(botsConfigPath);
    let pinnedMissing: string | undefined;
    try {
      statSync(resolved);
    } catch (err: any) {
      // A parent that cannot be searched is a permission fault, not "gone";
      // either way the pinned registry stays authoritative (no fallback).
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw botConfigAccessError(resolved, err);
      pinnedMissing = err.code;
    }
    if (pinnedMissing) {
      // FAIL CLOSED, and deliberately so. For a daemon-spawned CLI child this
      // path is the registry the daemon actually parsed (pinned by spawnCli), so
      // "it is gone now" must NOT degrade into "resolve my own HOME's default
      // bots.json" — under a multi-fleet non-default HOME that default is a
      // DIFFERENT fleet's registry, and quietly switching authority would run
      // this bot against another fleet's secret and routing. Losing the file is
      // an operator-visible fault; changing registries behind their back is worse.
      // Keep the errno (ENOENT vs ENOTDIR) so a strict reader can say which.
      throw Object.assign(new Error(
        `BOTS_CONFIG file not found: ${resolved}`
        + ` — refusing to fall back to a different registry.`
        + ` (For a botmux-spawned CLI this is the exact bots.json the daemon loaded;`
        + ` if it was moved or unmounted, restore it or restart the daemon.)`,
      ), { code: pinnedMissing });
    }
    loadedConfigPath = resolved;
    loadedConfigProvenance = 'loaded';
    return resolved;
  }

  // 2. <config dir>/bots.json (i.e. os.homedir()/.botmux/bots.json)
  // One stat decides it: existsSync() also answers false when the path cannot
  // be inspected (e.g. lost search permission on ~/.botmux), and only a
  // proven-absent file is "no configuration".
  const defaultPath = resolveBotsConfigFile();
  try {
    statSync(defaultPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      // Only a truly absent file under an absent-or-real config directory is
      // "no configuration". ENOTDIR (the config dir is a file, or a link to
      // one), a bots.json link whose target moved, and a config dir that is a
      // dangling link are all broken configurations.
      if (!defaultConfigProvenAbsent(defaultPath, err.code)) {
        throw new BotConfigLoadError('unreadable', defaultPath, err.code, err);
      }
      throw new BotConfigNotFoundError(
        'No bot configuration found. Set BOTS_CONFIG or create ~/.botmux/bots.json.\nSee README for config format.'
      );
    }
    throw botConfigAccessError(defaultPath, err);
  }
  loadedConfigPath = defaultPath;
  loadedConfigProvenance = 'loaded';
  return defaultPath;
}

/** No bots.json exists at all (BOTS_CONFIG unset, default file absent). Lets a
 *  caller tell "nothing is configured" apart from a file it failed to read or
 *  parse; a pinned-but-missing BOTS_CONFIG is a fault and stays a plain Error. */
export class BotConfigNotFoundError extends Error {
  override name = 'BotConfigNotFoundError';
}

export type BotConfigLoadFailure = 'permission_denied' | 'unreadable' | 'invalid_json' | 'invalid_config';

/**
 * bots.json could not be loaded. The message carries only the failure category,
 * an fs error code and the file path — never validator text, which can quote
 * raw values (including secrets) from ANY bot's entry. The original error stays
 * on `cause` for local debugging; do not persist or send it.
 */
export class BotConfigLoadError extends Error {
  override name = 'BotConfigLoadError';
  constructor(
    readonly reason: BotConfigLoadFailure,
    readonly path: string | undefined,
    readonly code: string | undefined,
    cause: unknown,
  ) {
    const category = {
      permission_denied: 'permission denied',
      unreadable: 'unreadable',
      invalid_json: 'invalid JSON',
      invalid_config: 'invalid bot configuration',
    }[reason];
    super(`bots.json ${category}${code ? ` (${code})` : ''}${path ? ` (file: ${path})` : ''}`, { cause });
  }
}

/** The directory entry itself exists (lstat: a dangling symlink counts). Only
 *  ENOENT/ENOTDIR mean absent; any other lstat failure is a read fault. */
function pathEntryExists(path: string): boolean {
  try { lstatSync(path); return true; } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    throw botConfigAccessError(path, err);
  }
}

/** stat(file) said ENOENT/ENOTDIR: true only when the file entry is absent
 *  and its nearest existing ancestor is a real directory. Read faults on the way
 *  (EACCES, EIO, …) throw. */
export function defaultConfigProvenAbsent(file: string, statCode: string): boolean {
  if (statCode !== 'ENOENT' || pathEntryExists(file)) return false;
  // Walk up to the nearest entry that exists: the file is absent only if that
  // entry resolves to a real directory (a dangling link anywhere on the way —
  // ~/.botmux, $HOME, … — makes the registry unreachable, not absent).
  let dir = dirname(file);
  while (!pathEntryExists(dir)) {
    const parent = dirname(dir);
    if (parent === dir) return true;
    dir = parent;
  }
  try { return statSync(dir).isDirectory(); } catch (err: any) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return false;
    throw botConfigAccessError(dir, err);
  }
}

function fsErrorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? code : undefined;
}

function botConfigAccessError(path: string, err: unknown): BotConfigLoadError {
  const code = fsErrorCode(err);
  return new BotConfigLoadError(code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'unreadable', path, code, err);
}

const warnedRetiredCliApps = new Set<string>();
/** Once per process and Bot: the loader runs on every bots.json read. */
function warnRetiredCliOnce(cliId: string, appId: string): void {
  if (warnedRetiredCliApps.has(appId)) return;
  warnedRetiredCliApps.add(appId);
  logger.warn(`[bot-registry] ${retiredCliNotice(cliId, appId)}`);
}

/** Warn once per relevant cycle and identify only the Bot rows whose handoff must be disabled. */
function warnAndCollectCyclicQuotaFallbackIds(
  entries: any[],
  selectedAppId?: string,
): Set<string> {
  const cycles = findQuotaFallbackCycles(entries);
  const affected = new Set<string>();
  for (const cycle of cycles) {
    for (const appId of cycle) affected.add(appId);
    // Indexed daemon loading should not make every unrelated daemon repeat the
    // same warning. The all-bot parser has no selectedAppId and logs each cycle.
    if (selectedAppId && !cycle.includes(selectedAppId)) continue;
    logger.warn(
      `[bot-registry] quotaFallbackBot cycle disabled for affected bots: ${cycle.join(' -> ')}; `
      + 'unrelated bots remain available',
    );
  }
  return affected;
}

/**
 * Resolve one daemon's exact raw bots.json slot without compacting earlier
 * activation-pending entries. The supervisor assigns BOTMUX_BOT_INDEX from the
 * durable array index; filtering first would make a later ready bot load a
 * different App whenever concurrent onboarding left an earlier slot pending.
 */
export function loadBotConfigAtIndex(index: number, onRaw?: (raw: Buffer) => void): BotConfig {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`Invalid bot config index: ${index}`);
  }
  const filePath = resolveBotConfigPath();
  let parsed: unknown;
  try {
    const raw = readFileSync(filePath);
    onRaw?.(raw);
    parsed = JSON.parse(raw.toString('utf-8'));
  } catch (err: any) {
    throw new Error(`Invalid JSON in bot config file (file: ${filePath}): ${err?.message ?? String(err)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Bot config file must contain a JSON array (file: ${filePath})`);
  }
  const entry = parsed[index];
  if (!entry || typeof entry !== 'object') {
    throw new Error(`Bot config [${index}] does not exist (file: ${filePath})`);
  }
  const selectedAppId = String((entry as Record<string, unknown>).larkAppId ?? '');
  if (isBotEntryDisabled(entry)) {
    throw new Error(
      `Bot config [${index}] is disabled (disabled: true). Remove "disabled" or set it to false, `
      + 'then run `botmux restart` before starting this daemon.',
    );
  }
  const cyclicQuotaFallbackIds = warnAndCollectCyclicQuotaFallbackIds(parsed, selectedAppId);
  const entryCliId = (entry as Record<string, unknown>).cliId;
  if (retiredCli(entryCliId)) {
    throw new Error(`Bot config [${index}]: ${retiredCliNotice(entryCliId as string, selectedAppId)} (file: ${filePath})`);
  }
  if ((entry as Record<string, unknown>).activationPending === true) {
    throw new Error(`Bot config [${index}] activation pending (file: ${filePath})`);
  }
  if ((entry as Record<string, unknown>).activationDeactivating !== undefined) {
    throw new Error(`Bot config [${index}] activation pending (file: ${filePath})`);
  }
  const activationStarting = (entry as Record<string, unknown>).activationStarting;
  const activationCommitted = (entry as Record<string, unknown>).activationCommitted;
  if (activationStarting !== undefined && activationCommitted !== undefined) {
    throw new Error(`Bot config [${index}] has conflicting managed activation markers (file: ${filePath})`);
  }
  const managedActivation = activationStarting ?? activationCommitted;
  if (managedActivation !== undefined) {
    if (
      !managedActivation
      || typeof managedActivation !== 'object'
      || Array.isArray(managedActivation)
      || typeof (managedActivation as Record<string, unknown>).appId !== 'string'
      || (managedActivation as Record<string, unknown>).appId !== (entry as Record<string, unknown>).larkAppId
      || typeof (managedActivation as Record<string, unknown>).jobId !== 'string'
      || !(managedActivation as Record<string, unknown>).jobId
    ) {
      throw new Error(`Bot config [${index}] has an invalid managed activation marker (file: ${filePath})`);
    }
    if (process.env.BOTMUX_MANAGED_ACTIVATION_APP_ID !== (entry as Record<string, unknown>).larkAppId) {
      throw new Error(`Bot config [${index}] activation pending (file: ${filePath})`);
    }
    if (
      process.env.BOTMUX_MANAGED_ACTIVATION_JOB_ID
      !== (managedActivation as Record<string, unknown>).jobId
    ) {
      throw new Error(`Bot config [${index}] activation pending (file: ${filePath})`);
    }
  }
  const entryForDaemon = { ...(entry as Record<string, unknown>) };
  if (cyclicQuotaFallbackIds.has(String(entryForDaemon.larkAppId))) {
    delete entryForDaemon.quotaFallbackBot;
  }
  delete entryForDaemon.activationStarting;
  delete entryForDaemon.activationCommitted;
  const exact = parseBotConfigsFromText(JSON.stringify([entryForDaemon]));
  if (exact.length !== 1) {
    throw new Error(`Bot config [${index}] could not be resolved exactly (file: ${filePath})`);
  }
  return exact[0];
}

/**
 * Direct managed activation daemons are allowed to boot only while their
 * exact raw config row carries a matching startup marker. They wait before
 * registering until the dashboard records the exact PM2 identity ACK.
 */
export function isManagedActivationStartingAtIndex(
  index: number,
  appId: string,
  jobId: string,
): boolean {
  if (!Number.isInteger(index) || index < 0 || !appId || !jobId) {
    throw new Error('Invalid managed activation lookup');
  }
  const filePath = resolveBotConfigPath();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch (err: any) {
    throw new Error(`Invalid JSON in bot config file (file: ${filePath}): ${err?.message ?? String(err)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`Bot config file must contain a JSON array (file: ${filePath})`);
  }
  const entry = parsed[index];
  if (!entry || typeof entry !== 'object') {
    throw new Error(`Bot config [${index}] does not exist (file: ${filePath})`);
  }
  const record = entry as Record<string, unknown>;
  const marker = record.activationStarting;
  if (marker === undefined) return false;
  if (
    record.activationPending === true
    || !marker
    || typeof marker !== 'object'
    || Array.isArray(marker)
    || record.larkAppId !== appId
    || (marker as Record<string, unknown>).appId !== appId
    || typeof (marker as Record<string, unknown>).jobId !== 'string'
    || (marker as Record<string, unknown>).jobId !== jobId
  ) {
    throw new Error(`Bot config [${index}] managed activation marker drifted (file: ${filePath})`);
  }
  return true;
}

function parseBotConfigFile(filePath: string): BotConfig[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err: any) {
    // A sandboxed CLI is denied bots.json ON PURPOSE (it holds every sibling's
    // secret). Seatbelt allows the METADATA read but denies the CONTENT read, so
    // resolveBotConfigPath()'s existsSync() passes and we land here with
    // EPERM/EACCES — the "no config file" branch that would have degraded
    // gracefully is never reached. Callers then die with a raw
    // `EPERM … open '~/.botmux/bots.json'`, which is why EVERY botmux subcommand
    // (not just send) breaks inside the sandbox.
    //
    // Under isolation the bot's identity comes from registerSelfFromCredFile()
    // instead, so "disk gave us nothing" is the correct, complete answer here.
    //
    // Outside isolation an unreadable bots.json is a REAL fault and must still
    // throw: swallowing it would silently boot a zero-bot process (no bots
    // respond, no error anywhere) — strictly worse than crashing loudly.
    if ((err?.code === 'EPERM' || err?.code === 'EACCES') && underReadIsolation()) return [];
    throw err;
  }
  try {
    return parseBotConfigsFromText(raw);
  } catch (err: any) {
    // Preserve the file path in JSON-parse / shape errors for easier debugging,
    // keeping any underlying SyntaxError cause intact for callers that retry
    // transient truncated-JSON reads.
    const cause = err instanceof Error && err.cause !== undefined ? err.cause : err;
    throw new Error(`${err?.message ?? err} (file: ${filePath})`, { cause });
  }
}

/**
 * {@link loadBotConfigs} 的按原文缓存版：bots.json 内容没变就复用上次的解析结果（几十个 bot
 * 的解析要几十毫秒）。给热路径上只读的调用方用（如同机兄弟 bot 的身份判定），返回值不要改。
 * 读文件失败的语义与 loadBotConfigs 一致。
 *
 * `strictRead`：读不出文件时一律抛错，不走读隔离下 EPERM/EACCES → [] 的降级；除"根本没有配置"
 * （BotConfigNotFoundError）外，所有失败都收敛为只含类别/错误码/路径的 {@link BotConfigLoadError}，
 * 不带校验器原文。给必须区分"确实没有该 bot"与"读不到配置"、且会把错误落盘的调用方用
 * （v3 workflow 节点配置解析）。
 */
let parsedBotConfigsCache: { path: string; text: string; configs: BotConfig[] } | undefined;
export function loadBotConfigsCached(options: { strictRead?: boolean } = {}): readonly BotConfig[] {
  const strict = options.strictRead === true;
  let synthetic: BotConfig[] | null;
  try {
    synthetic = maybeSynthesizeCoreOnlyConfig();
  } catch (err) {
    if (strict) throw new BotConfigLoadError('invalid_config', undefined, undefined, err);
    throw err;
  }
  if (synthetic) return synthetic;
  let filePath: string;
  try {
    filePath = resolveBotConfigPath();
  } catch (err) {
    if (!strict || err instanceof BotConfigNotFoundError || err instanceof BotConfigLoadError) throw err;
    // A pinned BOTS_CONFIG that is gone (its message is constant text + path).
    throw new BotConfigLoadError('unreadable',
      process.env.BOTS_CONFIG ? resolve(process.env.BOTS_CONFIG) : undefined, fsErrorCode(err), err);
  }
  let text: string;
  try {
    text = readFileSync(filePath, 'utf-8');
  } catch (err) {
    if (strict) throw botConfigAccessError(filePath, err);
    return parseBotConfigFile(filePath);
  }
  if (parsedBotConfigsCache?.path === filePath && parsedBotConfigsCache.text === text) {
    return parsedBotConfigsCache.configs;
  }
  let configs: BotConfig[];
  try {
    configs = parseBotConfigsFromText(text);
  } catch (err: any) {
    if (strict) {
      let syntax = false;
      try { JSON.parse(text); } catch { syntax = true; }
      throw new BotConfigLoadError(syntax ? 'invalid_json' : 'invalid_config', filePath, undefined, err);
    }
    throw new Error(`${err?.message ?? err} (file: ${filePath})`);
  }
  parsedBotConfigsCache = { path: filePath, text, configs };
  return configs;
}

/**
 * Pure parser: bots.json text → BotConfig[]. Exported for testing & reuse.
 * `onConfig` receives the exact returned object and its unfiltered raw slot, so
 * a caller reading one text snapshot never has to reconstruct indexes by appId.
 */
// Uncached config loads re-parse bots.json several times per turn; warn once
// per bot and value for the life of the process.
const warnedInvalidSubstituteAppIds = new Set<string>();
const warnedInvalidTraceScopes = new Set<string>();

export function parseBotConfigsFromText(
  jsonText: string,
  onConfig?: (config: BotConfig, rawIndex: number) => void,
): BotConfig[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Invalid JSON in bot config file`, { cause: err });
  }

  if (!Array.isArray(parsed)) {
    throw new Error(`Bot config file must contain a JSON array`);
  }
  const cyclicQuotaFallbackIds = warnAndCollectCyclicQuotaFallbackIds(parsed);

  const configs: BotConfig[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    if (!entry.larkAppId || typeof entry.larkAppId !== 'string') {
      throw new Error(`Bot config [${i}]: larkAppId is required and must be a string`);
    }
    if (entry.disabled !== undefined && typeof entry.disabled !== 'boolean') {
      throw new Error(`Bot config [${i}]: disabled must be a boolean`);
    }
    if (isBotEntryDisabled(entry)) {
      // Keep one output entry per raw array slot: Dashboard and other control
      // surfaces use this array position as the stable BOTMUX_BOT_INDEX. A
      // disabled row is never launched, so its stale secret/CLI/transport
      // details must not make the rest of the registry fail to parse.
      const config = {
        ...entry,
        larkAppSecret: typeof entry.larkAppSecret === 'string' ? entry.larkAppSecret : '',
        cliId: typeof entry.cliId === 'string' && entry.cliId ? entry.cliId : LEGACY_DEFAULT_CLI_ID,
        disabled: true,
      } as BotConfig;
      configs.push(config);
      onConfig?.(config, i);
      continue;
    }
    // This is a safety switch: a typo must not silently degrade to fail-open.
    if (entry.defaultWorkingDirAutoWorktreeFailClosed !== undefined
      && typeof entry.defaultWorkingDirAutoWorktreeFailClosed !== 'boolean') {
      throw new Error(`Bot config [${i}]: defaultWorkingDirAutoWorktreeFailClosed must be a boolean`);
    }
    if (entry.turnInactivityTimeoutMs !== undefined && entry.turnInactivityTimeoutMs !== null
      && normalizeTurnInactivityTimeoutMs(entry.turnInactivityTimeoutMs) === undefined) {
      throw new Error(`Bot config [${i}]: turnInactivityTimeoutMs must be a positive integer no greater than 2147483647`);
    }
    const codexInstancePool = normalizeCodexInstancePool(entry.codexInstancePool, entry);
    // Validate the `mojo` block through the SHARED normalizer, so a hand-edited
    // bots.json is held to exactly the same rules as `/config set mojo`.
    //
    // Fail CLOSED, and on types as well as names: `localDaemon: "false"` used to
    // satisfy the sandbox check's `!== true` (bypassing local isolation) while
    // being truthy in buildEnv (enabling host execution) — isolation off AND
    // local execution on. A typo like `cluod: true` would likewise leave the
    // cloud sandbox silently disabled.
    if (entry.mojo !== undefined) {
      const normalized = normalizeMojoConfig(entry.mojo);
      if (!normalized.ok) {
        throw new Error(`Bot config [${i}]: ${normalized.errors.join('; ')}`);
      }
    }
    // apiOnly (core-only) bots drive purely over the HTTP control API and never
    // connect to Feishu, so a real app secret is not required. larkAppId is still
    // mandatory (daemon identity + dashboard routing + cachedLarkAppId gate); use
    // a synthetic local id like `local_<slug>`. Normal Feishu bots keep the hard
    // requirement — a missing secret there is a misconfig, not a headless bot.
    // The rule for apiOnly is "may be omitted; if present it must still be a
    // string" — a number/object/array/false must NOT slip into a string field.
    if (entry.localIdentity !== undefined && typeof entry.localIdentity !== 'boolean') {
      throw new Error(`Bot config [${i}]: localIdentity must be a boolean`);
    }
    if (entry.localIdentity === true) {
      if (entry.apiOnly !== true) {
        throw new Error(`Bot config [${i}]: localIdentity requires apiOnly: true (this id is not a Feishu app)`);
      }
      if (!isLocalBotId(entry.larkAppId)) {
        throw new Error(`Bot config [${i}]: localIdentity larkAppId must be a local_<slug> identity, not a Feishu app id`);
      }
    }
    const larkTransport = parseLarkTransportConfig(entry.larkTransport, `Bot config [${i}].larkTransport`);
    const hostedTransport = larkTransport?.mode === 'hosted';
    // Hosted configurations deliberately discard residual direct credentials at
    // the trust boundary. Merely choosing a different SDK constructor is not
    // enough: existing worker/setup/probe paths also read this config object.
    const clientAssertion = hostedTransport
      ? undefined
      : assertLarkClientAssertionConfig(entry.clientAssertion, `Bot config [${i}].clientAssertion`);
    if (entry.apiOnly === true) {
      if (entry.larkAppSecret !== undefined && typeof entry.larkAppSecret !== 'string') {
        throw new Error(`Bot config [${i}]: larkAppSecret must be a string when provided (apiOnly bots may omit it)`);
      }
    } else if (!hostedTransport && !clientAssertion && (!entry.larkAppSecret || typeof entry.larkAppSecret !== 'string')) {
      throw new Error(`Bot config [${i}]: larkAppSecret or clientAssertion is required`);
    }
    // MOSA-managed onboarding persists the exact App/secret/owner binding so
    // the same App can resume permission recovery, but a daemon must not load
    // it before the recovery job has read back every critical scope.
    if (
      entry.activationPending === true
      || entry.activationDeactivating !== undefined
      || entry.activationStarting !== undefined
      || entry.activationCommitted !== undefined
    ) {
      continue;
    }
    // A removed CLI: the row stays in bots.json for the owner to fix,
    // but the Bot is not loaded, so nothing builds an adapter for it. The
    // fleet skips it the same way (fleet-runtime) and start/restart/Dashboard
    // show the notice.
    if (retiredCli(entry.cliId)) {
      warnRetiredCliOnce(entry.cliId, entry.larkAppId);
      continue;
    }

    // cliRuntime is the canonical successor to cliPathOverride. New writers
    // also persist an exactly-equal path shadow so a rollback to an older
    // BotMux still launches the same distribution. Any unequal pair would make
    // old and new versions disagree, so it fails closed below.
    const entryCliId = entry.cliId ?? LEGACY_DEFAULT_CLI_ID;
    if (entry.cliRuntime !== undefined && !supportsConfiguredCliRuntime(entryCliId)) {
      throw new Error(`Bot config [${i}]: cliRuntime is currently supported only for cliId "codex" or "kimi"`);
    }
    if (entry.cliRuntime !== undefined && typeof entry.wrapperCli === 'string' && entry.wrapperCli.trim()) {
      throw new Error(`Bot config [${i}]: cliRuntime cannot be combined with wrapperCli`);
    }
    const codexProfile = normalizeCodexProfile(entry.codexProfile);
    // 配置层门控：只看条目自身字段（不读 env/平台），与所有 bots.json 写入面共用。
    if (codexProfile) assertCodexProfileConfig(entry);
    const cliRuntime = entry.cliRuntime === undefined
      ? undefined
      : normalizeCliRuntimeConfig(entry.cliRuntime, `Bot config [${i}].cliRuntime`);
    const cliLaunchMode = normalizeCliLaunchMode(
      entry.cliLaunchMode,
      `Bot config [${i}].cliLaunchMode`,
    );
    // Malformed → throw (an operator must never believe a profile is applied when
    // it is not); a valid value on a CLI without profile support is dropped like
    // the other CLI-specific fields.
    let cliConfigDir: string | undefined;
    try {
      cliConfigDir = cliSupportsConfigDir(entryCliId) ? normalizeCliConfigDir(entry.cliConfigDir) : undefined;
      validateCodexConfigHome({ ...entry, cliId: entryCliId, cliConfigDir });
    } catch (e) {
      throw new Error(`Bot config [${i}]: ${(e as Error).message}`);
    }
    let credentialsSourceDir: string | undefined;
    try {
      credentialsSourceDir = normalizeCredentialsSourceDir(entry.credentialsSourceDir);
    } catch (e) {
      throw new Error(`Bot config [${i}]: ${(e as Error).message}`);
    }
    if (credentialsSourceDir && entry.codexAuthSync === 'isolated') {
      throw new Error(`Bot config [${i}]: credentialsSourceDir cannot be combined with codexAuthSync "isolated"`);
    }
    if (cliRuntime && entry.cliPathOverride === undefined) {
      throw new Error(`Bot config [${i}]: cliPathOverride is required as an exact downgrade shadow of cliRuntime.executable`);
    }
    if (cliRuntime && entry.cliPathOverride !== cliRuntime.executable) {
      throw new Error(`Bot config [${i}]: cliPathOverride must exactly match cliRuntime.executable`);
    }
    // Resolve the sandbox tri-state ONCE (throws on a typo'd mode — never
    // silently unsandboxed); every check/project site below uses this value.
    let sandboxMode: SandboxMode = 'off';
    try {
      sandboxMode = normalizeSandboxMode(entry.sandbox);
    } catch (e) {
      throw new Error(`Bot config [${i}]: ${(e as Error).message}`);
    }
    let readOnlyTools: ReadOnlyToolOptions | undefined;
    let readOnlyExtensions: ReadOnlyExtensionConfig[] | undefined;
    let guestToolPolicy: BotConfig['guestToolPolicy'];
    let legacyUniqueOwnerRequired = false;
    try {
      guestToolPolicy = normalizeGuestToolPolicy(entry.guestToolPolicy);
      if (entry.legacyUniqueOwnerRequired !== undefined && typeof entry.legacyUniqueOwnerRequired !== 'boolean') {
        throw new Error('legacyUniqueOwnerRequired must be boolean');
      }
      legacyUniqueOwnerRequired = entry.guestToolPolicy === 'tiered' || entry.legacyUniqueOwnerRequired === true;
      readOnlyTools = normalizeReadOnlyToolOptions(entry.readOnlyTools);
      readOnlyExtensions = normalizeReadOnlyExtensions(entry.readOnlyExtensions);
    } catch (e) {
      throw new Error(`Bot config [${i}]: ${(e as Error).message}`);
    }
    const scratchStorage = entry.scratchStorage !== undefined
      ? normalizeScratchStorage(entry.scratchStorage)
      : undefined;
    if (scratchStorage !== undefined) {
      try {
        if (typeof scratchStorage === 'string' && scratchStorage !== 'tmpfs' && scratchStorage !== 'disk') {
          throw new Error(`invalid scratchStorage: ${JSON.stringify(entry.scratchStorage)}`);
        }
      } catch (e) {
        throw new Error(`Bot config [${i}]: ${(e as Error).message}`);
      }
    }
    const scratchTmpfsSizeMb = typeof entry.scratchTmpfsSizeMb === 'number'
      && Number.isFinite(entry.scratchTmpfsSizeMb)
      && entry.scratchTmpfsSizeMb > 0
      ? Math.floor(entry.scratchTmpfsSizeMb)
      : undefined;
    const scratchDenyPaths = sandboxPathList(entry.scratchDenyPaths, 'scratchDenyPaths', i);
    if (entry.sandboxPaths != null && (typeof entry.sandboxPaths !== 'object' || Array.isArray(entry.sandboxPaths))) {
      throw new Error(`Bot config [${i}]: sandboxPaths must be an object of readWrite / readOnly / deny path arrays, got ${JSON.stringify(entry.sandboxPaths)}`);
    }
    if (entry.sandboxNetwork != null && typeof entry.sandboxNetwork !== 'boolean') {
      throw new Error(`Bot config [${i}]: sandboxNetwork must be true or false, got ${JSON.stringify(entry.sandboxNetwork)}`);
    }
    if (entry.sandboxWithholdBotSecret != null && typeof entry.sandboxWithholdBotSecret !== 'boolean') {
      throw new Error(`Bot config [${i}]: sandboxWithholdBotSecret must be true or false, got ${JSON.stringify(entry.sandboxWithholdBotSecret)}`);
    }
    if (entry.protectedResults != null && typeof entry.protectedResults !== 'boolean') {
      throw new Error(`Bot config [${i}]: protectedResults must be true or false`);
    }
    if (entry.protectedResultTools !== undefined) {
      if (entry.protectedResults !== true || !isProtectedResultToolsConfig(entry.protectedResultTools)) {
        throw new Error(`Bot config [${i}]: protectedResultTools requires protectedResults and valid legacy tool lists or protected plugin declarations`);
      }
    }
    if (entry.autoApprovePermissionRequests != null && typeof entry.autoApprovePermissionRequests !== 'boolean') {
      throw new Error(`Bot config [${i}]: autoApprovePermissionRequests must be true or false`);
    }
    if (entry.larkBotDocumentDelivery !== undefined && typeof entry.larkBotDocumentDelivery !== 'boolean') {
      throw new Error(`Bot config [${i}]: larkBotDocumentDelivery must be true or false`);
    }
    if (entry.sessionKeyProof !== undefined && typeof entry.sessionKeyProof !== 'boolean') {
      throw new Error(`Bot config [${i}]: sessionKeyProof must be true or false`);
    }
    if (entry.protectedResults === true && (!(entry.sandbox === true || entry.sandbox === 'oncall')
      || entry.larkToolBinding === false)) {
      throw new Error(`Bot config [${i}]: protectedResults requires an explicit oncall sandbox and managed lark-tool binding`);
    }
    validateCliLaunchModeConfig({
      cliId: entryCliId,
      cliLaunchMode,
      wrapperCli: entry.wrapperCli,
      cliRuntime: entry.cliRuntime,
      cliPathOverride: entry.cliPathOverride,
      sandbox: sandboxMode,
      readIsolation: entry.readIsolation,
    }, `Bot config [${i}]`);
    const existingAppServer = normalizeExistingAppServerConfig(
      entry.existingAppServer,
      `Bot config [${i}].existingAppServer`,
      entryCliId,
    );
    // Malformed input throws instead of degrading to off: an operator who typo'd
    // a tool name would otherwise believe a credential boundary is enforced
    // when it is not — worse than not having the feature.
    let triggerUserAuth;
    let externalActorAuthorization;
    try {
      triggerUserAuth = parseTriggerUserAuthConfig(entry.triggerUserAuth) ?? undefined;
      externalActorAuthorization = parseExternalActorAuthorizationConfig(entry.externalActorAuthorization);
    } catch (e) {
      throw new Error(`Bot config [${i}]: ${(e as Error).message}`);
    }
    const codexBrowser = normalizeCodexBrowserConfig(
      entry.codexBrowser,
      `Bot config [${i}].codexBrowser`,
    );
    if (codexBrowser) {
      if (entryCliId !== 'codex-app') {
        throw new Error(`Bot config [${i}]: codexBrowser is supported only for cliId "codex-app"`);
      }
      if (existingAppServer) {
        throw new Error(`Bot config [${i}]: codexBrowser cannot be combined with existingAppServer`);
      }
      if (sandboxMode !== 'off' || entry.readIsolation === true) {
        throw new Error(`Bot config [${i}]: codexBrowser cannot be combined with sandbox or readIsolation`);
      }
    }
    if (existingAppServer) {
      if (entryCliId !== 'codex' && entryCliId !== 'codex-app' && entryCliId !== 'antigravity') {
        throw new Error(`Bot config [${i}]: existingAppServer is supported only for cliId "codex", "codex-app", or "antigravity"`);
      }
      if (entry.codexRpcInput === true) {
        throw new Error(`Bot config [${i}]: existingAppServer cannot be combined with codexRpcInput`);
      }
      if (entryCliId === 'antigravity') {
        // Match worker parsing byte-for-byte; no validator-only normalization.
        const transport = antigravityTransport(entry.env);
        if (transport !== 'terminal') {
          throw new Error(`Bot config [${i}]: existingAppServer cannot be combined with AGY_BOTMUX_TRANSPORT=${entry.env?.AGY_BOTMUX_TRANSPORT}`);
        }
      }
      if (typeof entry.wrapperCli === 'string' && entry.wrapperCli.trim()) {
        throw new Error(`Bot config [${i}]: existingAppServer cannot be combined with wrapperCli`);
      }
      if (sandboxMode !== 'off' || entry.readIsolation === true) {
        throw new Error(`Bot config [${i}]: existingAppServer cannot be combined with sandbox or readIsolation`);
      }
    }

    // Parse workingDirs from comma-separated workingDir if workingDirs not explicitly set
    let workingDirs = entry.workingDirs;
    if (!workingDirs && entry.workingDir) {
      workingDirs = String(entry.workingDir).split(',').map((s: string) => s.trim()).filter(Boolean);
    }

    let oncallChats: OncallChat[] | undefined;
    if (Array.isArray(entry.oncallChats)) {
      oncallChats = normalizeOncallChats(entry.oncallChats);
    }

    let allowedChatGroups: string[] | undefined;
    if (Array.isArray(entry.allowedChatGroups)) {
      allowedChatGroups = entry.allowedChatGroups
        .filter((x: any): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x: string) => x.trim());
    }

    // defaultOncall: per-bot default for auto-binding new group chats.
    // Tolerate missing fields: an entry with `enabled:true` but no workingDir
    // is treated as disabled (dashboard PUT enforces workingDir on save, but
    // hand-edited bots.json could be inconsistent — never crash on parse).
    let defaultOncall: BotDefaultOncall | undefined;
    const rawDefault = entry.defaultOncall;
    if (rawDefault && typeof rawDefault === 'object') {
      const enabled = rawDefault.enabled === true;
      const workingDir = typeof rawDefault.workingDir === 'string' ? rawDefault.workingDir : '';
      const since = typeof rawDefault.since === 'number' && Number.isFinite(rawDefault.since)
        ? rawDefault.since
        : 0;
      const traceDir = typeof rawDefault.traceDir === 'string' ? rawDefault.traceDir.trim() : '';
      const days = rawDefault.traceRetentionDays;
      const traceThreadFollowup = normalizeTraceFollowup(rawDefault.traceThreadFollowup);
      const traceChatFollowup = normalizeTraceFollowup(rawDefault.traceChatFollowup);
      defaultOncall = {
        enabled: enabled && !!workingDir, workingDir, since, ...(traceDir ? { traceDir } : {}),
        ...normalizeTraceGroupSettings(rawDefault, (diagnostic, rawValue) => {
          const shown = JSON.stringify(rawValue)?.slice(0, 80);
          const field = diagnostic === 'invalid_trace_include_private' ? 'traceIncludePrivate' : 'traceScope';
          const key = `${entry.larkAppId}\0${field}\0${shown}`;
          if (warnedInvalidTraceScopes.has(key)) return;
          warnedInvalidTraceScopes.add(key);
          logger.warn(`[oncall-trace:${entry.larkAppId}] invalid ${field} ${shown}; failing closed to oncall_only`);
        }),
        ...(traceDir && [7, 30, 90].includes(days) ? { traceRetentionDays: days } : {}),
        ...(traceThreadFollowup ? { traceThreadFollowup } : {}),
        ...(traceChatFollowup ? { traceChatFollowup } : {}),
        ...(rawDefault.traceBytedcli === true ? { traceBytedcli: true } : {}),
      };
    }

    let defaultOncallAutoboundChats: string[] | undefined;
    if (Array.isArray(entry.defaultOncallAutoboundChats)) {
      defaultOncallAutoboundChats = normalizeAutoboundChats(entry.defaultOncallAutoboundChats);
    }

    // Shared normalizer (with substitute-mode-store): keeps a disabled config's
    // target list so the dashboard toggle can flip without re-entering everyone;
    // only an enabled-but-unmatchable config collapses to undefined.
    const substituteMode: SubstituteModeConfig | undefined = normalizeSubstituteMode(entry.substituteMode, value => {
      const shown = JSON.stringify(value)?.slice(0, 80);
      const key = `${entry.larkAppId}\0${shown}`;
      if (warnedInvalidSubstituteAppIds.has(key)) return;
      warnedInvalidSubstituteAppIds.add(key);
      logger.warn(`[substitute:${entry.larkAppId}] ignoring substitute target with invalid appId ${shown}`);
    });

    // chatReplyModes：只保留每群显式设置，非法值丢弃。四态 chat｜chat-topic｜
    // new-topic｜shared 都保留解析。显式设置即使与当前 per-bot 默认相同也保留为覆盖；
    // 只有 clearChatReplyMode（`/reply-mode inherit`）才删除键、恢复继承。
    let chatReplyModes: { [chatId: string]: ChatReplyMode } | undefined;
    if (entry.chatReplyModes && typeof entry.chatReplyModes === 'object' && !Array.isArray(entry.chatReplyModes)) {
      const out: { [chatId: string]: ChatReplyMode } = {};
      for (const [cid, mode] of Object.entries(entry.chatReplyModes)) {
        if (typeof cid !== 'string' || !cid.trim()) continue;
        const normalizedMode = normalizeChatReplyModeConfig(mode);
        if (normalizedMode) out[cid] = normalizedMode;
      }
      if (Object.keys(out).length > 0) chatReplyModes = out;
    }

    // chatMentionModes：只保留每群显式设置，非法值丢弃。四态 always｜topic｜
    // never｜ambient 都保留解析；写入路径会删除「与 per-bot 默认相同」的条目
    // 以保持 bots.json 干净（见 chat-reply-mode-store.setChatMentionMode）。
    let chatMentionModes: { [chatId: string]: GroupMentionMode } | undefined;
    if (entry.chatMentionModes && typeof entry.chatMentionModes === 'object' && !Array.isArray(entry.chatMentionModes)) {
      const out: { [chatId: string]: GroupMentionMode } = {};
      for (const [cid, mode] of Object.entries(entry.chatMentionModes)) {
        if (typeof cid !== 'string' || !cid.trim()) continue;
        const normalizedMode = normalizeGroupMentionModeConfig(mode);
        if (normalizedMode) out[cid] = normalizedMode;
      }
      if (Object.keys(out).length > 0) chatMentionModes = out;
    }

    let chatSoloGroupMentionBypass: { [chatId: string]: boolean } | undefined;
    if (entry.chatSoloGroupMentionBypass && typeof entry.chatSoloGroupMentionBypass === 'object' && !Array.isArray(entry.chatSoloGroupMentionBypass)) {
      const out: { [chatId: string]: boolean } = {};
      for (const [cid, enabled] of Object.entries(entry.chatSoloGroupMentionBypass)) {
        if (cid.trim() && typeof enabled === 'boolean') out[cid] = enabled;
      }
      if (Object.keys(out).length > 0) chatSoloGroupMentionBypass = out;
    }

    const groupChatPolicy = normalizeGroupChatPolicyConfig(entry.groupChatPolicy);
    const chatGroupChatPolicies = normalizeChatGroupChatPolicyMap(entry.chatGroupChatPolicies);
    const nativeOwnerSendEnabled = normalizeNativeOwnerSendEnabled(entry.nativeOwnerSendEnabled);

    // 授权状态五字段（chatGrants / globalGrants / quotaState / grantExpiryState /
    // dispatchLaunchQuotaReceipts）：daemon 用 SQLite 后端时启动即把它们并入授权库并从 bots.json
    // 删掉（见 grant-state-store.ts）；这里的解析服务于 primary 多副本模式与迁移前的首次加载。
    const { chatGrants, globalGrants, quotaState, dispatchLaunchQuotaReceipts, grantExpiryState } = parseGrantStateFields(entry);

    // messageQuota.defaultLimit：仅保留正整数；非法/缺省 → undefined（卡片用产品默认 3 条）。
    let messageQuota: { defaultLimit?: number } | undefined;
    const rawMq = entry.messageQuota;
    if (rawMq && typeof rawMq === 'object' && !Array.isArray(rawMq)) {
      const d = rawMq.defaultLimit;
      if (typeof d === 'number' && Number.isInteger(d) && d > 0) messageQuota = { defaultLimit: d };
    }

    // 新授权默认有效期：只接受授权卡已有的四个有限选项；非法/缺省回落产品默认 1 小时。
    const grantDefaultDurationMs = isGrantDurationOption(entry.grantDefaultDurationMs)
      ? entry.grantDefaultDurationMs
      : undefined;

    // grantDelegateBots：委托授权的外部 bot 显式名单（ou_ open_id 或 cli_ app_id）。
    // 归一化：trim、丢空白项、去重；非数组 / 空名单 → undefined（bots.json 保持干净，
    // 未配置时行为与现状完全一致）。
    const grantDelegateBotsList = [...new Set(normalizeStringList(entry.grantDelegateBots))];
    const grantDelegateBots = grantDelegateBotsList.length > 0 ? grantDelegateBotsList : undefined;

    // customPassthroughCommands：用户额外放行透传的 slash 命令。归一化：转小写、
    // 名字内空白按 `-` 连接（/Ultra Goal → /ultra-goal）、自动补前导 `/`、
    // 按 /^\/[a-z0-9][a-z0-9:_-]*$/ 过滤、去重。非法/缺省 → undefined。
    // 注意：与 daemon 命令的冲突过滤放在 resolvePassthroughCommands（运行时合并）做，
    // 这里只保证条目本身格式合法，避免在解析期耦合 command-handler 的命令清单。
    let customPassthroughCommands: string[] | undefined;
    if (Array.isArray(entry.customPassthroughCommands)) {
      const normalized = entry.customPassthroughCommands
        .filter((x: any): x is string => typeof x === 'string')
        .map((x: string) => x.trim().toLowerCase().replace(/\s+/g, '-'))
        .map((x: string) => (x.startsWith('/') ? x : `/${x}`))
        .filter((x: string) => SLASH_COMMAND_SHAPE.test(x));
      const uniq = [...new Set<string>(normalized)];
      if (uniq.length > 0) customPassthroughCommands = uniq;
    }

    // disabledPassthroughCommands：按 bot 禁用默认/自定义透传的 slash 命令。
    // 归一化与 customPassthroughCommands 共用同一套 SLASH_COMMAND_SHAPE 规则；
    // daemon 冲突过滤与 deny-wins 合并放在 resolvePassthroughCommands 运行时做。
    let disabledPassthroughCommands: string[] | undefined;
    if (Array.isArray(entry.disabledPassthroughCommands)) {
      const normalized = entry.disabledPassthroughCommands
        .filter((x: any): x is string => typeof x === 'string')
        .map((x: string) => x.trim().toLowerCase().replace(/\s+/g, '-'))
        .map((x: string) => (x.startsWith('/') ? x : `/${x}`))
        .filter((x: string) => SLASH_COMMAND_SHAPE.test(x));
      const uniq = [...new Set<string>(normalized)];
      if (uniq.length > 0) disabledPassthroughCommands = uniq;
    }

    // canTalkDaemonCommands：daemon 命令的权限例外名单（canOperate → canTalk）。
    // 归一化同 customPassthroughCommands（小写、补 `/`、去重），但语义相反——
    // **只接受 DAEMON_COMMANDS 内的命令**（这里列的是 daemon 自己处理的命令，
    // 不是透传）；不在集合内的条目（passthrough、拼错的）丢弃并 warn——丢弃是
    // fail-closed 安全的，但静默会让配错的 owner 以为已生效。
    let canTalkDaemonCommands: string[] | undefined;
    if (Array.isArray(entry.canTalkDaemonCommands)) {
      const strs = entry.canTalkDaemonCommands
        .filter((x: any): x is string => typeof x === 'string')
        .map((x: string) => x.trim().toLowerCase())
        .map((x: string) => (x.startsWith('/') ? x : `/${x}`));
      const dropped = strs.filter((x: string) => !DAEMON_COMMANDS.has(x));
      if (dropped.length > 0) {
        logger.warn(`[bot-registry:${entry.larkAppId}] canTalkDaemonCommands 丢弃非 daemon 命令条目: ${[...new Set(dropped)].join(' ')}（仅接受 daemon 命令，透传命令写 customPassthroughCommands）`);
      }
      const uniq = [...new Set<string>(strs.filter((x: string) => DAEMON_COMMANDS.has(x)))];
      if (uniq.length > 0) canTalkDaemonCommands = uniq;
    }

    // tuiSlashAllow：botmux 通用 slash 注入通道（inject_command，见
    // core/slash-inject.ts）的 CLI 原生命令 allowlist。归一化规则与
    // customPassthroughCommands 同款：转小写、自动补前导 `/`、按
    // /^\/[a-z0-9][a-z0-9:_-]*$/ 过滤非法项、去重。非法/缺省/空 → undefined
    // （= 通用注入关闭，默认拒绝）。/cd 即使写在这里也会被
    // validateSlashInjection 的固定黑名单挡住，这里不重复过滤。
    let tuiSlashAllow: string[] | undefined;
    if (Array.isArray(entry.tuiSlashAllow)) {
      const normalized = entry.tuiSlashAllow
        .filter((x: any): x is string => typeof x === 'string')
        .map((x: string) => x.trim().toLowerCase())
        .map((x: string) => (x.startsWith('/') ? x : `/${x}`))
        .filter((x: string) => /^\/[a-z0-9][a-z0-9:_-]*$/.test(x));
      const uniq = [...new Set<string>(normalized)];
      if (uniq.length > 0) tuiSlashAllow = uniq;
    }

    // startupCommands：开会话后、首条 prompt 前自动敲进 CLI 的 slash 命令行（可带
    // 参数，如 `/effort ultracode`）。归一化：去多余空白、补前导 `/`、去重；空 →
    // undefined（与 customPassthroughCommands 同款"不写空数组保持干净"）。
    const startupCommandsList = normalizeStartupCommandList(entry.startupCommands);
    const startupCommands = startupCommandsList.length > 0 ? startupCommandsList : undefined;

    // env：per-bot 环境变量（如代理 / 第三方服务商端点 ANTHROPIC_BASE_URL+AUTH_TOKEN）。
    // sanitizePerBotEnv 过滤非法/保留键、字符串化基本类型；空 → undefined（保持 bots.json 干净）。
    const envPolicy = normalizeEnvPolicy(entry.envPolicy);
    const sanitizedEnv = sanitizePerBotEnv(entry.env);
    const droppedReservedEnv = droppedReservedPerBotEnvKeys(entry.env);
    // Once per (bot, dropped-key set) per process: this parser runs on every turn
    // via the uncached loadBotConfigs() lookups, and the config cannot change
    // between reloads — see core/dropped-env-warn-latch.ts for the reset rules.
    if (droppedReservedEnv.length > 0 && shouldWarnDroppedReservedEnv(entry.larkAppId, droppedReservedEnv)) {
      // The hint names the field that ACTUALLY carries this CLI's profile dir.
      // cliConfigDir only applies to clis for which cliConfigDirEnvKey() is set
      // (Claude → CLAUDE_CONFIG_DIR, Codex → CODEX_HOME). Other CLIs must
      // not be directed to a field their adapters ignore.
      const configDirKey = cliConfigDirEnvKey(entryCliId);
      const cliHomeKeys = configDirKey && droppedReservedEnv.includes(configDirKey) ? [configDirKey] : [];
      const cliHomeHint = cliHomeKeys.length > 0
        ? `；要为该 bot 单独指定 CLI 配置目录，请改用顶层 cliConfigDir 字段（不要在 env 里写 ${cliHomeKeys.join(' / ')}）`
        : '';
      logger.warn(
        `[bot-registry:${entry.larkAppId}] env 中的保留变量由 botmux 托管，已忽略且不会生效: ${droppedReservedEnv.join(' ')}${cliHomeHint}`,
      );
    }
    const env = Object.keys(sanitizedEnv).length > 0 ? sanitizedEnv : undefined;
    const envUnsetList = botEnvLayer({ env: entry.env, envUnset: entry.envUnset }).unset;
    const envUnset = envUnsetList.length > 0 ? envUnsetList : undefined;
    const pluginRuntime = entry.pluginRuntime && typeof entry.pluginRuntime === 'object' && !Array.isArray(entry.pluginRuntime)
      ? Object.fromEntries(Object.entries(entry.pluginRuntime)
        .filter(([pluginId, value]) => /^[a-z0-9][a-z0-9._-]{0,63}$/.test(pluginId)
          && value !== null && typeof value === 'object' && !Array.isArray(value))
        .map(([pluginId, value]) => {
          const record = value as Record<string, unknown>;
          const runtimeEnv = sanitizePerBotEnv(record.env);
          const droppedRuntimeEnv = droppedReservedPerBotEnvKeys(record.env);
          if (droppedRuntimeEnv.length > 0
            && shouldWarnDroppedReservedEnv(`${entry.larkAppId}:pluginRuntime.${pluginId}`, droppedRuntimeEnv)) {
            logger.warn(
              `[bot-registry:${entry.larkAppId}] pluginRuntime.${pluginId}.env 中的保留变量由 botmux 托管，已忽略且不会生效: ${droppedRuntimeEnv.join(' ')}`,
            );
          }
          const toolTimeoutMs = typeof record.toolTimeoutMs === 'number'
            && Number.isInteger(record.toolTimeoutMs)
            && record.toolTimeoutMs > 0
            && record.toolTimeoutMs <= ABSOLUTE_MAX_MCP_GATEWAY_TOOL_TIMEOUT_MS
            ? record.toolTimeoutMs
            : undefined;
          return [pluginId, {
            ...(Object.keys(runtimeEnv).length > 0 ? { env: runtimeEnv } : {}),
            ...(toolTimeoutMs === undefined ? {} : { toolTimeoutMs }),
          }] as const;
        })
        .filter(([, value]) => Object.keys(value).length > 0))
      : undefined;

    const normalizedReplyStyle = normalizeReplyStyleConfig(entry.replyStyle);
    for (const warning of normalizedReplyStyle.warnings) {
      logger.warn(`[bot-registry:${entry.larkAppId}] ${warning}`);
    }

    // 冷读线程化：写侧（PUT → rmwBotEntry）只保证落盘与热更新；daemon 重启后
    // 配置能活下来的唯一通路是 parser 在这里把磁盘字段读进 BotConfig。
    const normalizedAskOptionLayout = normalizeAskOptionLayout(entry.askOptionLayout);
    for (const warning of normalizedAskOptionLayout.warnings) {
      logger.warn(`[bot-registry:${entry.larkAppId}] ${warning}`);
    }

    const skills = readBotSkillPolicy(entry.skills);
    const compiledWiki = normalizeCompiledWikiConfig(entry.compiledWiki);
    // Presence is semantic for plugins: [] is an exact "none" override, while
    // an absent field inherits the machine defaults.
    const plugins = Array.isArray(entry.plugins)
      ? normalizePluginIdList(entry.plugins) ?? []
      : undefined;
    const summaryRange = normalizeSummaryRange(entry.summaryRange ?? entry.summary);
    const summaryMemory = entry.summaryMemory === true ? true : undefined;
    const summaryMemoryPath = normalizeNonEmptyString(entry.summaryMemoryPath);
    const contentTriggers = normalizeContentTriggers(entry.contentTriggers, i);
    const globalMessageListener = normalizeMessageListenerConfig(entry.globalMessageListener, i, 'global');
    const groupMessageListenerOverrides = normalizeGroupMessageListenerOverrides(entry.groupMessageListenerOverrides, i);
    // Existing configurations are semantically group-specific custom rules.
    // Read them as a compatibility fallback without widening their scope.
    const legacyMessageListeners = normalizeMessageListeners(entry.messageListeners, i);
    const mergedGroupMessageListenerOverrides = {
      ...(legacyMessageListeners
        ? Object.fromEntries(Object.entries(legacyMessageListeners).map(([chatId, listener]) => [chatId, { mode: 'custom' as const, listener }]))
        : {}),
      ...(groupMessageListenerOverrides ?? {}),
    };
    const commandTriggers = normalizeCommandTriggers(entry.commandTriggers);
    const vcMeetingAgent = normalizeVcMeetingAgentConfig(entry.vcMeetingAgent);
    const normalizedQuotaFallback = cyclicQuotaFallbackIds.has(entry.larkAppId)
      ? {}
      : normalizeQuotaFallbackBotConfig(entry.quotaFallbackBot, entry.larkAppId);
    if (normalizedQuotaFallback.error) {
      logger.warn(
        `[bot-registry:${entry.larkAppId}] quotaFallbackBot ignored: ${normalizedQuotaFallback.error}`,
      );
    }
    const normalizedNativeSubagentRuntime = normalizeNativeSubagentRuntimePolicy(
      entry.nativeSubagentRuntime,
    );
    if (!normalizedNativeSubagentRuntime.ok) {
      logger.warn(
        `[bot-registry:${entry.larkAppId}] nativeSubagentRuntime ignored: ${normalizedNativeSubagentRuntime.error}`,
      );
    }
    const requestedModel = typeof entry.model === 'string' && entry.model.trim()
      ? entry.model.trim()
      : undefined;
    const normalizedTraexAutoModel = normalizeTraexAutoModelConfig(entry.traexAutoModel);
    const traexAutoRequested = entryCliId === 'traex'
      && requestedModel?.toLowerCase() === TRAEX_AUTO_MODEL_ID;
    if (traexAutoRequested && (!normalizedTraexAutoModel.config || normalizedTraexAutoModel.error)) {
      logger.warn(
        `[bot-registry:${entry.larkAppId}] virtual auto model ignored: `
        + `${normalizedTraexAutoModel.error ?? 'traexAutoModel is not enabled'}`,
      );
    }
    const traexAutoModel = traexAutoRequested
      ? normalizedTraexAutoModel.config
      : undefined;
    // Never forward the reserved virtual id to TraeX. An invalid hand edit
    // fails closed to the CLI default while preserving the rest of the bot.
    const model = traexAutoRequested
      ? (traexAutoModel ? TRAEX_AUTO_MODEL_ID : undefined)
      : requestedModel;

    const normalizedQuotaFallbackChain = normalizeQuotaFallbackChainConfig(entry.quotaFallbackChain, {
      cliId: entryCliId,
      model,
      backendType: normalizeBackendType(entry.backendType),
      ...(isLegacyPtyBackend(entry.backendType) || entry.backendTypeMigratedFrom === 'pty'
        ? { backendTypeMigratedFrom: 'pty' as const }
        : {}),
      codexRpcInput: entry.codexRpcInput === true,
    });
    if (normalizedQuotaFallbackChain.error) {
      logger.warn(
        `[bot-registry:${entry.larkAppId}] quotaFallbackChain ignored: ${normalizedQuotaFallbackChain.error}`,
      );
    }
    if (normalizedQuotaFallbackChain.warning) {
      logger.warn(`[bot-registry:${entry.larkAppId}] ${normalizedQuotaFallbackChain.warning}`);
    }

    // Shared effort applies only where a model has no independent entry.
    const sharedEffortModels = traexAutoModel
      ? traexAutoModel.models.filter(id => !Object.prototype.hasOwnProperty.call(traexAutoModel.modelSettings ?? {}, id))
      : [model];

    let voice: VoiceConfig | undefined;
    const rawVoice = entry.voice;
    if (rawVoice && typeof rawVoice === 'object' && !Array.isArray(rawVoice)) {
      const eng = (rawVoice as any).engine;
      if (eng === undefined || eng === 'sami' || eng === 'openai' || eng === 'minimax' || eng === 'volcengine') {
        const v: VoiceConfig = {};
        if (eng) v.engine = eng;
        if (typeof (rawVoice as any).speaker === 'string') v.speaker = (rawVoice as any).speaker;
        if (typeof (rawVoice as any).rate === 'number') v.rate = (rawVoice as any).rate;
        const s = (rawVoice as any).sami;
        if (s && typeof s === 'object') v.sami = { accessKey: s.accessKey, secretKey: s.secretKey, appkey: s.appkey, tokenUrl: s.tokenUrl, wsUrl: s.wsUrl };
        const o = (rawVoice as any).openai;
        if (o && typeof o === 'object') v.openai = { baseUrl: o.baseUrl, apiKey: o.apiKey, model: o.model };
        const m = (rawVoice as any).minimax;
        if (m && typeof m === 'object') v.minimax = {
          apiKey: typeof m.apiKey === 'string' ? m.apiKey : undefined,
          model: typeof m.model === 'string' ? m.model : undefined,
          region: m.region === 'cn' ? 'cn' : m.region === 'global' ? 'global' : undefined,
        };
        const a = (rawVoice as any).asr;
        if (a && typeof a === 'object') v.asr = {
          enabled: a.enabled === true,
          baseUrl: typeof a.baseUrl === 'string' ? a.baseUrl : undefined,
          apiKey: typeof a.apiKey === 'string' ? a.apiKey : undefined,
          model: typeof a.model === 'string' ? a.model : undefined,
          ...(typeof a.timeoutMs === 'number' ? { timeoutMs: a.timeoutMs } : {}),
          ...(typeof a.language === 'string' ? { language: a.language } : {}),
        };
        if ('volcengine' in rawVoice) v.volcengine = parseVolcengineConfig(rawVoice.volcengine);
        if (v.engine || v.sami || v.openai || v.minimax || v.speaker !== undefined || v.rate !== undefined
          || v.asr || v.volcengine !== undefined) voice = v;
      }
    }

    // pricing：per-bot 定价覆盖。normalizePricingOverrides 做宽松校验，
    // 非法项丢弃，全空返回 undefined。
    const pricing = normalizePricingOverrides(entry.pricing);

    // usageProvider：per-bot / per-model 上游 Provider 归属配置（显式声明，
    // 非法项丢弃，全空返回 undefined，绝不按模型名猜渠道）。
    const usageProvider = normalizeUsageProviderConfig(entry.usageProvider);

    // cardFooterExtension：卡片用量段的外部命令扩展；command 缺失 / 非法 ⇒ undefined。
    const cardFooterExtension = normalizeCardFooterExtension(entry.cardFooterExtension);

    // budget：per-bot 月度预算。parseBudgetConfig 做宽松校验，
    // 非法/缺字段返回 null。
    const budget = parseBudgetConfig(entry.budget);

    const botActorOwnerBindings = normalizeBotActorOwnerBindings(
      entry.botActorOwnerBindings,
      `Bot config [${i}].botActorOwnerBindings`,
    );

    const config: BotConfig = {
      larkAppId: entry.larkAppId,
      // apiOnly bots may omit the secret (never used — no Feishu connection);
      // fall back to '' so downstream env plumbing stays a string. Feishu image
      // upload etc. already degrade gracefully on an empty secret.
      // Hosted rows never carry a residual direct secret beyond this parser.
      // apiOnly retains its existing empty-string compatibility shadow.
      larkAppSecret: hostedTransport ? '' : entry.larkAppSecret ?? '',
      larkTransport,
      clientAssertion,
      botActorOwnerBindings,
      executionConcurrency: normalizeExecutionConcurrencyConfig(entry.executionConcurrency),
      agentAliases: parseAgentAliases(entry.agentAliases),
      feishuMentionAgent: parseEntryAgent(entry.feishuMentionAgent),
      linkRefs: normalizeLinkRefConfig(entry.linkRefs),
      apiOnly: entry.apiOnly === true || undefined,
      localIdentity: entry.localIdentity === true || undefined,
      groupCreation: entry.groupCreation === undefined ? undefined : parseGroupCreationDefaults(entry.groupCreation),
      inviteConfig: entry.inviteConfig === undefined ? undefined : parseInviteConfig(entry.inviteConfig),
      oncallGroup: entry.oncallGroup === undefined ? undefined : normalizeOncallGroupPolicy(entry.oncallGroup),
      dispatchLaunchPolicy: (() => {
        if (!entry.dispatchLaunchPolicy || typeof entry.dispatchLaunchPolicy !== 'object') return undefined;
        try {
          return normalizeDispatchLaunchPolicy(entry.dispatchLaunchPolicy);
        } catch (error) {
          logger.warn(
            `[bot-registry:${entry.larkAppId}] ignoring invalid dispatchLaunchPolicy: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        }
      })(),
      claudeCode: (() => {
        if (entry.claudeCode === undefined) return undefined;
        try {
          return normalizeClaudeCodeBotConfig(entry.claudeCode);
        } catch (error) {
          logger.warn(
            `[bot-registry:${entry.larkAppId}] ignoring invalid claudeCode: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        }
      })(),
      codexCapacityRecovery: entry.codexCapacityRecovery === true || undefined,
      codexListenerTransientRecovery: entry.codexListenerTransientRecovery === true || undefined,
      codexTransientRecovery: entry.codexTransientRecovery === true || undefined,
      suppressDeliveredFinalFailureNotice: entry.suppressDeliveredFinalFailureNotice === true || undefined,
      noProgressNotify: entry.noProgressNotify === undefined ? undefined : normalizeNoProgressNotifyPolicy(entry.noProgressNotify),
      promptCache: (() => {
        if (entry.promptCache === undefined) return undefined;
        try {
          return normalizePromptCacheConfig(entry.promptCache);
        } catch (error) {
          logger.warn(
            `[bot-registry:${entry.larkAppId}] ignoring invalid promptCache: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        }
      })(),
      providerRecovery: (() => {
        if (entry.providerRecovery === undefined) return undefined;
        try {
          return normalizeProviderRecoveryConfig(entry.providerRecovery);
        } catch (error) {
          logger.warn(
            `[bot-registry:${entry.larkAppId}] ignoring invalid providerRecovery: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        }
      })(),
      idleAutoCompact: (() => {
        if (entry.idleAutoCompact === undefined) return undefined;
        try {
          return normalizeIdleAutoCompactConfig(entry.idleAutoCompact);
        } catch (error) {
          logger.warn(
            `[bot-registry:${entry.larkAppId}] ignoring invalid idleAutoCompact: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        }
      })(),
      autoCompact: (() => {
        if (entry.autoCompact === undefined) return undefined;
        try {
          return normalizeAutoCompactConfig(entry.autoCompact);
        } catch (error) {
          logger.warn(
            `[bot-registry:${entry.larkAppId}] ignoring invalid autoCompact: `
            + `${error instanceof Error ? error.message : String(error)}`,
          );
          return undefined;
        }
      })(),
      feedback: entry.feedback === undefined
        ? undefined
        : normalizeFeedbackPolicyLayer(entry.feedback),
      feedbackPresentation: entry.feedbackPresentation === undefined
        ? undefined
        : normalizeFeedbackPresentation(entry.feedbackPresentation),
      chatFeedbackPolicies: entry.chatFeedbackPolicies && typeof entry.chatFeedbackPolicies === 'object' && !Array.isArray(entry.chatFeedbackPolicies)
        ? Object.fromEntries(Object.entries(entry.chatFeedbackPolicies).map(([chatId, layer]) => [chatId, normalizeFeedbackPolicyLayer(layer)]))
        : undefined,
      feedbackWebhooks: normalizeFeedbackWebhookConfig(entry.feedbackWebhooks),
      // brand：只认精确的 'lark'，其余 → undefined（下游 normalizeBrand 当
      // feishu）。feishu 故意存成 undefined，保持旧 bots.json 干净、不写死字段。
      brand: entry.brand === 'lark' ? 'lark' : undefined,
      // Keep the raw optional string for lossless bots.json editing. The
      // forgiving resolver validates it with one warning and falls through.
      openApiBaseUrl: typeof entry.openApiBaseUrl === 'string' ? entry.openApiBaseUrl : undefined,
      extraScopesFile: typeof entry.extraScopesFile === 'string' ? entry.extraScopesFile.trim() || undefined : undefined,
      approvalDeferredScopes: normalizeApprovalDeferredScopes(entry.approvalDeferredScopes),
      cardActionAckTimeoutMs: normalizeCardActionAckTimeoutMs(entry.cardActionAckTimeoutMs),
      name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : undefined,
      displayName: typeof entry.displayName === 'string' && entry.displayName.trim() ? entry.displayName.trim() : undefined,
      cliId: entryCliId,
      cliRuntime,
      // Compatibility shadow: writers persist it for downgrade safety and the
      // loader requires an exact match so every accepted config is rollback-safe.
      cliPathOverride: entry.cliPathOverride,
      cliConfigDir,
      codexAdoptHistoryDir: entryCliId === 'codex' ? normalizeCliConfigDir(entry.codexAdoptHistoryDir) : undefined,
      wrapperCli: typeof entry.wrapperCli === 'string' && entry.wrapperCli.trim()
        ? entry.wrapperCli.trim()
        : undefined,
      cliLaunchMode,
      launchShell: typeof entry.launchShell === 'string' && entry.launchShell.trim()
        ? entry.launchShell.trim()
        : undefined,
      model,
      customModels: normalizeCustomModels(entry.customModels),
      modelDisplayNames: normalizeModelDisplayNames(entry.modelDisplayNames),
      customModelsOnly: entry.customModelsOnly === true || undefined,
      codexModelRoute: parseCodexModelRoute(entry.codexModelRoute),
      traexAutoModel,
      groupDefaultModels: normalizeGroupDefaultModels(entry.groupDefaultModels),
      groupSerialInput: normalizeGroupSerialInput(entry.groupSerialInput),
      groupIdleClose: normalizeGroupIdleClose(entry.groupIdleClose),
      modelBackendVariant: isBackendVariantCliId(entryCliId)
        && (entry.modelBackendVariant === 'standard' || entry.modelBackendVariant === 'max')
        ? entry.modelBackendVariant
        : undefined,
      // Positive integer within the arm-able bound only; anything else → undefined
      // (= dsh runner watchdog stays disabled). See normalizeTurnTimeoutMs / MAX_TURN_TIMEOUT_MS.
      turnTimeoutMs: normalizeTurnTimeoutMs(entry.turnTimeoutMs),
      turnInactivityTimeoutMs: normalizeTurnInactivityTimeoutMs(entry.turnInactivityTimeoutMs),
      // dsh-only runtime variant; non-dsh CLIs drop it (same pattern as turnTimeoutMs).
      dshRuntime: entryCliId === 'dsh' ? normalizeDshRuntime(entry.dshRuntime) : undefined,
      // Qoder-only startup permission mode; non-qodercli bots drop it and disableCliBypass caps 'yolo'.
      qoderPermissionMode: (() => {
        if (entryCliId !== 'qodercli') return undefined;
        const raw = entry.qoderPermissionMode;
        const normalized = normalizeQoderPermissionMode(raw);
        if (normalized) {
          return isQoderPermissionModeAllowed(normalized, entry.disableCliBypass === true)
            ? normalized
            // A valid yolo under disableCliBypass is dropped; the launch resolver caps it to default.
            : undefined;
        }
        // Absent/empty means "unset" and keeps the legacy default (yolo unless bypass is on).
        if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
          return undefined;
        }
        // Present but unrecognized (e.g. a typo "acceptEdit") must fail closed to the
        // safest non-bypass mode, not be conflated with unset and escalate to legacy yolo.
        logger.warn(`bot ${entry.larkAppId ?? entry.botName ?? '?'}: ignoring unrecognized qoderPermissionMode ${JSON.stringify(raw)}; falling back to "default"`);
        return 'default';
      })(),
      // dsh profile names match the Dashboard profile-create contract.
      dshProfile: entryCliId === 'dsh' ? normalizeDshProfile(entry.dshProfile) : undefined,
      reasoningEffort: isConfigurableReasoningCliId(entryCliId)
        && isCodexReasoningEffort(entry.reasoningEffort)
        // Codex keeps a level the table cannot refute (catalogue-verified at
        // save time); the worker's launch check has the final say.
        && (entryCliId === 'traex' || sharedEffortModels.every(candidate =>
          cliModelMayKeepReasoningEffort(entryCliId, candidate, entry.reasoningEffort)))
        ? entry.reasoningEffort : undefined,
      codexProfile,
      serviceTier: isCodexServiceTierCliId(entryCliId) && isCodexServiceTier(entry.serviceTier)
        ? entry.serviceTier
        : undefined,
      nativeSubagentRuntime: entryCliId === 'traex' && normalizedNativeSubagentRuntime.ok
        ? normalizedNativeSubagentRuntime.value
        : undefined,
      disableCliBypass: entry.disableCliBypass === true,
      codexAppCleanInput: entry.codexAppCleanInput === true || undefined,
      codexAppProgress: entry.codexAppProgress === 'detailed' || entry.codexAppProgress === 'compact' ? entry.codexAppProgress : undefined,
      // 显式 send / transcript 都保留；缺省按 defaultReplyDeliveryFor 解析。
      topicUnavailablePolicy: entry.topicUnavailablePolicy === 'stop' ? 'stop' : undefined,
      replyDelivery: entry.replyDelivery === 'transcript' || entry.replyDelivery === 'send' ? entry.replyDelivery : undefined,
      durableImReplies: entry.durableImReplies === true || undefined,
      imBridgeFinalExcludedTexts: Array.isArray(entry.imBridgeFinalExcludedTexts)
        ? [...new Set<string>(entry.imBridgeFinalExcludedTexts.flatMap((text: unknown) =>
          typeof text === 'string' && text.trim() ? [text.trim()] : []))]
        : undefined,
      imEmptyReplyRecovery: entry.imEmptyReplyRecovery === true || undefined,
      promptInjection: entry.promptInjection === 'none' ? 'none' : undefined,
      // Legacy `envelopeInjection` ('auto' | 'off') keys in existing bots.json
      // are compatibly ignored: Claude Code hook injection is now default-on.
      codexBrowser,
      codexRpcInput: typeof entry.codexRpcInput === 'boolean' ? entry.codexRpcInput : undefined,
      existingAppServer,
      // Missing keeps the historical every-cold-spawn global auth refresh.
      codexAuthSync: entry.codexAuthSync === 'isolated' ? 'isolated' : 'shared',
      archiveCodex: typeof entry.archiveCodex === 'boolean' ? entry.archiveCodex : undefined,
      credentialsSourceDir,
      remoteRunner: entry.remoteRunner === undefined
        ? undefined
        : normalizeRemoteRunnerConfig(entry.remoteRunner),
      codexInstancePool,
      ...(triggerUserAuth ? { triggerUserAuth } : {}),
      ...(externalActorAuthorization ? { externalActorAuthorization } : {}),
      larkToolBinding: typeof entry.larkToolBinding === 'boolean' ? entry.larkToolBinding : undefined,
      larkBotDocumentDelivery: entry.larkBotDocumentDelivery,
      larkUserOwnerFallback: typeof entry.larkUserOwnerFallback === 'boolean' ? entry.larkUserOwnerFallback : undefined,
      sessionKeyProof: entry.sessionKeyProof,
      // Wire representation stays backwards compatible: oncall = legacy `true`;
      // readonly/scratch use their explicit strings; off serializes as false.
      sandbox: sandboxMode === 'oncall' ? true : sandboxMode === 'scratch' || sandboxMode === 'readonly' ? sandboxMode : false,
      guestToolPolicy,
      ...(legacyUniqueOwnerRequired ? { legacyUniqueOwnerRequired: true } : {}),
      readOnlyTools,
      readOnlyExtensions,
      scratchStorage,
      scratchTmpfsSizeMb,
      scratchDenyPaths,
      sandboxPaths: entry.sandboxPaths && typeof entry.sandboxPaths === 'object' && !Array.isArray(entry.sandboxPaths)
        ? {
            readWrite: sandboxPathList(entry.sandboxPaths.readWrite, 'sandboxPaths.readWrite', i),
            readOnly: sandboxPathList(entry.sandboxPaths.readOnly, 'sandboxPaths.readOnly', i),
            deny: sandboxPathList(entry.sandboxPaths.deny, 'sandboxPaths.deny', i),
          }
        : undefined,
      sandboxHidePaths: normalizeStringList(entry.sandboxHidePaths),
      sandboxReadonlyPaths: normalizeStringList(entry.sandboxReadonlyPaths),
      sandboxNetwork: typeof entry.sandboxNetwork === 'boolean' ? entry.sandboxNetwork : undefined,
      // assistantMode implies it (see sandboxWithholdsBotSecret)
      ...(entry.sandboxWithholdBotSecret === true || entry.assistantMode === true ? { sandboxWithholdBotSecret: true } : {}),
      ...(entry.protectedResults === true ? { protectedResults: true } : {}),
      ...(entry.protectedResultTools ? { protectedResultTools: structuredClone(entry.protectedResultTools) } : {}),
      ...(entry.sandboxNetworkPolicy !== undefined ? { sandboxNetworkPolicy: parseSandboxNetworkPolicy(entry.sandboxNetworkPolicy) } : {}),
      readIsolation: entry.readIsolation === true,
      readDenyExtraPaths: normalizeStringList(entry.readDenyExtraPaths),
      backendType: normalizeBackendType(entry.backendType),
      ...(isLegacyPtyBackend(entry.backendType) || entry.backendTypeMigratedFrom === 'pty'
        ? { backendTypeMigratedFrom: 'pty' as const }
        : {}),
      hcHerdrTabs: entry.hcHerdrTabs === true ? true : undefined,
      riff: entry.riff && typeof entry.riff === 'object' ? entry.riff : undefined,
      herdr: normalizeHerdrBackendConfig(entry.herdr),
      herdrIdlePollMaxMs: parseHerdrIdlePollMaxMs(entry.herdrIdlePollMaxMs, i),
      mojo: entry.mojo && typeof entry.mojo === 'object' ? entry.mojo : undefined,
      // Positive integer only; ≤0 / non-int / absent → undefined (= no cap).
      maxLiveWorkers: typeof entry.maxLiveWorkers === 'number'
        && Number.isInteger(entry.maxLiveWorkers) && entry.maxLiveWorkers > 0
        ? entry.maxLiveWorkers
        : undefined,
      // Positive integer minutes only; 0 / negative / fractional / absent →
      // undefined (= idle TTL disabled).
      idleSuspendMinutes: typeof entry.idleSuspendMinutes === 'number'
        && Number.isInteger(entry.idleSuspendMinutes) && entry.idleSuspendMinutes > 0
        ? entry.idleSuspendMinutes
        : undefined,
      idleSpinSuspend: (() => {
        if (entry.idleSpinSuspend === undefined) return undefined;
        const normalized = normalizeIdleSpinSuspendConfig(entry.idleSpinSuspend);
        if (normalized === undefined) {
          logger.warn(`[bot-registry:${entry.larkAppId}] ignoring invalid idleSpinSuspend`);
        }
        return normalized;
      })(),
      sessionOwnerReminder: normalizeSessionOwnerReminderConfig(entry.sessionOwnerReminder),
      longTaskReminder: normalizeLongTaskReminderConfig(entry.longTaskReminder),
      quotaFallbackBot: normalizedQuotaFallback.config,
      quotaFallbackChain: normalizedQuotaFallbackChain.config,
      // Only explicit true persisted (undefined = off), same as restrictGrantCommands.
      overloadAlert: entry.overloadAlert === true || undefined,
      vcMeetingAgent,
      workingDir: workingDirs?.[0] ?? entry.workingDir,
      workingDirs,
      allowedUsers: entry.allowedUsers,
      // 与 allowedUsers 同款原始条目（邮箱/手机/on_/ou_），daemon 启动期复用同一套
      // 解析缓存换成本 app open_id；非数组 / 空归一为 undefined，保持 bots.json 干净。
      blockedUsers: Array.isArray(entry.blockedUsers)
        ? (normalizeStringList(entry.blockedUsers) || undefined)
        : undefined,
      // Only a well-formed native open_id is trusted; anything else (stray on_/
      // email/garbage) is dropped so the fail-safe recipient can never be a
      // value that itself needs resolving.
      ownerOpenId: typeof entry.ownerOpenId === 'string' && entry.ownerOpenId.startsWith('ou_')
        ? entry.ownerOpenId
        : undefined,
      ownerUnionId: typeof entry.ownerUnionId === 'string' && LARK_UNION_ID_PATTERN.test(entry.ownerUnionId)
        ? entry.ownerUnionId
        : undefined,
      welcomeMessage: typeof entry.welcomeMessage === 'string' && entry.welcomeMessage.trim()
        ? entry.welcomeMessage.trim()
        : undefined,
      allowedChatGroups,
      oncallChats,
      defaultOncall,
      oncallTracePrompts: tracePromptOverrides(entry.oncallTracePrompts),
      signedChatDefaults: entry.signedChatDefaults === true || undefined,
      signedChatDefaultsRegistryUrl: typeof entry.signedChatDefaultsRegistryUrl === 'string' && entry.signedChatDefaultsRegistryUrl.startsWith('https://') ? entry.signedChatDefaultsRegistryUrl : undefined,
      defaultOncallAutoboundChats,
      defaultWorkingDir: typeof entry.defaultWorkingDir === 'string' && entry.defaultWorkingDir.trim()
        ? entry.defaultWorkingDir.trim()
        : undefined,
      // Only meaningful alongside defaultWorkingDir (仅默认目录 mode); only explicit
      // true is persisted (undefined = off) so bots.json stays clean.
      defaultWorkingDirAutoWorktree: entry.defaultWorkingDirAutoWorktree === true || undefined,
      defaultWorkingDirAutoWorktreeFailClosed: entry.defaultWorkingDirAutoWorktreeFailClosed === true || undefined,
      defaultWorkingDirAutoWorktreeNotify: entry.defaultWorkingDirAutoWorktreeNotify === false ? false : undefined,
      chatReplyModes,
      chatMentionModes,
      chatSoloGroupMentionBypass,
      groupChatPolicy,
      chatGroupChatPolicies,
      ...(nativeOwnerSendEnabled !== undefined ? { nativeOwnerSendEnabled } : {}),
      chatGrants,
      globalGrants,
      // 只落显式 true（undefined = 关），与 restrictGrantCommands 同款，保持 bots.json 干净。
      p2pOpen: entry.p2pOpen === true || undefined,
      scheduleCreateByTalkers: entry.scheduleCreateByTalkers === true || undefined,
      workflowAutoApproveHumanGates: entry.workflowAutoApproveHumanGates === true || undefined,
      autoApprovePermissionRequests: entry.autoApprovePermissionRequests === true || undefined,
      scheduleTalkerMaxTasks: typeof entry.scheduleTalkerMaxTasks === 'number'
        && Number.isInteger(entry.scheduleTalkerMaxTasks)
        && entry.scheduleTalkerMaxTasks >= 1 && entry.scheduleTalkerMaxTasks <= 100
        ? entry.scheduleTalkerMaxTasks
        : undefined,
      assistantMode: entry.assistantMode === true || undefined,
      assistantTemplateDir: typeof entry.assistantTemplateDir === 'string' && entry.assistantTemplateDir.trim()
        ? entry.assistantTemplateDir.trim()
        : undefined,
      assistantGroupChat: entry.assistantGroupChat === true || undefined,
      messageQuota,
      grantDefaultDurationMs,
      quotaState,
      dispatchLaunchQuotaReceipts,
      grantExpiryState,
      restrictGrantCommands: entry.restrictGrantCommands === true || undefined,
      // Default is ON, so only explicit false is meaningful/persisted.
      autoGrantRequestCards: entry.autoGrantRequestCards === false ? false : undefined,
      // 默认关，只落显式 true。
      grantRequestToOwnerDm: entry.grantRequestToOwnerDm === true || undefined,
      p2pDeniedReply: normalizeP2pDeniedReply(entry.p2pDeniedReply),
      // 默认开，只落显式 false。
      trustSameOwnerBots: entry.trustSameOwnerBots === false ? false : undefined,
      grantDelegateBots,
      // Default is ON (accept bot-sent slash), so only explicit false persists.
      acceptSlashFromBots: entry.acceptSlashFromBots === false ? false : undefined,
      customPassthroughCommands,
      disabledPassthroughCommands,
      canTalkDaemonCommands,
      // 默认关，只落显式 true。
      bareRenamePassthrough: entry.bareRenamePassthrough === true || undefined,
      tuiSlashAllow,
      startupCommands,
      env,
      envUnset,
      pluginRuntime: pluginRuntime && Object.keys(pluginRuntime).length > 0 ? pluginRuntime : undefined,
      envPolicy,
      skills,
      compiledWiki,
      plugins,
      turnResults: entry.turnResults && typeof entry.turnResults === 'object' && entry.turnResults.enabled === true
        ? { enabled: true } : undefined,
      lang: isLocale(entry.lang) ? entry.lang : undefined,
      skillInjection: entry.skillInjection === 'global' || entry.skillInjection === 'prompt' || entry.skillInjection === 'off'
        ? entry.skillInjection : undefined,
      // Preserve '' distinctly from undefined: '' means "brand off", undefined
      // means "use default botmux brand". Don't trim-to-undefined here.
      brandLabel: typeof entry.brandLabel === 'string' ? entry.brandLabel : undefined,
      replyStyle: normalizedReplyStyle.config,
      // 稀疏语义与写侧一致：缺省/非法值 → undefined（compact 行为）；显式
      // vertical（或手改的 compact）原样读出。
      askOptionLayout: normalizedAskOptionLayout.layout,
      // Persist only a non-default usage-display mode; 'streaming' (default) and
      // an absent key both mean streaming. Legacy showUsageInCardFooter:false is
      // still honored on read (see normalizeUsageDisplay) but never re-emitted.
      usageDisplay: normalizeUsageDisplay(entry) === DEFAULT_USAGE_DISPLAY
        ? undefined
        : normalizeUsageDisplay(entry),
      // Default ON: only an explicit false hides 5h / 7d quota segments.
      showUsageQuota: entry.showUsageQuota === false ? false : undefined,
      // Default OFF: persist only 'usd' or 'cny'.
      costDisplay: normalizeCostDisplay(entry) === DEFAULT_COST_DISPLAY
        ? undefined
        : normalizeCostDisplay(entry),
      ...normalizeReplyFooter(entry),
      showReplyTiming: entry.showReplyTiming === true || undefined,
      // Retired final-only preference must not opt into an extra terminal card.
      disableStreamingCard: entry.disableStreamingCard === true || entry.replyCardMode === 'final-only' || undefined,
      replyCardMode: entry.replyCardMode === 'unified' || entry.replyCardMode === 'final-only' ? 'unified' : undefined,
      thinkingCardToolResult: entry.thinkingCardToolResult === false ? false : undefined,
      // Default ON: only an explicit false silences the explicit-@ no-reply auto receipt.
      silentTurnReceipt: entry.silentTurnReceipt === false ? false : undefined,
      silentTurnRecheck: entry.silentTurnRecheck === true || undefined,
      replyCardShowTools: entry.replyCardShowTools === false ? false : undefined,
      settledReplyCardProcess: normalizeSettledReplyCardProcess(entry.settledReplyCardProcess),
      settledReplyCardProcessDelayMs: normalizeSettledReplyCardProcessDelayMs(entry.settledReplyCardProcessDelayMs),
      settledReplyCardRecallDelayMs: normalizeSettledReplyCardProcessDelayMs(entry.settledReplyCardRecallDelayMs),
      replyCardFinalAsNewMessageAfterMs: normalizeSettledReplyCardProcessDelayMs(entry.replyCardFinalAsNewMessageAfterMs),
      replyCardNativeCot: entry.replyCardNativeCot === true ? true : undefined,
      ...mermaidSettings(entry),
      replyCardMermaid: entry.replyCardMermaid === true || undefined,
      hiddenStreamingCardButtons: normalizeHiddenStreamingCardButtons(entry.hiddenStreamingCardButtons),
      streamingCardFoldedLayout: entry.streamingCardFoldedLayout === false ? false : undefined,
      streamingCardCommandButtons: normalizeStreamingCardCommandButtons(entry.streamingCardCommandButtons),
      claudeEffortApplyNow: entry.claudeEffortApplyNow === true || undefined,
      claudeAdvisorButton: entry.claudeAdvisorButton === true || undefined,
      claudeAdvisorButtonModel: normalizeClaudeAdvisorButtonModel(entry.claudeAdvisorButtonModel),
      streamingCardAutoTitle: entry.streamingCardAutoTitle === true || undefined,
      streamingCardSharedTopicAiTitle: entry.streamingCardSharedTopicAiTitle === true || undefined,
      pinStreamingCard: entry.pinStreamingCard === true || undefined,
      // Default ON: only an explicit false is meaningful/persisted (undefined = on).
      cotEnabled: resolveCotConfig(entry),
      cotShowThinking: entry.cotShowThinking === false ? false : undefined,
      // Default ON, same convention as cotEnabled: an absent key means the
      // <sender> tag is injected, so existing prompts are unchanged.
      senderTag: entry.senderTag === false ? false : undefined,
      senderTagHideEmail: entry.senderTagHideEmail === true ? true : undefined,
      hideLocalAddresses: entry.hideLocalAddresses === true ? true : undefined,
      noPinStreamingCardChats: Array.isArray(entry.noPinStreamingCardChats)
        ? (() => {
          const filtered = entry.noPinStreamingCardChats
            .filter((x: any): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x: string) => x.trim());
          const normalized = Array.from(new Set<string>(filtered));
          return normalized.length > 0 ? normalized : undefined;
        })()
        : undefined,
      noCotChats: Array.isArray(entry.noCotChats)
        ? entry.noCotChats.filter((x: any): x is string => typeof x === 'string' && x.trim().length > 0).map((x: string) => x.trim())
        : undefined,
      silentTurnReactions: entry.silentTurnReactions === true || undefined,
      suppressResumeSuccessNotice: entry.suppressResumeSuccessNotice === true || undefined,
      hideClosedCardWorkingDir: entry.hideClosedCardWorkingDir === true || undefined,
      hideClosedCardResumeCommand: entry.hideClosedCardResumeCommand === true || undefined,
      receivedReactionEmoji: typeof entry.receivedReactionEmoji === 'string' && entry.receivedReactionEmoji.trim()
        ? entry.receivedReactionEmoji.trim() : undefined,
      doneReactionEmoji: typeof entry.doneReactionEmoji === 'string' && entry.doneReactionEmoji.trim()
        ? entry.doneReactionEmoji.trim() : undefined,
      reactionEventTrigger: normalizeReactionEventTriggerConfig(entry.reactionEventTrigger),
      // Default is now 'chat' (flat continuous DM session). Only 'thread' and
      // 'group' are meaningful and persist; 'chat' (and anything else)
      // normalizes to undefined so bots.json stays clean.
      p2pMode: entry.p2pMode === 'thread' ? 'thread' : entry.p2pMode === 'group' ? 'group' : undefined,
      piDmReset: entry.piDmReset === true || undefined,
      sessionGroup: (() => {
        const sg = entry.sessionGroup;
        if (!sg || typeof sg !== 'object' || Array.isArray(sg)) return undefined;
        const parsed = { ...(sg as Record<string, unknown>) };
        // 丢弃输入携带的旧标记：collaborationDisabledReason 是解析期派生的，绝不能从
        // 输入继承（否则「改 enabled:false / 删除 collaboration / 修合法」都会被旧标记
        // 误判为坏配置）。只在「当前显式 enabled:true 且当前结构非法」时重新生成。
        delete (parsed as Record<string, unknown>).collaborationDisabledReason;
        // 协作配置显式校验，绝不只靠 `as` 透传（§3 铁律 1）：
        //  - 非 {enabled:true}（缺省/`enabled:false`/非对象）→ 归一化关闭，走 legacy；
        //  - {enabled:true} 且结构合法 → 保留归一化后的 config；
        //  - {enabled:true} 但结构非法 → **不得擦除**：保留原始 collaboration 并写入
        //    collaborationDisabledReason，让 preflight 认出来返回 failed（不扣费、不走
        //    legacy）。擦除会让运行时把「坏配置」当「未启用」，绕过 fail-closed。
        if (parsed.collaboration !== undefined) {
          const collabRaw = parsed.collaboration;
          const collabObj = (typeof collabRaw === 'object' && collabRaw !== null && !Array.isArray(collabRaw))
            ? (collabRaw as Record<string, unknown>)
            : undefined;
          const explicitlyEnabled = collabObj?.enabled === true;
          const v = validateSessionGroupCollaborationConfig(parsed.collaboration);
          if (v.ok) {
            parsed.collaboration = v.config;
          } else if (explicitlyEnabled) {
            // 保留原始 collaboration，仅标记解析期禁用原因；preflight 据此 fail-closed。
            // non-enumerable：解析期派生标记，不参与 JSON.stringify / 任何序列化。
            Object.defineProperty(parsed, 'collaborationDisabledReason', {
              value: v.errors.join('；'),
              enumerable: false,
              configurable: true,
              writable: true,
            });
          } else {
            // 非 enabled:true → 归一化关闭（安全默认）。
            delete parsed.collaboration;
          }
        }
        return parsed as SessionGroupConfig;
      })(),
      noCardChats: Array.isArray(entry.noCardChats)
        ? entry.noCardChats.filter((x: any): x is string => typeof x === 'string' && x.trim().length > 0).map((x: string) => x.trim())
        : undefined,
      writableTerminalLinkInCard: entry.writableTerminalLinkInCard === true || undefined,
      sessionHistoryLinkInCard: entry.sessionHistoryLinkInCard === true || undefined,
      goalStatusCard: entry.goalStatusCard === true || undefined,
      followUpReply: entry.followUpReply === true || undefined,
      foldBackgroundUpdates: entry.foldBackgroundUpdates === false ? false : undefined,
      privateCard: entry.privateCard === true || undefined,
      adaptiveReplies: entry.adaptiveReplies === true || undefined,
      replyCardActions: entry.replyCardActions === true || undefined,
      // Default ON: only an explicit false is meaningful/persisted (undefined = on).
      replyCardNextStep: entry.replyCardNextStep === false ? false : undefined,
      // Recap's default depends on isolation: explicit true must survive reload
      // so a sandboxed / credential-isolated bot's legacy opt-in stays enabled.
      replyCardRecap: typeof entry.replyCardRecap === 'boolean' ? entry.replyCardRecap : undefined,
      taskProgressInCard: typeof entry.taskProgressInCard === 'boolean' ? entry.taskProgressInCard : undefined,
      taskProgressMinSteps: typeof entry.taskProgressMinSteps === 'number'
        && Number.isFinite(entry.taskProgressMinSteps)
        && entry.taskProgressMinSteps >= 2 && entry.taskProgressMinSteps <= 10
        ? Math.round(entry.taskProgressMinSteps)
        : undefined,
      // Tri-state bot-to-bot serial queue override: an explicit boolean is kept
      // (true/false both meaningful); absent/garbage → undefined = follow the
      // global config.json default (which itself defaults ON).
      botToBotSerialInput: typeof entry.botToBotSerialInput === 'boolean'
        ? entry.botToBotSerialInput
        : undefined,
      // Default ON: only an explicit false is meaningful/persisted (undefined = on).
      botToBotSameDir: entry.botToBotSameDir === false ? false : undefined,
      // Per-bot bot↔bot loop breaker override; invalid/garbage block → undefined
      // (inherit global config.json / built-in defaults).
      botLoopBreaker: normalizeBotLoopBreakerConfig(entry.botLoopBreaker),
      // 平台团队展示默认 ON：只有显式 false 有意义/落盘（undefined = 展示）。
      showInTeam: entry.showInTeam === false ? false : undefined,
      autoStartOnGroupJoin: entry.autoStartOnGroupJoin === true || undefined,
      autoStartOnGroupJoinGateRequired: entry.autoStartOnGroupJoinGateRequired === true || undefined,
      // Only the non-default value is meaningful/persisted (undefined = 'reply-mode').
      autoStartOnGroupJoinAnchor: entry.autoStartOnGroupJoinAnchor === 'latest-message' ? 'latest-message' : undefined,
      // Default ON: only an explicit false is meaningful/persisted (undefined = on).
      autoInviteOwnerOnGroupAdd: entry.autoInviteOwnerOnGroupAdd === false ? false : undefined,
      oncallSelfImprovement: (() => {
        try { return normalizeOncallSelfImprovementConfig(entry.oncallSelfImprovement); }
        catch { return undefined; }
      })(),
      ownerGroupFollow: (() => { try { return normalizeOwnerGroupFollowConfig(entry.ownerGroupFollow); } catch { return undefined; } })(),
      // Preserve the configured prompt verbatim; trim-to-undefined when blank
      // so an empty string doesn't linger in bots.json.
      autoStartOnGroupJoinPrompt: typeof entry.autoStartOnGroupJoinPrompt === 'string' && entry.autoStartOnGroupJoinPrompt.trim()
        ? entry.autoStartOnGroupJoinPrompt
        : undefined,
      // Preserve the configured seed verbatim; trim-to-undefined when blank
      // so an empty string doesn't linger in bots.json.
      autoStartOnGroupJoinSeed: typeof entry.autoStartOnGroupJoinSeed === 'string' && entry.autoStartOnGroupJoinSeed.trim()
        ? entry.autoStartOnGroupJoinSeed
        : undefined,
      groupJoinStatusCard: entry.groupJoinStatusCard === true || undefined,
      groupJoinStatusCardBody: typeof entry.groupJoinStatusCardBody === 'string'
        ? entry.groupJoinStatusCardBody.trim() || undefined
        : undefined,
      autoStartOnNewTopic: entry.autoStartOnNewTopic === true || undefined,
      chatManagerEnabled: entry.chatManagerEnabled === true || undefined,
      chatManagerSharedTopic: entry.chatManagerSharedTopic === true || undefined,
      // 无法读取的卡片选项回退经典卡片；其余 steward 配置非法时按关处理，不阻断 bot 启动。
      steward: (() => {
        const raw = entry.steward;
        const boardCard = normalizeBoardCardConfig(Object.hasOwn(entry, 'stewardBoardCard') ? entry.stewardBoardCard : raw?.boardCard);
        const parsed = normalizeStewardConfig(raw && typeof raw === 'object' && !Array.isArray(raw)
          ? { ...raw, boardCard: boardCard.ok ? boardCard.value : undefined }
          : raw);
        return parsed.ok ? parsed.value ?? undefined : undefined;
      })(),
      // Explicit hydration: unknown keys are otherwise dropped by this loader.
      internalTaskExecution: validInternalTaskHostConfig(entry.internalTaskExecution) ? entry.internalTaskExecution : undefined,
      // 非法的 taskRouting 配置按关处理（不阻断 bot 启动）；写入路径已校验。
      taskRouting: (() => {
        const parsed = normalizeBotTaskRoutingConfig(entry.taskRouting);
        return parsed.ok ? parsed.value ?? undefined : undefined;
      })(),
      // 非法的 superAgent 配置按关处理（不阻断 bot 启动）；写入路径已校验。
      superAgent: (() => {
        const parsed = normalizeSuperAgentConfig(entry.superAgent);
        return parsed.ok ? parsed.value ?? undefined : undefined;
      })(),
      autoStartExcludedChats: Array.isArray(entry.autoStartExcludedChats) ? entry.autoStartExcludedChats.filter((id: unknown): id is string => typeof id === 'string') : undefined,
      groupJoinCommandEnabled: entry.groupJoinCommandEnabled === true || undefined,
      groupJoinCommand: typeof entry.groupJoinCommand === 'string' && entry.groupJoinCommand.trim()
        ? entry.groupJoinCommand.trim()
        : undefined,
      // 默认 OFF：只有显式 true 有意义/落盘。开启后 `botmux send --mention`
      // 才能用完整邮箱/手机号等标识 @ 群内任意成员（见 BotConfig 上的说明）。
      allowArbitraryMention: entry.allowArbitraryMention === true || undefined,
      globalMessageListener,
      messageListenerGroupRevisions: normalizeMessageListenerGroupRevisions(entry.messageListenerGroupRevisions),
      groupMessageListenerOverrides: Object.keys(mergedGroupMessageListenerOverrides).length > 0
        ? mergedGroupMessageListenerOverrides
        : undefined,
      // Compatibility read view for existing callers during the transition.
      // New runtime resolution prefers groupMessageListenerOverrides, while
      // legacy consumers continue seeing the original per-chat rules.
      messageListeners: legacyMessageListeners,
      commandTriggers,
      worktreeMultiPicker: entry.worktreeMultiPicker === true || undefined,
      topicStartConfirm: entry.topicStartConfirm === true || undefined,
      sessionTag: normalizeSessionTagConfig(entry.sessionTag, entry.larkAppId),
      // Per-bot regular-group default mode. Default is 'chat-topic' (顶层平铺
      // 连续会话；群内原生话题各自独立会话), so only the NON-default modes
      // ('chat' | 'new-topic' | 'shared') are meaningful and persist; 'chat-topic'
      // and anything else normalize to undefined so bots.json stays clean.
      regularGroupReplyMode: (() => {
        const mode = normalizeChatReplyModeConfig(entry.regularGroupReplyMode);
        return mode === 'chat' || mode === 'new-topic' || mode === 'shared' ? mode : undefined;
      })(),
      // 4-tier @ policy. Only 'topic' | 'never' | 'ambient' are meaningful;
      // 'always' (the default) and anything else normalize to undefined so
      // bots.json stays clean.
      regularGroupMentionMode: entry.regularGroupMentionMode === 'topic'
        || entry.regularGroupMentionMode === 'never'
        || entry.regularGroupMentionMode === 'ambient'
        ? entry.regularGroupMentionMode
        : undefined,
      soloGroupMentionBypass: entry.soloGroupMentionBypass === false ? false : undefined,
      autoAvoidApproval: entry.autoAvoidApproval === false ? false : undefined,
      docCommentEditPolicy: (() => {
        const p = parseDocCommentEditPolicy(entry.docCommentEditPolicy);
        return p && p !== 'owner' ? p : undefined;
      })(),
      docCommentNotifyOwner: entry.docCommentNotifyOwner === false ? false : undefined,
      substituteMode,
      substituteIntentPlugin: isValidPluginId(entry.substituteIntentPlugin) ? entry.substituteIntentPlugin : undefined,
      substituteTopicSessions: entry.substituteTopicSessions === true ? true : undefined,
      codexAppSubstituteSteer: entry.codexAppSubstituteSteer === true,
      codexAppMixedSubstituteSteer: entry.codexAppMixedSubstituteSteer === true,
      // 文档订阅默认触发范围。只 'all' 有意义；'mention-only'（默认）归一化为
      // undefined 让 bots.json 保持干净。
      docSubscribeDefaultMode: entry.docSubscribeDefaultMode === 'all' ? 'all' : undefined,
      docCommentDefaultChatId: normalizeDocCommentDefaultChatId(entry.docCommentDefaultChatId),
      // 文档 → 本地仓库映射。file_token → 绝对路径。
      docRepoMap: entry.docRepoMap && typeof entry.docRepoMap === 'object' && !Array.isArray(entry.docRepoMap)
        ? Object.fromEntries(
            Object.entries(entry.docRepoMap as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string' && v.trim())
              .map(([k, v]) => [k, (v as string).trim()])
          )
        : undefined,
      summaryRange,
      summaryMemory,
      summaryMemoryPath,
      contentTriggers,
      voice,
      pricing,
      usageProvider,
      cardFooterExtension,
      budget: budget ?? undefined,
      // 内部任务协议接入块不在解析层改写：daemon 的 validInternalTaskIngressConfig
      // 是唯一校验缝，非法 enabled 块要保留到那里触发 warn 并 fail-closed，而不是在此静默丢弃。
      internalTaskIngress: entry.internalTaskIngress as BotConfig['internalTaskIngress'],
    };
    const nativeSubagentRuntimeStatus: NativeSubagentRuntimeConfigState['status'] =
      entryCliId !== 'traex' || (normalizedNativeSubagentRuntime.ok && !normalizedNativeSubagentRuntime.value)
        ? 'absent'
        : normalizedNativeSubagentRuntime.ok
          ? 'valid'
          : 'invalid';
    parsedNativeSubagentRuntimeStatus.set(config, nativeSubagentRuntimeStatus);
    configs.push(config);
    onConfig?.(config, i);
  }
  validateCodexInstanceRoster(configs);
  return configs;
}

function readStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const values = raw
    .map((v) => typeof v === 'string' ? v.trim() : '')
    .filter(Boolean);
  return values.length > 0 ? values : undefined;
}

function readDirectSkillSelectors(raw: unknown): SkillSelector[] | undefined {
  const values = readStringArray(raw);
  if (!values) return undefined;
  // Accept both `skill:<name>` and `pack:<id>` selectors. Malformed values
  // (e.g. `skill:` with an empty body, or unknown prefixes) are dropped so a
  // bot config never carries garbage into the resolver.
  const selectors = values.filter((value): value is SkillSelector => /^(skill|pack):.+$/.test(value));
  return selectors.length > 0 ? selectors : undefined;
}

export function readBotSkillPolicy(raw: unknown): BotSkillPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: BotSkillPolicy = {};
  const include = readDirectSkillSelectors(r.include);
  if (include) out.include = include;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Read-compat for `thinkingCard`, renamed to `cotEnabled` in #1477 (shipped
 * v3.27): without this, an explicitly muted thinking bubble silently comes
 * back after upgrade. An explicit canonical boolean always wins.
 *
 * Removal plan: delete every site marked `[legacy-thinkingCard]` — grep
 * that exact tag under src/ as the index (a bare `thinkingCard` grep also
 * matches the unrelated, still-live `thinkingCardToolResult` switch from
 * #1546) — no earlier than v3.33.0 (at least three minor releases after
 * this compat ships). Removing it restores default-on for any un-migrated
 * key, so bump the floor release if old keys still show up in support.
 */
type CotSettings = { cotEnabled?: unknown; thinkingCard?: unknown; adaptiveReplies?: boolean; replyCardMode?: string; apiOnly?: boolean };
export function normalizeCotEnabled(entry?: CotSettings): boolean {
  if (typeof entry?.cotEnabled === 'boolean') return entry.cotEnabled;
  if (typeof entry?.thinkingCard === 'boolean') return entry.thinkingCard;
  return !entry || !adaptiveRepliesEnabled(entry);
}

// Runtime consumers treat undefined as on. Preserve explicit true when it
// overrides the adaptive default, including a second dashboard projection.
export function resolveCotConfig(entry: CotSettings): boolean | undefined {
  if (!normalizeCotEnabled(entry)) return false;
  return adaptiveRepliesEnabled(entry) ? true : undefined;
}

/** Live registry first, disk second, own-bot spawn snapshot for isolated sends. */
export function resolveReplyFooterPreferences(larkAppId: string): ReplyFooterPreferences {
  const registered = bots.get(larkAppId);
  if (registered) return normalizeReplyFooter(registered.config);
  const path = loadedConfigPath ?? botsConfigDiskPath();
  if (path) {
    try {
      const entry = selectDiskBotEntry(path, larkAppId);
      if (entry) return normalizeReplyFooter(entry);
    } catch { /* isolated send: disk is intentionally unreadable */ }
  }
  if (process.env.BOTMUX_LARK_APP_ID === larkAppId) {
    return parseReplyFooterEnv(process.env.BOTMUX_REPLY_FOOTER);
  }
  return {};
}
