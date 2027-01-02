import {publishProviderRoster} from './provider-roster.js';
import { acceptDashboardSettingsRead, beginDashboardSettingsRead, cachedCardBrandLabelEnabled } from './settings-snapshot.js';
import { store } from './store.js';
import type { CliRuntimeConfig as SharedCliRuntimeConfig } from '../../adapters/cli/runtime.js';
import type { FeedbackPolicyLayer } from '../../services/feedback-policy-resolver.js';
import type { ReplyStyleConfig } from '../../im/lark/reply-card-style.js';
import type { AskOptionLayout } from '../../im/lark/ask-option-layout.js';
import type { CodexReasoningEffort } from '../../services/codex-reasoning-effort.js';
import type { CodexServiceTier } from '../../services/codex-service-tier.js';
import type { StreamingCardButtonId } from '../../im/lark/streaming-card-buttons.js';
import type { ReactionEventTriggerConfig } from '../../im/lark/reaction-event.js';
import type { TraexAutoModelConfig } from '../../services/traex-auto-model.js';
import type { TriggerUserAuthCredentialSourceConfig } from '../../services/trigger-user-auth.js';
import type { ScratchCapability } from '../../adapters/backend/scratch-capability.js';
import type { ProviderId } from './providers/types.js';
import { FEEDBACK_CHAT_OVERRIDE_FIELD_KEYS } from './providers/profile.js';
import { mermaidLimitKeys, mermaidLimits } from '../../services/reply-mermaid-settings.js';
import { REPLY_FOOTER_DEFAULTS, REPLY_FOOTER_KEYS } from '../../services/reply-footer.js';
import { DEFAULT_LONG_TASK_REMINDER } from '../../services/long-task-reminder-policy.js';
import { DEFAULT_SESSION_OWNER_REMINDER } from '../../core/session-owner-reminder-config.js';
import { SESSION_TAG_DEFAULT_TIMEOUT_MS } from '../../services/session-tag-contract.js';
import { buildQoderModelChoiceLabels } from '../../services/qoder-model-catalog.js';
import { disambiguateModelLabels } from '../../utils/model-labels.js';
import { linboHybridCloudModel } from '../../linbo-protocol.js';
import {
  allowedQoderPermissionModes,
  type QoderPermissionMode,
} from '../../services/qoder-permission-mode.js';

/** Bot 配置页的分类 tab。放在这个轻量模块里：⌘K 索引（入口包）要按它生成条目，页面本身很重。 */
export type BotDefaultsTab = 'overview' | 'common' | 'memory' | 'oncall' | 'sessions' | 'security' | 'cards' | 'advanced';

export const BOT_DEFAULTS_TABS: readonly BotDefaultsTab[] = [
  'overview',
  'common',
  'memory',
  'oncall',
  'sessions',
  'security',
  'cards',
  'advanced',
];

/**
 * 导航条 role="tablist" 里的纯页内配置分类（顺序即显示顺序）。
 * Oncall 值班是独立工作台入口，不在 tablist 内：它仍保留在 {@link BOT_DEFAULTS_TABS}
 * 中，供路由解析、深链归一化、⌘K 索引与区块登记表使用。旧 memory 分类也只留在这里，
 * 供旧链接归一到高级里的长期记忆折叠区。
 */
export const BOT_DEFAULTS_CONFIG_TABS: readonly BotDefaultsTab[] = [
  'overview',
  'common',
  'sessions',
  'security',
  'cards',
  'advanced',
];

export const BOT_DEFAULTS_TAB_LABEL_KEYS: Readonly<Record<BotDefaultsTab, string>> = {
  overview: 'botDefaults.tabOverview',
  common: 'botDefaults.tabCommon',
  memory: 'botDefaults.tabMemory',
  oncall: 'botDefaults.tabOncall',
  sessions: 'botDefaults.tabSessions',
  security: 'botDefaults.tabSecurity',
  cards: 'botDefaults.tabCards',
  advanced: 'botDefaults.tabAdvanced',
};

export function parseBotDefaultsTab(value: string | null | undefined): BotDefaultsTab | null {
  if (value === 'oncall') return 'oncall';
  return value && (BOT_DEFAULTS_TABS as readonly string[]).includes(value) ? value as BotDefaultsTab : null;
}

/**
 * Bot 配置页各分类网格里的区块，⌘K 按它生成「区块」与「配置项」条目。页面上每个格子挂
 * `id={botDefaultsSectionDomId(id)}`；覆盖测试要求格子与这张表一一对应、页面里每个区块
 * 标题都在表里——新加区块忘了登记会直接红。
 */
export interface BotDefaultsSection {
  id: string;
  tab: BotDefaultsTab;
  titleKey: string;
  /**
   * 只在这个平台的配置页出现的专属区块。缺省是各平台共用的区块（各平台的能力表再按 id 收窄）；
   * 标了平台的区块只对该平台出现，见 providers/profile.ts 的 botProfileSectionSupported。
   */
  provider?: ProviderId;
  /** 和别的区块合放在同一个格子里时，那个格子的 id（落地时先找格子，再按标题找区块）。 */
  tile?: string;
  /** 区块里的配置项标题：⌘K 直达，落地时在区块里按文字定位到那一行。 */
  fieldKeys?: readonly string[];
  /** 已被新模式替代、不再作为可见字段展示的旧深链名称；仍生成原 ⌘K 条目。 */
  legacyFieldKeys?: readonly string[];
  /** 区块的其它叫法（i18n 键），只进 ⌘K 关键词，例如格子的无障碍名称与各分类里的小标题不同时。 */
  aliasKeys?: readonly string[];
}

/** 企业微信专属格子的两类区块：本地核心策略、原生平台设置。 */
export type WecomNativeBlock = 'core' | 'platform';

/** 企业微信专属格子在某个分类里的区块 id（`wecom-<区块>-<分类>`）：登记表和企业微信卡挂格子都按它。 */
export function wecomNativeSectionId(block: WecomNativeBlock, tab: BotDefaultsTab): string {
  return `wecom-${block}-${tab}`;
}

/** 企业微信「对话权限用户可用的命令」的区块 id：它合放在共用的「Slash 命令」格里（登记里的 `tile`）。 */
export const WECOM_TALK_COMMANDS_SECTION_ID = 'wecom-talk-commands';

const FEEDBACK_FIELD_KEYS = [
  'botDefaults.feedbackEnable', 'botDefaults.feedbackAudience', 'botDefaults.feedbackAudience.reviewers',
  'botDefaults.feedbackReasons', 'botDefaults.feedbackComment', 'botDefaults.feedbackCommentRequired', 'botDefaults.feedbackReselect',
];

