import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { botDefaultsPayload, botStatusPayload, botSummaryPayload, brandMapByAppId, mergeBotOncallFields, sparseOverridesFromRawBotConfig, withConfiguredCliId } from '../src/dashboard/bot-payload.js';
import { DEFAULT_SESSION_OWNER_REMINDER } from '../src/core/session-owner-reminder-config.js';

describe('dashboard bot payload helpers', () => {
  it('preserves group trace settings without enabling Oncall', () => {
    const defaultOncall = { enabled: false, workingDir: '', traceDir: '/trace',
      traceScope: 'all_chats' as const, traceIncludePrivate: true,
      traceGroupNameRegexEnabled: false, traceGroupNameRegex: '^incident' };
    expect(botDefaultsPayload({ larkAppId: 'app' }, { defaultOncall }).defaultOncall).toEqual(defaultOncall);
  });

  it('keeps saved document delivery choices in online and offline rows, defaulting missing or malformed values off', () => {
    for (const [saved, expected] of [[true, true], [false, false], [undefined, false], ['true', false], [null, false]]) {
      const raw = { larkBotDocumentDelivery: saved };
      expect(botDefaultsPayload({ larkAppId: 'app' }, raw).larkBotDocumentDelivery).toBe(expected);
      expect(botDefaultsPayload({ larkAppId: 'app' }, sparseOverridesFromRawBotConfig(raw)).larkBotDocumentDelivery).toBe(expected);
    }
  });
  it('preserves silent worktree notices in online and offline settings, with notices enabled by default', () => {
    for (const raw of [{}, { defaultWorkingDirAutoWorktreeNotify: true }, { defaultWorkingDirAutoWorktreeNotify: false }]) {
      const expected = raw.defaultWorkingDirAutoWorktreeNotify !== false;
      expect(botDefaultsPayload({ larkAppId: 'app' }, raw).defaultWorkingDirAutoWorktreeNotify).toBe(expected);
      expect(botDefaultsPayload({ larkAppId: 'app' }, sparseOverridesFromRawBotConfig(raw)).defaultWorkingDirAutoWorktreeNotify).toBe(expected);
    }
  });
  it('preserves whether visibility writes are pending, with unknown status for older daemons', () => {
    const bot = { larkAppId: 'visibility-payload' };
    for (const pending of [true, false]) {
      expect(botDefaultsPayload(bot, { cardVisibilityWritePending: pending }).cardVisibilityWritePending).toBe(pending);
    }
    expect(botDefaultsPayload(bot, {}).cardVisibilityWritePending).toBeUndefined();
  });
  it('exposes whether command triggers and blocked users are customized without their contents', () => {
    const bot = { larkAppId: 'demo-bot' };
    const row = botDefaultsPayload(bot, { commandTriggersConfigured: true, blockedUsersConfigured: true,
      commandTriggers: { commands: ['demo'] }, blockedUsers: ['demo-user'] });
    expect(row).toMatchObject({ commandTriggersConfigured: true, blockedUsersConfigured: true });
    expect(row).not.toHaveProperty('commandTriggers');
    expect(row).not.toHaveProperty('blockedUsers');
    const oldDaemon = botDefaultsPayload(bot, {});
    expect({
      commandTriggersConfigured: oldDaemon.commandTriggersConfigured,
      blockedUsersConfigured: oldDaemon.blockedUsersConfigured,
    }).toEqual({ commandTriggersConfigured: undefined, blockedUsersConfigured: undefined });
    expect(botDefaultsPayload(bot, { commandTriggersConfigured: false, blockedUsersConfigured: false }))
      .toMatchObject({ commandTriggersConfigured: false, blockedUsersConfigured: false });
  });

  it('keeps the saved prompt-injection mode on offline recovery rows and lets the daemon value win online', () => {
    // Offline rows have no daemon oncall payload (`j`): the saved bots.json mode
    // must survive instead of being projected as default, otherwise the Agent
    // sync gate falsely locks the apply action for every linked Bot.
    expect(botDefaultsPayload({ larkAppId: 'offline-none', promptInjection: 'none' }, {}).promptInjection).toBe('none');
    expect(botDefaultsPayload({ larkAppId: 'offline-default', promptInjection: 'default' }, {}).promptInjection).toBe('default');
    expect(botDefaultsPayload({ larkAppId: 'offline-unset' }, {}).promptInjection).toBe('default');
    // Online rows: an explicit daemon value is authoritative even if the descriptor differs.
    expect(botDefaultsPayload({ larkAppId: 'online', promptInjection: 'default' }, { promptInjection: 'none' }).promptInjection).toBe('none');
    expect(botDefaultsPayload({ larkAppId: 'online', promptInjection: 'none' }, { promptInjection: 'default' }).promptInjection).toBe('default');
  });

  it('keeps the saved mode on the early error rows used when the daemon IPC is unreachable', () => {
    // The /api/bots handler returns botDefaultsPayload(d, undefined, error) both
    // for a non-2xx oncall response (`http_<status>`) and a thrown IPC fetch.
    // The error early-return must still carry the saved bots.json mode; otherwise
    // the Agent sync gate treats the row as default and locks the whole scope.
    for (const error of ['http_503', 'fetch failed']) {
      const row = botDefaultsPayload({ larkAppId: 'ipc-down', promptInjection: 'none' }, undefined, error);
      expect(row).toMatchObject({ online: true, error });
      expect(row.promptInjection).toBe('none');
    }
    // A descriptor without a saved mode still projects to default on error rows.
    expect(botDefaultsPayload({ larkAppId: 'ipc-down-default' }, undefined, 'http_500').promptInjection).toBe('default');
  });

  it('keeps absent reaction settings distinct from explicit defaults and preserves offline values', () => {
    const bot = { larkAppId: 'app' };
    const wire = (row: ReturnType<typeof botDefaultsPayload>) => JSON.parse(JSON.stringify(row));
    const legacy = wire(botDefaultsPayload(bot, { disableStreamingCard: true }));
    expect(legacy).not.toHaveProperty('receivedReactionEmoji');
    expect(legacy).not.toHaveProperty('doneReactionEmoji');
    expect(wire(botDefaultsPayload(bot, { receivedReactionEmoji: null, doneReactionEmoji: 'THANKS' })))
      .toMatchObject({ receivedReactionEmoji: null, doneReactionEmoji: 'THANKS' });
    expect(wire(botDefaultsPayload(bot, sparseOverridesFromRawBotConfig({ doneReactionEmoji: 'THANKS' }))))
      .toMatchObject({ receivedReactionEmoji: null, doneReactionEmoji: 'THANKS' });
  });

  it('preserves reactionEventTrigger in online and offline rows and normalizes malformed values to off', () => {
    const enabled = { enabled: true, emojis: ['OK'] };
    expect(botDefaultsPayload({ larkAppId: 'app' }, { reactionEventTrigger: enabled }).reactionEventTrigger).toEqual(enabled);
    expect(sparseOverridesFromRawBotConfig({ reactionEventTrigger: enabled }).reactionEventTrigger).toEqual(enabled);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { reactionEventTrigger: 'OK' }).reactionEventTrigger).toBeNull();
    expect(sparseOverridesFromRawBotConfig({ reactionEventTrigger: { enabled: false } }).reactionEventTrigger).toBeNull();
  });

  it('preserves valid owner reminders for offline bots and degrades missing or malformed values to null', () => {
    const saved = { ...DEFAULT_SESSION_OWNER_REMINDER, enabled: true };
    expect(sparseOverridesFromRawBotConfig({ sessionOwnerReminder: saved }).sessionOwnerReminder).toEqual(saved);
    expect(sparseOverridesFromRawBotConfig({}).sessionOwnerReminder).toBeNull();
    expect(sparseOverridesFromRawBotConfig({ sessionOwnerReminder: { enabled: true } }).sessionOwnerReminder).toBeNull();
  });

  it.each([
    [false, false],
    [true, true],
    [undefined, true],
    ['false', true],
    [null, true],
    [0, true],
  ])('preserves saved folded layout %s in offline recovery', (saved, expected) => {
    const raw = { streamingCardFoldedLayout: saved, larkToolBinding: false };
    const before = { ...raw };
    const overrides = sparseOverridesFromRawBotConfig(raw);
    const payload = botDefaultsPayload({ larkAppId: 'app' }, overrides);
    expect(payload.streamingCardFoldedLayout).toBe(expected);
    expect(payload.larkToolBinding).toBe(false);
    expect(raw).toEqual(before);
  });
  it('preserves saved suppressResumeSuccessNotice in offline sparse recovery', () => {
    // 复审 R2 阻断：sparseOverridesFromRawBotConfig 的显式字段表漏了该键，
    // daemon 离线/稀疏聚合行把已保存的静默开关显示成默认关闭。
    const overrides = sparseOverridesFromRawBotConfig({ suppressResumeSuccessNotice: true });
    expect(overrides.suppressResumeSuccessNotice).toBe(true);
    const row = botDefaultsPayload({ larkAppId: 'app' }, overrides);
    expect(row.suppressResumeSuccessNotice).toBe(true);

    const explicitOff = sparseOverridesFromRawBotConfig({ suppressResumeSuccessNotice: false });
    expect(explicitOff.suppressResumeSuccessNotice).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, explicitOff).suppressResumeSuccessNotice).toBe(false);

    expect(sparseOverridesFromRawBotConfig({}).suppressResumeSuccessNotice).toBeUndefined();
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).suppressResumeSuccessNotice).toBe(false);
  });

  it('preserves explicit silentTurnReceipt false in offline sparse recovery and defaults on', () => {
    const explicitOff = sparseOverridesFromRawBotConfig({ silentTurnReceipt: false });
    expect(explicitOff.silentTurnReceipt).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, explicitOff).silentTurnReceipt).toBe(false);

    const explicitOn = sparseOverridesFromRawBotConfig({ silentTurnReceipt: true });
    expect(explicitOn.silentTurnReceipt).toBe(true);

    expect(sparseOverridesFromRawBotConfig({}).silentTurnReceipt).toBeUndefined();
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).silentTurnReceipt).toBe(true);
  });

  it('preserves explicit silentTurnRecheck true in offline sparse recovery and defaults off', () => {
    const explicitOn = sparseOverridesFromRawBotConfig({ silentTurnRecheck: true });
    expect(explicitOn.silentTurnRecheck).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, explicitOn).silentTurnRecheck).toBe(true);

    expect(sparseOverridesFromRawBotConfig({ silentTurnRecheck: false }).silentTurnRecheck).toBe(false);
    expect(sparseOverridesFromRawBotConfig({}).silentTurnRecheck).toBeUndefined();
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).silentTurnRecheck).toBe(false);
  });

  it('exposes folded layout as default-on and preserves explicit classic layout', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).streamingCardFoldedLayout).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { streamingCardFoldedLayout: false }).streamingCardFoldedLayout).toBe(false);
  });
  it('shows persisted legacy CoT preferences with explicit canonical values taking precedence', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, { thinkingCard: false }).cotEnabled).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { thinkingCard: false, cotEnabled: true }).cotEnabled).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { thinkingCard: true, cotEnabled: false }).cotEnabled).toBe(false);
  });

  it('preserves explicit CoT choices through offline adaptive sparse recovery', () => {
    for (const raw of [
      { adaptiveReplies: true, cotEnabled: true },
      { adaptiveReplies: true, thinkingCard: true },
      { adaptiveReplies: true, thinkingCard: true, cotEnabled: false },
      { adaptiveReplies: true },
      { cotEnabled: false },
      { thinkingCard: false },
    ]) {
      const direct = botDefaultsPayload({ larkAppId: 'app' }, raw).cotEnabled;
      const offline = botDefaultsPayload({ larkAppId: 'app' }, sparseOverridesFromRawBotConfig(raw)).cotEnabled;
      expect(offline).toBe(direct);
    }
    expect(botDefaultsPayload({ larkAppId: 'app' }, sparseOverridesFromRawBotConfig({ adaptiveReplies: true, cotEnabled: true })).cotEnabled).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, sparseOverridesFromRawBotConfig({ adaptiveReplies: true, thinkingCard: true })).cotEnabled).toBe(true);
    expect(sparseOverridesFromRawBotConfig({}).cotEnabled).toBeUndefined();
    expect(sparseOverridesFromRawBotConfig({}).thinkingCard).toBeUndefined();
  });

  it('passes the daemon\'s scratch capability probe through, and null for an older daemon without one', () => {
    const cap = { platform: 'linux', summary: 'disk-only', undecided: [], submountsReadOnly: true, autoInstall: false };
    expect(botDefaultsPayload({ larkAppId: 'app' }, { scratchCapability: cap }).scratchCapability).toEqual(cap);
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).scratchCapability).toBeNull();
    expect(botDefaultsPayload({ larkAppId: 'app' }, { scratchCapability: 'bogus' }).scratchCapability).toBeNull();
  });

  it('maps retired final-only settings to a dynamic reply with the separate status card off', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, { replyCardMode: 'final-only' }))
      .toMatchObject({ replyCardMode: 'unified', disableStreamingCard: true });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { replyCardMode: 'unified' }))
      .toMatchObject({ replyCardMode: 'unified', disableStreamingCard: false });
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}))
      .toMatchObject({ replyCardMode: 'legacy', disableStreamingCard: false });
  });

  it('shows cotShowThinking as on unless explicitly false and preserves explicit false in offline sparse recovery', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).cotShowThinking).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { cotShowThinking: true }).cotShowThinking).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { cotShowThinking: false }).cotShowThinking).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { cotShowThinking: 'false' as unknown as boolean }).cotShowThinking).toBe(true);
    expect(sparseOverridesFromRawBotConfig({ cotShowThinking: false }).cotShowThinking).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, sparseOverridesFromRawBotConfig({ cotShowThinking: false })).cotShowThinking).toBe(false);
    expect(sparseOverridesFromRawBotConfig({}).cotShowThinking).toBeUndefined();
  });

  it('shows unified-card tool visibility as on unless the raw config explicitly hides it', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).replyCardShowTools).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { replyCardShowTools: true }).replyCardShowTools).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { replyCardShowTools: false }).replyCardShowTools).toBe(false);
    // A hand-edited string does not silently turn tools off (same convention as the other default-on booleans).
    expect(botDefaultsPayload({ larkAppId: 'app' }, { replyCardShowTools: 'false' as unknown as boolean }).replyCardShowTools).toBe(true);
  });

  it('keeps topicStartConfirm off unless explicitly enabled and preserves it in offline recovery', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).topicStartConfirm).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { topicStartConfirm: true }).topicStartConfirm).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { topicStartConfirm: 'true' }).topicStartConfirm).toBe(false);
    expect(sparseOverridesFromRawBotConfig({ topicStartConfirm: true }).topicStartConfirm).toBe(true);
    expect(sparseOverridesFromRawBotConfig({}).topicStartConfirm).toBeUndefined();
  });

  it('keeps every editable Bot Defaults field in the aggregated /api/bots row', () => {
    const row = botDefaultsPayload(
      {
        larkAppId: 'app_contract',
        botName: 'BotContract',
        cliId: 'codex',
        cliRuntime: { id: 'vendor-codex', executable: 'vendor-codex' },
        model: 'gpt-5',
        modelBackendVariant: 'max',
        serviceTier: 'priority',
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'GPT-5.6-Sol' } },
      },
      {},
    );
    const editableFields = [
      'larkAppId', 'botName', 'cliId', 'cliRuntime', 'model', 'modelBackendVariant', 'agentSelectionKey', 'online',
      'serviceTier',
      'displayName', 'larkBotName',
      'defaultOncall', 'defaultWorkingDir', 'defaultWorkingDirAutoWorktree',
      'autoboundChatCount', 'brandLabel',
      'sandbox', 'sandboxPaths', 'readIsolationSupported', 'backendType', 'defaultBackendType',
      'usageDisplay', 'showUsageQuota', 'costDisplay', 'usageSupported',
      'disableStreamingCard', 'hiddenStreamingCardButtons', 'pinStreamingCard', 'silentTurnReactions',
      'codexAppCleanInput', 'codexBrowser', 'codexBrowserAutoApproveOrigins', 'writableTerminalLinkInCard', 'goalStatusCard', 'followUpReply', 'foldBackgroundUpdates', 'privateCard',
      'cotEnabled', 'cotShowThinking', 'replyCardShowTools', 'senderTag', 'senderTagHideEmail', 'overloadAlert', 'botToBotSameDir', 'autoInviteOwnerOnGroupAdd', 'quotaFallbackBot',
      'autoStartOnGroupJoin', 'autoStartOnGroupJoinPrompt', 'autoStartOnGroupJoinSeed', 'autoStartOnGroupJoinSeedDefault',
      'groupJoinCommandEnabled', 'groupJoinCommand',
      'autoStartOnNewTopic', 'topicStartConfirm',
      'summaryRange', 'summaryMemory', 'summaryMemoryPath',
      'regularGroupReplyMode', 'regularGroupMentionMode', 'docSubscribeDefaultMode', 'docCommentDefaultChatId',
      'substituteMode', 'feedback', 'replyStyle', 'askOptionLayout',
      'restrictGrantCommands', 'autoGrantRequestCards', 'p2pOpen', 'scheduleCreateByTalkers', 'workflowAutoApproveHumanGates', 'autoApprovePermissionRequests', 'grantRequestToOwnerDm',
      'grantDefaultDurationMs', 'messageQuotaDefaultLimit', 'p2pMode',
      'envelopeInjection', 'replyDelivery', 'replyDeliveryDefault', 'replyDeliverySupported', 'codexAuthSync', 'triggerUserAuth',
      'skillInjection', 'skillInjectionDefault', 'skillInjectionSupport',
      'maxLiveWorkers', 'idleSuspendMinutes', 'logicalSessionCount', 'residentSessionCount', 'dormantSessionCount',
      'nativeSubagentRuntime',
      'sessionOwnerReminder',
      'startupCommands', 'customPassthroughCommands', 'disabledPassthroughCommands', 'canTalkDaemonCommands', 'launchShell', 'env', 'envKeys', 'envPolicy',
      'riff', 'skills', 'herdr', 'taskRouting',
    ];
    expect(Object.keys(row)).toEqual(expect.arrayContaining(editableFields));
  });

  it('passes the live oncall binding count through next to the autobound count; an older daemon yields null', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, { autoboundChatCount: 1052, oncallChatCount: 0 }))
      .toMatchObject({ autoboundChatCount: 1052, oncallChatCount: 0 });
    // 旧 daemon 不回 oncallChatCount：不能补成 0（会被读成「已全部解绑」），也不能拿累计数顶上。
    expect(botDefaultsPayload({ larkAppId: 'app' }, { autoboundChatCount: 1052 }))
      .toMatchObject({ autoboundChatCount: 1052, oncallChatCount: null });
  });

  it('defaults foldBackgroundUpdates to true, preserves explicit false, sanitizes non-booleans, and keeps sparse offline overrides', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).foldBackgroundUpdates).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { foldBackgroundUpdates: true }).foldBackgroundUpdates).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { foldBackgroundUpdates: false }).foldBackgroundUpdates).toBe(false);
    expect(botDefaultsPayload({ larkAppId: 'app' }, { foldBackgroundUpdates: 'false' }).foldBackgroundUpdates).toBe(true);
    expect(sparseOverridesFromRawBotConfig({ foldBackgroundUpdates: true }).foldBackgroundUpdates).toBe(true);
    expect(sparseOverridesFromRawBotConfig({ foldBackgroundUpdates: false }).foldBackgroundUpdates).toBe(false);
    expect(sparseOverridesFromRawBotConfig({}).foldBackgroundUpdates).toBeUndefined();
  });

  it('passes the shared-bot sandbox advice inputs through, degrading missing/malformed values to null', () => {
    const row = botDefaultsPayload({ larkAppId: 'app' }, {
      allowedUsersCount: 3,
      oncallSharedChatCount: 2,
      allowedChatGroupsCount: 1,
      localSandboxApplies: false, sandboxCapable: false,
      effectiveSandboxMode: 'oncall',
    });
    // Deleting the daemon-side field must surface as null here, not undefined:
    // the advice component treats null as "old daemon" and falls back safely.
    expect(row).toMatchObject({
      allowedUsersCount: 3, oncallSharedChatCount: 2,
      allowedChatGroupsCount: 1, localSandboxApplies: false, sandboxCapable: false, effectiveSandboxMode: 'oncall',
    });
    const old = botDefaultsPayload({ larkAppId: 'app' }, {});
    expect(old).toMatchObject({
      allowedUsersCount: null, oncallSharedChatCount: null,
      allowedChatGroupsCount: null, localSandboxApplies: null, sandboxCapable: null, effectiveSandboxMode: null,
    });
    const bad = botDefaultsPayload({ larkAppId: 'app' }, {
      allowedUsersCount: '3', oncallSharedChatCount: {},
      allowedChatGroupsCount: [1], localSandboxApplies: 'no', sandboxCapable: 0, effectiveSandboxMode: 'bwrap',
    });
    expect(bad).toMatchObject({
      allowedUsersCount: null, oncallSharedChatCount: null,
      allowedChatGroupsCount: null, localSandboxApplies: null, sandboxCapable: null, effectiveSandboxMode: null,
    });
  });

  it('passes the herdr placement block through to the browser, degrading non-objects to null', () => {
    const herdr = { sessionName: 'default', placement: 'split', tab: '3', splitDirection: 'right', chatTypes: ['group'] };
    expect(botDefaultsPayload({ larkAppId: 'app' }, { herdr })).toMatchObject({ herdr });
    expect(botDefaultsPayload({ larkAppId: 'app' }, {})).toMatchObject({ herdr: null });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { herdr: null })).toMatchObject({ herdr: null });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { herdr: ['split'] })).toMatchObject({ herdr: null });
  });

  it('carries the saved herdr block through offline sparse recovery, normalized like the daemon projection', () => {
    // #4994：daemon 离线时 /api/bots 的恢复行只从 bots.json 取 sparse overrides；
    // 漏 herdr 会让离线行把已保存放置显示成空草稿。
    const rawHerdr = {
      sessionName: '  default  ',
      placement: 'split',
      workspace: 'ws-1',
      tab: '3',
      splitDirection: 'right',
      chatTypes: ['group', 'group', 'bogus'],
      unknownField: 'dropped',
    };
    const overrides = sparseOverridesFromRawBotConfig({ herdr: rawHerdr });
    expect(overrides.herdr).toEqual({
      sessionName: 'default',
      placement: 'split',
      workspace: 'ws-1',
      tab: '3',
      splitDirection: 'right',
      chatTypes: ['group'],
    });
    expect(botDefaultsPayload({ larkAppId: 'app' }, overrides).herdr).toEqual(overrides.herdr);
    // 缺省 / 空对象 / null / 非对象手改值都回 null，与在线缺省形状一致。
    expect(sparseOverridesFromRawBotConfig({}).herdr).toBeNull();
    expect(sparseOverridesFromRawBotConfig({ herdr: {} }).herdr).toBeNull();
    expect(sparseOverridesFromRawBotConfig({ herdr: null }).herdr).toBeNull();
    expect(sparseOverridesFromRawBotConfig({ herdr: 'split' }).herdr).toBeNull();
  });

  it('round-trips the task-routing profile for the participation switch and drops malformed edits', () => {
    const taskRouting = { enabled: true, costTier: 'low', strengths: '小修', limitations: '不做迁移' };
    expect(botDefaultsPayload({ larkAppId: 'app' }, { taskRouting }).taskRouting).toEqual(taskRouting);
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).taskRouting).toBeNull();
    expect(botDefaultsPayload({ larkAppId: 'app' }, { taskRouting: { enabled: true, costTier: 'ultra' } }).taskRouting).toBeNull();
  });

  it('keeps stored env names and env policy across a page refresh (values stay write-only)', () => {
    // Regression: the aggregated row dropped envKeys/envPolicy, so after reload
    // the editor showed "∅" and the policy snapped back to inherit.
    const row = botDefaultsPayload({ larkAppId: 'app' }, {
      env: '',
      envKeys: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 42],
      envPolicy: { mode: 'strict', inherit: ['HTTPS_PROXY'] },
    });
    expect(row).toMatchObject({
      env: '',
      envKeys: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'],
      envPolicy: { mode: 'strict', inherit: ['HTTPS_PROXY'] },
    });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { envPolicy: { mode: 'bogus' } }))
      .toMatchObject({ envKeys: [], envPolicy: { mode: 'inherit' } });
  });

  it('exposes native subagent policy only in private Bot Defaults payloads', () => {
    const nativeSubagentRuntime = {
      model: { mode: 'custom' as const, value: 'GPT-5.6-Sol' },
      reasoningEffort: { mode: 'custom' as const, value: 'ultra' as const },
    };
    const descriptor = { larkAppId: 'app_traex', cliId: 'traex', nativeSubagentRuntime };

    expect(botDefaultsPayload(descriptor, {})).toMatchObject({ nativeSubagentRuntime });
    expect(botDefaultsPayload(descriptor, undefined, 'offline')).toMatchObject({ nativeSubagentRuntime });
    expect(botSummaryPayload(descriptor)).not.toHaveProperty('nativeSubagentRuntime');
  });

  it('normalizes the Codex auth policy to the upgrade-compatible shared default', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, {})).toMatchObject({ codexAuthSync: 'shared' });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { codexAuthSync: 'isolated' }))
      .toMatchObject({ codexAuthSync: 'isolated' });
  });

  it('exposes feedback policy only in private Bot Defaults payloads', () => {
    const feedback = { enabled: true, audience: 'requester' };
    expect(botDefaultsPayload({ larkAppId: 'app' }, { feedback })).toMatchObject({ feedback });
    expect(botSummaryPayload({ larkAppId: 'app' })).not.toHaveProperty('feedback');
  });

  it('normalizes quota fallback only in the private Bot Defaults payload', () => {
    const quotaFallbackBot = { enabled: true, targetAppId: 'cli_backup', kinds: ['rate'], message: ' Take over. ' };
    expect(botDefaultsPayload({ larkAppId: 'cli_source' }, { quotaFallbackBot }))
      .toMatchObject({ quotaFallbackBot: { ...quotaFallbackBot, message: 'Take over.' } });
    expect(botDefaultsPayload({ larkAppId: 'cli_source' }, { quotaFallbackBot: { ...quotaFallbackBot, targetAppId: 'ou_wrong' } }))
      .toMatchObject({ quotaFallbackBot: null });
    expect(botSummaryPayload({ larkAppId: 'cli_source' })).not.toHaveProperty('quotaFallbackBot');
  });

  it('carries the trigger-user auth policy through the aggregate, degrading unusable values to off', () => {
    const policy = {
      enabled: true,
      tools: ['lark-cli' as const],
      gitHost: 'code.example.com',
    };
    // An enabled policy survives whole — a refresh rebuilds the toggle, the tool
    // checkboxes and the fallback select from exactly this row.
    expect(botDefaultsPayload({ larkAppId: 'app' }, { triggerUserAuth: policy }))
      .toMatchObject({ triggerUserAuth: policy });

    // Off / older daemon that omits the field / explicitly disabled — all null,
    // which the toggle renders unchecked.
    expect(botDefaultsPayload({ larkAppId: 'app' }, {})).toMatchObject({ triggerUserAuth: null });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { triggerUserAuth: null }))
      .toMatchObject({ triggerUserAuth: null });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { triggerUserAuth: { enabled: false } }))
      .toMatchObject({ triggerUserAuth: { enabled: false, tools: ['lark-cli', 'bytedcli'] } });

    // A malformed policy must not throw here: this builds every bot row, so one
    // bad value would blank the whole Bot Defaults page rather than one toggle.
    expect(botDefaultsPayload({ larkAppId: 'app' }, { triggerUserAuth: { enabled: true, capabilities: ['bits'] } }))
      .toMatchObject({ triggerUserAuth: null });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { triggerUserAuth: 'yes' }))
      .toMatchObject({ triggerUserAuth: null });

    // Never in the public summary — it names which credential boundary a bot runs.
    expect(botSummaryPayload({ larkAppId: 'app' })).not.toHaveProperty('triggerUserAuth');
  });

  it('exposes only the normalized sparse reply style in private Bot Defaults payloads', () => {
    const replyStyle = {
      recipes: false,
      theme: 'vivid',
      recipePrompt: '  先说风险  ',
      layoutColors: { result: 'green', blocked: 'laser', unknown: 'blue' },
      layoutTags: { result: '', risk: '请确认', progress: 42 },
    };
    expect(botDefaultsPayload({ larkAppId: 'app' }, { replyStyle })).toMatchObject({
      replyStyle: {
        recipes: false,
        theme: 'vivid',
        recipePrompt: '先说风险',
        layoutColors: { result: 'green' },
        layoutTags: { result: '', risk: '请确认' },
      },
    });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { replyStyle: 'secret-looking-invalid' }))
      .toMatchObject({ replyStyle: null });
    expect(botSummaryPayload({ larkAppId: 'app' })).not.toHaveProperty('replyStyle');
  });

  it('exposes only the normalized ask option layout in private Bot Defaults payloads', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, { askOptionLayout: 'vertical' }))
      .toMatchObject({ askOptionLayout: 'vertical' });
    expect(botDefaultsPayload({ larkAppId: 'app' }, { askOptionLayout: 'compact' }))
      .toMatchObject({ askOptionLayout: 'compact' });
    // 非法手改值 fail-soft → null（compact 缺省），不原样透传给表单态
    expect(botDefaultsPayload({ larkAppId: 'app' }, { askOptionLayout: 'secret-looking-invalid' }))
      .toMatchObject({ askOptionLayout: null });
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}))
      .toMatchObject({ askOptionLayout: null });
    expect(botSummaryPayload({ larkAppId: 'app' })).not.toHaveProperty('askOptionLayout');
  });

  it('keeps executable runtime details out of public group roster summaries', () => {
    const cliRuntime = {
      id: 'vendor-codex',
      displayName: 'Vendor Codex',
      executable: 'vendor-codex',
      update: { provider: 'auto' as const },
    };
    expect(botSummaryPayload({
      larkAppId: 'cli_vendor',
      botName: 'Vendor Bot',
      botAvatarUrl: 'https://example.test/avatar.png',
      cliId: 'codex',
      cliRuntime,
      cliPathOverride: '/private/legacy/vendor-codex',
    })).toEqual({
      larkAppId: 'cli_vendor',
      botName: 'Vendor Bot',
      botAvatarUrl: 'https://example.test/avatar.png',
      cliId: 'codex',
    });
  });

  it('carries a legacy path only in the private Bot Defaults payload', () => {
    const daemon = {
      larkAppId: 'cli_legacy',
      cliId: 'codex',
      cliPathOverride: '/private/legacy/vendor-codex',
    };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({
      cliPathOverride: '/private/legacy/vendor-codex',
    });
    expect(botSummaryPayload(daemon)).toEqual({
      larkAppId: 'cli_legacy',
      botName: undefined,
      cliId: 'codex',
    });
  });

  it('keeps cliRuntime in both success and degraded Bot Defaults rows', () => {
    const cliRuntime = { id: 'vendor-codex', executable: 'vendor-codex' };
    const daemon = { larkAppId: 'cli_vendor', cliId: 'codex', cliRuntime };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ cliRuntime });
    expect(botDefaultsPayload(daemon, undefined, 'offline')).toMatchObject({ cliRuntime, error: 'offline' });
  });

  it('keeps dshProfile in both success and degraded Bot Defaults rows', () => {
    const daemon = { larkAppId: 'cli_dsh', cliId: 'dsh', dshProfile: 'custom-profile' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ dshProfile: 'custom-profile' });
    expect(botDefaultsPayload(daemon, undefined, 'offline')).toMatchObject({
      dshProfile: 'custom-profile',
      error: 'offline',
    });
  });

  it('includes authoritative cliId in /api/bots success and error rows', () => {
    const daemon = { larkAppId: 'cli_traex', botName: 'TraeX', cliId: 'traex', model: 'glm-5.1' };
    expect(botDefaultsPayload(daemon, { defaultOncall: { enabled: false } })).toMatchObject({
      larkAppId: 'cli_traex',
      botName: 'TraeX',
      cliId: 'traex',
      model: 'glm-5.1',
      online: true,
      defaultOncall: { enabled: false },
    });
    expect(botDefaultsPayload(daemon, undefined, 'http_503')).toMatchObject({
      larkAppId: 'cli_traex',
      botName: 'TraeX',
      cliId: 'traex',
      model: 'glm-5.1',
      online: true,
      error: 'http_503',
    });
  });

  it('passes through resident/dormant/logical session counts for the bot card', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, {
      logicalSessionCount: 83,
      residentSessionCount: 29,
      dormantSessionCount: 54,
    })).toMatchObject({
      logicalSessionCount: 83,
      residentSessionCount: 29,
      dormantSessionCount: 54,
    });
    expect(botDefaultsPayload(daemon, {})).toMatchObject({
      logicalSessionCount: 0,
      residentSessionCount: 0,
      dormantSessionCount: 0,
    });
  });

  it('projects slash-command config fields (customPassthrough / canTalkDaemon) as strings, defaulting to empty', () => {
    const daemon = { larkAppId: 'app_slash', botName: 'BotS', cliId: 'claude-code' };
    // 上游 IPC 给的是 space-joined 字符串 → 原样带出供 Dashboard 输入框回填。
    expect(botDefaultsPayload(daemon, {
      customPassthroughCommands: '/goal /export',
      disabledPassthroughCommands: '/usage /diff',
      canTalkDaemonCommands: '/status /help',
    })).toMatchObject({
      customPassthroughCommands: '/goal /export',
      disabledPassthroughCommands: '/usage /diff',
      canTalkDaemonCommands: '/status /help',
    });
    // 缺省（未配置）→ 空串，输入框显示 placeholder，不会渲染成 undefined。
    expect(botDefaultsPayload(daemon, {})).toMatchObject({
      customPassthroughCommands: '',
      disabledPassthroughCommands: '',
      canTalkDaemonCommands: '',
    });
    // 非字符串（异常上游）→ 兜底空串，绝不把对象/数组塞进输入框。
    expect(botDefaultsPayload(daemon, {
      customPassthroughCommands: ['/goal'] as any,
      disabledPassthroughCommands: ['/usage'] as any,
      canTalkDaemonCommands: 42 as any,
    })).toMatchObject({
      customPassthroughCommands: '',
      disabledPassthroughCommands: '',
      canTalkDaemonCommands: '',
    });
  });

  it('projects daemon-provided default CLI command names without inventing them for old daemons', () => {
    expect(botDefaultsPayload({ larkAppId: 'app' }, { defaultPassthroughCommands: ['/goal', '/model', 3, 'invalid'] }))
      .toMatchObject({ defaultPassthroughCommands: ['/goal', '/model'] });
    expect(botDefaultsPayload({ larkAppId: 'app' }, {}).defaultPassthroughCommands).toBeUndefined();
  });

  it('projects launchShell so the dashboard preserves it after refresh', () => {
    const daemon = { larkAppId: 'app_shell', botName: 'BotShell', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, { launchShell: '/usr/bin/zsh' })).toMatchObject({
      launchShell: '/usr/bin/zsh',
    });
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ launchShell: '' });
    expect(botDefaultsPayload(daemon, { launchShell: ['zsh'] as any })).toMatchObject({
      launchShell: '',
    });
  });

  it('preserves the default doc comment group online and offline', () => {
    const bot = { larkAppId: 'app' };
    const raw = { docCommentDefaultChatId: 'oc_team' };
    expect(botDefaultsPayload(bot, raw).docCommentDefaultChatId).toBe('oc_team');
    expect(botDefaultsPayload(bot, sparseOverridesFromRawBotConfig(raw)).docCommentDefaultChatId).toBe('oc_team');
    expect(botDefaultsPayload(bot, { docCommentDefaultChatId: 'om_topic' }).docCommentDefaultChatId).toBe('');
  });

  it('projects docSubscribeDefaultMode so the dashboard preserves it after refresh', () => {
    const daemon = { larkAppId: 'app_doc', botName: 'BotDoc', cliId: 'claude-code' };
    expect(botDefaultsPayload(daemon, { docSubscribeDefaultMode: 'all' })).toMatchObject({
      docSubscribeDefaultMode: 'all',
    });
    expect(botDefaultsPayload(daemon, {})).toMatchObject({
      docSubscribeDefaultMode: 'mention-only',
    });
    expect(botDefaultsPayload(daemon, { docSubscribeDefaultMode: 'invalid' })).toMatchObject({
      docSubscribeDefaultMode: 'mention-only',
    });
  });

  it('projects Codex App clean history mode as an explicit default-off boolean', () => {
    const daemon = { larkAppId: 'app_codex', botName: 'Codex', cliId: 'codex-app' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ codexAppCleanInput: false });
    expect(botDefaultsPayload(daemon, { codexAppCleanInput: true }))
      .toMatchObject({ codexAppCleanInput: true });
  });

  it('projects pinStreamingCard as an explicit default-off boolean', () => {
    const daemon = { larkAppId: 'app_pin', botName: 'Pin', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ pinStreamingCard: false });
    expect(botDefaultsPayload(daemon, { pinStreamingCard: true }))
      .toMatchObject({ pinStreamingCard: true });
    expect(botDefaultsPayload(daemon, { pinStreamingCard: false }))
      .toMatchObject({ pinStreamingCard: false });
    expect(botDefaultsPayload(daemon, { pinStreamingCard: 'true' }))
      .toMatchObject({ pinStreamingCard: false });
    expect(botDefaultsPayload(daemon, { pinStreamingCard: 1 }))
      .toMatchObject({ pinStreamingCard: false });
    expect(botDefaultsPayload(daemon, { pinStreamingCard: null }))
      .toMatchObject({ pinStreamingCard: false });
  });

  it('projects read-only hook envelope compatibility field as auto across all daemon payloads', () => {
    const daemon = { larkAppId: 'app_claude', botName: 'Claude', cliId: 'claude-code' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ envelopeInjection: 'auto' });
    expect(botDefaultsPayload(daemon, { envelopeInjection: 'auto' }))
      .toMatchObject({ envelopeInjection: 'auto' });
    expect(botDefaultsPayload(daemon, { envelopeInjection: 'off' }))
      .toMatchObject({ envelopeInjection: 'auto' });
    expect(botDefaultsPayload(daemon, { envelopeInjection: 'invalid' }))
      .toMatchObject({ envelopeInjection: 'auto' });
  });

  it('projects reply delivery effective value + CLI default + CLI support so the dashboard toggle survives refresh', () => {
    const daemon = { larkAppId: 'app_claude', botName: 'Claude', cliId: 'claude-code' };
    // 纯投影：daemon 没给就回 send（生效值与缺省值都由 daemon 端算，这里不重复 CLI 判断）。
    expect(botDefaultsPayload(daemon, {}))
      .toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: false });
    expect(botDefaultsPayload(daemon, { replyDelivery: 'transcript', replyDeliveryDefault: 'transcript', replyDeliverySupported: true }))
      .toMatchObject({ replyDelivery: 'transcript', replyDeliveryDefault: 'transcript', replyDeliverySupported: true });
    expect(botDefaultsPayload(daemon, { replyDelivery: 'send', replyDeliveryDefault: 'transcript', replyDeliverySupported: 'yes' }))
      .toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'transcript', replyDeliverySupported: false });
    expect(botDefaultsPayload(daemon, { replyDelivery: 'invalid', replyDeliveryDefault: 'invalid' }))
      .toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send' });
  });

  it('projects the usage-display mode, defaulting to streaming and honoring legacy/off', () => {
    const daemon = { larkAppId: 'app_usage', botName: 'Usage', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ usageDisplay: 'streaming' });
    expect(botDefaultsPayload(daemon, { usageDisplay: 'footer' }))
      .toMatchObject({ usageDisplay: 'footer' });
    expect(botDefaultsPayload(daemon, { usageDisplay: 'off' }))
      .toMatchObject({ usageDisplay: 'off' });
    // Legacy boolean projects to 'off'.
    expect(botDefaultsPayload(daemon, { showUsageInCardFooter: false }))
      .toMatchObject({ usageDisplay: 'off' });
    // showUsageQuota defaults to true; only explicit false disables.
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ showUsageQuota: true });
    expect(botDefaultsPayload(daemon, { showUsageQuota: false })).toMatchObject({ showUsageQuota: false });
    // costDisplay defaults to off; accepts usd/cny and preserves offline sparse overrides.
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ costDisplay: 'off' });
    expect(botDefaultsPayload(daemon, { costDisplay: 'usd' })).toMatchObject({ costDisplay: 'usd' });
    expect(botDefaultsPayload(daemon, { costDisplay: 'cny' })).toMatchObject({ costDisplay: 'cny' });
    expect(botDefaultsPayload(daemon, { costDisplay: 'eur' })).toMatchObject({ costDisplay: 'off' });
    expect(sparseOverridesFromRawBotConfig({ costDisplay: 'usd' }).costDisplay).toBe('usd');
    expect(sparseOverridesFromRawBotConfig({ costDisplay: 'off' }).costDisplay).toBeUndefined();
    expect(botDefaultsPayload(daemon, { usageSupported: true, usageQuotaSupported: false }))
      .toMatchObject({ usageSupported: true, usageQuotaSupported: false });
    expect(botDefaultsPayload(daemon, { usageSupported: false, usageQuotaSupported: true }))
      .toMatchObject({ usageSupported: false, usageQuotaSupported: true });
    expect(botDefaultsPayload(daemon, { usageSupported: true }).usageQuotaSupported).toBeUndefined();
  });

  it('projects sandboxPaths three tiers, defaulting to null when absent or malformed', () => {
    const daemon = { larkAppId: 'app_sbx', botName: 'Sbx', cliId: 'claude-code' };
    // Absent → null (pure deny-by-default baseline, no rules to render).
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ sandboxPaths: null });
    // Present → normalized to three string arrays, non-strings filtered out.
    expect(botDefaultsPayload(daemon, {
      sandboxPaths: { readWrite: ['~/my-data', 123], readOnly: ['~/.claude'], deny: ['~/my-data/secrets'] },
    })).toMatchObject({
      sandboxPaths: { readWrite: ['~/my-data'], readOnly: ['~/.claude'], deny: ['~/my-data/secrets'] },
    });
    // Malformed (array instead of object) → null, never a crash.
    expect(botDefaultsPayload(daemon, { sandboxPaths: ['nope'] as any })).toMatchObject({ sandboxPaths: null });
  });

  it('derives agentSelectionKey from cliId + wrapperCli so the 修改CLI dropdown highlights wrapper gateways', () => {
    // 裸 CLI：选择键 = cliId。
    expect(botDefaultsPayload(
      { larkAppId: 'app_a', botName: 'BotA', cliId: 'claude-code' },
      { defaultOncall: { enabled: false } },
    )).toMatchObject({ cliId: 'claude-code', agentSelectionKey: 'claude-code' });

    // wrapper 网关：选择键 = 对应的 aiden×/ttadk×/cjadk× 选项键（而非裸 cliId），
    // 否则前端下拉高亮回落到裸 cliId，重载后 wrapper 丢失、再保存被剥掉。
    expect(botDefaultsPayload(
      { larkAppId: 'app_a', botName: 'BotA', cliId: 'claude-code', wrapperCli: 'aiden x claude' },
      { defaultOncall: { enabled: false } },
    )).toMatchObject({
      cliId: 'claude-code',
      wrapperCli: 'aiden x claude',
      agentSelectionKey: 'aiden-x-claude',
    });
    expect(botDefaultsPayload(
      { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex', wrapperCli: 'ttadk codex' },
      { defaultOncall: { enabled: false } },
    )).toMatchObject({ agentSelectionKey: 'ttadk-x-codex' });
    expect(botDefaultsPayload(
      { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex', wrapperCli: 'cjadk codex' },
      { defaultOncall: { enabled: false } },
    )).toMatchObject({ agentSelectionKey: 'cjadk-x-codex' });

    // 无 cliId（配置缺失）→ 不下发 agentSelectionKey，前端回落默认 claude-code。
    expect(botDefaultsPayload({ larkAppId: 'app_a' }, {}))
      .not.toHaveProperty('agentSelectionKey');
  });

  it('passes through displayName / larkBotName and normalizes missing to null', () => {
    const daemon = { larkAppId: 'app_a', botName: '小助手', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, { displayName: '小助手', larkBotName: 'Claude' })).toMatchObject({
      displayName: '小助手',
      larkBotName: 'Claude',
    });
    // Unset custom name / probe not landed yet → both null.
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ displayName: null, larkBotName: null });
    expect(botDefaultsPayload(daemon, { displayName: 42, larkBotName: {} })).toMatchObject({
      displayName: null,
      larkBotName: null,
    });
  });

  it('passes through defaultWorkingDir (string) and normalizes missing to null', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, { defaultWorkingDir: '/root/iserver/botmux' })).toMatchObject({
      defaultWorkingDir: '/root/iserver/botmux',
    });
    // Missing / non-string → null (the "off" or "oncall" modes carry no defaultWorkingDir).
    expect(botDefaultsPayload(daemon, {}).defaultWorkingDir).toBeNull();
    expect(botDefaultsPayload(daemon, { defaultWorkingDir: 123 }).defaultWorkingDir).toBeNull();
  });

  it('passes through workingDir (string) and normalizes missing to null', () => {
    // 克隆弹窗靠这一行判断源 Bot 是 card 还是 fixed 目录形态。少了它，
    // 只有 workingDir 的源会被按 fixed 预填，目标带上 defaultWorkingDir:'~'，
    // 在后端 `defaultWorkingDir ?? workingDir` 里把源目录静默遮蔽掉。
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, { workingDir: '/repo/my-project' })).toMatchObject({
      workingDir: '/repo/my-project',
    });
    // Missing / non-string → null（fixed 形态的 bot 不带 workingDir）。
    expect(botDefaultsPayload(daemon, {}).workingDir).toBeNull();
    expect(botDefaultsPayload(daemon, { workingDir: 123 }).workingDir).toBeNull();
  });

  it('projects the daemon schedule working directory as a non-empty string or null', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, { scheduleWorkingDir: '/srv/botmux' })).toMatchObject({
      scheduleWorkingDir: '/srv/botmux',
    });
    expect(botDefaultsPayload(daemon, {}).scheduleWorkingDir).toBeNull();
    expect(botDefaultsPayload(daemon, { scheduleWorkingDir: 123 }).scheduleWorkingDir).toBeNull();
    expect(botDefaultsPayload(daemon, { scheduleWorkingDir: '   ' }).scheduleWorkingDir).toBeNull();
  });

  it('defaults auto grant request cards on and preserves explicit off', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({
      autoGrantRequestCards: true,
    });
    expect(botDefaultsPayload(daemon, { autoGrantRequestCards: false })).toMatchObject({
      autoGrantRequestCards: false,
    });
  });

  it('defaults owner-DM request forwarding off and preserves explicit on', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ grantRequestToOwnerDm: false, p2pDeniedReply: null });
    expect(botDefaultsPayload(daemon, { p2pDeniedReply: '去群里找我' })).toMatchObject({ p2pDeniedReply: '去群里找我' });
    expect(botDefaultsPayload(daemon, { grantRequestToOwnerDm: true })).toMatchObject({
      grantRequestToOwnerDm: true,
    });
    expect(botDefaultsPayload(daemon, { grantRequestToOwnerDm: 'yes' })).toMatchObject({
      grantRequestToOwnerDm: false,
    });
  });

  it('projects only supported default grant durations', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({ grantDefaultDurationMs: null });
    expect(botDefaultsPayload(daemon, { grantDefaultDurationMs: 8 * 60 * 60 * 1000 })).toMatchObject({
      grantDefaultDurationMs: 8 * 60 * 60 * 1000,
    });
    expect(botDefaultsPayload(daemon, { grantDefaultDurationMs: 2 * 60 * 60 * 1000 })).toMatchObject({
      grantDefaultDurationMs: null,
    });
  });

  it('passes substituteMode through for bot defaults', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    const substituteMode = {
      enabled: true,
      targets: [{ userId: 'u_alice', name: 'Alice' }],
      disclosure: 'prefix',
      chats: ['oc_a', 'oc_b'],
    };
    expect(botDefaultsPayload(daemon, { substituteMode })).toMatchObject({
      substituteMode,
    });
    expect(botDefaultsPayload(daemon, {})).toMatchObject({
      substituteMode: null,
    });
  });

  it('projects dashboard summary range for /api/bots', () => {
    const daemon = { larkAppId: 'app_a', botName: 'BotA', cliId: 'codex' };
    expect(botDefaultsPayload(daemon, {})).toMatchObject({
      summaryMemory: false,
      summaryMemoryPath: 'summary.md',
      summaryRange: {
        limit: 50,
        sinceHours: 24,
      },
    });
    expect(botDefaultsPayload(daemon, {
      summaryRange: { limit: 12, sinceHours: 6 },
      summaryMemory: true,
      summaryMemoryPath: '/tmp/botmux-summary.md',
    })).toMatchObject({
      summaryMemory: true,
      summaryMemoryPath: '/tmp/botmux-summary.md',
      summaryRange: {
        limit: 12,
        sinceHours: 6,
      },
    });
    expect(botDefaultsPayload(daemon, {
      contentTriggers: [{
        name: 'dashboard-default-summary-trigger',
        enabled: true,
        scope: 'both',
        match: { type: 'keyword', pattern: '本次问题已解决', caseSensitive: false },
        history: {
          topic: { mode: 'current-thread' },
          regularGroup: { mode: 'recent-messages', limit: 0, sinceHours: 0 },
        },
        action: { type: 'start-or-wake-session', prompt: 'summary' },
      }],
    })).toMatchObject({
      summaryRange: {
        limit: 0,
        sinceHours: 0,
      },
    });
  });

  it('emits brand in the group roster summary only when set (so the console link picks the right host)', () => {
    // 国际版 lark bot：brand 带出,前端据此拼 open.larksuite.com/app/...。
    expect(botSummaryPayload({ larkAppId: 'cli_lark', botName: 'LarkBot', cliId: 'codex', brand: 'lark' }))
      .toMatchObject({ larkAppId: 'cli_lark', brand: 'lark' });
    // feishu bot(缺省)：不下发 brand,前端 normalizeBrand 兜底 feishu.cn。
    expect(botSummaryPayload({ larkAppId: 'cli_feishu', botName: 'FeishuBot', cliId: 'codex' }))
      .not.toHaveProperty('brand');
  });

  it('emits brand in Bot Defaults rows (success + degraded) so the config-page link picks the right host', () => {
    const lark = { larkAppId: 'cli_lark', botName: 'LarkBot', cliId: 'codex', brand: 'lark' };
    expect(botDefaultsPayload(lark, {})).toMatchObject({ brand: 'lark' });
    expect(botDefaultsPayload(lark, undefined, 'http_503')).toMatchObject({ brand: 'lark', error: 'http_503' });
    // feishu(缺省)：不带 brand,前端兜底 feishu。
    expect(botDefaultsPayload({ larkAppId: 'cli_feishu', botName: 'FeishuBot', cliId: 'codex' }, {}))
      .not.toHaveProperty('brand');
  });

  it('emits only the non-secret transport mode needed by hosted recovery actions', () => {
    expect(botDefaultsPayload({ larkAppId: 'cli_hosted', transportMode: 'hosted' }, {}))
      .toMatchObject({ transportMode: 'hosted' });
    expect(botDefaultsPayload({ larkAppId: 'cli_hosted', transportMode: 'hosted' }, undefined, 'offline'))
      .toMatchObject({ transportMode: 'hosted', error: 'offline' });
    expect(botDefaultsPayload({ larkAppId: 'cli_direct' }, {})).not.toHaveProperty('transportMode');
    expect(botDefaultsPayload({ larkAppId: 'cli_pending', transportMode: 'direct', revertDirectPending: true }, {}))
      .toMatchObject({ transportMode: 'direct', revertDirectPending: true });
    const scoped = botStatusPayload({
      larkAppId: 'cli_pending', transportMode: 'direct', revertDirectPending: true,
    });
    expect(scoped).not.toHaveProperty('transportMode');
    expect(scoped).not.toHaveProperty('revertDirectPending');
  });

  it('brandMapByAppId maps appId→brand and fails safe to an empty map when config is unreadable', () => {
    // 正常：按 appId 建 brand 映射（feishu bot 的 brand 为 undefined，仍入表）。
    const map = brandMapByAppId(() => [
      { larkAppId: 'cli_lark', brand: 'lark' },
      { larkAppId: 'cli_feishu' },
    ]);
    expect(map.get('cli_lark')).toBe('lark');
    expect(map.get('cli_feishu')).toBeUndefined();
    expect(map.size).toBe(2);

    // ⭐失败安全：loadBotConfigs 在 bots.json 未建 / 不可读 / BOTS_CONFIG 缺失时
    // 会抛——必须吞掉返回空 Map,让冷缓存 /api/groups 与 /api/bots 仍基于
    // DaemonRegistry 走降级 roster（前端 normalizeBrand 兜底 feishu),而非 500。
    const empty = brandMapByAppId(() => { throw new Error('bots.json not found'); });
    expect(empty.size).toBe(0);
    expect(empty.get('cli_anything')).toBeUndefined();
  });

  it('offline recovery rows keep a disabled larkToolBinding from raw bots.json', () => {
    // daemon 离线行由 sparseOverridesFromRawBotConfig 从 bots.json 摘字段喂给
    // botDefaultsPayload；该字段缺省即开，显式 false 丢掉就会在离线时回显成开。
    expect(sparseOverridesFromRawBotConfig({ larkToolBinding: false }).larkToolBinding).toBe(false);
    expect(sparseOverridesFromRawBotConfig({ larkToolBinding: true }).larkToolBinding).toBe(true);
    // 未配置 / 非法手改值：undefined，交由 payload 层按缺省（开）归一化。
    expect(sparseOverridesFromRawBotConfig({}).larkToolBinding).toBeUndefined();
    expect(sparseOverridesFromRawBotConfig({ larkToolBinding: 'off' }).larkToolBinding).toBeUndefined();

    const offlineRow = (raw: Record<string, unknown>) => botDefaultsPayload(
      { larkAppId: 'cli_offline' },
      { displayName: null, larkBotName: null, ...sparseOverridesFromRawBotConfig(raw) },
    );
    expect(offlineRow({ larkToolBinding: false }).larkToolBinding).toBe(false);
    expect(offlineRow({ larkToolBinding: true }).larkToolBinding).toBe(true);
    expect(offlineRow({}).larkToolBinding).toBe(true);

    // 一起搬迁的既有字段保持逐字段透传，归一化仍由 payload 层负责。
    expect(sparseOverridesFromRawBotConfig({ askOptionLayout: { layout: 'two-col' } }).askOptionLayout)
      .toEqual({ layout: 'two-col' });
    const fallback = { targetAppId: 'cli_other', strategy: 'round-robin' };
    expect(sparseOverridesFromRawBotConfig({ quotaFallbackBot: fallback }).quotaFallbackBot).toBe(fallback);
    expect(sparseOverridesFromRawBotConfig({ autoInviteOwnerOnGroupAdd: true }).autoInviteOwnerOnGroupAdd).toBe(true);
  });

  it('trustSameOwnerBots is on by default and an explicit off survives offline recovery rows', () => {
    const offlineRow = (raw: Record<string, unknown>) => botDefaultsPayload(
      { larkAppId: 'cli_offline' },
      { displayName: null, larkBotName: null, ...sparseOverridesFromRawBotConfig(raw) },
    );
    expect(offlineRow({}).trustSameOwnerBots).toBe(true);
    expect(offlineRow({ trustSameOwnerBots: false }).trustSameOwnerBots).toBe(false);
    expect(offlineRow({ trustSameOwnerBots: 'off' }).trustSameOwnerBots).toBe(true);
  });

  it('grantDelegateBots is empty by default and a configured list survives offline recovery rows', () => {
    const offlineRow = (raw: Record<string, unknown>) => botDefaultsPayload(
      { larkAppId: 'cli_offline' },
      { displayName: null, larkBotName: null, ...sparseOverridesFromRawBotConfig(raw) },
    );
    expect(offlineRow({}).grantDelegateBots).toEqual([]);
    expect(offlineRow({ grantDelegateBots: ['ou_platform_bot', 'cli_platform'] }).grantDelegateBots)
      .toEqual(['ou_platform_bot', 'cli_platform']);
    // 非法手改值丢弃，payload 层按缺省（空名单）归一化。
    expect(offlineRow({ grantDelegateBots: 'ou_platform_bot' }).grantDelegateBots).toEqual([]);
    expect(botDefaultsPayload({ larkAppId: 'cli_live' }, { grantDelegateBots: ['ou_x', 42] }).grantDelegateBots)
      .toEqual(['ou_x']);
  });

  it('archiveCodex shows an explicit per-bot override (also offline) next to the current global value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bot-payload-archive-'));
    const previous = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
    const file = join(dir, 'config.json');
    process.env.BOTMUX_GLOBAL_CONFIG_FILE = file;
    try {
      const offlineRow = (raw: Record<string, unknown>) => botDefaultsPayload(
        { larkAppId: 'cli_offline' },
        { displayName: null, larkBotName: null, ...sparseOverridesFromRawBotConfig(raw) },
      );
      for (const globalOn of [false, true]) {
        writeFileSync(file, JSON.stringify({ sessionCleanup: { archiveCodex: globalOn } }));
        invalidateGlobalConfigCache();
        // 显式关闭在全局开启时也要原样显示，离线行同样不能退回「跟随全局」。
        expect(offlineRow({ archiveCodex: false })).toMatchObject({ archiveCodex: false, archiveCodexDefault: globalOn });
        expect(offlineRow({ archiveCodex: true })).toMatchObject({ archiveCodex: true, archiveCodexDefault: globalOn });
        expect(botDefaultsPayload({ larkAppId: 'cli_live' }, { archiveCodex: false }).archiveCodex).toBe(false);
        // 未设置 / 非法手改值：null = 跟随全局。
        expect(offlineRow({})).toMatchObject({ archiveCodex: null, archiveCodexDefault: globalOn });
        expect(offlineRow({ archiveCodex: 'off' }).archiveCodex).toBeNull();
      }
    } finally {
      if (previous === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
      else process.env.BOTMUX_GLOBAL_CONFIG_FILE = previous;
      invalidateGlobalConfigCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('propagates apiOnly through live, descriptor and offline recovery payloads', () => {
    expect(botDefaultsPayload({ larkAppId: 'local_descriptor', apiOnly: true }, {}).apiOnly).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'local_live' }, { apiOnly: true }).apiOnly).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_live' }, {}).apiOnly).toBe(false);
    const offline = botDefaultsPayload(
      { larkAppId: 'local_offline' },
      { displayName: null, larkBotName: null, ...sparseOverridesFromRawBotConfig({ apiOnly: true }) },
    );
    expect(offline.apiOnly).toBe(true);
    expect(mergeBotOncallFields({ larkAppId: 'local_old', apiOnly: true }, {}).apiOnly).toBe(true);
    expect(mergeBotOncallFields({ larkAppId: 'local_new' }, { apiOnly: true }).apiOnly).toBe(true);
    expect(mergeBotOncallFields({ larkAppId: 'local_old', apiOnly: true }, { apiOnly: false }).apiOnly).toBe(false);
  });

  it('normalizes docCommentEditPolicy in live and offline recovery payloads', () => {
    expect(botDefaultsPayload({ larkAppId: 'cli_default' }, {}).docCommentEditPolicy).toBe('owner');
    expect(botDefaultsPayload({ larkAppId: 'cli_bad' }, { docCommentEditPolicy: 'bogus' }).docCommentEditPolicy).toBe('owner');
    for (const policy of ['allowed-users', 'doc-editors', 'always'] as const) {
      expect(botDefaultsPayload({ larkAppId: 'cli_live' }, { docCommentEditPolicy: policy }).docCommentEditPolicy).toBe(policy);
      const offline = botDefaultsPayload(
        { larkAppId: 'cli_offline' },
        { displayName: null, larkBotName: null, ...sparseOverridesFromRawBotConfig({ docCommentEditPolicy: policy }) },
      );
      expect(offline.docCommentEditPolicy).toBe(policy);
    }
    expect(sparseOverridesFromRawBotConfig({ docCommentEditPolicy: 'owner' }).docCommentEditPolicy).toBeUndefined();
    expect(sparseOverridesFromRawBotConfig({ docCommentEditPolicy: 'invalid' }).docCommentEditPolicy).toBeUndefined();
  });

  it('preserves docCommentNotifyOwner in live and offline recovery payloads', () => {
    expect(botDefaultsPayload({ larkAppId: 'cli_default' }, {}).docCommentNotifyOwner).toBe(true);
    expect(botDefaultsPayload({ larkAppId: 'cli_off' }, { docCommentNotifyOwner: false }).docCommentNotifyOwner).toBe(false);
    const offlineOff = botDefaultsPayload(
      { larkAppId: 'cli_offline_off' },
      { displayName: null, larkBotName: null, ...sparseOverridesFromRawBotConfig({ docCommentNotifyOwner: false }) },
    );
    expect(offlineOff.docCommentNotifyOwner).toBe(false);
    expect(sparseOverridesFromRawBotConfig({}).docCommentNotifyOwner).toBeUndefined();
  });

  it('keeps apiOnly when merging an older daemon descriptor with config fallbacks', () => {
    const fallback = new Map<string, { apiOnly?: boolean; cliId?: string }>([
      ['local_old', { apiOnly: true, cliId: 'riff' }],
      ['cli_old', { apiOnly: false, cliId: 'codex' }],
    ]);
    expect(withConfiguredCliId({ larkAppId: 'local_old' }, fallback)).toMatchObject({ apiOnly: true, cliId: 'riff' });
    expect(withConfiguredCliId({ larkAppId: 'cli_old' }, fallback)).toMatchObject({ apiOnly: false, cliId: 'codex' });
    // An explicit descriptor value remains authoritative over a stale config fallback.
    expect(withConfiguredCliId({ larkAppId: 'local_old', apiOnly: false }, fallback).apiOnly).toBe(false);
  });
});

