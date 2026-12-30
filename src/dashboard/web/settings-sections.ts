// 全局设置页的区块清单：设置页左侧导航和 ⌘K 设置索引都从这里生成。放在这个轻量
// 模块里：⌘K 索引（入口包）要按它生成条目，设置页本身很重。

export interface SettingsSection {
  /** settings 页 SettingsBlock 的 DOM id：导航点击滚到它，深链 `#/settings?section=<id>` 也落到它。 */
  id: string;
  module: string;
  /** 区块标题的 i18n key，也是导航项的文字。 */
  section: string;
  /** 区块内字段标题的 i18n key；深链带 `field=<key>` 时页面会闪烁定位到该行。 */
  fields: readonly string[];
  /** 区块的其它叫法（i18n key），例如页面标题和设置侧栏用词不同时两种都能搜到。 */
  aliasKeys?: readonly string[];
}

/**
 * 顺序就是设置页上区块的渲染顺序（导航按它排，单测按页面实际渲染校验）。
 * settings 页新增区块 / 字段时同步这里（单测校验 key 都有译文）。
 */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  { id: 'settings-access', module: 'settings.moduleGeneral', section: 'settings.sectionAccess', fields: ['settings.publicReadOnly', 'settings.trustLocalPeer', 'settings.remoteAccess', 'settings.oauthRedirectBase'] },
  { id: 'settings-lark-openapi', module: 'settings.moduleGeneral', section: 'settings.sectionLarkOpenApi', fields: ['settings.feishuOpenApiBaseUrl', 'settings.larkOpenApiBaseUrl'] },
  { id: 'settings-sessions', module: 'settings.moduleGeneral', section: 'settings.sectionSessions', fields: ['settings.sessionTitleMode'] },
  { id: 'settings-cards', module: 'settings.moduleGeneral', section: 'settings.sectionCards', fields: ['settings.modelQueueNotify', 'settings.cardBrandLabel', 'settings.openTerminalInFeishu', 'settings.sidebarLinkDomains', 'settings.taskProgressInCard', 'settings.taskProgressMinSteps', 'settings.stuckCardInitiatorKeys', 'settings.enableLocalCliOpen', 'settings.localCliOpenMode'] },
  { id: 'settings-group-creation', module: 'settings.moduleGeneral', section: 'settings.sectionGroupCreation', fields: ['settings.groupNamePrefix', 'settings.groupOwnerNotice'] },
  { id: 'settings-bot-to-bot', module: 'settings.moduleGeneral', section: 'settings.sectionBotToBot', fields: ['settings.botToBotSerialInput', 'settings.botLoopBreaker', 'settings.botLoopBreakerLimit'] },
  {
    id: 'settings-experimental',
    module: 'settings.moduleGeneral',
    section: 'settings.sectionExperimental',
    fields: [
      'settings.chatBotDiscovery',
      'settings.codexRpcInput',
      'settings.autoUpgradeCodexSessions',
      'settings.terminalEffortWriteback',
      'settings.bypassCodexHookTrust',
      'settings.hideCodexRateLimitModelNudge',
      'settings.codexNotifier',
      'settings.noVisibleOutputHint',
      'settings.crossPrincipalInterruption',
      'settings.scheduleChildOneShot',
      'settings.scheduleDelegationCreate',
      'settings.scheduleDelegationSelfManage',
      'settings.scheduleBotGrants',
    ],
  },
  { id: 'settings-overload', module: 'settings.moduleGeneral', section: 'settings.sectionHostOverloadAlert', fields: ['settings.hostOverloadAlert'] },
  { id: 'settings-whiteboard', module: 'settings.moduleGeneral', section: 'settings.sectionWhiteboard', fields: ['settings.whiteboardEnable'] },
  { id: 'settings-workflow', module: 'settings.moduleGeneral', section: 'settings.sectionWorkflow', fields: ['settings.workflowEnable', 'settings.workflowNodeExecutorBot', 'settings.workflowHandoffIdentity'] },
  { id: 'settings-multi-topic', module: 'settings.moduleGeneral', section: 'settings.sectionMultiTopic', fields: ['settings.multiTopicEnable'] },
  {
    id: 'settings-task-routing',
    module: 'settings.moduleGeneral',
    section: 'settings.sectionTaskRouting',
    fields: [
      'settings.taskRoutingEnable',
      'settings.taskRoutingPolicy',
      'settings.taskRoutingMatcherMode',
      'settings.taskRoutingMatcherBot',
      'settings.taskRoutingMatcherTimeout',
    ],
  },
  { id: 'settings-repo-picker', module: 'settings.moduleGeneral', section: 'settings.sectionRepoPicker', fields: ['settings.repoPickerMode'] },
  { id: 'settings-worktree', module: 'settings.moduleGeneral', section: 'settings.sectionWorktree', fields: ['settings.worktreeRoot'] },
  { id: 'settings-session-temp', module: 'settings.moduleGeneral', section: 'settings.sectionSessionTemp', fields: ['settings.sessionTmpRoot', 'settings.sessionTmpIdleMaxDays'] },
  { id: 'settings-schedule', module: 'settings.moduleGeneral', section: 'settings.sectionSchedule', fields: ['settings.scheduleTimeZone', 'settings.sessionCleanupEnable', 'settings.sessionCleanupArchiveCodex'] },
  { id: 'settings-prompt-cache', module: 'settings.moduleGeneral', section: 'settings.sectionPromptCache', fields: ['promptCache.ttl', 'promptCache.keepalive'] },
  { id: 'settings-provider-recovery', module: 'settings.moduleGeneral', section: 'settings.sectionProviderRecovery', fields: ['providerRecovery.enabled', 'providerRecovery.maxWaitMinutes'] },
  { id: 'settings-execution-concurrency', module: 'settings.moduleGeneral', section: 'settings.sectionExecutionConcurrency', fields: [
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
  { id: 'settings-compiled-wiki', module: 'settings.moduleGeneral', section: 'settings.sectionCompiledWiki', fields: [
    'settings.compiledWikiRoot', 'settings.compiledWikiMaxLines', 'settings.compiledWikiMaxBytes',
  ] },
  { id: 'settings-personal-substitute', module: 'settings.moduleGeneral', section: 'settings.sectionPersonalSubstitute', fields: [
    'settings.personalSubstituteEnabled',
    'settings.personalSubstituteTarget',
    'settings.personalSubstituteTransportGroup',
    'settings.personalSubstituteInbound',
    'settings.personalSubstituteEnableGroup',
    'settings.personalSubstituteRequireMention',
    'settings.personalSubstituteGroupPrefixes',
    'settings.personalSubstituteEnableDm',
    'settings.personalSubstituteOwnerDmStreamingCard',
    'settings.personalSubstituteDmPrefixes',
    'settings.personalSubstituteReplyMode',
    'settings.personalSubstituteTargets',
    'settings.personalSubstituteSignature',
    'settings.personalSubstituteCustomPrompt',
    'settings.personalHours',
    'settings.personalSubstituteGuestPolicyCurrent',
  ] },
  // 表格型区块在「通用设置」的瀑布流之后单独占满一行，所以排在通用设置最后。
  { id: 'settings-session-env', module: 'settings.moduleGeneral', section: 'sessionEnv.sectionTitle', fields: ['sessionEnv.tmuxTitle'] },
  { id: 'settings-api-tokens', module: 'settings.moduleGeneral', section: 'apiTokens.sectionTitle', fields: [] },
  { id: 'settings-vc', module: 'settings.moduleMeeting', section: 'settings.sectionVcMeetingAgent', fields: ['settings.vcMeetingAgent'] },
  { id: 'settings-autostart', module: 'settings.moduleSystem', section: 'settings.sectionAutostart', fields: ['settings.autostartToggle'] },
  { id: 'settings-maintenance', module: 'settings.moduleSystem', section: 'settings.sectionMaintenance', fields: ['settings.autoUpdate', 'settings.autoRestart', 'settings.notifyOnNewVersion', 'settings.builtinCodexUpdateSource', 'settings.httpProxy'] },
  { id: 'settings-update', module: 'settings.moduleSystem', section: 'settings.sectionUpdate', fields: [], aliasKeys: ['update.section'] },
];