export const BOT_DEFAULTS_SECTIONS: readonly BotDefaultsSection[] = [
  {
    id: 'agent',
    tab: 'common',
    titleKey: 'botDefaults.sectionAgent',
    fieldKeys: [
      'botDefaults.agentModel', 'botDefaults.agentReasoningEffort', 'botDefaults.agentServiceTier',
      'botDefaults.agentModelBackendVariant', 'botDefaults.agentTurnTimeout', 'botDefaults.minimaxTurnBudget',
      'botDefaults.agentInactivityTimeout',
      'botDefaults.cliConfigDir', 'botDefaults.codexAdoptHistoryDir',
      'botDefaults.skillInjection', 'botDefaults.nativeSubagentTitle', 'botDefaults.runtimeTitle',
      'botDefaults.runtimeId', 'botDefaults.runtimeExecutable', 'botDefaults.runtimePackageName',
      'botDefaults.dshProfileTitle', 'botDefaults.dshRuntimeTitle', 'botDefaults.qoderPermissionModeTitle', 'botDefaults.sectionRiff',
      'botDefaults.riffModel', 'botDefaults.riffReasoningEffort',
      'botDefaults.riffSandboxCluster', 'botDefaults.riffAgent', 'botDefaults.riffJwtEnv',
      'botDefaults.autoModelTitle', 'botDefaults.autoModelPreflightLoadCheck',
      'botDefaults.autoModelOverloadThreshold', 'botDefaults.autoModelPreflightTimeout',
      'botDefaults.autoModelReselectPerTurn',
      'botDefaults.agentCli', 'botDefaults.launcherCompatibility', 'botDefaults.launcherTitle',
      'botDefaults.runtimeDisplayName', 'botDefaults.runtimeLegacyPath',
      'botDefaults.runtimeUpdateProvider', 'botDefaults.nativeSubagentModel', 'botDefaults.nativeSubagentCustomModel',
      'botDefaults.nativeSubagentReasoningEffort', 'botDefaults.nativeSubagentCustomReasoningEffort',
      'botDefaults.riffBaseUrl', 'botDefaults.riffSystemPrompt', 'botDefaults.riffSetupCommands',
      'botDefaults.autoModelTimeout', 'botDefaults.autoModelCooldown', 'botDefaults.autoModelContext',
    ],
  },
  {
    id: 'working-dir', tab: 'common', titleKey: 'botDefaults.sectionWorkingDir',
    fieldKeys: ['botDefaults.groupWorkingDir', 'botDefaults.autoWorktree', 'botDefaults.autoWorktreeNotify', 'botDefaults.autoWorktreeFailClosed', 'botDefaults.topicStartConfirm', 'botDefaults.workingDirField'],
    aliasKeys: ['botDefaults.autoWorktreeFailClosedHelp', 'botDefaults.topicStartConfirmHelp'],
  },
  {
    id: 'oncall-owner-group-follow', tab: 'oncall', titleKey: 'botDefaults.oncallV2FollowSection',
    aliasKeys: ['botDefaults.ownerGroupFollow'],
    fieldKeys: [
      'botDefaults.ownerGroupFollowEnabled', 'botDefaults.ownerGroupFollowExcluded',
      'botDefaults.ownerGroupFollowMaxMembers',
      'botDefaults.ownerGroupFollowScope', 'botDefaults.ownerGroupFollowAll', 'botDefaults.ownerGroupFollowFiltered',
      'botDefaults.ownerGroupFollowPresetDefect', 'botDefaults.ownerGroupFollowPresetAlertDesc',
      'botDefaults.ownerGroupFollowPresetAlert', 'botDefaults.ownerGroupFollowPresetClosed',
      'botDefaults.ownerGroupFollowInclude', 'botDefaults.ownerGroupFollowExclude',
      'botDefaults.ownerGroupFollowAddInclude', 'botDefaults.ownerGroupFollowAddExclude',
      'botDefaults.ownerGroupFollowField', 'botDefaults.ownerGroupFollowOp', 'botDefaults.ownerGroupFollowPattern',
      'botDefaults.ownerGroupFollowName', 'botDefaults.ownerGroupFollowDescription', 'botDefaults.ownerGroupFollowAny',
      'botDefaults.ownerGroupFollowContains', 'botDefaults.ownerGroupFollowStartsWith',
      'botDefaults.ownerGroupFollowEndsWith', 'botDefaults.ownerGroupFollowRegex',
      'botDefaults.ownerGroupFollowCase', 'botDefaults.ownerGroupFollowRemoveRule',
      'botDefaults.ownerGroupFollowTester', 'botDefaults.ownerGroupFollowTestName', 'botDefaults.ownerGroupFollowTestDescription',
    ],
  },
  {
    id: 'oncall-auto-start', tab: 'oncall', titleKey: 'botDefaults.oncallV2AutoStartSection',
    aliasKeys: ['botDefaults.sectionAutoStart'],
    fieldKeys: [
      'botDefaults.autoStartJoin', 'botDefaults.groupJoinStatusCard', 'botDefaults.groupJoinStatusCardBody',
      'botDefaults.autoStartJoinPrompt',
      'botDefaults.autoStartJoinSeed', 'botDefaults.autoStartTopic', 'botDefaults.autoInviteOwnerOnGroupAdd',
      'botDefaults.groupJoinCommand', 'botDefaults.groupJoinCommandField', 'botDefaults.autoStartExcludedChats',
      'botDefaults.autoStartJoinPromptSave', 'botDefaults.autoStartJoinSeedSave',
      'botDefaults.groupJoinCommandSave',
    ],
  },
  { id: 'oncall-traces', tab: 'oncall', titleKey: 'oncallBoard.traces', fieldKeys: [
    'ocTrace.record', 'botDefaults.oncallTraceDirField', 'ocTrace.scope', 'ocTrace.groupRegex',
    'ocTrace.includePrivate', 'botDefaults.oncallTraceBytedcli',
  ] },
  { id: 'oncall-feedback', tab: 'oncall', titleKey: 'botDefaults.oncallFeedbackTitle', fieldKeys: FEEDBACK_FIELD_KEYS },
  { id: 'oncall-self-improve', tab: 'oncall', titleKey: 'botDefaults.oncallV2Daily', fieldKeys: [
    'botDefaults.oncallImproveEnabled', 'botDefaults.oncallV2Time', 'botDefaults.oncallImproveTimezone',
    'botDefaults.oncallV2Scope', 'botDefaults.oncallV2Targets', 'botDefaults.oncallV2SkillName',
    'botDefaults.oncallImproveAnalyzer', 'botDefaults.oncallImproveEndpoint', 'botDefaults.oncallImproveModel', 'botDefaults.oncallImproveKeyEnv',
    'botDefaults.oncallV2WikiInbox',
  ], aliasKeys: ['botDefaults.oncallV2Frequency', 'botDefaults.oncallV2ReviewPrompt', 'botDefaults.oncallImproveCurrentBotCli'] },
  { id: 'role', tab: 'common', titleKey: 'botDefaults.sectionRole', fieldKeys: ['botDefaults.profileRoles', 'roles.injectModeLabel'] },
  {
    id: 'session-mode',
    tab: 'sessions',
    titleKey: 'botDefaults.sectionSessionMode',
    fieldKeys: [
      'botDefaults.groupP2p', 'botDefaults.groupRegular', 'botDefaults.groupMention', 'botDefaults.sgTag',
      'botDefaults.docSubscribeMode', 'botDefaults.docCommentDefaultChat', 'botDefaults.chatManagerTitle', 'botDefaults.chatManagerSharedTopicTitle', 'botDefaults.sgTagAuthPasteLabel',
      'botDefaults.sgTagName', 'botDefaults.sgClosedTagName', 'botDefaults.piDmResetToggle',
    ],
  },
  // 管家：和「群负责人」同属「谁来接待 / 跟进」一类开关，紧挨着会话模式那一格放。
  {
    id: 'steward',
    tab: 'sessions',
    titleKey: 'botDefaults.sectionSteward',
    fieldKeys: [
      'botDefaults.stewardEnabled', 'botDefaults.stewardChat', 'botDefaults.stewardDispatchChat', 'botDefaults.stewardWorker',
      'botDefaults.stewardDecisionCards', 'botDefaults.stewardTaskBoardCard',
      'botDefaults.boardCardSettings', 'botDefaults.boardCardLayout', 'botDefaults.boardCardGroupBy', 'botDefaults.boardCardColumns', 'botDefaults.boardCardCollapsed', 'botDefaults.boardCardSort',
      'botDefaults.boardCardThreadJump', 'botDefaults.boardCardStats', 'botDefaults.boardCardAll',
      'botDefaults.boardCard.headerTip', 'botDefaults.boardCard.footerTip',
      'botDefaults.stewardAutoJoin', 'botDefaults.stewardAutoJoinSolo', 'botDefaults.stewardCloseHints',
      'botDefaults.stewardTaskHints', 'botDefaults.stewardBoardSyncHook', 'botDefaults.stewardOwnerSendSignature', 'botDefaults.stewardGuide', 'botDefaults.stewardVars', 'botDefaults.stewardEffective',
    ],
  },
  {
    id: 'task-routing',
    tab: 'sessions',
    titleKey: 'botDefaults.sectionTaskRouting',
    fieldKeys: [
      'botDefaults.taskRoutingEnabled',
      'botDefaults.taskRoutingCostTier',
      'botDefaults.taskRoutingStrengths',
      'botDefaults.taskRoutingLimitations',
    ],
  },
  {
    id: 'super-agent',
    tab: 'sessions',
    tile: 'session-mode',
    titleKey: 'botDefaults.conversationArchTitle',
    fieldKeys: [
      'botDefaults.superAgentRouterSessionMode',
      'botDefaults.superAgentRouterHomeChat',
      'botDefaults.superAgentGlobalScope',
      'botDefaults.superAgentIncludeDm',
      'botDefaults.superAgentDefaultWorkerChat',
      'botDefaults.superAgentDefaultWorkerApp',
      'botDefaults.superAgentGlobalChats',
      'botDefaults.superAgentExcludedChats',
      'botDefaults.superAgentFinalOnlyChats',
      'botDefaults.superAgentMaxInline',
      'botDefaults.superAgentMaxHandbacks',
      'botDefaults.superAgentStickyMs',
      'botDefaults.superAgentRouterPromptMode',
      'botDefaults.superAgentRouterPrompt',
    ],
  },
  {
    id: 'substitute',
    tab: 'sessions',
    titleKey: 'botDefaults.sectionSubstitute',
    fieldKeys: [
      'botDefaults.substituteEnabled', 'botDefaults.substituteTargets', 'botDefaults.substituteChats',
      'botDefaults.substituteExcludedChats', 'botDefaults.substituteReplyMode', 'botDefaults.substituteDisclosure',
      'botDefaults.substituteControlCard',
      'botDefaults.substituteKeywords', 'botDefaults.substituteIgnoreMutual', 'botDefaults.substituteIgnoredSenders',
      'botDefaults.substituteTopicSessions', 'botDefaults.codexAppSubstituteSteer', 'botDefaults.codexAppMixedSubstituteSteer',
      'botDefaults.codexAppPublicConversation', 'botDefaults.substituteIntentPlugin',
    ],
    legacyFieldKeys: [
      'botDefaults.substituteReplyAsOwner', 'botDefaults.substituteReadOnlyTools', 'botDefaults.substituteOwnerSendSignature',
    ],
  },
  {
    id: 'substitute-routes',
    tab: 'sessions',
    titleKey: 'substituteRoutes.title',
  },
  {
    id: 'command-trigger',
    tab: 'sessions',
    titleKey: 'botDefaults.sectionCommandTrigger',
    fieldKeys: [
      'botDefaults.commandTriggerEnabled', 'botDefaults.commandTriggerCommands', 'botDefaults.commandTriggerScope',
      'botDefaults.commandTriggerChats', 'botDefaults.commandTriggerExcludedChats',
    ],
  },
  { id: 'cross-bot', tab: 'sessions', titleKey: 'botDefaults.sectionCrossBot', fieldKeys: ['botDefaults.botToBotSameDir', 'botDefaults.botToBotSerialInput', 'botDefaults.botLoopBreaker', 'botDefaults.botLoopBreakerLimit'] },
  { id: 'session-cap', tab: 'sessions', titleKey: 'botDefaults.sectionSessionCap', fieldKeys: ['botDefaults.maxLiveWorkers', 'botDefaults.idleSuspendMinutes'] },
  { id: 'execution-concurrency', tab: 'sessions', titleKey: 'botDefaults.sectionExecutionConcurrency', fieldKeys: [
    'executionConcurrency.enabled', 'executionConcurrency.defaultPerInitiator', 'executionConcurrency.totalPerBot',
    'executionConcurrency.perInitiator', 'executionConcurrency.maxQueuedSessions', 'executionConcurrency.maxWaitMs',
    'executionConcurrency.maxInputsPerSession', 'executionConcurrency.maxInputBytes', 'executionConcurrency.exemptScheduledPerCreator',
    'executionConcurrency.queueStrategy', 'executionConcurrency.warmContinuationWindowMs',
    'executionConcurrency.releaseOnDeliveredFinal', 'executionConcurrency.staleExecutionRelease',
    'executionConcurrency.maxColdStartsPerDrain', 'executionConcurrency.coldStartSpacingMs',
    'executionConcurrency.postTerminalIdleGraceMs', 'executionConcurrency.postTerminalStaleMs',
    'executionConcurrency.idleUnsettledStaleMs', 'executionConcurrency.reservedStaleMs',
    'executionConcurrency.usageLimitReleaseMs', 'executionConcurrency.reconciliationStaleMs', 'executionConcurrency.executionStaleMs',
  ] },
  // codex / codex-app（或留有显式覆盖的 Bot）才渲染，见 codexArchiveSectionVisible；覆盖全局 sessionCleanup.archiveCodex。
  { id: 'codex-archive', tab: 'sessions', titleKey: 'botDefaults.sectionCodexArchive', fieldKeys: ['botDefaults.archiveCodexLabel'] },
  { id: 'prompt-cache', tab: 'sessions', titleKey: 'botDefaults.sectionPromptCache', fieldKeys: [
      'promptCache.ttl', 'promptCache.keepalive', 'promptCache.idleMinutes', 'promptCache.maxPings',
      'promptCache.activeHours', 'promptCache.minContextTokens',
    ] },
  { id: 'provider-recovery', tab: 'sessions', titleKey: 'botDefaults.sectionProviderRecovery', fieldKeys: [
      'providerRecovery.enabled', 'providerRecovery.maxWaitMinutes',
    ] },
  { id: 'startup-commands', tab: 'sessions', titleKey: 'botDefaults.sectionStartupCommands' },
  { id: 'summary-trigger', tab: 'sessions', titleKey: 'botDefaults.sectionSummaryTrigger', fieldKeys: [
      'botDefaults.summaryMemory', 'botDefaults.summaryLimit', 'botDefaults.summarySinceHours', 'botDefaults.summaryMemoryPath',
    ] },
  { id: 'guest-tool-policy', tab: 'security', titleKey: 'botDefaults.guestToolPolicy' },
  { id: 'sandbox', tab: 'security', titleKey: 'botDefaults.sectionSandbox' },
  { id: 'network-policy', tab: 'security', titleKey: 'botDefaults.networkPolicy', tile: 'sandbox' },
  { id: 'codex-auth', tab: 'security', titleKey: 'botDefaults.sectionCodexAuth', fieldKeys: ['botDefaults.codexAuthSyncLabel'] },
  { id: 'sandbox-paths', tab: 'security', titleKey: 'botDefaults.sectionSandboxPaths' },
  { id: 'trigger-user-auth', tab: 'security', titleKey: 'botDefaults.sectionTriggerUserAuth', fieldKeys: [
    'botDefaults.cliIdentityMode',
    'botDefaults.cliIdentityMode.machine',
    'botDefaults.cliIdentityMode.actor',
    'botDefaults.cliIdentityMode.mixed',
    'botDefaults.bytedcliPolicyTitle',
    'botDefaults.bytedcliPolicySearch',
    'botDefaults.triggerUserAuthSource',
    'botDefaults.triggerUserAuthSourceDefault',
    'botDefaults.triggerUserAuthDelegateOnMention',
    'botDefaults.triggerUserAuthAllowSpeakerSwitch',
    'botDefaults.triggerUserAuthAllowTalkPrincipal',
    'botDefaults.triggerUserAuthAllowBotActorOwner',
    'botDefaults.triggerUserAuthGitCommitIdentity',
    'botDefaults.larkBotDocumentDeliveryToggle',
  ], legacyFieldKeys: [
    // Keep legacy field links pointing at this section.
    'botDefaults.triggerUserAuthToggle',
    'botDefaults.bytecloudExecution',
  ] },
  { id: 'lark-tool-binding', tab: 'security', titleKey: 'botDefaults.sectionLarkToolBinding', fieldKeys: ['botDefaults.larkToolBindingToggle', 'botDefaults.larkUserOwnerFallbackToggle', 'botDefaults.sessionKeyProofToggle'] },
  {
    id: 'doc-comment-edit',
    tab: 'security',
    titleKey: 'botDefaults.sectionDocCommentEdit',
    fieldKeys: [
      'botDefaults.docCommentEditPolicy',
      'botDefaults.docCommentEditPolicy.owner',
      'botDefaults.docCommentEditPolicy.allowedUsers',
      'botDefaults.docCommentEditPolicy.docEditors',
      'botDefaults.docCommentEditPolicy.always',
      'botDefaults.docCommentNotifyOwnerToggle',
    ],
  },
  { id: 'approval-compat', tab: 'security', titleKey: 'botDefaults.sectionApprovalCompat', fieldKeys: ['botDefaults.autoAvoidApprovalToggle'] },
  {
    id: 'grant',
    tab: 'security',
    titleKey: 'botDefaults.sectionGrant',
    fieldKeys: [
      'botDefaults.p2pOpen', 'botDefaults.allowArbitraryMention', 'botDefaults.scheduleCreateByTalkers', 'botDefaults.workflowAutoApproveHumanGates',
      'botDefaults.autoApprovePermissionRequests', 'botDefaults.restrictGrant', 'botDefaults.autoGrantCard',
      'botDefaults.grantRequestToOwnerDm', 'botDefaults.p2pDeniedReply', 'botDefaults.trustSameOwnerBots', 'botDefaults.grantDelegateBots',
      'botDefaults.grantDurationDefault', 'botDefaults.quotaDefault',
    ],
  },
  {
    id: 'group-chat-policy',
    tab: 'security',
    titleKey: 'botDefaults.sectionGroupChatPolicy',
    fieldKeys: [
      'botDefaults.groupChatPolicyHumans',
      'botDefaults.groupChatPolicyBots',
      'botDefaults.groupChatPolicyBotRounds',
      'botDefaults.groupChatPolicyMaxRounds',
    ],
  },
  {
    id: 'native-owner-send',
    tab: 'security',
    titleKey: 'botDefaults.sectionNativeOwnerSend',
    fieldKeys: ['botDefaults.nativeOwnerSendToggle'],
  },
  { id: 'blocked-users', tab: 'security', titleKey: 'blocked.sectionTitle' },
  {
    id: 'slash-commands',
    tab: 'security',
    titleKey: 'botDefaults.sectionSlashCommands',
    fieldKeys: ['botDefaults.nativeSlashTitle', 'botDefaults.canTalkDaemon', 'botDefaults.customPassthrough', 'botDefaults.disabledPassthrough', 'botDefaults.bareRenamePassthrough'],
  },
  {
    id: 'card-behavior',
    tab: 'cards',
    titleKey: 'botDefaults.sectionCard',
    fieldKeys: [
      'botDefaults.replyCardMermaidTitle', 'botDefaults.mermaidCount', 'botDefaults.mermaidSeconds', 'botDefaults.mermaidHours', 'botDefaults.mermaidWidth',
      'botDefaults.replyCardMode', 'botDefaults.autoStreaming', 'botDefaults.goalStatusCard', 'botDefaults.followUpReply', 'botDefaults.foldBackgroundUpdates', 'botDefaults.pinStreamingCard',
      'botDefaults.privateCard', 'botDefaults.writableLink', 'botDefaults.sessionHistoryLink', 'botDefaults.footerTiming', 'botDefaults.replyFooterCompact',
      'botDefaults.usageDisplay', 'botDefaults.showUsageQuota', 'botDefaults.costDisplay', 'botDefaults.silentTurnReactions', 'botDefaults.receivedReactionEmoji', 'botDefaults.doneReactionEmoji', 'botDefaults.reactionEventTrigger', 'botDefaults.reactionEventTriggerEmojis', 'botDefaults.silentTurnReceipt', 'botDefaults.silentTurnRecheck', 'botDefaults.suppressResumeSuccessNotice', 'botDefaults.hideClosedCardWorkingDir', 'botDefaults.hideClosedCardResumeCommand', 'botDefaults.adaptiveReplies', 'botDefaults.replyCardActions', 'botDefaults.replyCardNextStep',
      'botDefaults.replyCardRecap', 'botDefaults.taskProgressInCard', 'botDefaults.taskProgressMinSteps',
      'botDefaults.cotEnabled', 'botDefaults.cotShowThinking', 'botDefaults.replyCardTools', 'botDefaults.replyCardShowTools',
      'botDefaults.replyFooterEnabled', 'botDefaults.replyFooterBrand', 'botDefaults.replyFooterConsole', 'botDefaults.replyFooterModel', 'botDefaults.replyFooterEffortSource',
      'botDefaults.replyFooterUsage', 'botDefaults.replyFooterTokens', 'botDefaults.replyFooterQuotaRemaining', 'botDefaults.replyFooterQuotaReset', 'botDefaults.replyFooterCost',
      'botDefaults.turnCostMode', 'botDefaults.turnCurrency', 'botDefaults.turnSession',
      'botDefaults.replyFooterTemplate', 'botDefaults.replyFooterRecipients', 'botDefaults.replyFooterSession', 'botDefaults.replyFooterContextSharing', 'botDefaults.replyFooterVoice',
      'botDefaults.streamingButton.output', 'botDefaults.streamingButton.terminal',
      'botDefaults.streamingButton.writeLink', 'botDefaults.streamingButton.compact',
      'botDefaults.streamingButton.stop', 'botDefaults.streamingButton.close',
      'botDefaults.streamingButton.substitute',
      'botDefaults.streamingCardFoldedLayout',
      'botDefaults.claudeEffortApplyNow', 'botDefaults.claudeAdvisorButton',
      'botDefaults.streamingCardAutoTitle',
      'botDefaults.streamingCardSharedTopicAiTitle',
      'quietPreset.title', 'quietPreset.switch',
    ],
  },
  { id: 'feedback', tab: 'cards', titleKey: 'botDefaults.sectionFeedback',
    fieldKeys: [...FEEDBACK_FIELD_KEYS, ...FEEDBACK_CHAT_OVERRIDE_FIELD_KEYS] },
  {
    id: 'reply-style',
    tab: 'cards',
    titleKey: 'botDefaults.sectionReplyStyle',
    fieldKeys: [
      'botDefaults.replyStyleTheme', 'botDefaults.replyStyleLayouts', 'botDefaults.replyStyleLayoutShell',
      'botDefaults.replyStyleRecipes', 'botDefaults.replyStyleRecipePrompt',
      'botDefaults.replyStyleColor', 'botDefaults.replyStyleTag', 'botDefaults.replyStyleCustomTag',
    ],
  },
  { id: 'local-address', tab: 'cards', titleKey: 'botDefaults.sectionLocalAddress', fieldKeys: ['botDefaults.hideLocalAddresses'] },
  { id: 'ask-option-layout', tab: 'cards', titleKey: 'botDefaults.sectionAskOptionLayout' },
  { id: 'brand', tab: 'cards', titleKey: 'botDefaults.sectionBrand', fieldKeys: ['botDefaults.brandLabel'] },
  { id: 'oncall', tab: 'cards', titleKey: 'botDefaults.sectionOncall' },
  { id: 'workspace-agents', tab: 'advanced', titleKey: 'workspaceAgents.title', aliasKeys: ['workspaceAgents.open'] },
  { id: 'backend', tab: 'advanced', titleKey: 'botDefaults.sectionBackend', fieldKeys: ['botDefaults.backendLabel', 'botDefaults.hcHerdrTabs'] },
  {
    id: 'herdr',
    tab: 'advanced',
    titleKey: 'botDefaults.sectionHerdr',
    fieldKeys: [
      'botDefaults.herdrWorkspace', 'botDefaults.herdrTab', 'botDefaults.herdrSessionName',
      'botDefaults.herdrPlacement', 'botDefaults.herdrSplitDirection', 'botDefaults.herdrChatTypes',
      'botDefaults.herdrChatTypeGroup', 'botDefaults.herdrChatTypeP2p',
    ],
  },
  {
    id: 'codex-app-display',
    tab: 'advanced',
    titleKey: 'botDefaults.sectionCodexAppDisplay',
    fieldKeys: ['botDefaults.codexAppCleanInput', 'botDefaults.codexBrowser', 'botDefaults.codexBrowserAutoApproveOrigins', 'botDefaults.noProgressNotify', 'botDefaults.noProgressNotifyTimeoutLabel'],
  },
  {
    id: 'codex-runtime',
    tab: 'advanced',
    titleKey: 'botDefaults.sectionCodexRuntime',
    tile: 'codex-app-display',
    fieldKeys: ['botDefaults.cliProgressNotify'],
  },
  { id: 'prompt-injection', tab: 'advanced', titleKey: 'botDefaults.promptInjection', fieldKeys: ['botDefaults.promptInjectionToggle'] },
  { id: 'reply-delivery', tab: 'advanced', titleKey: 'botDefaults.replyDelivery', tile: 'prompt-injection', fieldKeys: ['botDefaults.replyDeliveryTranscript', 'botDefaults.topicUnavailablePolicy'] },
  { id: 'bot-memory', tab: 'advanced', titleKey: 'botMemory.title', aliasKeys: ['botDefaults.tabMemory', 'botMemory.alias'] },
  {
    id: 'compiled-wiki',
    tab: 'advanced',
    titleKey: 'botDefaults.compiledWikiOverride',
    aliasKeys: ['botDefaults.compiledWiki'],
    fieldKeys: ['botDefaults.compiledWikiRoot', 'botDefaults.compiledWikiMaxLines', 'botDefaults.compiledWikiMaxBytes'],
  },
  {
    id: 'advanced-traces',
    tab: 'advanced',
    titleKey: 'botDefaults.executionTraces',
    aliasKeys: ['oncallBoard.traces'],
    fieldKeys: [
      'ocTrace.record', 'botDefaults.oncallTraceDirField', 'ocTrace.scope', 'ocTrace.groupRegex',
      'ocTrace.includePrivate', 'botDefaults.oncallTraceBytedcli',
    ],
  },
  { id: 'sender-tag', tab: 'advanced', titleKey: 'botDefaults.senderTag', fieldKeys: ['botDefaults.senderTagInject', 'botDefaults.senderTagHideEmail'] },
  {
    id: 'quota-fallback',
    tab: 'advanced',
    titleKey: 'botDefaults.quotaFallbackTitle',
    fieldKeys: [
      'botDefaults.quotaFallbackEnabled', 'botDefaults.quotaFallbackTarget', 'botDefaults.quotaFallbackMessage',
      'botDefaults.quotaFallbackKindUsage', 'botDefaults.quotaFallbackKindRate',
    ],
  },
  {
    id: 'quota-fallback-chain',
    tab: 'advanced',
    titleKey: 'botDefaults.quotaFallbackChainTitle',
    tile: 'quota-fallback',
    fieldKeys: [
      'botDefaults.quotaFallbackChainEnabled', 'botDefaults.quotaFallbackChainSteps',
      'botDefaults.quotaFallbackChainNotice',
      'botDefaults.quotaFallbackKindRefusal',
    ],
  },
  {
    id: 'runtime-env',
    tab: 'advanced',
    titleKey: 'botDefaults.sectionRuntimeEnv',
    fieldKeys: ['botDefaults.sectionLaunchShell', 'sessionEnv.sectionTitle', 'sessionEnv.inheritLabel', 'sessionEnv.tmuxTitle'],
  },
  { id: 'owner-reminder', tab: 'advanced', titleKey: 'botDefaults.ownerReminderTitle', fieldKeys: ['botDefaults.ownerReminderEnabled', 'botDefaults.ownerReminderText', 'botDefaults.ownerReminderInterval', 'botDefaults.ownerReminderQuietHours', 'botDefaults.ownerReminderQuietHoursStart', 'botDefaults.ownerReminderQuietHoursEnd'] },
  { id: 'long-task-reminder', tab: 'cards', titleKey: 'botDefaults.longTaskReminderTitle', fieldKeys: ['botDefaults.longTaskReminderEnabled', 'botDefaults.longTaskReminderThreshold', 'botDefaults.longTaskReminderInterval'] },
  { id: 'session-tag', tab: 'cards', titleKey: 'botDefaults.sessionTagTitle', fieldKeys: ['botDefaults.sessionTagEnabled', 'botDefaults.sessionTagOptionsCommand', 'botDefaults.sessionTagSubmitCommand', 'botDefaults.sessionTagTimeout', 'botDefaults.sessionTagRelatedTopics'] },

  // 企业微信专属格子（只在企业微信配置页出现），名字与飞书对应的那一格一致：会话页「/summary 总结范围」、
  // 安全页「授权与额度」、高级页「额度耗尽交接」，另有卡片页的可操作终端开关（飞书把它放在共用的「卡片」格里，
  // 企业微信的值存在连接配置里而不是 bots.json，所以单独一格）。对话权限用户可用的命令不单占一格，合放在
  // 共用的「Slash 命令」格里（WECOM_TALK_COMMANDS_SECTION_ID）。
  {
    id: 'wecom-platform-sessions',
    tab: 'sessions',
    provider: 'wecom',
    titleKey: 'botDefaults.wecom.platform.sessionsTitle',
    aliasKeys: ['botDefaults.wecom.platform.aria'],
    fieldKeys: [
      'botDefaults.wecom.platform.summaryLimit', 'botDefaults.wecom.platform.summarySinceHours',
      'botDefaults.wecom.platform.summaryMemory', 'botDefaults.wecom.platform.summaryMemoryPath',
    ],
  },
  {
    id: 'wecom-core-security',
    tab: 'security',
    provider: 'wecom',
    titleKey: 'botDefaults.wecom.core.securityTitle',
    aliasKeys: ['botDefaults.wecom.core.aria'],
    fieldKeys: [
      'botDefaults.wecom.core.p2pOpen', 'botDefaults.wecom.core.autoGrantRequestCards',
      'botDefaults.wecom.core.grantRequestToOwnerDm', 'botDefaults.wecom.core.grantDefaultDuration',
      'botDefaults.wecom.core.messageQuotaDefaultLimit', 'botDefaults.wecom.core.trustSameOwnerBots',
      'botDefaults.wecom.core.botToBotSameDir', 'botDefaults.wecom.core.botToBotMention',
    ],
  },
  {
    id: WECOM_TALK_COMMANDS_SECTION_ID,
    tab: 'security',
    provider: 'wecom',
    titleKey: 'botDefaults.wecom.core.canTalkDaemonCommands',
    aliasKeys: ['botDefaults.wecom.core.aria'],
    tile: 'slash-commands',
  },
  {
    id: 'wecom-core-cards',
    tab: 'cards',
    provider: 'wecom',
    titleKey: 'botDefaults.wecom.core.cardsTitle',
    aliasKeys: ['botDefaults.wecom.core.aria'],
    fieldKeys: ['botDefaults.wecom.core.writableTerminalLink'],
  },
  {
    id: 'wecom-core-advanced',
    tab: 'advanced',
    provider: 'wecom',
    titleKey: 'botDefaults.wecom.core.advancedTitle',
    aliasKeys: ['botDefaults.wecom.core.aria'],
    fieldKeys: [
      'botDefaults.wecom.core.quotaFallback', 'botDefaults.wecom.core.quotaFallbackPeer',
      'botDefaults.wecom.core.quotaKinds', 'botDefaults.wecom.core.quotaKindUsage',
      'botDefaults.wecom.core.quotaKindRate', 'botDefaults.wecom.core.quotaFallbackMessage',
    ],
  },
];