describe('mergeBotOncallFields (#2037 codexProfile list round-trip)', () => {
  it('uses the live codexProfile, including an explicit null that clears it', () => {
    const d = { larkAppId: 'a', cliId: 'codex', codexProfile: 'saved' as string | undefined };
    expect(mergeBotOncallFields(d, { codexProfile: 'picked' }).codexProfile).toBe('picked');
    expect(mergeBotOncallFields(d, { codexProfile: null }).codexProfile).toBeUndefined();
  });
  it('falls back to the bots.json value when an old daemon omits the key', () => {
    const d = { larkAppId: 'a', cliId: 'codex', codexProfile: 'saved' as string | undefined };
    expect(mergeBotOncallFields(d, { cliId: 'codex' }).codexProfile).toBe('saved');
  });
  it('never revives other explicit-null fields and keeps non-profile fields intact', () => {
    const d = { larkAppId: 'a', cliId: 'codex', cliRuntime: { id: 'x', executable: '/x' }, model: 'old', dshRuntime: null as any };
    const merged = mergeBotOncallFields(d, { cliRuntime: null, model: 'new', turnTimeoutMs: 60000 });
    expect(merged.cliRuntime).toBeUndefined();
    expect(merged.model).toBe('new');
    expect(merged.turnTimeoutMs).toBe(60000);
  });
});