export function botDefaultsSectionDomId(id: string): string {
  return `bd-section-${id}`;
}

export function findBotDefaultsSection(id: string | null | undefined): BotDefaultsSection | null {
  return (id && BOT_DEFAULTS_SECTIONS.find(section => section.id === id)) || null;
}

/**
 * 「自动跟群」「进群 / 话题自动开启」两组控件在 Oncall 工作台重构后登记到了 Oncall 专属
 * 区块（仅国内飞书 + 启用工作目录的 Bot 显示该 Tab）。但国际版 Lark（brand='lark'）/
 * apiOnly 形态下 Oncall Tab 被过滤，同一组控件仍由 WorkingDirSection 的非 flat 分支渲染在
 * Common 的 Working Directory 格子里。深链解析与落点查找用这组 id / 字段键把这些迁移项
 * 分流回 working-dir；企微的能力表 `autoStart:false`，控件本就不渲染，不做回退。
 */
export const ONCALL_AUTOMATION_SECTION_IDS = ['oncall-owner-group-follow', 'oncall-auto-start'] as const;

const ONCALL_AUTOMATION_FIELD_KEYS: ReadonlySet<string> = new Set(
  BOT_DEFAULTS_SECTIONS
    .filter(section => (ONCALL_AUTOMATION_SECTION_IDS as readonly string[]).includes(section.id))
    .flatMap(section => [...(section.fieldKeys ?? []), ...(section.aliasKeys ?? [])]),
);

export function isOncallAutomationField(key: string | null | undefined): boolean {
  return Boolean(key && ONCALL_AUTOMATION_FIELD_KEYS.has(key));
}

/** 不支持 Oncall 工作台的形态下，迁移区块的旧宿主区块 id。 */
export const ONCALL_AUTOMATION_FALLBACK_SECTION_ID = 'working-dir';

/**
 * 字段从旧区块移到新宿主区块后的显式旧深链迁移（书签 / 旧卡片）：
 * `section=<旧区块>&field=<已迁移字段>` 直接改投新区块，避免落到已不含该字段的区块且无法高亮。
 * `field` 用于把 help 别名键归一到可高亮的规范字段键（解析器只登记 fieldKeys）。
 */
export const LEGACY_FIELD_SECTION_REDIRECTS: Readonly<Record<string, Readonly<Record<string, { section: string; field?: string }>>>> = {
  'oncall-auto-start': {
    'botDefaults.topicStartConfirm': { section: 'working-dir' },
    'botDefaults.topicStartConfirmHelp': { section: 'working-dir', field: 'botDefaults.topicStartConfirm' },
  },
};

/**
 * `#/bot-defaults?bot=<appId>&tab=<分类>&section=<区块>&field=<配置项>` 深链；都不给就是 Bot 配置页本身。
 * 给了区块就不必再给分类，页面按区块所在的分类切过去。
 */
/** 为什么这个 Bot 的会话不会做 Codex 原生归档（与 daemon 侧 ownedLocalCodex 的 Bot 级条件对齐）；
 *  null = 会按本设置归档。只用于提示，不拦保存：显式值仍作用于切换前启动、尚未关闭的旧会话。 */
export type CodexArchiveInapplicable = 'not-codex' | 'wrapper' | 'scratch' | 'backend';

export function codexArchiveInapplicableReason(
  bot: Pick<BotDefaultsRow, 'cliId' | 'wrapperCli' | 'effectiveSandboxMode' | 'sandboxMode' | 'sandbox' | 'backendType' | 'defaultBackendType'>,
): CodexArchiveInapplicable | null {
  if (bot.cliId !== 'codex' && bot.cliId !== 'codex-app') return 'not-codex';
  if (bot.wrapperCli) return 'wrapper';
  if ((bot.effectiveSandboxMode ?? bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off')) === 'scratch') return 'scratch';
  const backend = bot.backendType || bot.defaultBackendType;
  if (backend && backend !== 'tmux' && backend !== 'hc') return 'backend';
  return null;
}

/** Codex Bot 总是显示；其它 CLI 只在还留着显式覆盖时显示，保证残留值看得见、清得掉。 */
export function codexArchiveSectionVisible(bot: Pick<BotDefaultsRow, 'cliId' | 'archiveCodex'>): boolean {
  return bot.cliId === 'codex' || bot.cliId === 'codex-app' || typeof bot.archiveCodex === 'boolean';
}

export function botDefaultsHref(
  target: { provider?: ProviderId; bot?: string; tab?: BotDefaultsTab; section?: string; field?: string } = {},
): string {
  const params = new URLSearchParams();
  // `provider=wecom`：落到企业微信机器人上（不带 bot 时由配置页选，见 wecomLinkSelection）。
  if (target.provider) params.set('provider', target.provider);
  if (target.bot) params.set('bot', target.bot);
  if (target.tab) params.set('tab', target.tab);
  if (target.section) params.set('section', target.section);
  if (target.field) params.set('field', target.field);
  const query = params.toString();
  return `#/bot-defaults${query ? `?${query}` : ''}`;
}

export type CliOption = {
  id: string;
  label: string;
  gateway?: 'ttadk';
  acceptsModel?: boolean;
  available?: boolean;
  availabilityStatus?: import('../../setup/cli-availability.js').CliAvailabilityStatus;
  command?: string;
  wrapperCli?: string;
  /** Launch commands and short aliases from the CLI registry, used only for search. */
  searchTerms?: readonly string[];
  availabilityReason?: string;
  cliLaunchMode?: 'forge-traex';
  /** 静态模型候选（后端精选列表；不支持模型的 CLI 为 []）。live 探测结果走 /api/cli-options/models。 */
  modelChoices?: readonly string[];
};

export type CliOptionsState = {
  options: CliOption[];
  ttadkModelDefault: string;
  ttadkModelSuggestions: string[];
};

/** Empty alias lists still fall back to the launch command exposed by older servers. */
export function cliSearchTerms(option: Pick<CliOption, 'command' | 'searchTerms'>): readonly string[] {
  if (option.searchTerms?.length) return option.searchTerms;
  return option.command ? [option.command] : [];
}

export type ModelCapabilities = {
  slug: string;
  displayName?: string;
  aliases?: string[];
  nameAliasesComplete?: boolean;
  serviceTiers: string[];
  reasoningEfforts?: string[];
  contextWindow?: number;
  contextVariants?: Array<{ id: 'standard' | 'max'; contextWindow: number; reasoningEfforts?: string[] }>;
};

/** Keep the browser payload contract tied to the daemon's canonical schema. */
export type CliRuntimeConfig = SharedCliRuntimeConfig;
export type CliRuntimeUpdateProvider = NonNullable<SharedCliRuntimeConfig['update']>['provider'];

/** Browser contract: configured dimensions are custom; absence means pass-through. */
export type NativeSubagentRuntimePolicy = {
  model?: { mode: 'custom'; value: string };
  reasoningEffort?: { mode: 'custom'; value: CodexReasoningEffort };
};

export type BotSubstituteTarget = {
  appId?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
  email?: string;
  name?: string;
  avatarUrl?: string;
};

export type BotSubstituteMode = {
  ignoreMentionsBetweenTargets?: boolean;
  ignoredSenderOpenIds?: string[];
  enabled: boolean;
  targets: BotSubstituteTarget[];
  keywords?: string[];
  disclosure: 'prefix' | 'none';
  chats?: string[];
  excludedChats?: string[];
  replyMode?: 'thread' | 'quote';
  disableControlCard?: boolean;
  replyAsOwner?: boolean;
  readOnlyTools?: boolean;
  ownerSendSignature?: string;
};

export type BotDefaultsRow = Partial<import('../../services/reply-mermaid-settings.js').MermaidSettings> & {
  provider?: ProviderId;
  providerBotId?: string;
  ownerReminderStates?:readonly string[];
  providerSessionMode?:{p2pMode:'chat';regularGroupReplyMode:'user'|'chat';regularGroupMentionMode:'never'};
  envRevision?: string;
  larkAppId: string;
  botName?: string;
  cliId?: string;
  /** Local/core-only bots have no Feishu transport. */
  apiOnly?: boolean;
  /** 租户品牌，决定飞书后台深链的 host（feishu.cn vs larksuite.com）。
   *  缺省（旧 payload / 未注册）→ larkConsoleUrl 内 normalizeBrand 兜底 feishu。 */
  brand?: string;
  /** Hosted rows expose the local recovery action; no credentialRef or platform credential is sent. */
  transportMode?: 'direct' | 'hosted';
  revertDirectPending?: boolean;
  /** Absent/null is the built-in runtime. Older dashboard payloads omit it. */
  cliRuntime?: CliRuntimeConfig | null;
  /** Legacy path-only executable override, returned only by private Bot Defaults APIs. */
  cliPathOverride?: string | null;
  wrapperCli?: string | null;
  localLauncherConfigSupported?: boolean;
  antigravityTransport?: 'terminal' | 'acp';
  doubaoTransport?: 'terminal' | 'acp';
  cliLaunchMode?: 'forge-traex' | null;
  model?: string;
  traexAutoModel?: TraexAutoModelConfig;
  codexRpcInput?: boolean | null;
  codexRpcInputDefault?: boolean;
  codexRpcInputEffective?: boolean;
  traexAutoModelBlockedReason?: 'rpc_input' | null;
  modelBackendVariant?: 'standard' | 'max' | null;
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  codexProfile?: string | null;
  serviceTier?: CodexServiceTier;
  nativeSubagentRuntime?: NativeSubagentRuntimePolicy;
  /** dsh runner turn timeout (ms); rendered as a dsh-only field. */
  turnTimeoutMs?: number;
  /** Opt-in quiet-time inactivity watchdog (ms) for CLIs without a native turn timeout. */
  turnInactivityTimeoutMs?: number;
  /** dsh runtime variant: 'official' (JSON-RPC runner) or 'tui' (dsh-tui PTY). */
  dshRuntime?: 'official' | 'tui' | null;
  /** dsh profile name; rendered as a dsh-only field. */
  dshProfile?: string | null;
  /** Qoder CLI startup permission mode; rendered for qodercli only. */
  qoderPermissionMode?: QoderPermissionMode | null;
  /** When true, CLI approval/sandbox bypass flags (and Qoder 'yolo') are forbidden. */
  disableCliBypass?: boolean;
  agentSelectionKey?: string;
  /** CLI config profile dir (claude-code: CLAUDE_CONFIG_DIR); null/absent = CLI default. */
  cliConfigDir?: string | null;
  codexAdoptHistoryDir?: string | null;
  defaultOncall?: { enabled?: boolean; workingDir?: string; since?: number; traceDir?: string; traceRetentionDays?: number; traceBytedcli?: boolean;
    traceGroupNameRegex?: string; traceGroupNameRegexEnabled?: boolean;
    traceScope?: import('../../utils/trace-group-regex.js').TraceScope; traceScopeInvalid?: true; traceIncludePrivate?: boolean;
    traceThreadFollowup?: import('../../core/oncall-trace-followup.js').TraceFollowupSettings;
    traceChatFollowup?: import('../../core/oncall-trace-followup.js').TraceFollowupSettings };
  defaultWorkingDir?: string | null;
  /** 「仓库选择卡片」形态的工作目录，与 defaultWorkingDir 互斥。 */
  workingDir?: string | null;
  defaultWorkingDirAutoWorktree?: boolean;
  defaultWorkingDirAutoWorktreeNotify?: boolean;
  defaultWorkingDirAutoWorktreeFailClosed?: boolean;
  /** 自动绑定机会已用过的群数（含已解绑 / 切模式释放的），不是当前绑定数。 */
  autoboundChatCount?: number;
  /** 当前 oncall 绑定数；null = daemon 太旧没报。 */
  oncallChatCount?: number | null;
  /** allowedUsers 条目数；null / 缺省 = daemon 太旧没报。只用于共享 bot 的沙盒建议。 */
  allowedUsersCount?: number | null;
  /** 排除 p2pMode='group' 会话群后的 oncall 绑定数（null = daemon 太旧）。 */
  oncallSharedChatCount?: number | null;
  /** 排除会话群后的 allowedChatGroups 条目数（null = daemon 太旧）。 */
  allowedChatGroupsCount?: number | null;
  /** 本地文件沙盒是否能作用于该 bot（远程后端 false→不显示建议；null = daemon 太旧）。 */
  localSandboxApplies?: boolean | null;
  /** 当前后端是否接受文件沙盒（herdr/zellij/zmx/orca/无远端证明的本地 mojo 为 false；null = daemon 太旧）。 */
  sandboxCapable?: boolean | null;
  /** Worker spawn 实际生效的沙盒/工具策略模式（含全局 env / legacy readIsolation；null = daemon 太旧）。 */
  effectiveSandboxMode?: 'off' | 'readonly' | 'oncall' | 'scratch' | null;
  /** daemon 环境变量 BOTMUX_SANDBOX 对所有 bot 的强制模式（null = 未强制 / daemon 太旧）。 */
  sandboxEnvForce?: 'oncall' | 'scratch' | null;
  brandLabel?: string | null;
  /** Sparse per-bot reply-card style override; null means all built-in defaults. */
  replyStyle?: ReplyStyleConfig | null;
  /** Per-bot ask option layout; null means the built-in compact default. */
  askOptionLayout?: AskOptionLayout | null;
  sandbox?: boolean;
  /** Four-state selection ('off' absent historically → derive from sandbox). */
  sandboxMode?: 'off' | 'readonly' | 'oncall' | 'scratch' | null;
  /** Effective Bot-level visitor policy, including read-only legacy fallback. */
  guestToolPolicy?: {
    mode: import('../../core/guest-tool-policy.js').GuestToolPolicy;
    source: import('../../core/guest-tool-policy.js').GuestToolPolicySource;
  } | null;
  /** Whether and how this Bot can hold visitors on the approval mode; absent from old daemons. */
  guestGuard?: import('../../core/guest-guard/support.js').GuestGuardSupport | null;
  /** Effective six-category policy; absent from old daemons means all enabled. */
  readOnlyTools?: import('../../core/read-only-tool-options.js').ReadOnlyToolOptions;
  scratchStorage?: 'tmpfs' | 'disk' | null;
  /** Whether the tmpfs/disk storage segmented control applies (Linux only;
   *  macOS scratch is always APFS-clonefile backed). */
  scratchStorageSelectable?: boolean;
  scratchTmpfsSizeMb?: number | null;
  scratchDenyPaths?: string[] | null;
  /** Whether the scratch mode is available on this platform (Linux only). */
  scratchSupported?: boolean;
  /** Daemon-side read-only probe of what scratch can use on this machine
   *  (null: older daemon). Advice only; never blocks saving. */
  scratchCapability?: ScratchCapability | null;
  codexAuthSync?: 'shared' | 'isolated';
  /** Per-bot override of the global close/cleanup Codex archive switch; null = inherit. */
  archiveCodex?: boolean | null;
  /** Current global `sessionCleanup.archiveCodex`, shown on the inherit option. */
  archiveCodexDefault?: boolean;
  /** Trigger-user CLI auth: null / absent = off (the historical behavior, where
   *  CLI calls use whatever identity is logged in on the machine).
   *  gitHost / gitTokenExchangeUrl have no editor in the UI — they round-trip
   *  through the daemon's merge on PUT, so the page neither shows nor sends them. */
  triggerUserAuth?: {
    enabled: boolean;
    tools?: Array<'lark-cli' | 'bytedcli'>;
    /** Per-capability switches. The daemon fills it for stored tools-only configs. */
    capabilities?: Array<'lark-user' | 'bytecloud' | 'meego'>;
    /** The capabilities were derived from a legacy `tools` list, not chosen explicitly. */
    legacyCapabilities?: boolean;
    /** A shared mode or separate modes for Feishu and ByteCloud. */
    credentialSource?: TriggerUserAuthCredentialSourceConfig;
    bytecloudExecution?: 'trigger-user' | 'read-machine-write-actor';
    bytedcliOperationPolicy?: import('../../core/bytedcli-operation-policy-config.js').BytedcliOperationPolicy | null;
    allowOwnerActor?: boolean;
    /** Bound source bots in `botActorOwnerBindings` may act as their verified human owner. Absent = off. */
    allowBotActorOwner?: boolean;
    dispatchOnly?: import('../../services/trigger-user-auth.js').TriggerUserAuthConfig['dispatchOnly'];
    /** `--mention` handoffs to bots on this machine carry this turn's sender.
     *  Absent = on (the default); only `false` is stored. */
    delegateOnMention?: boolean;
    /** One command can run as another speaker of a multi-person turn. Absent = off. */
    allowSpeakerSwitch?: boolean;
    /** Talk-only chat members may be the no-sender session principal. Absent = off. */
    allowTalkPrincipal?: boolean;
    gitHost?: string;
    gitCommitIdentity?: boolean;
    gitTokenExchangeUrl?: string;
  } | null;
  /** lark-cli 应用绑定开关（默认开启）。默认开启以当前 Bot 应用凭证调用并支持 --profile 透传；设为 false 显式关闭。 */
  larkToolBinding?: boolean;
  /** Default off; remains saved while its mixed-mode eligibility is dormant. */
  larkBotDocumentDelivery?: boolean;
  /** 没有发起人时 lark-cli --as user 用主人的飞书身份（默认开启）；false 回到只认发起人的严格行为。 */
  larkUserOwnerFallback?: boolean;
  /** 会话密钥证明（默认关闭）：开启后内核追溯不到进程的后台调用可凭绑定密钥按会话主体取凭据；开启即把同 UID 视为同一信任域。 */
  sessionKeyProof?: boolean;
  /** 飞书开放平台预判卡审批时草稿态自动二分跳过需审权限（默认开启；设为 false 关闭）。 */
  autoAvoidApproval?: boolean;
  /** 文档评论 @ 本 bot 时允许直接修改文档正文的授权策略（默认 'owner'）。 */
  docCommentEditPolicy?: import('../../core/doc-comment-edit-authority.js').DocCommentEditPolicy;
  /** 非 owner 在文档评论里 @ 本 bot 时是否私信通知 bot owner（默认开启；false 关闭）。 */
  docCommentNotifyOwner?: boolean;
  /** Opt-in policy, configured for future sessions; absence retains legacy behavior. */
  sandboxNetworkPolicy?: import('../../core/sandbox-network-policy.js').SandboxNetworkPolicy | null;
  sandboxNetworkPolicyPlatform?: string | null;
  /** Host nameservers usable as dnsServers (Linux), for the editor's starting template. */
  sandboxNetworkHostDns?: string[];
  /** Proxy variable names set for this bot's workers (daemon env + bot env). */
  sandboxNetworkProxyEnv?: string[];
  /** Three-tier sandbox path whitelist (highest-precedence FsPolicy layer). */
  sandboxPaths?: { readWrite: string[]; readOnly: string[]; deny: string[] } | null;
  /** Stored readWrite entries that are `/`, HOME, the botmux data root or an
   *  ancestor of them: no longer accepted on save, run as readOnly. */
  sandboxPathsForbiddenReadWrite?: string[];
  /** Stored readOnly entries naming `/`: refused on save, ignored at spawn. */
  sandboxPathsReadOnlyRoot?: string[];
  /** Whether the unified file sandbox ALSO applies cross-bot read isolation for
   *  this bot's sessions — true when the CLI (claude-code/codex/atomcode/qodercli)
   *  + platform (macOS/Linux) + no wrapper can enforce it. Drives the capability
   *  label under the toggle. */
  readIsolation?: boolean;
  readIsolationSupported?: boolean;
  backendType?: string | null;
  hcHerdrTabs?: boolean;
  /** daemon 的默认后端：`backendType` 没有覆盖时会话实际用它（见 effectiveBackendType）。 */
  defaultBackendType?: string | null;
  usageDisplay?: 'streaming' | 'footer' | 'off';
  showUsageQuota?: boolean;
  costDisplay?: 'off' | 'usd' | 'cny';
  /** Daemon advertises card cost display for this bot's CLI (absent on old daemons / unsupported CLIs). */
  replyFooterCost?: import('../../services/reply-turn-cost.js').ReplyFooterCost;
  replyFooterCostSupported?: boolean;
  costDisplaySupported?: boolean;
  usageQuotaSupported?: boolean;
  replyFooterEnabled?: boolean;
  replyFooterBrand?: boolean;
  replyFooterConsole?: boolean;
  replyFooterModel?: boolean;
  replyFooterEffortSource?: boolean;
  replyFooterUsage?: boolean;
  replyFooterTokens?: boolean;
  replyFooterQuotaRemaining?: boolean;
  replyFooterQuotaReset?: boolean;
  replyFooterTemplate?: string;
  replyFooterRecipients?: boolean;
  replyFooterSession?: boolean;
  replyFooterContextSharing?: boolean;
  replyFooterVoice?: boolean;
  replyFooterCompact?: boolean;
  showReplyTiming?: boolean;

  usageSupported?: boolean;
  disableStreamingCard?: boolean;
  replyCardMode?: 'legacy' | 'unified';
  hiddenStreamingCardButtons?: StreamingCardButtonId[];
  streamingCardFoldedLayout?: boolean;
  claudeEffortApplyNow?: boolean;
  claudeAdvisorButton?: boolean;
  streamingCardAutoTitle?: boolean;
  streamingCardSharedTopicAiTitle?: boolean;
  pinStreamingCard?: boolean;
  silentTurnReactions?: boolean;
  receivedReactionEmoji?: string | null;
  doneReactionEmoji?: string | null;
  reactionEventTrigger?: ReactionEventTriggerConfig | null;
  suppressResumeSuccessNotice?: boolean;
  /** Effective default-on receipt switch; false means explicitly suppressed. */
  silentTurnReceipt?: boolean;
  /** Default-off recheck switch; true means one extra model turn on direct-address silence. */
  silentTurnRecheck?: boolean;
  hideClosedCardWorkingDir?: boolean;
  hideClosedCardResumeCommand?: boolean;
  cardVisibilityWritePending?: boolean;
  codexAppCleanInput?: boolean;
  codexBrowser?: boolean;
  codexBrowserAutoApproveOrigins?: boolean;
  writableTerminalLinkInCard?: boolean;
  sessionHistoryLinkInCard?: boolean;
  goalStatusCard?: boolean;
  followUpReply?: boolean;
  foldBackgroundUpdates?: boolean;
  privateCard?: boolean;
  adaptiveReplies?: boolean;
  replyCardActions?: boolean;
  replyCardNextStep?: boolean;
  replyCardRecap?: boolean;
  replyCardRecapDefault?: boolean;
  taskProgressInCard?: boolean | null;
  taskProgressInCardDefault?: boolean;
  taskProgressMinSteps?: number | null;
  taskProgressMinStepsDefault?: number;
  /** Tri-state Bot-to-Bot serial queue override: null/undefined = follow global
   *  `botToBotSerialInput` (default ON), true = force serial, false = allow
   *  foreign-bot messages into the busy-input/steer path. */
  botToBotSerialInput?: boolean | null;
  /** Resolved global effective value used by the inherit option label. */
  botToBotSerialInputDefault?: boolean;
  /** Per-bot bot↔Bot loop breaker override; null/absent = inherit global. */
  botLoopBreaker?: { enabled?: boolean; limit?: number } | null;
  /** Resolved inherited value (global config + env + built-in default). */
  botLoopBreakerDefault?: { enabled: boolean; limit: number };
  /** Per-bot default group free-talk & unattended bot-to-bot round policy. */
  groupChatPolicy?: import('../../core/group-chat-policy.js').GroupChatPolicyConfig | null;
  /** Per-bot native Feishu send_as_user switch (tri-state: undefined/null = default off for new features, true = on, false = block all native paths). */
  nativeOwnerSendEnabled?: boolean | null;
  /** Bot-level master switch for the native CoT (thinking process) message.
   *  Default ON — only an explicit false means disabled. */
  cotEnabled?: boolean;
  /** Whether CoT messages and unified activity show internal `thinking` blocks.
   *  Default ON — only an explicit false hides thinking. */
  cotShowThinking?: boolean;
  /** Show tool calls/commands/results in unified reply cards. Default ON;
   *  only meaningful for replyCardMode 'unified'. */
  replyCardShowTools?: boolean;
  replyCardNativeCot?: boolean;
  /** Whether each turn carries the `<sender>` speaker tag. Default ON — only an
   *  explicit false means the tag is suppressed. */
  senderTag?: boolean;
  senderTagHideEmail?: boolean;
  /** Keep development-host addresses out of Lark replies. Default off. */
  hideLocalAddresses?: boolean;
  overloadAlert?: boolean;
  botToBotSameDir?: boolean;
  quotaFallbackBot?: {
    enabled: true;
    targetAppId: string;
    kinds: Array<'usage' | 'rate'>;
    message: string;
  } | null;
  quotaFallbackChain?: {
    enabled: true;
    kinds: Array<'usage' | 'rate' | 'refusal'>;
    steps: Array<{ cliId: string; model?: string }>;
    notice?: 'owner-dm' | 'off';
  } | null;
  online?: boolean;
  startupBlocked?: {
    reason: 'quota_fallback_cycle';
    cycle: string[];
  } | {
    /** A removed CLI: the Bot is not started until its cliId changes. */
    reason: 'retired_cli';
    cliId: string;
    /** Display label; unlike a recovery placeholder this always describes the retired CLI. */
    label: string;
    /** Direct successor when one exists; absent means the owner must choose a supported CLI. */
    replacement?: string;
  };
  summaryRange?: { limit?: number; sinceHours?: number };
  summaryMemory?: boolean;
  summaryMemoryPath?: string;
  p2pMode?: string;
  /** Pi 连续私聊受控 /new 重置（默认关，仅 pi + chat 模式生效）。 */
  piDmReset?: boolean;
  /** 最终回复投递方式的**生效值**（显式配置，否则按 CLI 缺省）。'transcript' = daemon
   *  从 CLI 转写自动取最终回复，模型不再被要求 botmux send；'send' = 模型自己 botmux send。 */
  topicUnavailablePolicy?: 'legacy' | 'stop';
  replyDelivery?: 'send' | 'transcript' | null;
  promptInjection?: 'default' | 'none';
  /** Per-bot Compiled Wiki L1 index override; null/absent = inherit machine default. */
  compiledWiki?: import('../../core/wiki/types.js').CompiledWikiConfig | null;
  /** 当前 cliId 的缺省投递方式（doubao 缺省 transcript，其余 CLI 缺省 send）。 */
  replyDeliveryDefault?: 'send' | 'transcript';
  /** 当前 cliId 是否有转写采集通道（claude-code / 结构化转写白名单）；false 时开关禁用。 */
  replyDeliverySupported?: boolean;
  regularGroupReplyMode?: string;
  regularGroupMentionMode?: string;
  substituteMode?: BotSubstituteMode | null;
  /** 替身意图判定插件 id；null/缺省 = 不接判定插件，沿用现有替身路由。 */
  substituteIntentPlugin?: string | null;
  /** 普通群替身问题是否按消息开独立话题会话；缺省/false = 共享群会话。 */
  substituteTopicSessions?: boolean;
  codexAppSubstituteSteer?: boolean;
  codexAppMixedSubstituteSteer?: boolean;
  codexAppPublicConversation?: boolean;
  feedback?: FeedbackPolicyLayer | null;
  oncallGroup?: import('../../services/oncall-group-policy.js').OncallGroupPolicy | null;
  /** 管家（决策看板）配置；null / 缺省 = 未开启。 */
  steward?: import('../../core/decision-board/model.js').StewardConfig | null;
  /** Per-bot task-routing profile; null/absent = not participating. */
  taskRouting?: import('../../core/task-routing/model.js').BotTaskRoutingConfig | null;
  /** Per-bot Super-Agent global router config; null/absent = disabled. */
  superAgent?: import('../../core/superagent/model.js').SuperAgentConfig | null;
  /** Codex App 无进展提醒（#1162）。null = 默认（开启，90s）。 */
  noProgressNotify?: import('../../services/no-progress-notify-policy.js').NoProgressNotifyPolicy | null;
  /** Per-bot execution admission override; null/absent = inherit the global layer. */
  executionConcurrency?: import('../../core/execution-capacity-policy.js').ExecutionConcurrencyConfig | null;
  /** Per-bot prompt-cache override; null/absent = inherit the global default. */
  promptCache?: import('../../services/prompt-cache-policy.js').PromptCacheConfig | null;
  /** Per-bot automatic continuation after provider failures; null/absent = inherit. */
  providerRecovery?: import('../../services/provider-recovery-policy.js').ProviderRecoveryConfig | null;
  docSubscribeDefaultMode?: string;
  docCommentDefaultChatId?: string;
  maxLiveWorkers?: number | null;
  idleSuspendMinutes?: number | null;
  logicalSessionCount?: number;
  residentSessionCount?: number;
  dormantSessionCount?: number;
  /** Per-bot native execution reminder preferences; absent means opt-in defaults. */
  longTaskReminder?: import('../../services/long-task-reminder-policy.js').LongTaskReminderConfig | null;
  /** Explicit opt-in attribution card and Dashboard-managed command drafts. */
  sessionTag?: import('../../services/session-tag-contract.js').SessionTagConfig | null;
  sessionOwnerReminder?: import('../../core/session-owner-reminder.js').SessionOwnerReminderConfig | null;
  startupCommands?: string;
  customPassthroughCommands?: string;
  disabledPassthroughCommands?: string;
  defaultPassthroughCommands?: string[];
  canTalkDaemonCommands?: string;
  /** Bare `/rename` goes to the CLI to name the session itself (default off). */
  bareRenamePassthrough?: boolean;
  launchShell?: string;
  env?: string;
  envKeys?: string[];
  envPolicy?: { mode: 'inherit' | 'strict'; inherit?: string[] };
  riff?: Record<string, unknown> | null;
  /** herdr 后端放置配置；null = 未配置（默认 botmux 宿主 + workspace 放置）。 */
  herdr?: import('../../adapters/backend/types.js').HerdrBackendConfig | null;
  /** 被动入群时自动把 owner 拉进群。缺省 ON —— 只有显式 false 表示关闭。 */
  autoInviteOwnerOnGroupAdd?: boolean;
  oncallSelfImprovement?: import('../../services/oncall-improvement/policy.js').OncallSelfImprovementConfig | null;
  ownerGroupFollow?: import('../../services/owner-group-follow-policy.js').OwnerGroupFollowConfig | null;
  /** undefined = older daemon cannot report this; modified-only must fail open. */
  commandTriggersConfigured?: boolean;
  blockedUsersConfigured?: boolean;
  autoStartOnGroupJoin?: boolean;
  groupJoinStatusCard?: boolean;
  groupJoinStatusCardBody?: string;
  groupJoinStatusCardBodyDefault?: string;
  autoStartOnGroupJoinPrompt?: string;
  autoStartOnGroupJoinSeed?: string;
  /** 内置默认 seed 文案（按 bot locale），供留空时 placeholder 展示。 */
  autoStartOnGroupJoinSeedDefault?: string;
  groupJoinCommandEnabled?: boolean;
  groupJoinCommand?: string;
  autoStartOnNewTopic?: boolean;
  topicStartConfirm?: boolean;
  chatManagerEnabled?: boolean;
  chatManagerSharedTopic?: boolean;
  autoStartExcludedChats?: string[];
  autoGrantRequestCards?: boolean;
  restrictGrantCommands?: boolean;
  p2pOpen?: boolean;
  allowArbitraryMention?: boolean;
  scheduleCreateByTalkers?: boolean;
  workflowAutoApproveHumanGates?: boolean;
  autoApprovePermissionRequests?: boolean;
  grantRequestToOwnerDm?: boolean;
  p2pDeniedReply?: string | null;
  trustSameOwnerBots?: boolean;
  grantDelegateBots?: string[];
  grantDefaultDurationMs?: number | null;
  messageQuotaDefaultLimit?: number | null;
  skillInjectionSupport?: 'dynamic' | 'global' | 'none' | string;
  skillInjection?: 'global' | 'prompt' | 'off' | null | string;
  skillInjectionDefault?: 'global' | 'prompt' | 'off' | string;
  displayName?: string | null;
  larkBotName?: string | null;
  teamRole?: string;
  teamRoleLoading?: boolean;
  error?: string;
};

export type LoadBotsResult = {
  bots: BotDefaultsRow[];
  error: string | null;
};

export function configuredSandboxMode(bot: Pick<BotDefaultsRow, 'sandbox' | 'sandboxMode'>) {
  return bot.sandboxMode ?? (bot.sandbox ? 'oncall' : 'off');
}

export function effectiveSandboxMode(bot: Pick<BotDefaultsRow,
  'cliId' | 'localSandboxApplies' | 'effectiveSandboxMode' | 'sandboxEnvForce' | 'readIsolation' | 'sandbox' | 'sandboxMode'
>) {
  if (bot.cliId === 'riff' || bot.localSandboxApplies === false) return 'off';
  return bot.effectiveSandboxMode ?? bot.sandboxEnvForce
    ?? (bot.readIsolation ? 'oncall' : configuredSandboxMode(bot));
}

export function botEffectiveSummary(bot: BotDefaultsRow, sessionCli = '') {
  const follow = bot.apiOnly ? undefined : bot.ownerGroupFollow;
  return {
    cli: displayCliId(bot, sessionCli),
    model: bot.model?.trim() || null,
    autoModel: bot.traexAutoModel?.enabled === true && !bot.traexAutoModelBlockedReason,
    workingDirMode: bot.defaultOncall?.enabled ? 'oncall' as const
      : bot.defaultWorkingDir?.trim() ? 'default' as const : 'manual' as const,
    sandbox: effectiveSandboxMode(bot),
    followEnabled: follow?.enabled === true,
    followRuleCount: (follow?.includeRules?.length ?? 0) + (follow?.excludeRules?.length ?? 0),
  };
}

/** Compare resolved reminder values semantically; the daemon supplies defaults even when unset. */
function sessionOwnerReminderModified(value: NonNullable<BotDefaultsRow['sessionOwnerReminder']>): boolean {
  const defaults = DEFAULT_SESSION_OWNER_REMINDER;
  const defaultQuietHours = defaults.quietHours;
  const quietHours = value.quietHours ?? defaultQuietHours;
  const states = new Set(value.states);
  return value.enabled !== defaults.enabled
    || value.intervalMinutes !== defaults.intervalMinutes
    || value.text !== defaults.text
    || states.size !== defaults.states.length
    || defaults.states.some(state => !states.has(state))
    || quietHours?.enabled !== defaultQuietHours?.enabled
    || quietHours?.start !== defaultQuietHours?.start
    || quietHours?.end !== defaultQuietHours?.end;
}

/** Compare the saved Bot settings with the defaults of the corresponding editors. */
export function botModifiedSectionIds(bot: BotDefaultsRow): ReadonlySet<string> {
  const text = (value?: string | null) => Boolean(value?.trim());
  const fields = (value?: object | null) => Boolean(value && Object.keys(value).length);
  const follow = bot.ownerGroupFollow;
  const footerCost = bot.replyFooterCost;
  const legacyAutomation = bot.apiOnly || bot.brand === 'lark';
  const tracesModified = text(bot.defaultOncall?.traceDir) || text(bot.defaultOncall?.traceGroupNameRegex)
    || bot.defaultOncall?.traceGroupNameRegexEnabled === true
    || (bot.defaultOncall?.traceScope != null && bot.defaultOncall.traceScope !== 'oncall_only')
    || bot.defaultOncall?.traceScopeInvalid === true
    || bot.defaultOncall?.traceIncludePrivate === true;
  const nonDefault = [
    ['agent', text(bot.model) || bot.reasoningEffort || bot.serviceTier || bot.modelBackendVariant != null
      || bot.codexProfile || bot.codexRpcInput != null || bot.wrapperCli || bot.cliLaunchMode || bot.cliRuntime
      || bot.cliPathOverride || bot.cliConfigDir || bot.dshProfile || bot.dshRuntime === 'tui' || bot.qoderPermissionMode != null || bot.turnTimeoutMs != null || bot.turnInactivityTimeoutMs != null
      || (bot.cliId === 'codex' && bot.codexAdoptHistoryDir)
      || fields(bot.nativeSubagentRuntime) || fields(bot.traexAutoModel) || fields(bot.riff)
      || (bot.skillInjection != null && bot.skillInjection !== (bot.skillInjectionDefault ?? 'prompt'))],
    ['working-dir', text(bot.defaultWorkingDir) || text(bot.workingDir) || bot.defaultOncall?.enabled
      || text(bot.defaultOncall?.workingDir)
      || bot.defaultWorkingDirAutoWorktree || bot.defaultWorkingDirAutoWorktreeNotify === false
      || bot.defaultWorkingDirAutoWorktreeFailClosed === true
      || bot.topicStartConfirm === true],
    [legacyAutomation ? 'working-dir' : 'oncall-owner-group-follow', follow?.enabled || follow?.includeRules?.length || follow?.excludeRules?.length || follow?.excludeChatIds?.length
      || follow?.maxOncallChatMembers != null || (follow?.pollIntervalSeconds != null && follow.pollIntervalSeconds !== 60)],
    [legacyAutomation ? 'working-dir' : 'oncall-auto-start', bot.autoInviteOwnerOnGroupAdd === false || bot.autoStartOnGroupJoin || bot.groupJoinStatusCard || bot.autoStartOnNewTopic || bot.autoStartExcludedChats?.length
      || text(bot.groupJoinStatusCardBody) || text(bot.autoStartOnGroupJoinPrompt) || text(bot.autoStartOnGroupJoinSeed)
      || bot.groupJoinCommandEnabled || text(bot.groupJoinCommand)],
    ['role', text(bot.teamRole)],
    ['oncall-traces', tracesModified],
    ['advanced-traces', tracesModified],
    ['oncall-feedback', fields(bot.feedback)],
    ['oncall-self-improve', bot.oncallSelfImprovement != null],
    ['session-mode', (bot.p2pMode != null && bot.p2pMode !== 'chat') || bot.chatManagerEnabled
      || bot.chatManagerSharedTopic || bot.docSubscribeDefaultMode === 'all' || text(bot.docCommentDefaultChatId)
      || bot.piDmReset === true
      || (bot.regularGroupReplyMode != null && bot.regularGroupReplyMode !== 'chat-topic')
      || (bot.regularGroupMentionMode != null && bot.regularGroupMentionMode !== 'always')],
    ['steward', fields(bot.steward)],
    ['task-routing', fields(bot.taskRouting)],
    ['super-agent', fields(bot.superAgent)],
    ['substitute', fields(bot.substituteMode)],
    ['command-trigger', bot.commandTriggersConfigured !== false],
    ['cross-bot', bot.botToBotSameDir === false || bot.botToBotSerialInput != null],
    ['session-cap', bot.maxLiveWorkers != null || bot.idleSuspendMinutes != null],
    ['execution-concurrency', fields(bot.executionConcurrency)],
    ['codex-archive', bot.archiveCodex != null],
    ['prompt-cache', fields(bot.promptCache)],
    ['provider-recovery', fields(bot.providerRecovery)],
    ['startup-commands', text(bot.startupCommands)],
    ['summary-trigger', bot.summaryMemory || (text(bot.summaryMemoryPath) && bot.summaryMemoryPath !== 'summary.md')
      || (bot.summaryRange?.limit != null && bot.summaryRange.limit !== 50)
      || (bot.summaryRange?.sinceHours != null && bot.summaryRange.sinceHours !== 24)],
    ['sandbox', configuredSandboxMode(bot) !== 'off' || bot.readIsolation || bot.scratchStorage === 'disk'
      || bot.scratchTmpfsSizeMb != null || bot.scratchDenyPaths?.length],
    ['network-policy', fields(bot.sandboxNetworkPolicy)],
    ['sandbox-paths', bot.sandboxPaths?.readWrite.length || bot.sandboxPaths?.readOnly.length || bot.sandboxPaths?.deny.length],
    ['codex-auth', bot.codexAuthSync === 'isolated'],
    ['trigger-user-auth', bot.triggerUserAuth?.enabled || bot.larkBotDocumentDelivery],
    ['lark-tool-binding', bot.larkToolBinding === false || bot.larkUserOwnerFallback === false || bot.sessionKeyProof === true],
    ['doc-comment-edit', (bot.docCommentEditPolicy != null && bot.docCommentEditPolicy !== 'owner') || bot.docCommentNotifyOwner === false],
    ['approval-compat', bot.autoAvoidApproval === false],
    ['grant', bot.allowArbitraryMention || bot.p2pOpen || bot.scheduleCreateByTalkers || bot.workflowAutoApproveHumanGates
      || bot.autoApprovePermissionRequests || bot.restrictGrantCommands || bot.autoGrantRequestCards === false
      || bot.grantRequestToOwnerDm || bot.p2pDeniedReply || bot.trustSameOwnerBots === false || bot.grantDelegateBots?.length
      || bot.grantDefaultDurationMs != null || bot.messageQuotaDefaultLimit != null],
    ['group-chat-policy', bot.groupChatPolicy != null],
    ['native-owner-send', typeof bot.nativeOwnerSendEnabled === 'boolean'],
    ['blocked-users', bot.blockedUsersConfigured !== false],
    ['slash-commands', text(bot.canTalkDaemonCommands) || text(bot.customPassthroughCommands) || text(bot.disabledPassthroughCommands) || bot.bareRenamePassthrough],
    ['card-behavior', bot.replyCardMode === 'unified' || bot.disableStreamingCard || bot.hiddenStreamingCardButtons?.length
      || bot.streamingCardFoldedLayout === false || bot.claudeEffortApplyNow || bot.claudeAdvisorButton || bot.streamingCardAutoTitle || bot.streamingCardSharedTopicAiTitle || bot.pinStreamingCard || bot.silentTurnReactions || bot.silentTurnReceipt === false || bot.silentTurnRecheck || bot.receivedReactionEmoji || bot.doneReactionEmoji || bot.reactionEventTrigger || bot.suppressResumeSuccessNotice || bot.hideClosedCardWorkingDir || bot.hideClosedCardResumeCommand || bot.goalStatusCard
      || bot.followUpReply || bot.foldBackgroundUpdates === false || bot.privateCard || bot.writableTerminalLinkInCard
      || bot.sessionHistoryLinkInCard
      || bot.showReplyTiming || bot.showUsageQuota === false || (bot.usageDisplay != null && bot.usageDisplay !== 'streaming') || (bot.costDisplay != null && bot.costDisplay !== 'off')
      || bot.adaptiveReplies || bot.replyCardActions || bot.replyCardNextStep === false || (bot.replyCardRecap !== undefined && bot.replyCardRecap !== (bot.replyCardRecapDefault ?? true)) || bot.taskProgressInCard != null || bot.taskProgressMinSteps != null || bot.cotEnabled === false || bot.cotShowThinking === false
      || bot.replyCardShowTools === false || bot.replyCardNativeCot || bot.replyCardMermaid
      || mermaidLimitKeys.some(key => bot[key] !== undefined && bot[key] !== mermaidLimits[key].initial)
      || REPLY_FOOTER_KEYS.some(key => bot[key] !== undefined && bot[key] !== REPLY_FOOTER_DEFAULTS[key])
      || footerCost?.enabled || footerCost?.mode === 'detailed' || footerCost?.currency === 'cny'
      || footerCost?.showSessionTotal || Boolean(bot.replyFooterTemplate)],
    ['long-task-reminder', bot.longTaskReminder && (bot.longTaskReminder.enabled
      || bot.longTaskReminder.thresholdMinutes !== DEFAULT_LONG_TASK_REMINDER.thresholdMinutes
      || bot.longTaskReminder.intervalMinutes !== DEFAULT_LONG_TASK_REMINDER.intervalMinutes)],
    ['session-tag', bot.sessionTag?.enabled || bot.sessionTag?.relatedTopicsHint === true
      || text(bot.sessionTag?.optionsCommand)
      || text(bot.sessionTag?.submitCommand)
      || (bot.sessionTag?.timeoutMs != null && bot.sessionTag.timeoutMs !== SESSION_TAG_DEFAULT_TIMEOUT_MS)],
    ['feedback', fields(bot.feedback)],
    ['oncall', fields(bot.oncallGroup)],
    ['reply-style', fields(bot.replyStyle)],
    ['local-address', bot.hideLocalAddresses],
    ['ask-option-layout', bot.askOptionLayout != null && bot.askOptionLayout !== 'compact'],
    ['brand', text(bot.brandLabel)],
    ['backend', bot.backendType || bot.hcHerdrTabs],
    ['herdr', fields(bot.herdr)],
    ['codex-app-display', bot.codexAppCleanInput || bot.codexBrowser || bot.codexBrowserAutoApproveOrigins || fields(bot.noProgressNotify)],
    ['prompt-injection', bot.promptInjection === 'none'],
    ['bot-memory', !!bot.compiledWiki],
    ['compiled-wiki', !!bot.compiledWiki],
    ['reply-delivery', bot.topicUnavailablePolicy === 'stop'
      || (bot.replyDelivery != null && bot.replyDelivery !== (bot.replyDeliveryDefault ?? 'send'))],
    ['sender-tag', bot.senderTag === false || bot.senderTagHideEmail],
    ['quota-fallback', bot.quotaFallbackBot?.enabled],
    ['quota-fallback-chain', bot.quotaFallbackChain?.enabled],
    ['runtime-env', text(bot.launchShell) || text(bot.env) || bot.envKeys?.length || bot.envPolicy?.mode === 'strict'],
    ['owner-reminder', bot.sessionOwnerReminder != null && sessionOwnerReminderModified(bot.sessionOwnerReminder)],
  ] as const;
  return new Set(nonDefault.filter(([, modified]) => modified).map(([id]) => id));
}

export const fallbackCliOptions: CliOption[] = [
  { id: 'claude-code', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
  { id: 'traex', label: 'TRAE CLI 2.0' },
];

export const fallbackCliOptionsState: CliOptionsState = {
  options: fallbackCliOptions,
  ttadkModelDefault: 'glm-5.1',
  ttadkModelSuggestions: [],
};

export function displayCliId(bot: Pick<BotDefaultsRow, 'cliId'> | null | undefined, sessionFallback: string): string {
  return typeof bot?.cliId === 'string' && bot.cliId ? bot.cliId : sessionFallback;
}

/** Fallback for old /api/bots payloads: infer from the bot's recent sessions. */
export function cliIdOf(appId: string): string {
  let best: any = null;
  for (const s of store.sessions.values()) {
    if (s.larkAppId !== appId || !s.cliId) continue;
    if (!best || Number(s.lastMessageAt ?? 0) > Number(best.lastMessageAt ?? 0)) best = s;
  }
  return best?.cliId ?? '';
}

export function agentSelectionKey(bot: BotDefaultsRow, sessionFallback: string): string {
  const explicit = typeof bot.agentSelectionKey === 'string' && bot.agentSelectionKey ? bot.agentSelectionKey : '';
  if (explicit) return explicit;
  const cli = displayCliId(bot, sessionFallback);
  return cli || 'claude-code';
}

export function selectedCliOption(options: CliOption[], key: string): CliOption | undefined {
  return options.find(o => o.id === key);
}

export function modelSuggestionsForOption(opt: CliOption | undefined, cliState: CliOptionsState): string[] {
  if (opt?.gateway === 'ttadk' && opt.acceptsModel !== false) return cliState.ttadkModelSuggestions;
  return [...(opt?.modelChoices ?? [])];
}

/**
 * live 探测非空时以 runtime 目录为准；缺失或空时回退 static。纯函数，供单测。
 */
export function mergeModelCandidates(
  staticChoices: readonly string[],
  detected: readonly string[] | null | undefined,
): string[] {
  const primary = detected && detected.length > 0 ? detected : staticChoices;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of primary) {
    if (typeof item !== 'string' || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/** Only catalog-proven, unique names can resolve an old display-name choice.
 * Unknown or ambiguous names stay editable; an exact ID always wins. */
export function resolveCatalogModelValue(value: string, capabilities: readonly ModelCapabilities[] = []): string {
  if (capabilities.some(entry => entry.slug === value)) return value;
  if (capabilities.some(entry => entry.nameAliasesComplete === false)) return value;
  const normalize = (name: string) => name.trim().toLowerCase().replace(/[-\s]+/g, '');
  const matches = capabilities.filter(entry =>
    [entry.displayName, ...(entry.aliases ?? [])].some(name => name && normalize(name) === normalize(value)));
  const ids = new Set(matches.map(entry => entry.slug));
  return ids.size === 1 ? [...ids][0]! : value;
}

export function catalogModelLabels(
  models: readonly string[],
  capabilities: readonly ModelCapabilities[] = [],
  cliKey?: string,
): Record<string, string> {
  const staticLabels = cliKey === 'qodercli' ? buildQoderModelChoiceLabels(models) : undefined;
  const names = new Map(capabilities.map(entry => [entry.slug, entry.displayName]));
  const resolveName = (slug: string) => names.get(slug)
    || (staticLabels && Object.prototype.hasOwnProperty.call(staticLabels, slug) ? staticLabels[slug] : undefined)
    || slug;
  // 多轮消歧：重名追加 (slug)，并保证生成的后缀不会与某个原始名再次相撞。
  return disambiguateModelLabels(models, resolveName);
}

/**
 * 按需探测某个 CLI 当前可用的模型列表（live 成功时权威，失败时回退静态）。
 * fail-soft：任何错误（网络/404/400/形状异常）都返回 null，调用方回退静态候选。
 */
/**
 * Levels the live catalogue reported for a Codex model (`reasoningEffortsByModel`
 * from /api/cli-options/models), matched like the server-side judgment: exact
 * slug first, then case-insensitively. undefined = the catalogue has no word on
 * this model, and the static table applies.
 */
export function liveCodexReasoningEfforts(
  byModel: Readonly<Record<string, readonly string[]>> | undefined,
  model: string,
): readonly string[] | undefined {
  const name = model.trim();
  if (!byModel || !name) return undefined;
  if (Object.prototype.hasOwnProperty.call(byModel, name)) return byModel[name];
  const lower = name.toLowerCase();
  const key = Object.keys(byModel).find(slug => slug.trim().toLowerCase() === lower);
  return key === undefined ? undefined : byModel[key];
}

/** Live Linbo effort lookup that also resolves the cloud leg of custom `hybrid:<local>:<cloud>` specs. */
export function liveLinboReasoningEfforts(
  byModel: Readonly<Record<string, readonly string[]>> | undefined,
  model: string,
): readonly string[] | undefined {
  const direct = liveCodexReasoningEfforts(byModel, model);
  if (direct !== undefined) return direct;
  const cloud = linboHybridCloudModel(model);
  return cloud ? liveCodexReasoningEfforts(byModel, cloud) : undefined;
}

export async function fetchDetectedModels(
  key: string,
  appId?: string,
  provider?:{provider:'wecom';id:string},
): Promise<{
  models: string[];
  source: 'live' | 'static';
  defaultModel?: string;
  modelCapabilities?: ModelCapabilities[];
  reasoningEffortsByModel?: Record<string, string[]>;
  capabilityStatus?: 'confirmed' | 'unconfirmed';
  /** Claude settings replaceBuiltInOptions：models 为独占声明目录。 */
  claudePickerReplace?: boolean;
} | null> {
  try {
    const query = new URLSearchParams({ key });
    if (appId) query.set('bot', appId);
    const r = await fetch(provider ? `/api/wecom/connections/${encodeURIComponent(provider.id)}/cli-options/models?${query}` : `/api/cli-options/models?${query.toString()}`);
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !body || !Array.isArray(body.models)) return null;
    const models = body.models.filter((m: unknown): m is string => typeof m === 'string');
    const source: 'live' | 'static' = body.source === 'live' ? 'live' : 'static';
    const modelCapabilities = Array.isArray(body.modelCapabilities)
      ? body.modelCapabilities.flatMap((item: unknown) => {
          if (typeof item !== 'object' || item === null) return [];
          const { slug, displayName, aliases, nameAliasesComplete, serviceTiers, reasoningEfforts, contextWindow, contextVariants } = item as Record<string, unknown>;
          if (typeof slug !== 'string' || !Array.isArray(serviceTiers)) return [];
          const tiers = serviceTiers.filter((tier): tier is string => typeof tier === 'string');
          const variants = Array.isArray(contextVariants) ? contextVariants.flatMap(variant => {
            if (!variant || typeof variant !== 'object') return [];
            const { id, contextWindow: capacity, reasoningEfforts: efforts } = variant;
            if ((id !== 'standard' && id !== 'max') || !Number.isSafeInteger(capacity) || capacity <= 0) return [];
            return [{ id: id as 'standard' | 'max', contextWindow: capacity as number,
              ...(Array.isArray(efforts) ? { reasoningEfforts: efforts.filter((effort): effort is string => typeof effort === 'string') } : {}),
            }];
          }) : undefined;
          return [{ slug, serviceTiers: tiers,
            ...(typeof displayName === 'string' && displayName.trim() ? { displayName: displayName.trim() } : {}),
            ...(Array.isArray(aliases) ? { aliases: aliases.filter((name): name is string => typeof name === 'string' && !!name.trim()).map(name => name.trim()) } : {}),
            ...(nameAliasesComplete === false ? { nameAliasesComplete: false } : {}),
            ...(Array.isArray(reasoningEfforts) ? { reasoningEfforts: reasoningEfforts.filter((effort): effort is string => typeof effort === 'string') } : {}),
            ...(Number.isSafeInteger(contextWindow) && (contextWindow as number) > 0 ? { contextWindow: contextWindow as number } : {}),
            ...(variants?.length ? { contextVariants: variants } : {}),
          }];
        })
      : undefined;
    const reasoningEffortsByModel = body.reasoningEffortsByModel
      && typeof body.reasoningEffortsByModel === 'object'
      ? Object.fromEntries(Object.entries(body.reasoningEffortsByModel)
        .filter(([, levels]) => Array.isArray(levels))
        .map(([model, levels]) => [model, (levels as unknown[])
          .filter((level): level is string => typeof level === 'string')]))
      : undefined;
    const defaultModel = typeof body.defaultModel === 'string' && body.defaultModel.trim()
      ? body.defaultModel.trim()
      : undefined;
    return {
      models,
      source,
      ...(defaultModel ? { defaultModel } : {}),
      ...(body.claudePickerReplace === true ? { claudePickerReplace: true } : {}),
      ...(body.capabilityStatus === 'confirmed' || body.capabilityStatus === 'unconfirmed' ? { capabilityStatus: body.capabilityStatus } : {}),
      ...(modelCapabilities ? { modelCapabilities } : {}),
      ...(reasoningEffortsByModel ? { reasoningEffortsByModel } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * A saved Bot profile is only a valid probe context while its persisted CLI
 * selection is still the option being edited.  When a user switches the CLI
 * in the Dashboard before saving, passing that Bot id would deliberately make
 * the server reject the probe (it must not use, for example, a TraeX profile
 * to discover Oh My Pi models).  In that draft state, query the host runtime
 * instead so a locally installed CLI can populate its picker.
 */
export function modelCatalogBotIdForSelection(
  selectedKey: string,
  persistedKey: string,
  appId: string | undefined,
): string | undefined {
  return selectedKey === persistedKey ? appId : undefined;
}

/**
 * Fetch the list of available DSH profiles from the daemon.
 * Returns an empty array on any error.
 */
export async function fetchDshProfiles(): Promise<string[]> {
  try {
    const r = await fetch('/api/dsh/profiles');
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(body.profiles)) return [];
    return body.profiles.filter((p: unknown): p is string => typeof p === 'string');
  } catch {
    return [];
  }
}

/**
 * Create a new DSH profile with the botmux default base plugins.
 * Returns the created profile name, or null on error.
 */
export async function createDshProfile(name: string): Promise<string | null> {
  try {
    const r = await fetch('/api/dsh/profiles', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || typeof body.name !== 'string') return null;
    return body.name;
  } catch {
    return null;
  }
}

/**
 * Latest-wins guard for overlapping async refreshes. The Bot 配置 page fires an
 * initial refresh on mount and another on every `bots.changed` SSE event; these
 * can overlap, and a slow earlier `/api/bots` response arriving *after* a newer
 * one ("后发先回") would otherwise clobber the fresher roster and re-hide a
 * just-added bot. Each call bumps a monotonic counter and hands back a `commit`
 * predicate that is only true while this call is still the newest — the caller
 * gates BOTH its state write and its `loading=false` on it. Kept as a tiny
 * pure factory so the race is unit-testable without a DOM.
 */
export function createRefreshGate(): { begin(): { commit(): boolean } } {
  let latest = 0;
  return {
    begin() {
      const seq = ++latest;
      return { commit: () => seq === latest };
    },
  };
}

/**
 * 「每个 key 只放行一次」闸门，给延迟加载的重型请求用。
 *
 * 场景：反馈设置区块需要 `memberBots`（只有 12.7MB 的完整矩阵有），而各 tab 是
 * 用 `hidden` 隐藏而非条件卸载 —— 组件在任何 tab 下都 mount。把「是否激活」
 * 加进 effect 依赖能避免未打开就拉，但副作用是**每次切回该 tab 都重跑**
 * （cards → 别的 tab → 隔几秒回 cards，groups-api 的 3s 缓存已过期 ⟹ 又下载
 * 12.7MB）。原语义是「每次 mount / 每个 botId 一次」，延迟加载不该把它放宽成
 * 「每次回 tab 都拉」。
 *
 * `claim(key)` 只在该 key 尚未被认领时返回 true；`release(key)` 撤销认领，供
 * 失败路径调用 —— 否则一次网络抖动会让该 bot 的列表永久空着。
 *
 * 注：当前调用点（`BotDefaultsCard` 带 `key={larkAppId:...}`）在切换 bot 时会
 * 整体 remount，闸门随之新建，所以实际吃到的只有「同一 bot 二次激活」这一条；
 * 按 key 而非布尔来记，是为了让「换 bot 必须重拉」在**不依赖父级 remount**时
 * 也成立 —— 这条不变量不该悄悄挂在别处的 `key` 拼法上。
 *
 * 与 {@link createRefreshGate} 一样保持为纯工厂，好让「二次激活不重拉」不必起
 * DOM 就能单测（仓库无 React 组件测试设施）。
 */
export function createOncePerKeyGate(): {
  claim(key: string): boolean;
  release(key: string): void;
  claimed(key: string): boolean;
} {
  let current: string | null = null;
  return {
    claim(key) {
      if (current === key) return false;
      current = key;
      return true;
    },
    release(key) {
      if (current === key) current = null;
    },
    claimed: key => current === key,
  };
}

export async function fetchBotDefaults(): Promise<LoadBotsResult> {
  try {
    const r = await fetch('/api/bots');
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const error = body?.error
        ? `HTTP ${r.status}: ${body.error}${body.path ? ` (${body.path})` : ''}`
        : `HTTP ${r.status}`;
      return { bots: [], error };
    }
    if (!body || !Array.isArray(body.bots)) {
      return { bots: [], error: 'unexpected response shape (no `bots` array)' };
    }
    publishProviderRoster('lark',body.bots.length);
    return { bots: body.bots as BotDefaultsRow[], error: null };
  } catch (e: any) {
    return { bots: [], error: e?.message ?? String(e) };
  }
}

export { resolveSubstituteTarget } from './substitute-target-api.js';
export type { SubstituteTargetResolution } from './substitute-target-api.js';

/** Machine-wide prompt-cache default from GET /api/settings; null when unset
 *  or unreadable (the bot section then resolves against built-in defaults). */
export async function fetchGlobalPromptCache(): Promise<import('../../services/prompt-cache-policy.js').PromptCacheConfig | null> {
  try {
    const r = await fetch('/api/settings');
    if (!r.ok) return null;
    const body = await r.json().catch(() => ({}));
    const { readPromptCacheConfig } = await import('../../services/prompt-cache-policy.js');
    return readPromptCacheConfig(body?.settings?.promptCache) ?? null;
  } catch {
    return null;
  }
}

/** Machine-wide `providerRecovery` and `promptCache` from GET /api/settings
 *  (the bot section resolves its blanks and the cache-following default
 *  against them); nulls when unset or unreadable. */
export async function fetchGlobalProviderRecovery(): Promise<{
  providerRecovery: import('../../services/provider-recovery-policy.js').ProviderRecoveryConfig | null;
  promptCache: import('../../services/prompt-cache-policy.js').PromptCacheConfig | null;
}> {
  try {
    const r = await fetch('/api/settings');
    if (!r.ok) return { providerRecovery: null, promptCache: null };
    const body = await r.json().catch(() => ({}));
    const { readProviderRecoveryConfig } = await import('../../services/provider-recovery-policy.js');
    const { readPromptCacheConfig } = await import('../../services/prompt-cache-policy.js');
    return {
      providerRecovery: readProviderRecoveryConfig(body?.settings?.providerRecovery) ?? null,
      promptCache: readPromptCacheConfig(body?.settings?.promptCache) ?? null,
    };
  } catch {
    return { providerRecovery: null, promptCache: null };
  }
}

/** Machine-wide execution admission defaults used to preview a Bot override.
 * Unreadable/redacted settings fail to null; the daemon remains the write authority. */
export async function fetchGlobalExecutionConcurrency(): Promise<import('../../core/execution-capacity-policy.js').ExecutionConcurrencyConfig | null> {
  try {
    const response = await fetch('/api/settings');
    if (!response.ok) return null;
    const body = await response.json().catch(() => ({}));
    const { normalizeExecutionConcurrencyConfig } = await import('../../core/execution-capacity-policy.js');
    return normalizeExecutionConcurrencyConfig(body?.settings?.executionConcurrency) ?? null;
  } catch {
    return null;
  }
}

/** Machine-wide Compiled Wiki default from GET /api/settings; null when unset or redacted. */
export async function fetchGlobalCompiledWiki(): Promise<import('../../core/wiki/types.js').CompiledWikiConfig | null> {
  try {
    const response = await fetch('/api/settings');
    if (!response.ok) return null;
    const body = await response.json().catch(() => ({}));
    const { normalizeCompiledWikiConfig } = await import('../../core/wiki/types.js');
    return normalizeCompiledWikiConfig(body?.settings?.compiledWiki) ?? null;
  } catch {
    return null;
  }
}

/** Machine-wide reply-card footer brand switch from GET /api/settings.
 *  Fail-OPEN: any fetch/shape error returns true (per-bot editing stays usable)
 *  rather than wrongly greying the field — the server is the enforcement point
 *  anyway, this flag only drives the disabled UI state. */
export async function fetchCardBrandLabelEnabled(): Promise<boolean> {
  // A write or a newer settings read may finish while this request is in flight.
  // Retry a superseded read once rather than returning its stale value to the
  // caller; a confirmed write already in the snapshot answers immediately.
  for (let attempt = 0; attempt < 2; attempt++) {
    const cached = cachedCardBrandLabelEnabled();
    if (cached !== undefined) return cached;
    const generation = beginDashboardSettingsRead();
    try {
      const r = await fetch('/api/settings');
      if (!r.ok) return cachedCardBrandLabelEnabled() ?? true;
      const body = await r.json().catch(() => ({}));
      // Present even for tokenless public-readOnly visitors (not redacted).
      const enabled = body?.settings?.cardBrandLabel !== false;
      if (acceptDashboardSettingsRead({ cardBrandLabel: enabled }, generation)) return enabled;
      const current = cachedCardBrandLabelEnabled();
      if (current !== undefined) return current;
    } catch {
      return cachedCardBrandLabelEnabled() ?? true;
    }
  }
  return cachedCardBrandLabelEnabled() ?? true;
}

export async function fetchCliOptions(): Promise<CliOptionsState> {
  try {
    // `?probe=none` 显式跳过开放平台登录态探测（一趟 1-4s 的实时飞书往返）。
    // 本页的 CliOptionsState 不含 webSession 字段，付了钱也拿不到手。
    //
    // 之所以是「本页 opt-out」而不是「服务端默认不探测」：路由 chunk 带
    // immutable 长缓存，dashboard 重启后已加载的旧 chunk 仍会请求裸端点；裸端点
    // 一旦默认不探测，旧 chunk 会把「字段缺席」判成未登录、把用户推去扫码。
    // 详见 dashboard.ts 里 /api/cli-options 的注释。
    const r = await fetch('/api/cli-options?probe=none');
    const body = await r.json().catch(() => ({}));
    if (!r.ok || !Array.isArray(body?.options)) return fallbackCliOptionsState;
    const options: CliOption[] = body.options
      .filter((o: any) => o && typeof o.id === 'string' && typeof o.label === 'string')
      .map((o: any) => ({
        ...o,
        // 容错：缺失/非数组 → []；空数组由 cliSearchTerms 回退到 command。
        searchTerms: Array.isArray(o.searchTerms)
          ? o.searchTerms.filter((term: unknown): term is string => typeof term === 'string')
          : [],
        // 容错：缺失/非数组 → []，候选合并走 mergeModelCandidates。
        modelChoices: Array.isArray(o.modelChoices)
          ? o.modelChoices.filter((m: unknown): m is string => typeof m === 'string')
          : [],
      }));
    const ttadkModelDefault = typeof body.ttadkModelDefault === 'string' && body.ttadkModelDefault.trim()
      ? body.ttadkModelDefault.trim()
      : fallbackCliOptionsState.ttadkModelDefault;
    const ttadkModelSuggestions = Array.isArray(body.ttadkModelSuggestions)
      ? body.ttadkModelSuggestions.filter((s: unknown): s is string => typeof s === 'string')
      : [];
    return {
      options: options.length ? options : fallbackCliOptions,
      ttadkModelDefault,
      ttadkModelSuggestions,
    };
  } catch {
    return fallbackCliOptionsState;
  }
}

export function qoderPermissionModeChoices(disableCliBypass?: boolean): readonly QoderPermissionMode[] {
  return allowedQoderPermissionModes(disableCliBypass);
}

export function fmtSince(since: number): string {
  if (!since) return '—';
  const d = new Date(since);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString();
}
